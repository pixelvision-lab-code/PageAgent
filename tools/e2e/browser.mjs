// Launches an isolated browser for the e2e loop and finds Page Agent inside it.
//
// It never touches the user's own browser: a throwaway profile under the temp
// directory is created, and the only processes killed are the ones whose command
// line contains that profile path.
//
// The extension is loaded through CDP's Extensions domain, not --load-extension:
// on Chrome 137+ the command-line switch is ignored for branded builds, and a
// profile that tried it once stays half-registered and then refuses the real
// load. Extensions.loadUnpacked needs --enable-unsafe-extension-debugging and a
// clean profile, and in exchange Extensions.uninstall + loadUnpacked is a real
// reload: it re-reads the files from disk without restarting the browser.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { execFileSync } from 'node:child_process';
import { Cdp, sleep } from './cdp.mjs';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([a-z]:)/i, '$1')), '../..');

/** Browsers that can run an unpacked MV3 extension through the Extensions domain. */
export const BROWSER_CANDIDATES = [
  { name: 'chrome', path: 'C:/Program Files/Google/Chrome/Application/chrome.exe' },
  { name: 'chrome', path: 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe' },
  { name: 'chrome', path: path.join(os.homedir(), 'AppData/Local/Google/Chrome/Application/chrome.exe') },
  { name: 'edge', path: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe' },
  { name: 'edge', path: 'C:/Program Files/Microsoft/Edge/Application/msedge.exe' },
  { name: 'chromium', path: '/usr/bin/chromium' },
  { name: 'chrome', path: '/usr/bin/google-chrome' },
  { name: 'chrome', path: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' },
];

export const findBrowser = () => BROWSER_CANDIDATES.find((b) => fs.existsSync(b.path));

export const profileDir = () => path.join(os.tmpdir(), 'pa-e2e-profile');

export const extensionPath = () => ROOT;

/** Launch the harness browser. Returns { name, child, port, profile }.
 *  `fresh` wipes the profile first: a profile left by a failed load keeps a
 *  half-registered extension and then refuses the real one. */
export function launch({ port = 9222, fresh = false, headless = false } = {}) {
  const browser = findBrowser();
  if (!browser) throw new Error(`No Chromium browser found in: ${BROWSER_CANDIDATES.map((b) => b.path).join(', ')}`);
  const profile = profileDir();
  if (fresh) fs.rmSync(profile, { recursive: true, force: true });
  fs.mkdirSync(profile, { recursive: true });

  const args = [
    `--user-data-dir=${profile}`,
    `--remote-debugging-port=${port}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--window-size=1280,900',
    // Required before Extensions.loadUnpacked does anything; without it the
    // call returns an id and the extension never runs.
    '--enable-unsafe-extension-debugging',
    ...(headless ? ['--headless=new'] : []),
    'about:blank',
  ];
  const child = spawn(browser.path, args, { stdio: ['ignore', 'ignore', 'ignore'], detached: true });
  child.unref();
  return { name: browser.name, path: browser.path, child, port, profile };
}

/** Send one command on the browser-level CDP endpoint (the Extensions domain
 *  lives there, not on a page or worker). */
export async function browserCall(port, method, params = {}) {
  const ver = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
  const cdp = await Cdp.connect(ver.webSocketDebuggerUrl);
  try {
    return await cdp.send(method, params);
  } finally {
    cdp.close();
  }
}

/** Load — or reload — Page Agent from the files currently on disk.
 *
 *  On a browser that already has it, uninstall first: loadUnpacked alone returns
 *  the existing id and keeps the old code in memory, which would silently test
 *  the previous round's files. With the uninstall it re-reads from disk, same
 *  id, same profile, no browser restart. */
export async function loadExtension(port) {
  const existing = await findPageAgent(port, { timeoutMs: 2000 });
  if (existing) {
    await browserCall(port, 'Extensions.uninstall', { id: existing.id }).catch(() => {});
    await sleep(600);
  }
  const res = await browserCall(port, 'Extensions.loadUnpacked', { path: ROOT });
  if (!res?.id) throw new Error('Extensions.loadUnpacked returned no extension id');
  return res.id;
}

export async function waitForPort(port, deadlineMs = 25000) {
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}/json/version`)).ok) return true;
    } catch {}
    await sleep(200);
  }
  return false;
}

