// chrome.debugger bridge — the closest thing to "root" an extension can get.
// Runs in the service worker so the debugger session survives the side panel
// closing. Everything here is opt-in via settings.advancedCdp.

const attached = new Map(); // tabId -> { at, version }
const dialogPolicy = new Map(); // tabId -> 'accept' | 'dismiss'
// tabId -> { data, resolve } while an intercepted HTML5 drag is in flight
const dragWaiters = new Map();

export function isAttached(tabId) {
  return attached.has(tabId);
}

export function attachedTabs() {
  return [...attached.keys()];
}

const target = (tabId) => ({ tabId });

function cdp(tabId, method, params = {}) {
  return chrome.debugger.sendCommand(target(tabId), method, params);
}

export async function attach(tabId) {
  if (attached.has(tabId)) return { ok: true, already: true };
  await chrome.debugger.attach(target(tabId), '1.3');
  attached.set(tabId, { at: Date.now(), version: '1.3' });
  // make the page feel like a real, focused desktop browser
  const best = [
    ['Page.enable', {}],
    ['Runtime.enable', {}],
    ['DOM.enable', {}],
    ['Network.enable', { maxTotalBufferSize: 20_000_000, maxResourceBufferSize: 5_000_000 }],
    ['Page.setInterceptFileChooserDialog', { enabled: true }],
    ['Emulation.setFocusEmulationEnabled', { enabled: true }],
    ['Emulation.setScrollbarsHidden', { hidden: false }],
  ];
  for (const [m, p] of best) {
    try {
      await cdp(tabId, m, p);
    } catch {}
  }
  return { ok: true };
}

export async function detach(tabId) {
  if (!attached.has(tabId)) return { ok: true };
  try {
    await chrome.debugger.detach(target(tabId));
  } catch {}
  attached.delete(tabId);
  return { ok: true };
}

export async function detachAll() {
  for (const tabId of [...attached.keys()]) await detach(tabId);
}

// Tabs closed / navigated away invalidate the session; keep our map honest.
chrome.tabs.onRemoved.addListener((tabId) => attached.delete(tabId));
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.status === 'loading' && info.url && /^(chrome|edge|about|devtools):/i.test(info.url)) {
    attached.delete(tabId);
  }
});

chrome.debugger.onDetach.addListener((source, reason) => {
  if (source.tabId != null) attached.delete(source.tabId);
  if (reason && reason !== 'target_closed') {
    chrome.runtime.sendMessage({ type: 'cdp-detached', tabId: source.tabId, reason }).catch(() => {});
  }
});

/* ---------------- input ---------------- */

const BUTTON = { left: 'left', right: 'right', middle: 'middle' };

function modifiers({ alt, ctrl, meta, shift }) {
  return (
    (alt ? 1 : 0) | (ctrl ? 2 : 0) | (meta ? 4 : 0) | (shift ? 8 : 0)
  );
}

export async function mouse(tabId, { type, x, y, button = 'left', clickCount = 1, mods = {}, deltaX = 0, deltaY = 0, buttons }) {
  const base = { x: Math.round(x), y: Math.round(y), modifiers: modifiers(mods) };
  const params = {
    mousePressed: { ...base, button: BUTTON[button] || 'left', clickCount, buttons: button === 'left' ? 1 : button === 'right' ? 2 : 4 },
    mouseReleased: { ...base, button: BUTTON[button] || 'left', clickCount, buttons: 0 },
    // A drag only begins if the move events carry the held button; with
    // buttons:0 the browser sees a hover and never raises dragstart.
    mouseMoved: { ...base, button: buttons ? BUTTON[button] || 'left' : 'none', buttons: buttons ?? 0 },
    mouseWheel: { ...base, deltaX, deltaY },
  };
  const payload = { ...(params[type] || base) };
  if (buttons != null) payload.buttons = buttons;
  await cdp(tabId, 'Input.dispatchMouseEvent', { type, ...payload });
  return { ok: true };
}

