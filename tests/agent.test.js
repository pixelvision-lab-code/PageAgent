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

const onBeforeNavigate = event();
const onErrorOccurred = event();
const onCommitted = event();
const tabs = new Map();
const calls = [];
let nextTabId = 200;
let windowState = 'normal';
let windowSize = { width: 1200, height: 800 };

function tab(id) {
  if (!tabs.has(id)) tabs.set(id, { id, url: 'https://example.test/page', title: 'Test page', status: 'complete', windowId: 1, active: id === 100, pinned: false });
  return tabs.get(id);
}

function commit(tabId, url) {
  const current = tab(tabId);
  if (url) current.url = url;
  current.status = 'complete';
  onBeforeNavigate.fire({ tabId, frameId: 0, url: current.url });
  onCommitted.fire({ tabId, frameId: 0, url: current.url });
}

const backgroundReply = (method, args) => {
  switch (method) {
    case 'getNetwork': return { ok: true, entries: [] };
    case 'getResponseBody': return { ok: true, body: 'response body' };
    case 'setBlockedUrls': return { ok: true, count: args.urls.length };
    case 'setDialogPolicy': return { ok: true };
    case 'emulate': return { ok: true, emulated: true };
    case 'resetEmulation': return { ok: true };
    case 'raw': return { ok: true, result: { answer: 42 } };
    case 'printToPdf': return { ok: true, base64: 'JVBERi0xLjQ=' };
    case 'screenshot': return { ok: true, dataUrl: 'data:image/png;base64,dGVzdA==' };
    case 'getCookies': return { ok: true, cookies: [{ name: 'session_token', value: 'secret-value', domain: 'example.test', path: '/', secure: true, httpOnly: true }] };
    case 'storageSnapshot': return { ok: true, value: { local: { token: 'secret-value', theme: 'dark' }, session: {} } };
    case 'isAttached': return { attached: true };
    case 'attach': case 'detach': return { ok: true };
    default: return { ok: true, method, args };
  }
};

