import assert from 'node:assert/strict';
import test from 'node:test';

function event() {
  const listeners = new Set();
  return {
    addListener: (fn) => listeners.add(fn),
    removeListener: (fn) => listeners.delete(fn),
    fire: (...args) => { for (const fn of [...listeners]) fn(...args); },
  };
}

const tabsRemoved = event();
const tabsUpdated = event();
const debuggerDetached = event();
const debuggerEvent = event();
const calls = [];
const messages = [];
const handlers = new Map();
let failMethods = new Map();

globalThis.chrome = {
  tabs: {
    onRemoved: tabsRemoved,
    onUpdated: tabsUpdated,
    get: async (tabId) => ({ id: tabId, windowId: 4 }),
    update: async (...args) => { calls.push({ api: 'tabs.update', args }); },
  },
  windows: { update: async (...args) => { calls.push({ api: 'windows.update', args }); } },
  runtime: { sendMessage: async (message) => { messages.push(message); } },
  debugger: {
    onDetach: debuggerDetached,
    onEvent: debuggerEvent,
    attach: async (...args) => { calls.push({ api: 'debugger.attach', args }); },
    detach: async (...args) => { calls.push({ api: 'debugger.detach', args }); },
    sendCommand: async (target, method, params = {}) => {
      calls.push({ api: 'debugger.sendCommand', target, method, params });
      if (failMethods.has(method)) throw new Error(failMethods.get(method));
      if (handlers.has(method)) return handlers.get(method)(target, params);
      if (method === 'Page.getLayoutMetrics') return { cssContentSize: { width: 900, height: 2400 } };
      if (method === 'Page.captureScreenshot') return { data: 'c2NyZWVu' };
      if (method === 'Network.getCookies') return { cookies: [
        { name: 'sid', value: 's'.repeat(230), domain: '.example.test', path: '/', secure: true, httpOnly: true, sameSite: 'Lax', expires: 0 },
        { name: 'theme', value: 'dark', domain: 'example.test', path: '/', secure: false, httpOnly: false, sameSite: 'Strict', expires: 2000000000 },
      ] };
      if (method === 'Runtime.evaluate') return { result: { type: 'string', value: 'page value' } };
      if (method === 'Page.navigate') return { frameId: 'frame-1' };
      if (method === 'Page.printToPDF') return { data: 'JVBERi0=' };
      if (method === 'Network.getResponseBody') return { body: 'response text', base64Encoded: false };
      if (method === 'DOM.getDocument') return { root: { nodeId: 1 } };
      if (method === 'DOM.querySelector') return { nodeId: 7 };
      return {};
    },
  },
};

const cdp = await import('../lib/cdp.js');
const target = (tabId) => ({ tabId });
const sent = (method) => calls.filter((call) => call.api === 'debugger.sendCommand' && call.method === method);

function resetCalls() {
  calls.length = 0;
  messages.length = 0;
  handlers.clear();
  failMethods = new Map();
}

test('attaches once, enables page domains, and cleans up debugger state', async () => {
  resetCalls();
  assert.deepEqual(await cdp.attach(501), { ok: true });
  assert.deepEqual(await cdp.attach(501), { ok: true, already: true });
  assert.equal(calls.filter((c) => c.api === 'debugger.attach').length, 1);
  assert.ok(sent('Page.enable').length);
  assert.ok(sent('Network.enable').length);
  assert.equal(cdp.isAttached(501), true);
  assert.deepEqual(cdp.attachedTabs(), [501]);
  await cdp.detach(501);
  await cdp.detach(501);
  assert.equal(calls.filter((c) => c.api === 'debugger.detach').length, 1);
  assert.equal(cdp.isAttached(501), false);
});

test('session invalidation follows tab close, restricted navigation, and debugger detach events', async () => {
  resetCalls();
  await cdp.attach(502);
  tabsUpdated.fire(502, { status: 'loading', url: 'chrome://settings/' });
  assert.equal(cdp.isAttached(502), false);
  await cdp.attach(503);
  tabsRemoved.fire(503);
  assert.equal(cdp.isAttached(503), false);
  await cdp.attach(504);
  debuggerDetached.fire(target(504), 'replaced_with_devtools');
  assert.equal(cdp.isAttached(504), false);
  assert.deepEqual(messages.at(-1), { type: 'cdp-detached', tabId: 504, reason: 'replaced_with_devtools' });
  await cdp.attach(505);
  debuggerDetached.fire(target(505), 'target_closed');
  assert.equal(cdp.isAttached(505), false);
  assert.equal(messages.some((m) => m.tabId === 505), false);
});

