// The B1–B4 loop, automated:
//   B1  reload the extension from the current source on disk, without restarting
//       the browser: CDP Extensions.uninstall + Extensions.loadUnpacked
//   B2  run the self-test inside the extension's own options.html realm
//   B3  print the result as JSON, one object per round
//   B4  exit, so the caller can analyse the result and come back to B1
//
// Why the Extensions domain and not --load-extension: on Chrome 137+ the command
// line switch is ignored for branded builds. Extensions.loadUnpacked needs a
// clean profile and --enable-unsafe-extension-debugging; uninstall first is what
// makes it re-read the files — calling loadUnpacked alone returns the existing
// id and keeps the previous round's code in memory.
//
// Usage:
//   node tools/e2e/run.mjs              one round: reload, test, report, stop
//   node tools/e2e/run.mjs --keep       leave the browser up for the next round
//   node tools/e2e/run.mjs --stop       kill the harness browser and exit
//   node tools/e2e/run.mjs --port 9333

import { sleep } from './cdp.mjs';
import { launch, waitForPort, findPageAgent, openExtensionPage, profileDir, stopHarness, findBrowser, loadExtension, loadPageAndWatch } from './browser.mjs';
import { selfTestExpression } from './selftest.mjs';
import { startTestSite } from './site.mjs';

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const value = (name, fallback) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};

const port = Number(value('--port', '9222'));

const log = (...a) => process.stderr.write(`${a.join(' ')}\n`);
const output = (obj) => process.stdout.write(`${JSON.stringify(obj, null, 2)}\n`);

async function round() {
  const browser = findBrowser();
  if (!browser) throw new Error('No Chromium browser found for the harness');

  // Reuse the browser if it is already up (--keep from the previous round),
  // otherwise launch one.
  let up = await waitForPort(port, 500);
  if (!up) {
    log(`B1 launching ${browser.name}`);
    launch({ port, fresh: true });
    up = await waitForPort(port);
    if (!up) throw new Error(`The browser did not open a debug port on ${port}`);
  } else {
    log(`B1 reloading the extension in ${browser.name}`);
  }

  // Uninstall + loadUnpacked re-reads the source from disk: that is the reload.
  const id = await loadExtension(port);
  const ext = await findPageAgent(port);
  if (!ext) throw new Error('Page Agent did not load in the harness browser');

  // A real http origin for the tool-dispatch checks: save_skill refuses data:
  // and file: by design, so the test needs to be on a site.
  const site = await startTestSite();
  log(`B2 running self-test in ${ext.id} against ${site.url}`);
  const { cdp } = await openExtensionPage(port, ext.id, 'options.html');
  let result;
  try {
    result = await cdp.eval(selfTestExpression(site.url));
  } finally {
    cdp.close();
    await site.close().catch(() => {});
  }

  const checks = result?.checks || [];

  // Both pages the user actually opens, loaded with CDP already attached, so a
  // startup exception is seen rather than missed. This cannot live inside the
  // self-test expression: it needs a fresh navigation with a listener that is
  // already listening.
  for (const page of ['options.html', 'sidepanel.html']) {
    try {
      const seen = await loadPageAndWatch(port, ext.id, page);
      const problems = seen.events.filter((e) => !/favicon/i.test(e));
      checks.push({
        name: `ui: ${page} starts without an error`,
        ok: problems.length === 0,
        detail: problems.join(' | ').slice(0, 300),
      });
      // A page that rendered nothing is broken even if it never threw: the
      // iframe check this replaced could be fooled by a silent failure.
      checks.push({
        name: `ui: ${page} renders content`,
        ok: seen.state.href === seen.url && seen.state.textLen > 0,
        detail: JSON.stringify(seen.state).slice(0, 160),
      });
    } catch (e) {
      checks.push({ name: `ui: ${page} could be loaded`, ok: false, detail: String(e?.message || e) });
    }
  }

  const failed = checks.filter((c) => !c.ok);
  log(`B3 ${checks.length - failed.length}/${checks.length} passed${failed.length ? ` — FAILED: ${failed.map((f) => f.name).join('; ')}` : ''}`);
  return {
    ok: failed.length === 0,
    browser: browser.name,
    extId: ext.id,
    version: result?.version,
    passed: checks.length - failed.length,
    total: checks.length,
    failed,
    checks,
  };
}

if (flag('--stop')) {
  stopHarness(profileDir());
  log('harness browser stopped');
  process.exit(0);
}

try {
  const res = await round();
  output(res);
  if (!flag('--keep')) stopHarness(profileDir());
  process.exitCode = res.ok ? 0 : 1;
} catch (e) {
  output({ ok: false, error: String(e?.message || e) });
  if (!flag('--keep')) stopHarness(profileDir());
  process.exitCode = 2;
}