export async function clickAt(tabId, { x, y, button = 'left', clickCount = 1, mods = {} }) {
  await mouse(tabId, { type: 'mouseMoved', x, y, mods });
  if (clickCount > 1) {
    // A double click is two press/release pairs with an incrementing clickCount;
    // one pair with clickCount=2 makes Chrome fire click + dblclick for a single press.
    for (let i = 1; i < clickCount; i++) {
      await mouse(tabId, { type: 'mousePressed', x, y, button, clickCount: i, mods });
      await mouse(tabId, { type: 'mouseReleased', x, y, button, clickCount: i, mods });
    }
  }
  await mouse(tabId, { type: 'mousePressed', x, y, button, clickCount, mods });
  await mouse(tabId, { type: 'mouseReleased', x, y, button, clickCount, mods });
  return { ok: true };
}

export async function moveTo(tabId, { x, y, mods }) {
  await mouse(tabId, { type: 'mouseMoved', x, y, mods });
  return { ok: true };
}

export async function dragPath(tabId, { from, to, steps = 12 }) {
  await mouse(tabId, { type: 'mouseMoved', x: from.x, y: from.y });
  await mouse(tabId, { type: 'mousePressed', x: from.x, y: from.y, clickCount: 1 });
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    await mouse(tabId, {
      type: 'mouseMoved',
      x: from.x + (to.x - from.x) * t,
      y: from.y + (to.y - from.y) * t,
    });
    await new Promise((r) => setTimeout(r, 16));
  }
  await mouse(tabId, { type: 'mouseReleased', x: to.x, y: to.y, clickCount: 1 });
  return { ok: true };
}

export async function wheel(tabId, { x, y, deltaX = 0, deltaY }) {
  await mouse(tabId, { type: 'mouseWheel', x, y, deltaX, deltaY });
  return { ok: true };
}

const KEYS = {
  Enter: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' },
  Tab: { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 },
  Escape: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 },
  Delete: { key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 },
  Home: { key: 'Home', code: 'Home', windowsVirtualKeyCode: 36 },
  End: { key: 'End', code: 'End', windowsVirtualKeyCode: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', windowsVirtualKeyCode: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', windowsVirtualKeyCode: 34 },
  Space: { key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' },
};

