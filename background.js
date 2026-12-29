// Service worker: side panel plumbing, context menus, shortcuts, and the
// privileged bridge that the agent calls into (chrome.debugger + chrome APIs).

import { getSettings } from './lib/settings.js';
import * as cdp from './lib/cdp.js';
import { runTask, SUBAGENT_ROLE } from './lib/run.js';
import { executeTool, setWorkerHooks } from './lib/agent.js';

chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

async function openSidePanel(tab) {
  try {
    if (tab?.id != null && chrome.sidePanel.open) await chrome.sidePanel.open({ tabId: tab.id });
  } catch (e) {
    console.warn('sidePanel.open failed', e);
  }
}

async function queuePrompt(payload) {
  await chrome.storage.session.set({ pendingPrompt: payload });
}

chrome.notifications.onClicked.addListener(async () => {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []);
  await openSidePanel(tab);
});

chrome.notifications.onButtonClicked.addListener((notificationId, buttonIndex) => {
  chrome.runtime.sendMessage({
    type: 'human-action-response',
    notificationId,
    action: buttonIndex === 0 ? 'continue' : 'stop',
  }).catch(() => {});
});

/* ---------------- context menus ---------------- */

const MENUS = [
  { id: 'ask-page', title: 'Ask about this page', contexts: ['page'] },
  { id: 'summarize-page', title: 'Summarize this page', contexts: ['page'] },
  { id: 'ask-selection', title: 'Ask about selection', contexts: ['selection'] },
  { id: 'explain-selection', title: 'Explain selection', contexts: ['selection'] },
  { id: 'translate-selection', title: 'Translate selection', contexts: ['selection'] },
  { id: 'summarize-selection', title: 'Summarize selection', contexts: ['selection'] },
  { id: 'agent-selection', title: 'Agent: act on this selection', contexts: ['selection'] },
  { id: 'screenshot-page', title: 'Agent: screenshot this page', contexts: ['page'] },
  // Headless runs start from here because a page can ask for one without the
  // panel being open; the task text comes from the selection or is asked for
  // on the options page.
  { id: 'headless-selection', title: 'Agent: run headlessly on this selection', contexts: ['selection'] },
];

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    for (const m of MENUS) {
      chrome.contextMenus.create({ id: m.id, title: chrome.i18n.getMessage(m.id) || m.title, contexts: m.contexts });
    }
  });
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  let mode = 'page';
  let prompt = null;
  switch (info.menuItemId) {
    case 'ask-page':
      mode = 'page';
      break;
    case 'summarize-page':
      mode = 'page';
      prompt = 'Summarize this page concisely, then list the key points.';
      break;
    case 'ask-selection':
      mode = 'selection';
      break;
    case 'explain-selection':
      mode = 'selection';
      prompt = 'Explain the selected text: what it means and why it matters.';
      break;
    case 'translate-selection':
      mode = 'translate-selection';
      break;
    case 'summarize-selection':
      mode = 'selection';
      prompt = 'Summarize the selected text in a few sentences.';
      break;
    case 'agent-selection':
      mode = 'agent-selection';
      prompt = info.selectionText || '';
      break;
    case 'screenshot-page':
      mode = 'screenshot';
      break;
    case 'headless-selection': {
      const task = String(info.selectionText || '').trim();
      if (!task) return;
      startHeadless({ prompt: task, tabId: tab?.id }, () => {});
      chrome.notifications?.create?.({
        type: 'basic',
        iconUrl: 'icons/128.png',
        title: chrome.i18n.getMessage('extName') || 'Page Agent',
        message: 'Headless run started. The result appears in History.',
      });
      return;
    }
    default:
      return;
  }
  await queuePrompt({ mode, prompt, selection: info.selectionText || '', tabId: tab?.id, at: Date.now() });
  await openSidePanel(tab);
});

chrome.commands.onCommand.addListener(async (command) => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (command === 'open-side-panel') return openSidePanel(tab);
  if (command === 'toggle-agent' && tab) {
    const s = await getSettings();
    await queuePrompt({ mode: 'agent-toggle', agentMode: !s.agentMode, tabId: tab.id, at: Date.now() });
    return openSidePanel(tab);
  }
  if (command === 'headless-run' && tab) {
    // The task text lives on the options page: a shortcut cannot prompt, and
    // guessing a task from the page is exactly the kind of silent instruction
    // this extension refuses to invent.
    await chrome.tabs.create({ url: chrome.runtime.getURL('options.html#headless') });
    return;
  }
  if (command === 'toggle-advanced' && tab) {
    // Raw read, not getSettings(): writing the normalised copy back would bake
    // the Root-forced flags into storage and they would outlive Root mode.
    const stored = (await chrome.storage.local.get('settings')).settings || {};
    const next = !(stored.advancedCdp);
    if (next) {
      try {
        await cdp.attach(tab.id);
      } catch {}
    } else {
      await cdp.detach(tab.id);
    }
    // Root implies agent mode, so write the whole result in one go rather than
    // letting the panel re-save it and race the attach above.
    await chrome.storage.local.set({
      settings: next ? { ...stored, advancedCdp: true, agentMode: true } : { ...stored, advancedCdp: false },
    });
    await queuePrompt({ mode: 'advanced-toggle', advancedCdp: next, tabId: tab.id, at: Date.now() });
    return openSidePanel(tab);
  }
});

