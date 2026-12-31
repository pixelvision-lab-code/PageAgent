// The whole self-repair cycle in one command.
//
//   1. unit tests        — the modules in Node, no browser
//   2. self-test rounds  — the extension in a real browser, twice clean in a row
//   3. mutation battery  — break the code on purpose and prove the suite notices
//
// Step 3 is the one that matters over time. A suite can only grow; without it
// nothing tells you whether round 40's new check actually asserts anything.
//
// Usage:
//   node tools/e2e/check.mjs             everything
//   node tools/e2e/check.mjs --skip-mutations

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const skipMutations = process.argv.includes('--skip-mutations');

const step = (label) => process.stderr.write(`\n=== ${label} ===\n`);

function run(args, { timeout = 600000 } = {}) {
  const p = spawnSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', timeout });
  return { status: p.status, out: p.stdout || '', err: p.stderr || '' };
}

const report = { unit: null, rounds: null, mutations: null };

step('unit tests');
{
  const r = run(['--test', 'tests/'], { timeout: 300000 });
  // node --test writes a TAP-ish summary to stdout; the counts are what matter.
  const pass = /# pass (\d+)/.exec(r.out)?.[1] ?? /pass (\d+)/.exec(r.out)?.[1];
  const fail = /# fail (\d+)/.exec(r.out)?.[1] ?? /fail (\d+)/.exec(r.out)?.[1];
  report.unit = { ok: r.status === 0, passed: Number(pass ?? 0), failed: Number(fail ?? 0) };
  process.stderr.write(`unit: ${report.unit.passed} passed, ${report.unit.failed} failed\n`);
}

step('self-test rounds');
{
  const r = run([path.join(HERE, 'loop.mjs'), '--rounds', '3']);
  try {
    const d = JSON.parse(r.out);
    report.rounds = d;
    process.stderr.write(`rounds: ${d.rounds.map((x) => (x.ok ? `${x.passed}/${x.total}` : `FAILED(${x.failed.join(',')})`)).join(' ')}\n`);
  } catch {
    report.rounds = { error: 'loop produced no JSON', status: r.status };
    process.stderr.write(`loop failed: ${r.err.slice(-400)}\n`);
  }
}

if (!skipMutations) {
  step('mutation battery');
  const r = run([path.join(HERE, 'mutate.mjs')], { timeout: 900000 });
  try {
    const d = JSON.parse(r.out);
    report.mutations = d;
    process.stderr.write(`mutations: ${d.caught}/${d.total} caught\n`);
    for (const m of d.mutations.filter((x) => x.verdict === 'MISSED' || x.verdict === 'STALE')) {
      process.stderr.write(`  MISSED: ${m.name}\n`);
    }
  } catch {
    report.mutations = { error: 'mutate produced no JSON', status: r.status };
    process.stderr.write(`mutate failed: ${r.err.slice(-400)}\n`);
  }
}

// The real-model tasks only run when an endpoint and key are in the
// environment. Without them the pipeline still proves the extension is sound;
// with them it also proves the agent does the right thing on a page.
const canRunAgent = !!process.env.PA_BASE && !!process.env.PA_KEY;
let agentClean = true;
if (canRunAgent) {
  step('agent tasks (real model)');
  const r = run([path.join(HERE, 'agent.mjs')], { timeout: 900000 });
  try {
    const d = JSON.parse(r.out);
    report.agent = { ok: d.ok, passed: d.passed, total: d.total, model: d.model, failed: d.failed };
    process.stderr.write(`agent: ${d.passed}/${d.total} with ${d.model}\n`);
    for (const f of d.failed || []) process.stderr.write(`  FAILED: ${f.name} — ${String(f.summary || f.error || '').slice(0, 120)}\n`);
    agentClean = d.ok === true;
  } catch {
    report.agent = { error: 'agent runner produced no JSON', status: r.status };
    process.stderr.write(`agent run failed: ${r.err.slice(-400)}\n`);
    agentClean = false;
  }
} else {
  report.agent = { skipped: 'PA_BASE and PA_KEY are not set' };
  process.stderr.write('agent: skipped (no PA_BASE / PA_KEY in the environment)\n');
}

const roundsClean = report.rounds?.rounds?.every((x) => x.ok) === true;
const mutationsClean = skipMutations || report.mutations?.clean === true;
const ok = report.unit?.ok === true && roundsClean && mutationsClean && agentClean;

process.stdout.write(JSON.stringify({ ok, ...report }, null, 2) + '\n');
process.stderr.write(`\n${ok ? 'CLEAN' : 'NOT CLEAN'}\n`);
process.exitCode = ok ? 0 : 1;
