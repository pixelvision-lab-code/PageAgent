// The headless-run card on the options page.
//
// Deliberately separate from options.js: that file is about settings, and a run
// has state (running, cancelled, finished) that must not be tangled with the
// save-on-input behaviour of the form. The run itself lives in the service
// worker (lib/run.js), so closing this page does not stop it — the only thing
// lost is the live log, and the conversation keeps the result.

import { setLanguage, t } from './lib/i18n.js';

const $ = (id) => document.getElementById(id);

let poll = null;

function applyStrings() {
  document.querySelectorAll('[data-i18n]').forEach((node) => (node.textContent = t(node.dataset.i18n)));
  document.querySelectorAll('[data-i18n-placeholder]').forEach((node) => (node.placeholder = t(node.dataset.i18nPlaceholder)));
  document.documentElement.lang = document.querySelector('input[name="language"]:checked')?.value || 'vi';
}

chrome.storage.local.get('settings').then(({ settings }) => {
  setLanguage(settings?.language || 'vi');
  applyStrings();
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes.settings) return;
  setLanguage(changes.settings.newValue?.language || 'vi');
  applyStrings();
});

function setStatus(text, cls = '') {
  const n = $('hl-status');
  n.textContent = text;
  n.className = `hl-status ${cls}`.trim();
}

function logRow(evt) {
  const li = document.createElement('li');
  if (evt.type === 'tool') {
    li.className = evt.ok === false ? 'bad' : '';
    li.textContent = `${evt.step ? `[${evt.step}] ` : ''}${evt.name}${evt.ok === false ? t('headlessToolError') : ''}: ${String(evt.summary || '').replace(/\s+/g, ' ').slice(0, 200)}`;
  } else if (evt.type === 'assistant') {
    li.className = 'say';
    li.textContent = String(evt.content || '').replace(/\s+/g, ' ').slice(0, 300);
  } else {
    li.textContent = String(evt.content || evt.type || '');
  }
  const box = $('hl-log');
  box.append(li);
  box.scrollTop = box.scrollHeight;
}

function renderStatus(s) {
  if (s.running) {
    setStatus(t('headlessRunning').replace('{n}', String(s.steps || 0)), 'on');
    for (const evt of s.log || []) logRow(evt);
    // The log is replayed as a whole each poll, so clear before appending.
  } else if (s.last) {
    if (s.last.ok === false) setStatus(t('headlessFailed').replace('{error}', s.last.error), 'bad');
    else if (s.last.summary) setStatus(t('headlessDone').replace('{n}', String(s.last.steps)), 'ok');
    else setStatus(t('headlessNoReport').replace('{n}', String(s.last.steps)), '');
  }
}

async function refresh() {
  const s = await chrome.runtime.sendMessage({ type: 'headless-status' });
  if (!s?.ok) return;
  renderStatus(s);
  if (!s.running && poll) {
    clearInterval(poll);
    poll = null;
    $('btn-hl-run').disabled = false;
  }
}

function startPolling() {
  if (poll) return;
  poll = setInterval(async () => {
    // Replaying the log is simpler than tracking offsets, and a poll every
    // second on a bounded list is not a cost worth optimising.
    $('hl-log').innerHTML = '';
    await refresh();
  }, 1000);
}

$('btn-hl-run').onclick = async () => {
  const prompt = $('hl-prompt').value.trim();
  if (!prompt) {
    setStatus(t('headlessEnterTask'), 'bad');
    return;
  }
  $('hl-log').innerHTML = '';
  $('btn-hl-run').disabled = true;
  const res = await chrome.runtime.sendMessage({
    type: 'headless-run',
    args: { prompt, allowDanger: $('hl-danger').checked },
  });
  if (!res?.ok) {
    setStatus(res?.error || t('headlessStartFailed'), 'bad');
    $('btn-hl-run').disabled = false;
    return;
  }
  setStatus(t('headlessStarted'), 'on');
  startPolling();
};

$('btn-hl-cancel').onclick = async () => {
  await chrome.runtime.sendMessage({ type: 'headless-cancel' });
  setStatus(t('headlessStopRequested'), '');
};
// Reached by the Ctrl+Shift+H shortcut and the "headless" link: put the cursor
// where the task goes instead of leaving the user to find it.
if (location.hash === '#headless') setTimeout(() => $('hl-prompt')?.focus(), 50);

// A run may already be going when this page opens (it outlives the page), so
// reflect it instead of offering a second one.
(async () => {
  const s = await chrome.runtime.sendMessage({ type: 'headless-status' }).catch(() => null);
  if (!s?.ok) return;
  renderStatus(s);
  if (s.running) {
    $('btn-hl-run').disabled = true;
    startPolling();
  }
})();