/* ---------------- headless runs ---------------- */

// One run at a time. Two concurrent runs would fight over the same tab and the
// same debugger session, and a headless run is meant to be a batch job, not a
// background swarm.
let headlessJob = null;
let headlessLast = null;
const headlessLog = [];

function headlessStatus() {
  return {
    running: !!headlessJob,
    startedAt: headlessJob?.startedAt || 0,
    conversationId: headlessJob?.conversationId || null,
    prompt: headlessJob?.prompt || '',
    steps: headlessJob?.steps || 0,
    log: headlessLog.slice(-50),
    // Kept after the run so a caller that polls late still gets the answer
    // instead of "not running".
    last: headlessLast && { ...headlessLast, transcript: undefined },
  };
}

/** Starts a run and answers immediately with its status: the work outlives the
 *  reply, and a caller polls headless-status for the result. The conversation
 *  is the durable record, so a lost caller does not lose the work. */
function startHeadless({ prompt, tabId, allowDanger = false, maxSteps = 0 } = {}, sendResponse) {
  if (headlessJob) {
    sendResponse({ ok: false, error: 'A headless run is already in progress. Cancel it first, or wait for it to finish.', ...headlessStatus() });
    return;
  }
  const controller = new AbortController();
  const job = { controller, startedAt: Date.now(), prompt: String(prompt || ''), steps: 0, conversationId: null, promise: null };
  headlessJob = job;
  headlessLog.length = 0;
  job.promise = (async () => {
    const settings = await getSettings();
    let target = tabId;
    if (target == null) {
      const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      target = tab?.id ?? null;
    }
    const res = await runTask({
      prompt,
      tabId: target,
      settings,
      allowDanger,
      maxSteps,
      signal: controller.signal,
      onEvent: (evt) => {
        job.steps = evt.step ?? job.steps;
        job.conversationId = evt.conversationId ?? job.conversationId;
        headlessLog.push({ at: Date.now(), ...evt });
        // The panel listens, when one happens to be open. Nobody has to be.
        chrome.runtime.sendMessage({ type: 'headless-event', event: evt }).catch(() => {});
      },
    });
    job.result = res;
    job.conversationId = res.conversationId || job.conversationId;
    chrome.runtime.sendMessage({ type: 'headless-done', result: { ...res, transcript: undefined } }).catch(() => {});
    return res;
  })().catch((e) => {
    job.result = { ok: false, error: String(e?.message || e) };
    return job.result;
  }).finally(() => {
    job.endedAt = Date.now();
    headlessLast = job.result || null;
    headlessJob = null;
  });
  sendResponse({ ok: true, started: true, prompt: job.prompt });
}

/** A sub-agent: a headless run with no delegation of its own, started by the
 *  parent's delegate_task call. It answers its caller directly instead of
 *  writing to the headless status slot, so a delegated task cannot displace the
 *  user's own run or be mistaken for it. */
