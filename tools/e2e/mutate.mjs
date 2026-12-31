// Prove the self-test can fail.
//
// A suite that has only ever passed is not evidence: a check with a typo in its
// assertion, or one that compares a value to itself, passes forever and protects
// nothing. This script breaks the code on purpose — one realistic bug at a time —
// runs a round, and reports which checks noticed. A mutation nobody catches is a
// hole in the suite, and it is printed as MISSED rather than glossed over.
//
// Usage:
//   node tools/e2e/mutate.mjs            run every mutation
//   node tools/e2e/mutate.mjs --only vi  run the ones whose name matches
//
// Every file is restored in a finally block, and the original text is verified
// again at the end, so an interrupted run does not leave the tree modified.

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const only = (() => {
  const i = process.argv.indexOf('--only');
  return i >= 0 ? process.argv[i + 1] : '';
})();

/** Each mutation is a real bug someone could write: a schema the API rejects, a
 *  missing translation, a panel element the script looks for, an unescaped
 *  string on its way into the DOM. */
const MUTATIONS = [
  {
    name: 'schema: a required parameter that does not exist',
    file: 'lib/agent.js',
    from: "    { selector: str('CSS selector'), limit: int('Max items (default 60)') },\n    ['selector']",
    to: "    { selector: str('CSS selector'), limit: int('Max items (default 60)') },\n    ['selector', '__ghost__']",
  },
  {
    name: 'schema: a tool with no description',
    file: 'lib/agent.js',
    from: "  F('list_tabs', 'All open tabs across windows with ids, titles and URLs.', {}, []),",
    to: "  F('list_tabs', '', {}, []),",
  },
  {
    name: 'i18n: one Vietnamese translation deleted',
    file: 'lib/i18n.js',
    from: "    saved: 'Đã lưu',\n",
    to: '',
  },
  {
    name: 'ui: an element id the settings script reads is renamed',
    file: 'options.html',
    from: 'id="btn-note-save"',
    to: 'id="btn-note-saveBROKEN"',
  },
  {
    name: 'security: markdown stops escaping HTML',
    file: 'lib/markdown.js',
    from: "  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\"/g, '&quot;');",
    to: '  s;',
  },
  {
    name: 'security: origin matching loses its dot boundary',
    file: 'lib/memory.js',
    from: '  return oh.endsWith(`.${eh}`);',
    to: '  return oh.endsWith(eh);',
  },
  {
    name: 'security: a note may attach to a local file',
    file: 'lib/memory.js',
    from: "  if (!/^https?:\\/\\//i.test(org)) {",
    to: '  if (false) {',
  },
  {
    // The panel's own startup script throwing is the failure a user sees as
    // "the extension is broken" while every module test still passes.
    name: 'ui: the side panel throws while starting',
    file: 'sidepanel.js',
    from: "const $ = (id) => document.getElementById(id);\n",
    to: "const $ = (id) => document.getElementById(id);\n\nnull.boom;\n",
  },
  {
    // Deleting the read-only rule changes no module's behaviour, so only a
    // check on the prompt text itself can notice it.
    name: 'prompt: the read-only rule is removed',
    file: 'lib/run.js',
    from: "  '- Act only on what the task asks for. A question is a request to read, not to click: if the task does not ask you to change the page, do not click, type or submit anything.',\n",
    to: '',
  },
];

const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const write = (f, text) => fs.writeFileSync(path.join(ROOT, f), text);

/** Files here are checked out with CRLF on Windows. A mutation written with \n
 *  would silently never match, and a mutation that never applies looks exactly
 *  like a check that never fails, so matching goes through this. */
const findIn = (text, needle) => {
  const direct = text.indexOf(needle);
  if (direct >= 0) return { at: direct, len: needle.length };
  const crlf = needle.replace(/\n/g, '\r\n');
  const at = text.indexOf(crlf);
  return at >= 0 ? { at, len: crlf.length } : null;
};

/** Apply a mutation, preserving whatever line endings the file already uses. */
const applyMutation = (text, from, to) => {
  const hit = findIn(text, from);
  if (!hit) return null;
  const replacement = text.slice(hit.at, hit.at + hit.len).includes('\r\n') ? to.replace(/\n/g, '\r\n') : to;
  return text.slice(0, hit.at) + replacement + text.slice(hit.at + hit.len);
};

function runRound() {
  const p = spawnSync(process.execPath, [path.join(HERE, 'run.mjs')], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 210000,
  });
  try {
    return JSON.parse(p.stdout);
  } catch {
    return { ok: false, error: `harness produced no JSON (exit ${p.status})` };
  }
}

const selected = only ? MUTATIONS.filter((m) => m.name.toLowerCase().includes(only.toLowerCase())) : MUTATIONS;
if (!selected.length) {
  process.stderr.write(`no mutation matches "${only}"\n`);
  process.exit(2);
}

const results = [];
for (const m of selected) {
  const original = read(m.file);
  const mutated = applyMutation(original, m.from, m.to);
  if (mutated === null) {
    // The code moved on and the mutation no longer matches. That is not a pass:
    // it means this check is no longer proven by anything.
    results.push({ name: m.name, verdict: 'STALE', caught: [] });
    continue;
  }
  let verdict;
  let caught = [];
  try {
    write(m.file, mutated);
    const d = runRound();
    caught = (d.failed || []).map((f) => f.name);
    if (caught.length) verdict = 'CAUGHT';
    else if (d.error) {
      // The break prevented the extension from loading, so the round never
      // reached the suite. The code is still wrong; the suite simply could not
      // say so.
      verdict = 'CHANGED';
      caught = [`(round aborted: ${d.error})`];
    } else verdict = 'MISSED';
  } finally {
    write(m.file, original);
    if (read(m.file) !== original) {
      process.stderr.write(`!! ${m.file} was not restored correctly\n`);
    }
  }
  results.push({ name: m.name, verdict, caught });
  process.stderr.write(`${verdict.padEnd(8)} ${m.name}\n`);
}

const missed = results.filter((r) => r.verdict === 'MISSED' || r.verdict === 'STALE');
process.stdout.write(
  JSON.stringify(
    {
      mutations: results,
      caught: results.length - missed.length,
      total: results.length,
      clean: missed.length === 0,
    },
    null,
    2
  ) + '\n'
);
process.exitCode = missed.length === 0 ? 0 : 1;
