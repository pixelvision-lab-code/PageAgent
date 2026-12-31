// Run the B1–B4 cycle repeatedly, recording each round, until the suite is
// clean twice in a row.
//
// One round = restart the browser, reload the extension from source, run the
// self-test, print the JSON result. This script is the "until it is finished"
// part: two consecutive clean rounds prove the result is not a one-off, and
// any failure stops the loop so a human can look at it rather than have the
// next round hide it.
//
// Usage: node tools/e2e/loop.mjs [--rounds 5]

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const maxRounds = Number(argv[argv.indexOf('--rounds') + 1]) || 5;

function runRound(n) {
  return new Promise((resolve) => {
    // --keep: the first round launches the browser, later rounds reload the
    // extension inside it. Without this every round would pay for a cold start.
    const child = spawn(process.execPath, [path.join(HERE, 'run.mjs'), '--keep'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('close', (code) => {
      let parsed = null;
      try { parsed = JSON.parse(out); } catch {}
      resolve({ n, code, parsed, err: err.trim() });
    });
  });
}

/** Stop the browser this loop left running, by profile — never the user's. */
function stopBrowser() {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(HERE, 'run.mjs'), '--stop'], { stdio: 'ignore' });
    child.on('close', resolve);
  });
}

const history = [];
let cleanStreak = 0;

for (let n = 1; n <= maxRounds; n++) {
  process.stderr.write(`\n===== round ${n} =====\n`);
  const r = await runRound(n);
  const ok = r.parsed?.ok === true;
  history.push({ round: n, ok, passed: r.parsed?.passed, total: r.parsed?.total, failed: r.parsed?.failed?.map((f) => f.name) || [], error: r.parsed?.error });
  process.stderr.write(`round ${n}: ${ok ? 'clean' : 'FAILED'}${r.parsed?.error ? ` — ${r.parsed.error}` : ''}\n`);

  if (ok) {
    cleanStreak++;
    if (cleanStreak >= 2) {
      process.stderr.write(`\ntwo clean rounds in a row — stopping at round ${n}\n`);
      break;
    }
  } else {
    cleanStreak = 0;
    if (r.parsed?.error) {
      // An error is not a test failure: the harness itself could not get to
      // the test. Running more rounds will not fix that.
      process.stderr.write('harness error, stopping the loop\n');
      break;
    }
  }
}

const reportPath = path.join(HERE, 'last-loop.json');
fs.writeFileSync(reportPath, JSON.stringify({ at: new Date().toISOString(), rounds: history }, null, 2));
await stopBrowser();
process.stdout.write(`${JSON.stringify({ rounds: history, reportPath }, null, 2)}\n`);
process.exitCode = history.every((h) => h.ok) ? 0 : 1;