export async function key(tabId, { keyName, mods = {} }) {
  const info = KEYS[keyName] || { key: keyName, code: `Key${keyName.toUpperCase()}`, windowsVirtualKeyCode: keyName.toUpperCase().charCodeAt(0), text: keyName.length === 1 ? keyName : undefined };
  const modsBits = modifiers(mods);
  const base = { modifiers: modsBits, key: info.key, code: info.code, windowsVirtualKeyCode: info.windowsVirtualKeyCode };
  if (modsBits === 0 && info.text && info.text.length === 1) base.text = info.text;
  else if (info.text === '\r') base.text = '\r';
  await cdp(tabId, 'Input.dispatchKeyEvent', { type: 'keyDown', ...base });
  await cdp(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', ...base });
  return { ok: true };
}

/** Real text input: goes through the browser's native insertText path, which
 *  fires keydown/keypress/input like a human and works with every framework.
 *
 *  Clearing is select-all + Backspace, what a person does and what every
 *  controlled input understands. Rich-text editors (Lexical — e.g. a chat box —
 *  ProseMirror, Slate) act on that through their own model and
 *  repaint a frame later, so the caller must not read the field immediately;
 *  the second Backspace clears the empty paragraph such an editor leaves. */
export async function typeText(tabId, { text, submit = false, clear = true, keyName = 'Enter' }) {
  if (clear) await clearField(tabId);
  await cdp(tabId, 'Input.insertText', { text });
  if (submit) await key(tabId, { keyName });
  return { ok: true };
}

/** Empty whatever is focused, with keystrokes.
 *
 *  Kept separate from typeText because it is also the repair path: an editor
 *  that owns its selection (Lexical keeps the range in its own model) can end
 *  up with Ctrl+A selecting nothing, so Backspace deletes nothing and the
 *  field looks impossible to clear. A mouse click into the field first rebuilds
 *  a real DOM selection inside it; the double Backspace then removes both the
 *  text and the empty paragraph a rich editor leaves behind. */
export async function clearField(tabId, { click = null } = {}) {
  if (click) await clickAt(tabId, { x: click.x, y: click.y, button: 'left', clickCount: 1 });
  await key(tabId, { keyName: 'a', mods: { ctrl: true } });
  await key(tabId, { keyName: 'Backspace' });
  await key(tabId, { keyName: 'Backspace' });
  return { ok: true };
}

/** HTML5 drag and drop through CDP.
 *
 *  Input.dispatchDragEvent alone is not enough: the browser only accepts
 *  dragOver/drop for a drag it knows about, and a drag begins when a real
 *  mouse gesture on a draggable element is intercepted. Sending dragEnter as
 *  the first event produced dragenter/dragover but never dragstart, drop or
 *  dragend — drop zones and kanban boards ignored the whole thing.
 *
 *  The sequence that works is the browser's own:
 *    setInterceptDrags(true) → press on the source → move past the drag
 *    threshold → the browser raises `Input.dragIntercepted` with the drag data
 *    → dragEnter/dragOver on the target → drop → release.
 *
 *  `handleEvent` is supplied by background.js so the intercepted drag data
 *  (whatever the page put in dataTransfer) is used for the drop, instead of a
 *  guessed text/plain payload. */
export async function dragPathHtml5(tabId, { from, to, steps = 10, data = null }) {
  const send = (type, x, y, payload) =>
    cdp(tabId, 'Input.dispatchDragEvent', { type, x: Math.round(x), y: Math.round(y), data: payload });
  const fallback = {
    items: [{ mimeType: 'text/plain', data: String(data ?? 'page-agent-drag') }],
    dragOperationsMask: 1, // copy
  };

  const pending = { data: null, resolve: null };
  pending.resolve = (d) => {
    pending.data = d;
  };
  dragWaiters.set(tabId, pending);
  await cdp(tabId, 'Input.setInterceptDrags', { enabled: true }).catch(() => {});
  try {
    // Bring the source under the pointer. If a previous call left the mouse
    // pressed (or a drag half-finished), Chrome can still think a button is
    // down, and the press below is then treated as a second click on the same
    // element rather than the start of a drag — which is why a drag that works
    // on its own failed when run right after another one.
    await mouse(tabId, { type: 'mouseReleased', x: from.x, y: from.y, button: 'left', clickCount: 1 }).catch(() => {});
    await new Promise((r) => setTimeout(r, 30));
    await mouse(tabId, { type: 'mouseMoved', x: from.x, y: from.y });
    await new Promise((r) => setTimeout(r, 30));
    await mouse(tabId, { type: 'mousePressed', x: from.x, y: from.y, clickCount: 1 });
    const startX = from.x + Math.min(8, Math.max(4, Math.abs((to.x - from.x) / 10) || 4));
    const startY = from.y + Math.min(8, Math.max(4, Math.abs((to.y - from.y) / 10) || 4));
    for (let i = 1; i <= 4; i++) {
      await mouse(tabId, {
        type: 'mouseMoved',
        x: from.x + ((startX - from.x) * i) / 4,
        y: from.y + ((startY - from.y) * i) / 4,
        buttons: 1,
      });
      await new Promise((r) => setTimeout(r, 24));
    }
    // The browser raises Input.dragIntercepted only if the page actually began
    // a drag. Its payload is what the page put in dataTransfer (files, ids,
    // custom MIME types), so the drop receives the real thing.
    for (let i = 0; i < 40 && !pending.data; i++) await new Promise((r) => setTimeout(r, 10));
    const payload = pending.data || fallback;
    await send('dragEnter', to.x, to.y, payload);
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      await send('dragOver', from.x + (to.x - from.x) * t, from.y + (to.y - from.y) * t, payload);
      await new Promise((r) => setTimeout(r, 16));
    }
    await send('drop', to.x, to.y, payload);
    await mouse(tabId, { type: 'mouseReleased', x: to.x, y: to.y, clickCount: 1 });
    return { ok: true, intercepted: !!pending.data };
  } finally {
    dragWaiters.delete(tabId);
    await cdp(tabId, 'Input.setInterceptDrags', { enabled: false }).catch(() => {});
  }
}