async function startSubagent(a = {}) {
  try {
    if (headlessJob) {
      return { ok: false, error: 'A headless run is using the browser; a sub-agent cannot start until it finishes.' };
    }
    const settings = await getSettings();
    const res = await runTask({
      prompt: a.prompt,
      tabId: a.tabId ?? null,
      settings,
      maxSteps: a.maxSteps || 8,
      role: SUBAGENT_ROLE,
      allowDelegate: false,
      allowDanger: false,
      onEvent: (evt) => chrome.runtime.sendMessage({ type: 'subagent-event', event: evt }).catch(() => {}),
    });
    return { ...res, transcript: undefined };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
}

/* ---------------- privileged bridge ---------------- */

const BRIDGE = {
  attach: (a) => cdp.attach(a.tabId),
  detach: (a) => cdp.detach(a.tabId),
  mouse: (a) => cdp.mouse(a.tabId, a),
  clickAt: (a) => cdp.clickAt(a.tabId, a),
  moveTo: (a) => cdp.moveTo(a.tabId, a),
  dragPath: (a) => cdp.dragPath(a.tabId, a),
  dragPathHtml5: (a) => cdp.dragPathHtml5(a.tabId, a),
  wheel: (a) => cdp.wheel(a.tabId, a),
  key: (a) => cdp.key(a.tabId, a),
  typeText: (a) => cdp.typeText(a.tabId, a),
  clearField: (a) => cdp.clearField(a.tabId, a),
  evalInPage: (a) => cdp.evalInPage(a.tabId, a),
  screenshot: (a) => cdp.screenshot(a.tabId, a),
  getCookies: (a) => cdp.getCookies(a.tabId, a),
  setCookie: (a) => cdp.setCookie(a.tabId, a),
  clearCookies: (a) => cdp.clearCookies(a.tabId),
  storageSnapshot: (a) => cdp.storageSnapshot(a.tabId),
  emulate: (a) => cdp.emulate(a.tabId, a),
  resetEmulation: (a) => cdp.resetEmulation(a.tabId),
  getNetwork: (a) => cdp.getNetwork(a.tabId, a),
  getResponseBody: (a) => cdp.getResponseBody(a.tabId, a.requestId),
  setBlockedUrls: (a) => cdp.setBlockedUrls(a.tabId, a.urls),
  setDialogPolicy: (a) => cdp.setDialogPolicy(a.tabId, a.policy),
  setFileInput: (a) => cdp.setFileInput(a.tabId, a),
  raw: (a) => cdp.raw(a.tabId, a),
  navigateAndWait: (a) => cdp.navigateAndWait(a.tabId, a.url),
  printToPdf: (a) => cdp.printToPdf(a.tabId, a),
  isAttached: (a) => ({ ok: true, attached: cdp.isAttached(a.tabId) }),
  attachedTabs: () => ({ ok: true, tabs: cdp.attachedTabs() }),
  detachAll: () => cdp.detachAll().then(() => ({ ok: true })),
};

// A headless run executes here, in this worker, and a worker cannot message
// itself. These are the same functions the message handlers below expose, given
// to the tool layer directly so Root tools and sub-agents work inside a run.
setWorkerHooks({
  bridge: ({ method, args }) => {
    const fn = BRIDGE[method];
    if (!fn) return Promise.resolve({ ok: false, error: `Unknown bridge method ${method}` });
    return Promise.resolve()
      .then(() => fn(args || {}))
      .then((r) => r ?? { ok: true })
      .catch((e) => ({ ok: false, error: String(e?.message || e) }));
  },
  subagent: (payload) => startSubagent(payload.args || {}),
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.channel === 'page-agent-bg') {
    const fn = BRIDGE[msg.method];
    if (!fn) {
      sendResponse({ ok: false, error: `Unknown bridge method ${msg.method}` });
      return false;
    }
    Promise.resolve()
      .then(() => fn(msg.args || {}))
      .then((r) => sendResponse(r ?? { ok: true }))
      .catch((e) => sendResponse({ ok: false, error: String(e?.message || e) }));
    return true;
  }

  if (msg?.type === 'subagent-run') {
    startSubagent(msg.args || {}).then(sendResponse);
    return true;
  }

  if (msg?.type === 'headless-run') {
    startHeadless(msg.args || {}, sendResponse);
    return true;
  }

  if (msg?.type === 'worker-selfcheck') {
    // Proof that a Root tool works *inside* the worker. The regression suite
    // cannot import modules in a service worker, so the worker runs the same
    // tool path a headless run would and reports what came back.
    Promise.resolve()
      .then(async () => {
        // Static import above: dynamic import() is banned in a service worker.
        const settings = await getSettings();
        return executeTool('get_network', { limit: 1 }, {
          tabId: msg.tabId,
          settings: { ...settings, advancedCdp: true },
          setTargetTab() {},
        });
      })
      .then((r) => sendResponse({ ok: true, result: { ok: r?.ok, error: r?.error || '' } }))
      .catch((e) => sendResponse({ ok: false, error: String(e?.message || e) }));
    return true;
  }

  if (msg?.type === 'headless-status') {
    sendResponse({ ok: true, ...headlessStatus() });
    return false;
  }

  if (msg?.type === 'headless-cancel') {
    if (headlessJob?.controller) headlessJob.controller.abort();
    sendResponse({ ok: true });
    return false;
  }

  if (msg?.type === 'open-side-panel') {
    chrome.tabs.query({ active: true, currentWindow: true }).then(([tab]) => {
      openSidePanel(tab);
      sendResponse({ ok: true });
    });
    return true;
  }

  if (msg?.type === 'get-tab-context') {
    chrome.tabs.get(msg.tabId).then((tab) => sendResponse({ ok: true, tab })).catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (msg?.type === 'attach-current') {
    chrome.tabs.query({ active: true, currentWindow: true }).then(async ([tab]) => {
      try {
        sendResponse(await cdp.attach(tab.id));
      } catch (e) {
        sendResponse({ ok: false, error: String(e?.message || e) });
      }
    });
    return true;
  }
});

// Auto-attach when the setting is on, so trusted input works without a tool call.
chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  const s = await getSettings();
  if (!s.advancedCdp) return;
  try {
    await cdp.attach(tabId);
  } catch {}
});

// Auto-accept/dismiss dialogs for attached tabs is handled inside cdp.js.