test('mouse, click, wheel, key and text input create native CDP events', async () => {
  resetCalls();
  await cdp.mouse(510, { type: 'mouseMoved', x: 12.6, y: 21.2, button: 'left', buttons: 1, mods: { ctrl: true } });
  const moved = sent('Input.dispatchMouseEvent').at(-1).params;
  assert.equal(moved.x, 13);
  assert.equal(moved.y, 21);
  assert.equal(moved.modifiers, 2);
  assert.equal(moved.buttons, 1);
  assert.equal(moved.button, 'left');
  await cdp.clickAt(510, { x: 10, y: 20, button: 'right', clickCount: 2 });
  assert.equal(sent('Input.dispatchMouseEvent').filter((c) => c.params.type === 'mousePressed').length, 2);
  await cdp.wheel(510, { x: 5, y: 8, deltaY: -100 });
  assert.equal(sent('Input.dispatchMouseEvent').at(-1).params.type, 'mouseWheel');
  await cdp.key(510, { keyName: 'Enter' });
  assert.equal(sent('Input.dispatchKeyEvent').at(-2).params.text, '\r');
  await cdp.typeText(510, { text: 'hello', clear: false, submit: true });
  assert.deepEqual(sent('Input.insertText').at(-1).params, { text: 'hello' });
  assert.equal(sent('Input.dispatchKeyEvent').at(-1).params.key, 'Enter');
  await cdp.clearField(510);
  assert.ok(sent('Input.dispatchKeyEvent').length >= 10);
});

test('HTML5 drag uses intercepted page data and always disables interception', async () => {
  resetCalls();
  handlers.set('Input.dispatchMouseEvent', async (_target, params) => {
    if (params.type === 'mousePressed') debuggerEvent.fire(target(511), 'Input.dragIntercepted', { data: { items: [{ mimeType: 'text/plain', data: 'real payload' }], dragOperationsMask: 1 } });
    return {};
  });
  const result = await cdp.dragPathHtml5(511, { from: { x: 10, y: 20 }, to: { x: 100, y: 200 }, steps: 1 });
  assert.equal(result.intercepted, true);
  const drops = sent('Input.dispatchDragEvent').filter((c) => c.params.type === 'drop');
  assert.equal(drops[0].params.data.items[0].data, 'real payload');
  assert.deepEqual(sent('Input.setInterceptDrags').map((c) => c.params.enabled), [true, false]);
});

test('page evaluation handles values, exceptions, and isolated-world fallback', async () => {
  resetCalls();
  assert.deepEqual(await cdp.evalInPage(520, { expression: '1 + 1' }), { ok: true, value: 'page value', type: 'string' });
  handlers.set('Runtime.evaluate', async () => ({ exceptionDetails: { text: 'TypeError', exception: { description: 'bad value' } } }));
  assert.deepEqual(await cdp.evalInPage(520, { expression: 'bad()' }), { ok: false, error: 'TypeError: bad value' });
  handlers.delete('Runtime.evaluate');
  handlers.set('Page.getFrameTree', async () => ({ frameTree: { frame: { id: 'root-frame' } } }));
  handlers.set('Page.createIsolatedWorld', async () => ({ executionContextId: 55 }));
  handlers.set('Runtime.evaluate', async (_target, params) => {
    if (!params.contextId) throw new Error('main world denied');
    return { result: { type: 'number', value: 42 } };
  });
  assert.deepEqual(await cdp.evalInPage(520, { expression: '42' }), { ok: true, value: 42, type: 'number' });
  assert.equal(sent('Runtime.evaluate').at(-1).params.contextId, 55);
});

test('screenshots support viewport and full-page capture, restoring viewport overrides', async () => {
  resetCalls();
  assert.match((await cdp.screenshot(530)).dataUrl, /^data:image\/png;base64,/);
  const full = await cdp.screenshot(530, { fullPage: true, format: 'jpeg', quality: 65 });
  assert.equal(full.width, 900);
  assert.equal(full.height, 2400);
  assert.equal(sent('Emulation.setDeviceMetricsOverride').at(-1).params.height, 2400);
  assert.equal(sent('Page.captureScreenshot').at(-1).params.quality, 65);
  assert.equal(sent('Emulation.clearDeviceMetricsOverride').length, 1);
});

test('cookie read masks long values and supports filters; writes and clear use Network domain', async () => {
  resetCalls();
  const filtered = await cdp.getCookies(540, { urls: ['https://example.test'], name: 'sid' });
  assert.equal(filtered.cookies.length, 1);
  assert.equal(filtered.cookies[0].value.length, 201);
  assert.equal(filtered.cookies[0].expires, 'session');
  assert.deepEqual(sent('Network.getCookies').at(-1).params, { urls: ['https://example.test'] });
  await cdp.setCookie(540, { name: 'x', value: 'y', domain: 'example.test', url: 'https://example.test' });
  assert.deepEqual(sent('Network.setCookie').at(-1).params, { name: 'x', value: 'y', path: '/', secure: true, httpOnly: false, sameSite: 'Lax', domain: 'example.test', url: 'https://example.test' });
  assert.deepEqual(await cdp.clearCookies(540), { ok: true });
  assert.equal(sent('Network.clearBrowserCookies').length, 1);
});