globalThis.chrome = {
  tabs: {
    get: async (id) => ({ ...tab(Number(id)) }),
    query: async (query = {}) => {
      const all = [...tabs.values()];
      if (query.active) return all.filter((t) => t.active && (query.windowId == null || t.windowId === query.windowId)).map((t) => ({ ...t }));
      return all.map((t) => ({ ...t }));
    },
    sendMessage: async (id, message, options) => {
      calls.push({ area: 'page', id, message, options });
      if (message.type === 'snapshot') return { ok: true, title: 'Test page', url: tab(id).url, viewport: { width: 1000, height: 700, scrollY: 0, pageHeight: 700 }, interactive: [] };
      if (message.type === 'content') return { ok: true, title: 'Test page', url: tab(id).url, text: 'Readable page text.' };
      if (message.type === 'act') {
        if (message.action === 'element') return { ok: true, editable: true, hasValue: true, value: 'typed', tag: 'INPUT', description: 'test input' };
        if (message.action === 'box') return { ok: true, rect: { x: 20, y: 30, width: 40, height: 20 }, hit: { covered: false }, draggable: false };
        if (message.action === 'storage') return { ok: true, local: { token: 'secret-value', theme: 'dark' }, session: {} };
        if (message.action === 'clipboard_read') return { ok: true, value: 'clipboard text' };
        if (message.action === 'clipboard_write') return { ok: true, note: 'copied' };
      }
      return { ok: true, note: 'mock page operation succeeded', value: 'typed' };
    },
    create: async ({ url, active = true }) => {
      const id = nextTabId++;
      tabs.set(id, { id, url, title: 'New tab', status: 'complete', windowId: 1, active, pinned: false });
      return { ...tabs.get(id) };
    },
    update: async (id, update) => {
      const current = tab(Number(id));
      Object.assign(current, update);
      if (update.url) commit(Number(id), update.url);
      if (update.active) for (const item of tabs.values()) if (item.windowId === current.windowId) item.active = item.id === Number(id);
      return { ...current };
    },
    remove: async (id) => { tabs.delete(Number(id)); },
    duplicate: async (id) => {
      const copy = { ...tab(Number(id)), id: nextTabId++, active: true };
      tabs.set(copy.id, copy);
      return { ...copy };
    },
    move: async (id, where) => { calls.push({ area: 'move', id, where }); },
    group: async ({ tabIds }) => { calls.push({ area: 'group', tabIds }); return 9; },
    goBack: async (id) => commit(Number(id), 'https://example.test/back'),
    goForward: async (id) => commit(Number(id), 'https://example.test/forward'),
    reload: async (id) => commit(Number(id)),
    captureVisibleTab: async () => 'data:image/png;base64,dGVzdA==',
  },
  windows: {
    getAll: async () => [{ id: 1, width: windowSize.width, height: windowSize.height, focused: true, incognito: false }],
    get: async (id) => ({ id, ...windowSize, state: windowState }),
    update: async (id, update) => {
      if (update.state) windowState = update.state;
      windowSize = { width: update.width || windowSize.width, height: update.height || windowSize.height };
      return { id, ...windowSize, state: windowState };
    },
    create: async ({ url, incognito }) => {
      const id = nextTabId++;
      tabs.set(id, { id, url, title: 'Window tab', status: 'complete', windowId: 2, active: true });
      return { id: 2, tabs: [{ id }], incognito };
    },
  },
  webNavigation: {
    getAllFrames: async ({ tabId }) => [{ frameId: 0, url: tab(tabId).url }],
    onBeforeNavigate, onErrorOccurred, onCommitted,
  },
  runtime: {
    sendMessage: async (message) => {
      calls.push({ area: 'background', message });
      if (message.channel === 'page-agent-bg') return backgroundReply(message.method, message.args || {});
      if (message.method === 'attach') return { ok: true };
      return { ok: true };
    },
  },
  cookies: {
    getAll: async () => [{ name: 'session_token', value: 'secret-value', domain: 'example.test', path: '/', secure: true, httpOnly: true }, { name: 'theme', value: 'dark', domain: 'example.test', path: '/' }],
    set: async (details) => { calls.push({ area: 'cookie-set', details }); return details; },
    remove: async (details) => { calls.push({ area: 'cookie-remove', details }); return details; },
  },
  browsingData: { remove: async (origin, data) => { calls.push({ area: 'browsing-data', origin, data }); } },
  history: {
    search: async () => [{ title: 'Example', url: 'https://example.test', visitCount: 2 }],
    deleteUrl: async (args) => { calls.push({ area: 'history-delete', args }); },
  },
  bookmarks: {
    getTree: async () => [{ children: [{ id: 'b1', title: 'Example', url: 'https://example.test' }] }],
    create: async (bookmark) => ({ id: 'b2', ...bookmark }),
  },
  downloads: {
    download: async (details) => { calls.push({ area: 'download', details }); return 77; },
    search: async () => [{ id: 77, filename: 'test.txt', state: 'complete', bytesReceived: 4 }],
  },
  notifications: { create: (details) => { calls.push({ area: 'notification', details }); } },
  tabGroups: { update: async (groupId, details) => { calls.push({ area: 'group-update', groupId, details }); } },
  scripting: { executeScript: async () => [{ result: 42 }] },
};

const { ALL_TOOL_NAMES, ROOT_ONLY, TOOLS, executeTool, toolsFor } = await import('../lib/agent.js');