/* ---------------- page / network / storage ---------------- */

export async function evalInPage(tabId, { expression, awaitPromise = true, worldName }) {
  const params = {
    expression,
    awaitPromise,
    returnByValue: true,
    userGesture: true,
    includeCommandLineAPI: true,
  };
  let result;
  try {
    result = await cdp(tabId, 'Runtime.evaluate', params);
  } catch (e) {
    // fall back to an isolated world if the main world is blocked
    const { executionContextId } = await cdp(tabId, 'Page.createIsolatedWorld', {
      frameId: (await cdp(tabId, 'Page.getFrameTree')).frameTree.frame.id,
      worldName: worldName || 'page-agent',
    });
    result = await cdp(tabId, 'Runtime.evaluate', { ...params, contextId: executionContextId });
  }
  if (result.exceptionDetails) {
    return { ok: false, error: result.exceptionDetails.text + ': ' + (result.exceptionDetails.exception?.description || '') };
  }
  return { ok: true, value: result.result?.value, type: result.result?.type };
}

export async function screenshot(tabId, { fullPage = false, format = 'png', quality = 80 } = {}) {
  if (fullPage) {
    const metrics = await cdp(tabId, 'Page.getLayoutMetrics');
    const { width, height } = metrics.cssContentSize || metrics.contentSize;
    try {
      await cdp(tabId, 'Emulation.setDeviceMetricsOverride', {
        width: Math.ceil(width),
        height: Math.ceil(Math.min(height, 16000)),
        deviceScaleFactor: 1,
        mobile: false,
      });
      const shot = await cdp(tabId, 'Page.captureScreenshot', {
        format,
        quality: format === 'jpeg' ? quality : undefined,
        captureBeyondViewport: true,
        fromSurface: true,
      });
      return { ok: true, dataUrl: `data:image/${format};base64,${shot.data}`, width, height };
    } finally {
      await cdp(tabId, 'Emulation.clearDeviceMetricsOverride').catch(() => {});
    }
  }
  const shot = await cdp(tabId, 'Page.captureScreenshot', { format, quality: format === 'jpeg' ? quality : undefined });
  return { ok: true, dataUrl: `data:image/${format};base64,${shot.data}` };
}

export async function getCookies(tabId, { urls, name } = {}) {
  const list = urls ? urls : undefined;
  const { cookies } = await cdp(tabId, 'Network.getCookies', list ? { urls: list } : {});
  return {
    ok: true,
    cookies: cookies
      .filter((c) => !name || c.name === name)
      .map((c) => ({
        name: c.name,
        value: c.value.length > 200 ? c.value.slice(0, 200) + '…' : c.value,
        domain: c.domain,
        path: c.path,
        secure: c.secure,
        httpOnly: c.httpOnly,
        sameSite: c.sameSite,
        expires: c.expires > 0 ? new Date(c.expires * 1000).toISOString() : 'session',
      })),
  };
}

export async function setCookie(tabId, { name, value, domain, path = '/', secure = true, httpOnly = false, sameSite = 'Lax', url }) {
  const params = { name, value, path, secure, httpOnly, sameSite };
  if (domain) params.domain = domain;
  if (url) params.url = url;
  await cdp(tabId, 'Network.setCookie', params);
  return { ok: true };
}