export async function targets(port) {
  return (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
}

/** All extension service-worker targets, so the caller can tell Page Agent apart
 *  from the browser's own bundled extensions, which share the same shape. */
const extensionTargets = (list) =>
  list.filter((t) => t.type === 'service_worker' && /^chrome-extension:\/\/[a-p]{32}\//.test(t.url));

/** Find Page Agent by asking each extension target for its manifest — the url
 *  alone cannot tell it from anything else with a background.js. */
export async function findPageAgent(port, { timeoutMs = 25000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    let list = [];
    try {
      list = await targets(port);
    } catch {}
    for (const t of extensionTargets(list)) {
      const id = new URL(t.url).hostname;
      let cdp = null;
      try {
        cdp = await Cdp.connect(t.webSocketDebuggerUrl);
        const name = await cdp.eval("chrome.runtime.getManifest().name", { awaitPromise: false });
        if (name === '__MSG_extName__' || /page agent/i.test(String(name))) {
          return { id, target: t, list };
        }
      } catch {
        // A worker that is still starting refuses evaluation; try again next tick.
      } finally {
        cdp?.close();
      }
    }
    await sleep(400);
  }
  return null;
}

/** Open an extension page and return a CDP client that is definitely on it.
 *
 *  Right after /json/new the target exists but has not navigated yet; importing
 *  a module from that state resolves against chrome-error://chromewebdata. The
 *  wait below is what makes the difference between a flaky harness and none. */
export async function openExtensionPage(port, id, page = 'options.html') {
  const url = `chrome-extension://${id}/${page}`;
  const res = await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' });
  if (!res.ok) throw new Error(`Could not open ${url}: ${res.status}`);
  const target = await res.json();
  const cdp = await Cdp.connect(target.webSocketDebuggerUrl);
  await cdp.send('Runtime.enable');

  const deadline = Date.now() + 15000;
  let href = '';
  for (;;) {
    try {
      href = await cdp.eval('location.href', { awaitPromise: false });
    } catch {}
    if (href === url) break;
    if (Date.now() > deadline) {
      cdp.close();
      throw new Error(`Extension page ${url} did not load (stuck at ${href || 'nothing'})`);
    }
    await sleep(150);
  }
  // The document is up; give its module script a tick to finish importing.
  await sleep(300);
  return { cdp, target };
}

/** Load an extension page in a fresh tab and report anything that went wrong
 *  while it started, plus a rough measure of whether it rendered.
 *
 *  The tab is created blank, CDP is attached, and only then does it navigate.
 *  That ordering is the point: an exception thrown by the page's own startup
 *  script happens before a listener attached afterwards could see it. Attached
 *  first, Runtime.exceptionThrown delivers it with the source line. */
export async function loadPageAndWatch(port, id, page = 'options.html') {
  const url = `chrome-extension://${id}/${page}`;
  const res = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' });
  if (!res.ok) throw new Error(`Could not open a tab for ${url}: ${res.status}`);
  const target = await res.json();
  const cdp = await Cdp.connect(target.webSocketDebuggerUrl);
  const events = [];
  for (const evt of ['Runtime.exceptionThrown', 'Runtime.consoleAPICalled', 'Log.entryAdded']) {
    cdp.listeners.set(evt, []);
  }
  await cdp.send('Runtime.enable');
  await cdp.send('Log.enable');
  await cdp.send('Page.enable');
  cdp.listeners.get('Runtime.exceptionThrown').push((p) => {
    const d = p.exceptionDetails || {};
    events.push(`uncaught: ${d.exception?.description || d.text || 'unknown'}`);
  });
  cdp.listeners.get('Runtime.consoleAPICalled').push((p) => {
    if (p.type === 'error') events.push(`console.error: ${(p.args || []).map((a) => a.value ?? a.description ?? '').join(' ')}`);
  });
  cdp.listeners.get('Log.entryAdded').push((p) => {
    if (p.entry?.level === 'error') events.push(`log error: ${p.entry.text}`);
  });
  await cdp.send('Page.navigate', { url });
  await sleep(2500);
  let state = { href: '', ready: '', textLen: 0 };
  try {
    const raw = await cdp.eval("JSON.stringify({href: location.href, ready: document.readyState, textLen: document.body ? document.body.innerText.length : -1})");
    state = JSON.parse(raw);
  } catch {}
  cdp.close();
  return { url, events, state };
}

/** Kill only the harness browser, never the user's own.
 *
 *  Two things matter here. The profile path is passed in rather than hard-coded,
 *  and the process name is checked as well: matching on the command line alone
 *  also matches the shell or editor that happens to have the path in its argv,
 *  which would make "stop the test browser" kill the thing running the test. */
export function stopHarness(profile) {
  const escaped = profile.replace(/'/g, "''");
  if (process.platform === 'win32') {
    const script =
      `Get-CimInstance Win32_Process -Filter "Name='chrome.exe' OR Name='msedge.exe' OR Name='chromium.exe'" | ` +
      `Where-Object { $_.CommandLine -like '*${escaped}*' } | ` +
      `ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`;
    try {
      execFileSync('powershell', ['-NoProfile', '-Command', script], { stdio: 'ignore' });
    } catch {}
    return;
  }
  try {
    execFileSync('pkill', ['-f', profile], { stdio: 'ignore' });
  } catch {}
}