const settings = { agentMode: true, advancedCdp: false, autoPickFrame: true, maxFrames: 12, maxPageChars: 10000 };
const pageArgs = {
  snapshot: {}, read_page: {}, extract: { selector: 'p' }, screenshot: {}, list_tabs: {}, list_windows: {},
  web_search: { query: 'test', engine: 'not-an-engine' }, get_network: {},
  click: { ref: 'e1' }, double_click: { ref: 'e1' }, right_click: { ref: 'e1' }, hover: { ref: 'e1' },
  type_text: { ref: 'e1', text: 'typed' }, press_key: { ref: 'e1', key: 'Enter' },
  select_option: { ref: 'e1', value: 'one' }, check: { ref: 'e1', checked: true },
  scroll: { direction: 'down', amount: 100 }, wait: { ms: 1 }, wait_for: { selector: 'p' },
  scroll_into_view: { selector: 'p' }, drag: { fromRef: 'e1', toRef: 'e2' }, upload_file: { ref: 'e1', base64: 'dGVzdA==', name: 'test.txt', mime: 'text/plain' },
  open_tab: { url: 'https://example.test/open', active: false }, switch_tab: { tabId: 100 }, close_tab: { tabId: 100 },
  duplicate_tab: { tabId: 100 }, pin_tab: { tabId: 100, pinned: true }, move_tab: { tabId: 100, index: 0 },
  group_tabs: { tabIds: [100], title: 'test', color: 'blue' }, navigate: { url: 'https://example.test/next' },
  go_back: {}, go_forward: {}, reload: {}, new_window: { url: 'https://example.test/window' }, resize_window: { width: 1280, height: 900 }, bring_to_front: {},
  get_cookies: { filter: 'theme' }, set_cookie: { name: 'theme', value: 'light' }, delete_cookie: { name: 'theme' }, clear_cookies: {},
  get_storage: {}, set_storage: { key: 'theme', value: 'light' }, clear_site_data: {}, search_history: { query: 'example' },
  delete_history_url: { url: 'https://example.test' }, list_bookmarks: { query: 'example' }, create_bookmark: { title: 'Example' },
  download: { url: 'https://example.test/file.txt' }, get_downloads: {}, print_pdf: {}, get_response_body: { requestId: 'r1' },
  block_urls: { urls: ['*://ads.example/*'] }, set_dialog_policy: { policy: 'dismiss' }, clipboard_read: {}, clipboard_write: { text: 'copied' },
  notify: { title: 'Test', body: 'Notification' }, request_user_action: { title: 'Manual check', instructions: 'Approve the prompt.' },
  emulate: { device: 'iPhone 12' }, reset_emulation: {},
  execute_js: { expression: '1 + 1' }, raw_cdp: { method: 'Runtime.evaluate', params: { expression: '1+1' } },
  attach_debugger: {}, detach_debugger: {}, finish: { summary: 'done' },
};

test('tool registry has unique schemas and exposes Agent/Root tiers correctly', () => {
  assert.equal(new Set(ALL_TOOL_NAMES).size, ALL_TOOL_NAMES.length);
  assert.equal(TOOLS.length, ALL_TOOL_NAMES.length);
  assert.deepEqual(toolsFor({ agentMode: false }), []);
  assert.equal(toolsFor({ agentMode: true, advancedCdp: false }).length, ALL_TOOL_NAMES.length - ROOT_ONLY.size);
  assert.equal(toolsFor({ agentMode: true, advancedCdp: true }).length, ALL_TOOL_NAMES.length);
  for (const tool of TOOLS) {
    assert.equal(tool.type, 'function');
    assert.equal(typeof tool.function.name, 'string');
    assert.equal(tool.function.parameters.type, 'object');
    for (const required of tool.function.parameters.required || []) assert.ok(tool.function.parameters.properties[required]);
  }
});

test('browser zoom shortcuts are blocked unless explicitly allowed', async () => {
  const tabId = 798;
  tab(tabId);
  const ctx = { tabId, settings, setTargetTab() {} };
  const blocked = await executeTool('press_key', { combo: 'Ctrl+-' }, ctx);
  assert.equal(blocked.ok, false);
  assert.match(blocked.error, /zoom shortcut blocked/);
  assert.equal((await executeTool('press_key', { combo: 'Ctrl+-', allowBrowserZoom: true }, ctx)).ok, true);
});

test('address-bar shortcuts are blocked so chat keeps keyboard focus', async () => {
  const tabId = 799;
  tab(tabId);
  const ctx = { tabId, settings, setTargetTab() {} };
  for (const combo of ['Ctrl+L', 'Alt+D']) {
    const result = await executeTool('press_key', { combo }, ctx);
    assert.equal(result.ok, false);
    assert.match(result.error, /address-bar shortcut blocked/i);
  }
});