export async function clearCookies(tabId) {
  await cdp(tabId, 'Network.clearBrowserCookies');
  return { ok: true };
}

export async function storageSnapshot(tabId) {
  const r = await evalInPage(tabId, {
    expression: `(() => {
      const dump = (s) => { const o = {}; for (let i = 0; i < s.length; i++) { const k = s.key(i); o[k] = String(s.getItem(k)).slice(0, 500); } return o; };
      return { local: dump(localStorage), session: dump(sessionStorage), cookies: document.cookie.split('; ').filter(Boolean).slice(0, 50) };
    })()`,
  });
  return r;
}

/* ---------------- emulation ---------------- */

export async function emulate(tabId, { device, width, height, scale = 1, mobile = false, ua, timezone, locale, colorScheme, media }) {
  const out = {};
  // Each override can be refused independently (timezone/locale are gated to
  // trusted clients in a normal extension), so failures are collected instead
  // of aborting the whole call — a dark-mode + viewport emulation should still
  // work when the timezone part cannot.
  const failed = {};
  const applied = new Set();
  const attempt = async (label, fn) => {
    try {
      await fn();
      applied.add(label);
      return true;
    } catch (e) {
      const msg = String(e?.message || e);
      // Chrome says "only available to trusted clients" for timezone/locale;
      // repeating the raw sentence gives the model nothing to act on.
      failed[label] = /trusted client/i.test(msg)
        ? 'Chrome refuses this override for extensions ("only available to trusted clients"), even with the debugger attached. It cannot be emulated from here; do not retry.'
        : msg;
      return false;
    }
  };
  if (device || width || height) {
    const preset = DEVICES[device] || {};
    const w = width || preset.width || 375;
    const h = height || preset.height || 812;
    const okDevice = await attempt('device', () =>
      cdp(tabId, 'Emulation.setDeviceMetricsOverride', {
        width: w,
        height: h,
        deviceScaleFactor: scale || preset.scale || 1,
        mobile: mobile ?? preset.mobile ?? true,
      })
    );
    if (okDevice) out.device = device || `${w}x${h}`;
    if (preset.ua || ua) {
      if (await attempt('ua', () => cdp(tabId, 'Emulation.setUserAgentOverride', { userAgent: ua || preset.ua }))) out.ua = ua || preset.ua;
    }
  }
  if (ua) {
    if (await attempt('ua', () => cdp(tabId, 'Emulation.setUserAgentOverride', { userAgent: ua }))) out.ua = ua;
  }
  if (timezone) {
    if (await attempt('timezone', () => cdp(tabId, 'Emulation.setTimezoneOverride', { timezoneId: timezone }))) out.timezone = timezone;
  }
  if (locale) {
    if (await attempt('locale', () => cdp(tabId, 'Emulation.setLocaleOverride', { locale }))) out.locale = locale;
  }
  if (colorScheme) {
    if (await attempt('colorScheme', () => cdp(tabId, 'Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: colorScheme }] }))) out.colorScheme = colorScheme;
  }
  if (media) {
    if (await attempt('media', () => cdp(tabId, 'Emulation.setEmulatedMedia', { media }))) out.media = media;
  }
  const notes = Object.entries(failed).map(([k, v]) => `${k}: ${v}`);
  if (!applied.size) {
    return { ok: false, error: `Emulation applied nothing. ${notes.join(' ')}`.trim(), failed };
  }
  return {
    ok: true,
    ...out,
    ...(notes.length ? { partial: true, note: `Applied ${[...applied].join(', ')}. Not applied — ${notes.join(' ')}`, failed } : {}),
  };
}

export const DEVICES = {
  'iphone-15': { width: 393, height: 852, scale: 3, mobile: true, ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1' },
  'pixel-8': { width: 412, height: 915, scale: 2.6, mobile: true, ua: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Mobile Safari/537.36' },
  'ipad': { width: 820, height: 1180, scale: 2, mobile: true, ua: 'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1' },
  'laptop': { width: 1440, height: 900, scale: 1, mobile: false },
  'desktop': { width: 1920, height: 1080, scale: 1, mobile: false },
};

export async function resetEmulation(tabId) {
  for (const m of [
    'Emulation.clearDeviceMetricsOverride',
    'Emulation.setUserAgentOverride',
    'Emulation.setTimezoneOverride',
    'Emulation.setLocaleOverride',
  ]) {
    try {
      await cdp(tabId, m, m === 'Emulation.setUserAgentOverride' ? { userAgent: '' } : {});
    } catch {}
  }
  await cdp(tabId, 'Emulation.setEmulatedMedia', { features: [] }).catch(() => {});
  return { ok: true };
}

/* ---------------- network interception ---------------- */

const networkLog = new Map(); // tabId -> [{...}]

chrome.debugger.onEvent.addListener((source, method, params) => {
  const tabId = source.tabId;
  if (tabId == null) return;

  if (method === 'Network.responseReceived') {
    const log = networkLog.get(tabId) || [];
    const r = params.response;
    log.push({
      id: params.requestId,
      url: r.url.slice(0, 300),
      status: r.status,
      mime: r.mimeType,
      type: params.type,
      at: Date.now(),
    });
    if (log.length > 300) log.shift();
    networkLog.set(tabId, log);
  }

  if (method === 'Input.dragIntercepted') {
    // The page began a real drag; this is the data its dragstart produced.
    // Forward it to the drop sequence so drop zones receive the real payload.
    const waiter = dragWaiters.get(tabId);
    if (waiter) waiter.resolve(params.data);
  }

  if (method === 'Page.fileChooserOpened') {
    chrome.runtime.sendMessage({ type: 'file-chooser', tabId, backendNodeId: params.backendNodeId }).catch(() => {});
  }

  if (method === 'Page.javascriptDialogOpening') {
    const policy = dialogPolicy.get(tabId) || 'accept';
    const accept = policy === 'accept';
    chrome.debugger
      .sendCommand({ tabId }, 'Page.handleJavaScriptDialog', { accept, promptText: accept ? params.defaultPrompt || '' : undefined })
      .catch(() => {});
    chrome.runtime.sendMessage({ type: 'dialog-handled', tabId, message: params.message, dialogType: params.type, accepted: accept }).catch(() => {});
  }
});

export function setDialogPolicy(tabId, policy) {
  dialogPolicy.set(tabId, policy);
  return { ok: true };
}

export function getNetwork(tabId, { filter, limit = 80 } = {}) {
  const log = networkLog.get(tabId) || [];
  const rows = filter ? log.filter((r) => r.url.includes(filter)) : log;
  return { ok: true, entries: rows.slice(-limit).reverse() };
}

export async function getResponseBody(tabId, requestId) {
  try {
    const r = await cdp(tabId, 'Network.getResponseBody', { requestId });
    return { ok: true, body: (r.body || '').slice(0, 20000), base64: r.base64Encoded };
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  }
}

export async function setBlockedUrls(tabId, urls) {
  await cdp(tabId, 'Network.setBlockedURLs', { urls });
  return { ok: true, count: urls.length };
}

/* ---------------- file upload ---------------- */

export async function setFileInput(tabId, { selector, files }) {
  const doc = await cdp(tabId, 'DOM.getDocument', { depth: -1, pierce: true });
  const { nodeId } = await cdp(tabId, 'DOM.querySelector', { nodeId: doc.root.nodeId, selector });
  if (!nodeId) return { ok: false, error: `No element for ${selector}` };
  await cdp(tabId, 'DOM.setFileInputFiles', { files, nodeId });
  return { ok: true };
}

export async function setFileInputByBackendNode(tabId, { backendNodeId, files }) {
  await cdp(tabId, 'DOM.setFileInputFiles', { files, backendNodeId });
  return { ok: true };
}

/* ---------------- raw passthrough ---------------- */

// One tool result has to fit in the model's context, and some CDP answers are
// megabytes (Storage.getCookies, DOM.getDocument on a heavy page). The old fix
// — slice the JSON text at 20 000 chars and append `""` to "close" it — only
// works when the cut lands inside a string; on a cookie jar it landed mid-object
// and raw_cdp died with `Expected ',' or '}' ... at position 20001`. Shrink the
// value instead: the result stays valid JSON and says what was removed.
const RAW_MAX = 20000;

function shrink(value, state) {
  if (typeof value === 'string') {
    if (value.length <= state.left) {
      state.left -= value.length;
      return value;
    }
    const keep = Math.max(0, state.left - 60);
    state.left = 0;
    state.cut = true;
    return `${value.slice(0, keep)}… (${value.length - keep} chars cut)`;
  }
  if (value === null || typeof value !== 'object') {
    state.left -= String(JSON.stringify(value) ?? '').length;
    return value;
  }
  if (Array.isArray(value)) {
    const out = [];
    for (let i = 0; i < value.length; i++) {
      if (state.left <= 20) {
        state.cut = true;
        out.push(`… ${value.length - i} more item(s) cut`);
        break;
      }
      state.left -= 2;
      out.push(shrink(value[i], state));
    }
    return out;
  }
  const out = {};
  const keys = Object.keys(value);
  for (let i = 0; i < keys.length; i++) {
    if (state.left <= 20) {
      state.cut = true;
      out['…'] = `${keys.length - i} more key(s) cut`;
      break;
    }
    const k = keys[i];
    state.left -= k.length + 4;
    out[k] = shrink(value[k], state);
  }
  return out;
}

/** Fit a CDP reply into one tool result. Returns null when it already fits, so
 *  the caller can hand back the untouched object. Exported because it is pure:
 *  the regression suite exercises it without a live debugger. */
export function shrinkReply(result) {
  const json = JSON.stringify(result ?? null);
  if (!json || json.length <= RAW_MAX) return null;
  const state = { left: RAW_MAX, cut: false };
  const small = shrink(result, state);
  return {
    result: small,
    truncated: true,
    fullLength: json.length,
    note: `This CDP reply was ${json.length} characters, too large for one tool result, so long strings and long lists were cut (cut parts are marked inline). Ask for less at a time — a smaller range, a selector, a shallower depth — rather than treating this as the whole answer.`,
  };
}

export async function raw(tabId, { method, params = {} }) {
  if (!method || typeof method !== 'string') return { ok: false, error: 'method required' };
  const result = await cdp(tabId, method, params);
  return { ok: true, ...(shrinkReply(result) || { result }) };
}

/* ---------------- misc ---------------- */

export async function navigateAndWait(tabId, url) {
  // Page.navigate answers as soon as the navigation is dispatched, and its
  // errorText is the only place a refused URL (ERR_NAME_NOT_RESOLVED,
  // ERR_UNSAFE_PORT, ...) shows up: the tab then reads "complete" with the
  // requested URL while rendering Chrome's error page. Pass it through.
  const r = await cdp(tabId, 'Page.navigate', { url });
  return { ok: true, errorText: r?.errorText || null, frameId: r?.frameId };
}

export async function reload(tabId, { ignoreCache = false } = {}) {
  await cdp(tabId, 'Page.reload', { ignoreCache });
  return { ok: true };
}

export async function printToPdf(tabId, { landscape = false, printBackground = true } = {}) {
  const r = await cdp(tabId, 'Page.printToPDF', { landscape, printBackground, preferCSSPageSize: true });
  return { ok: true, base64: r.data };
}

export async function bringToFront(tabId) {
  await chrome.tabs.update(tabId, { active: true }).catch(() => {});
  await chrome.windows.update((await chrome.tabs.get(tabId)).windowId, { focused: true }).catch(() => {});
  return { ok: true };
}