test('emulation reports applied overrides and partial trusted-client failures; reset clears overrides', async () => {
  resetCalls();
  failMethods.set('Emulation.setTimezoneOverride', 'This method is only available to trusted clients');
  const result = await cdp.emulate(550, { device: 'iphone-15', timezone: 'Asia/Bangkok', colorScheme: 'dark' });
  assert.equal(result.ok, true);
  assert.equal(result.device, 'iphone-15');
  assert.equal(result.colorScheme, 'dark');
  assert.equal(result.partial, true);
  assert.match(result.failed.timezone, /cannot be emulated/);
  await cdp.resetEmulation(550);
  assert.ok(sent('Emulation.clearDeviceMetricsOverride').length);
  assert.ok(sent('Emulation.setEmulatedMedia').at(-1).params.features);
});

test('network events are logged, filtered, capped by limit, and dialog/file chooser events are forwarded', async () => {
  resetCalls();
  debuggerEvent.fire(target(560), 'Network.responseReceived', { requestId: 'r1', type: 'Document', response: { url: 'https://example.test/a', status: 200, mimeType: 'text/html' } });
  debuggerEvent.fire(target(560), 'Network.responseReceived', { requestId: 'r2', type: 'Fetch', response: { url: 'https://other.test/b', status: 404, mimeType: 'application/json' } });
  assert.equal(cdp.getNetwork(560, { filter: 'example', limit: 1 }).entries[0].id, 'r1');
  cdp.setDialogPolicy(560, 'dismiss');
  debuggerEvent.fire(target(560), 'Page.javascriptDialogOpening', { message: 'Leave?', type: 'confirm' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(sent('Page.handleJavaScriptDialog').at(-1).params, { accept: false, promptText: undefined });
  assert.ok(messages.some((m) => m.type === 'dialog-handled' && m.dialogType === 'confirm' && m.accepted === false));
  debuggerEvent.fire(target(560), 'Page.fileChooserOpened', { backendNodeId: 77 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(messages.some((m) => m.type === 'file-chooser' && m.backendNodeId === 77));
});

test('response body, blocked URLs and DOM file input paths return useful status', async () => {
  resetCalls();
  assert.deepEqual(await cdp.getResponseBody(570, 'req-1'), { ok: true, body: 'response text', base64: false });
  failMethods.set('Network.getResponseBody', 'No resource with given identifier');
  assert.match((await cdp.getResponseBody(570, 'missing')).error, /No resource/);
  failMethods = new Map();
  assert.deepEqual(await cdp.setBlockedUrls(570, ['https://ads.test/*']), { ok: true, count: 1 });
  assert.deepEqual(await cdp.setFileInput(570, { selector: 'input[type=file]', files: ['/tmp/a.txt'] }), { ok: true });
  assert.deepEqual(sent('DOM.setFileInputFiles').at(-1).params, { files: ['/tmp/a.txt'], nodeId: 7 });
  assert.deepEqual(await cdp.setFileInputByBackendNode(570, { backendNodeId: 99, files: ['/tmp/b.txt'] }), { ok: true });
  handlers.set('DOM.querySelector', async () => ({ nodeId: 0 }));
  assert.match((await cdp.setFileInput(570, { selector: '#missing', files: [] })).error, /No element/);
});

test('raw CDP preserves valid replies, truncates oversized replies, and rejects missing methods', async () => {
  resetCalls();
  assert.deepEqual(await cdp.raw(580, { method: 'Browser.getVersion' }), { ok: true, result: {} });
  assert.deepEqual(await cdp.raw(580, { method: '' }), { ok: false, error: 'method required' });
  const oversized = { cookies: Array.from({ length: 400 }, (_, i) => ({ name: `cookie-${i}`, value: 'v'.repeat(100) })) };
  handlers.set('Storage.getCookies', async () => oversized);
  const result = await cdp.raw(580, { method: 'Storage.getCookies' });
  assert.equal(result.truncated, true);
  assert.equal(result.fullLength, JSON.stringify(oversized).length);
  assert.ok(result.result.cookies.length < oversized.cookies.length);
  assert.doesNotThrow(() => JSON.stringify(result));
  assert.equal(cdp.shrinkReply({ ok: true }), null);
});

test('navigation, reload, PDF export and focus target their tab', async () => {
  resetCalls();
  handlers.set('Page.navigate', async () => ({ errorText: 'net::ERR_NAME_NOT_RESOLVED', frameId: 'frame-9' }));
  assert.deepEqual(await cdp.navigateAndWait(590, 'https://unresolved.test'), { ok: true, errorText: 'net::ERR_NAME_NOT_RESOLVED', frameId: 'frame-9' });
  await cdp.reload(590, { ignoreCache: true });
  assert.deepEqual(sent('Page.reload').at(-1).params, { ignoreCache: true });
  assert.deepEqual(await cdp.printToPdf(590, { landscape: true }), { ok: true, base64: 'JVBERi0=' });
  assert.deepEqual(await cdp.bringToFront(590), { ok: true });
  assert.deepEqual(calls.find((c) => c.api === 'tabs.update').args, [590, { active: true }]);
  assert.deepEqual(calls.find((c) => c.api === 'windows.update').args, [4, { focused: true }]);
});