test('request_user_action creates a notification and returns a paused handoff', async () => {
  const result = await executeTool('request_user_action', {
    title: 'Manual check',
    instructions: 'Approve the sign-in prompt, then return here.',
  }, { tabId: 799, settings, allowUserAction: true, setTargetTab() {} });
  assert.equal(result.awaitingUser, true);
  assert.match(result.instructions, /Approve the sign-in prompt/);
  const notification = calls.filter((call) => call.area === 'notification').at(-1)?.details;
  assert.equal(notification?.message, 'Approve the sign-in prompt, then return here.');
  assert.equal(notification?.buttons?.[0]?.title, 'Done');
});

test('page tools activate the explicitly targeted tab so it stays visible', async () => {
  const current = tab(797);
  const target = tab(796);
  target.active = false;
  const result = await executeTool('snapshot', { tabId: target.id }, {
    tabId: current.id,
    settings,
    setTargetTab() {},
  });
  assert.equal(result.ok, true);
  assert.equal(target.active, true);
  assert.equal(current.active, false);
});

test('every registered tool dispatches in Agent mode without an uncaught error', async (t) => {
  assert.equal(ALL_TOOL_NAMES.length, 72, 'update this matrix when the tool surface changes');
  for (const [index, name] of ALL_TOOL_NAMES.entries()) {
    await t.test(name, async () => {
      const tabId = 500 + index;
      tab(tabId);
      const result = await executeTool(name, pageArgs[name] || {}, { tabId, settings, allowUserAction: true, setTargetTab() {} });
      assert.ok(result && typeof result === 'object', `${name} returned a value`);
      if (name === 'web_search') assert.match(result.error, /Unknown search engine/);
      else if (name === 'request_user_action') assert.equal(result.awaitingUser, true);
    });
  }
});

test('Root paths exercise trusted input, CDP-only data, and downloads using a mock background bridge', async () => {
  const rootSettings = { ...settings, advancedCdp: true };
  const call = (name, args = {}, tabId = 701) => executeTool(name, args, { tabId, settings: rootSettings, setTargetTab() {} });
  tab(701);

  assert.equal((await call('get_network')).ok, true);
  assert.equal((await call('get_response_body', { requestId: 'r1' })).body, 'response body');
  assert.equal((await call('block_urls', { urls: ['*://ads/*'] })).count, 1);
  assert.equal((await call('set_dialog_policy', { policy: 'accept' })).ok, true);
  assert.equal((await call('emulate', { device: 'iPhone 12' })).emulated, true);
  assert.equal((await call('reset_emulation')).ok, true);
  assert.equal((await call('raw_cdp', { method: 'Runtime.evaluate' })).result.answer, 42);
  assert.equal((await call('print_pdf')).ok, true);
  assert.equal((await call('screenshot', { fullPage: true })).ok, true);
  assert.equal((await call('get_storage')).local.token, '«12 chars, hidden»');
  assert.equal((await call('get_cookies')).cookies[0].value, '«12 chars, hidden»');
  assert.equal((await call('click', { ref: 'e1' })).ok, true);
  assert.equal((await call('type_text', { ref: 'e1', text: 'typed' })).ok, true);
  assert.equal((await call('press_key', { ref: 'e1', key: 'Enter' })).ok, true);
  assert.equal((await call('drag', { fromRef: 'e1', toRef: 'e2' })).ok, true);
});

test('restricted schemes and invalid tab identifiers fail clearly before page access', async () => {
  const restrictedId = 799;
  tabs.set(restrictedId, { ...tab(restrictedId), url: 'chrome://extensions/' });
  const blocked = await executeTool('snapshot', {}, { tabId: restrictedId, settings, setTargetTab() {} });
  assert.equal(blocked.unreachable, true);
  assert.match(blocked.error, /Chrome does not allow extensions/);
  const bad = await executeTool('read_page', { tabId: 'not-a-number' }, { tabId: 100, settings, setTargetTab() {} });
  assert.match(bad.error, /tabId must be a number/);
});

