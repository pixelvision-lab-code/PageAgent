import { DEFAULTS, LIMITS, getRawSettings, saveSettings } from './lib/settings.js';
import { listModels, streamChat } from './lib/api.js';
import { LEVELS as REASONING_LEVELS, normaliseLevel as normaliseReasoning } from './lib/reasoning.js';
import { t, setLanguage } from './lib/i18n.js';
import * as db from './lib/db.js';
import { prepareNote, prepareSkill, MAX_NOTES_PER_ORIGIN } from './lib/memory.js';

const $ = (id) => document.getElementById(id);

const fields = {
  baseUrl: $('baseUrl'),
  apiKey: $('apiKey'),
  model: $('model'),
  reasoning: $('reasoning'),
  temperature: $('temperature'),
  maxSteps: $('maxSteps'),
  maxPageChars: $('maxPageChars'),
  maxContextTokens: $('maxContextTokens'),
  requestTimeoutSec: $('requestTimeoutSec'),
  messagesPerPage: $('messagesPerPage'),
  conversationsPerPage: $('conversationsPerPage'),
  systemPrompt: $('systemPrompt'),
  pageContext: $('pageContext'),
  agentMode: $('agentMode'),
  openRouterSearchFallback: $('openRouterSearchFallback'),
  advancedCdp: $('advancedCdp'),
  followNewTabs: $('followNewTabs'),
  autoPickFrame: $('autoPickFrame'),
  siteNotes: $('siteNotes'),
  policyMode: $('policyMode'),
  policyAllow: $('policyAllow'),
  policyDeny: $('policyDeny'),
};

let settings = null;
let saveTimer = null;

function applyStrings() {
  document.querySelectorAll('[data-i18n]').forEach((n) => (n.textContent = t(n.dataset.i18n)));
  document.querySelectorAll('[data-i18n-placeholder]').forEach((n) => (n.placeholder = t(n.dataset.i18nPlaceholder)));
  $('toggle-key').textContent = $('apiKey').type === 'password' ? t('show') : t('hide');
  document.documentElement.lang = settings?.language || 'en';
}

function fillForm() {
  fields.baseUrl.value = settings.baseUrl;
  fields.apiKey.value = settings.apiKey;
  fields.temperature.value = settings.temperature;
  $('temperature-out').value = Number(settings.temperature).toFixed(1);
  fields.maxSteps.value = settings.maxSteps;
  fields.maxPageChars.value = settings.maxPageChars;
  fields.maxContextTokens.value = settings.maxContextTokens;
  fields.requestTimeoutSec.value = settings.requestTimeoutSec;
  fields.messagesPerPage.value = settings.messagesPerPage;
  fields.conversationsPerPage.value = settings.conversationsPerPage;
  fields.systemPrompt.value = settings.systemPrompt || '';
  fields.pageContext.checked = !!settings.pageContext;
  fields.agentMode.checked = !!settings.agentMode;
  fields.openRouterSearchFallback.checked = !!settings.openRouterSearchFallback;
  fields.advancedCdp.checked = !!settings.advancedCdp;
  fields.followNewTabs.checked = settings.followNewTabs !== false;
  fields.autoPickFrame.checked = settings.autoPickFrame !== false;
  fields.siteNotes.checked = settings.siteNotes !== false;
  const policy = settings.sitePolicy || { mode: 'ask', allow: [], deny: [] };
  fields.policyMode.value = policy.mode;
  fields.policyAllow.value = (policy.allow || []).join('\n');
  fields.policyDeny.value = (policy.deny || []).join('\n');
  renderModelOptions(settings.models || []);
  renderReasoningOptions(settings.reasoning);
  const langEl = document.querySelector(`input[name="language"][value="${settings.language}"]`);
  if (langEl) langEl.checked = true;
}

function renderReasoningOptions(level) {
  fields.reasoning.innerHTML = '';
  for (const lvl of REASONING_LEVELS) {
    const o = document.createElement('option');
    o.value = lvl;
    o.textContent = t(`reasoning_${lvl}`);
    fields.reasoning.appendChild(o);
  }
  fields.reasoning.value = normaliseReasoning(level);
}

/**
 * Root mode is the only switch that adds powers now, so the page just mirrors
 * what the agent will actually do. There are no per-power checkboxes left to
 * lock: Agent mode is everything without the debugger, Root is everything with.
 */

function renderModelOptions(models) {
  const list = [...new Set([settings.model, ...models].filter(Boolean))];
  fields.model.innerHTML = '';
  for (const m of list) {
    const o = document.createElement('option');
    o.value = m;
    o.textContent = m;
    fields.model.appendChild(o);
  }
  fields.model.value = settings.model;
}

function flashSaved(err = false) {
  const s = $('save-state');
  s.textContent = err ? t('saveFailed') : t('saved');
  s.classList.toggle('err', err);
  s.classList.add('show');
  clearTimeout(flashSaved._tm);
  flashSaved._tm = setTimeout(() => s.classList.remove('show'), 1400);
}

function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(persist, 350);
}

async function persist() {
  const patch = collect();
  try {
    await saveSettings(patch);
    settings = await getRawSettings();
    flashSaved();
  } catch {
    flashSaved(true);
  }
}

function collect() {
  const lang = document.querySelector('input[name="language"]:checked')?.value || 'en';
  const patch = {
    // Empty stays empty; DEFAULTS.baseUrl is empty too, so there is nothing to
    // fall back to and a blank field must not be silently replaced.
    baseUrl: fields.baseUrl.value.trim(),
    apiKey: fields.apiKey.value.trim(),
    model: fields.model.value,
    reasoning: fields.reasoning.value,
    temperature: Number(fields.temperature.value),
    maxSteps: clampLimit('maxSteps', fields.maxSteps.value),
    maxPageChars: clampLimit('maxPageChars', fields.maxPageChars.value),
    maxContextTokens: clampLimit('maxContextTokens', fields.maxContextTokens.value),
    // 0 is a legitimate value here (timeout off), and clampLimit() treats a
    // non-positive number as "unset", so this one is clamped directly.
    requestTimeoutSec: (() => {
      const v = Number(fields.requestTimeoutSec.value);
      return Number.isFinite(v) ? clamp(Math.round(v), LIMITS.requestTimeoutSec.min, LIMITS.requestTimeoutSec.max) : DEFAULTS.requestTimeoutSec;
    })(),
    messagesPerPage: clampLimit('messagesPerPage', fields.messagesPerPage.value),
    conversationsPerPage: clampLimit('conversationsPerPage', fields.conversationsPerPage.value),
    systemPrompt: fields.systemPrompt.value,
    pageContext: fields.pageContext.checked,
    agentMode: fields.agentMode.checked,
    openRouterSearchFallback: fields.openRouterSearchFallback.checked,
    advancedCdp: fields.advancedCdp.checked,
    followNewTabs: fields.followNewTabs.checked,
    autoPickFrame: fields.autoPickFrame.checked,
    siteNotes: fields.siteNotes.checked,
    sitePolicy: {
      mode: fields.policyMode.value,
      // Origins are typed by hand, so normalise them here: a trailing slash or a
      // missing scheme would simply never match and read as "the setting does
      // not work".
      allow: parseOrigins(fields.policyAllow.value),
      deny: parseOrigins(fields.policyDeny.value),
    },
    language: lang,
  };
  return patch;
}

const clamp = (n, lo, hi) => Math.min(Math.max(n, lo), hi);

/** One origin per line; bare hosts get https:// so "shop.example" works. */
function parseOrigins(text) {
  return String(text || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    // `*` means "every site" for a policy. It used to be rewritten to
    // https://* by the two maps below, which no origin ever matches — the same
    // dead-wildcard bug skills had.
    .map((l) => (l === '*' ? '*' : /^[a-z][a-z0-9+.-]*:\/\//i.test(l) ? l : `https://${l}`))
    .map((l) => (l === '*' ? '*' : l.replace(/\/+$/, '')));
}

/** Clamp one of the bounded numeric settings against LIMITS, falling back to
 *  its default when the field is blank or not a number. */
function clampLimit(key, raw) {
  const { min, max } = LIMITS[key];
  const v = Number(raw);
  return Number.isFinite(v) && v > 0 ? clamp(Math.round(v), min, max) : DEFAULTS[key];
}

const BACKUP_FORMAT = 'page-agent-backup';
const BACKUP_VERSION = 1;
const BACKUP_STORES = ['conversations', 'messages', 'siteNotes', 'artifacts', 'skills'];

function validateBackup(data) {
  if (!data || data.format !== BACKUP_FORMAT || data.version !== BACKUP_VERSION) {
    throw new Error('This is not a supported Page Agent backup file.');
  }
  if (!data.settings || typeof data.settings !== 'object' || Array.isArray(data.settings)) {
    throw new Error('Backup settings are missing or invalid.');
  }
  if (!data.database || BACKUP_STORES.some((name) => !Array.isArray(data.database[name]))) {
    throw new Error('Backup is missing one or more data tables.');
  }
  const keys = {
    conversations: 'id', messages: 'id', siteNotes: 'id', artifacts: 'id', skills: 'id',
  };
  for (const name of BACKUP_STORES) {
    for (const row of data.database[name]) {
      if (!row || typeof row !== 'object' || row[keys[name]] == null) {
        throw new Error(`Backup contains an invalid row in ${name}.`);
      }
    }
  }
  const conversations = new Set(data.database.conversations.map((row) => row.id));
  if (data.database.messages.some((row) => !conversations.has(row.conversationId))) {
    throw new Error('Backup contains a message with no matching conversation.');
  }
  return data;
}

function setBackupStatus(message, error = false) {
  const status = $('backup-status');
  status.textContent = message;
  status.className = `status${message ? (error ? ' err' : ' ok') : ''}`;
}

function downloadBackup(data) {
  const blob = new Blob([JSON.stringify(data)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `page-agent-backup-${new Date().toISOString().slice(0, 10)}.json`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

function bindBackup() {
  const fileInput = $('backup-file');
  $('btn-export-backup').onclick = async () => {
    const button = $('btn-export-backup');
    button.disabled = true;
    setBackupStatus('');
    try {
      clearTimeout(saveTimer);
      await persist();
      const backup = {
        format: BACKUP_FORMAT,
        version: BACKUP_VERSION,
        exportedAt: new Date().toISOString(),
        extensionVersion: chrome.runtime.getManifest().version,
        settings: await getRawSettings(),
        database: await db.exportDatabase(),
      };
      downloadBackup(backup);
      setBackupStatus(t('backupExported'));
    } catch (e) {
      setBackupStatus(`${t('backupExportFailed')}: ${e?.message || e}`, true);
    } finally {
      button.disabled = false;
    }
  };

  $('btn-import-backup').onclick = () => fileInput.click();
  fileInput.onchange = async () => {
    const file = fileInput.files?.[0];
    fileInput.value = '';
    if (!file) return;
    const button = $('btn-import-backup');
    try {
      const backup = validateBackup(JSON.parse(await file.text()));
      if (!confirm(t('confirmImportBackup'))) return;
      button.disabled = true;
      clearTimeout(saveTimer);
      await db.replaceDatabase(backup.database);
      await chrome.storage.local.set({ settings: { ...DEFAULTS, ...backup.settings } });
      settings = await getRawSettings();
      setLanguage(settings.language);
      applyStrings();
      fillForm();
      await renderMemory();
      updateModelStatus();
      setBackupStatus(t('backupImported'));
      chrome.runtime.sendMessage({ type: 'page-agent-backup-imported' }).catch(() => {});
    } catch (e) {
      setBackupStatus(`${t('backupImportFailed')}: ${e?.message || e}`, true);
    } finally {
      button.disabled = false;
    }
  };
}

/* ---------------- wiring ---------------- */

function bind() {
  for (const key of ['baseUrl', 'apiKey', 'systemPrompt']) {
    fields[key].addEventListener('input', scheduleSave);
  }
  fields.model.addEventListener('change', () => {
    persist();
    updateModelStatus();
  });
  fields.reasoning.addEventListener('change', persist);
  fields.temperature.addEventListener('input', () => {
    $('temperature-out').value = Number(fields.temperature.value).toFixed(1);
    scheduleSave();
  });
  for (const key of ['maxSteps', 'maxPageChars', 'maxContextTokens', 'requestTimeoutSec', 'messagesPerPage', 'conversationsPerPage']) {
    fields[key].addEventListener('change', () => {
      // requestTimeoutSec accepts 0; clampLimit would replace it with the
      // default, so that one is normalised by hand.
      if (key === 'requestTimeoutSec') {
        const v = Number(fields[key].value);
        fields[key].value = Number.isFinite(v)
          ? clamp(Math.round(v), LIMITS.requestTimeoutSec.min, LIMITS.requestTimeoutSec.max)
          : DEFAULTS.requestTimeoutSec;
      } else {
        fields[key].value = clampLimit(key, fields[key].value);
      }
      persist();
    });
  }
  for (const el of [
    fields.pageContext,
    fields.agentMode,
    fields.openRouterSearchFallback,
    fields.followNewTabs,
    fields.autoPickFrame,
    fields.siteNotes,
    fields.policyMode,
  ]) {
    el.addEventListener('change', persist);
  }
  for (const el of [fields.policyAllow, fields.policyDeny]) {
    el.addEventListener('input', scheduleSave);
    // Normalise in place on blur so the user sees the origin that will actually
    // be matched, not the shorthand they typed.
    el.addEventListener('blur', () => {
      const rows = parseOrigins(el.value);
      if (rows.join('\n') !== el.value.trim()) el.value = rows.join('\n');
    });
  }
  fields.advancedCdp.addEventListener('change', async () => {
    // Root with agent mode off is a debugger attached for no reason.
    if (fields.advancedCdp.checked) fields.agentMode.checked = true;
    await persist();
    settings = await getRawSettings();
  });
  document.querySelectorAll('input[name="language"]').forEach((r) =>
    r.addEventListener('change', async () => {
      await persist();
      setLanguage(settings.language);
      applyStrings();
      await renderMemory();
    })
  );

  $('toggle-key').addEventListener('click', () => {
    fields.apiKey.type = fields.apiKey.type === 'password' ? 'text' : 'password';
    $('toggle-key').textContent = fields.apiKey.type === 'password' ? t('show') : t('hide');
  });

  $('btn-refresh-models').addEventListener('click', loadModels);
  bindBackup();

  $('btn-test').addEventListener('click', testConnection);

  $('btn-clear').addEventListener('click', async () => {
    if (!confirm(t('confirmClear'))) return;
    await db.clearAllConversations();
    $('btn-clear').textContent = t('saved');
    setTimeout(() => ($('btn-clear').textContent = t('clearHistory')), 1200);
  });

  $('btn-reset').addEventListener('click', async () => {
    if (!confirm(t('confirmReset'))) return;
    await saveSettings(DEFAULTS);
    settings = await getRawSettings();
    fillForm();
    applyStrings();
    flashSaved();
  });
}

function updateModelStatus() {
  const n = (settings.models || []).length;
  const el = $('models-status');
  el.textContent = n ? t('modelsLoaded').replace('{n}', String(n)) : '';
  el.className = 'status' + (n ? ' ok' : '');
}

async function loadModels() {
  const btn = $('btn-refresh-models');
  const out = $('models-status');
  btn.disabled = true;
  out.className = 'status';
  out.textContent = t('testing');
  try {
    await persist();
    settings = await getRawSettings();
    const models = await listModels({ baseUrl: settings.baseUrl, apiKey: settings.apiKey });
    if (!models.length) throw new Error('No models returned');
    await saveSettings({ models });
    settings = await getRawSettings();
    renderModelOptions(models);
    updateModelStatus();
  } catch (e) {
    out.className = 'status err';
    out.textContent = `${t('testFail')} ${e?.message || e}`;
  } finally {
    btn.disabled = false;
  }
}

async function testConnection() {
  const out = $('test-output');
  const btn = $('btn-test');
  out.classList.remove('hidden');
  out.textContent = t('testing');
  btn.disabled = true;
  const started = performance.now();
  try {
    await persist();
    const model = fields.model.value;
    const res = await streamChat({
      baseUrl: settings.baseUrl,
      apiKey: settings.apiKey,
      model,
      temperature: 0,
      messages: [
        { role: 'system', content: 'Reply with the single word: ok' },
        { role: 'user', content: 'ping' },
      ],
    });
    const ms = Math.round(performance.now() - started);
    out.textContent = `${t('testOk').replace('{ms}', String(ms))}\n\nmodel: ${model}\nreply: ${res.content || '(empty)'}`;
  } catch (e) {
    out.textContent = `${t('testFail')}\n${e?.message || e}${e?.status ? ` (HTTP ${e.status})` : ''}\n${e?.body || ''}`;
  } finally {
    btn.disabled = false;
  }
}

/* ---------------- memory ---------------- */

/** Notes and skills, rendered from IndexedDB. Both lists are the user's only
 *  view into what the agent carries between tasks, so they show the origin
 *  before the text and delete immediately, with no modal to dismiss. */
async function renderMemory() {
  const notes = await db.listSiteNotes();
  const noteBox = $('notes-list');
  noteBox.innerHTML = '';
  if (!notes.length) {
    noteBox.append(el('div', 'mem-empty', t('noSavedNotes')));
  }
  for (const n of notes) {
    const row = el('div', 'mem-row');
    const host = el('span', 'mem-host', n.origin.replace(/^https?:\/\//, ''));
    const text = el('span', 'mem-text', n.text);
    const del = el('button', 'btn danger small', t('delete'));
    del.onclick = async () => {
      await db.deleteSiteNote(n.id);
      await renderMemory();
    };
    row.append(host, text, del);
    noteBox.append(row);
  }

  const skills = await db.listSkills();
  const skillBox = $('skills-list');
  skillBox.innerHTML = '';
  if (!skills.length) skillBox.append(el('div', 'mem-empty', t('noSavedSkills')));
  for (const k of skills) {
    const row = el('div', 'mem-row');
    const name = el('span', 'mem-host', k.name);
    const common = !(Array.isArray(k.origins) && k.origins.length);
    const badge = el('span', `mem-badge${common ? '' : ' site'}`, common ? t('allSites') : (k.origins[0] || '').replace(/^https?:\/\//, ''));
    if (!common && k.origins.length > 1) badge.title = k.origins.join('\n');
    name.append(' ', badge);
    if (k.source === 'agent') {
      // Never let a recipe the model wrote read as one the user did.
      const by = el('span', 'mem-badge site', t('writtenByAgent'));
      by.title = t('writtenByAgent');
      name.append(' ', by);
    }
    const meta = el('span', 'mem-text', (k.triggers || []).join('; '));
    const pin = el('label', 'mem-pin');
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = (settings.pinnedSkills || []).includes(k.id);
    cb.onchange = async () => {
      const next = new Set(settings.pinnedSkills || []);
      if (cb.checked) next.add(k.id);
      else next.delete(k.id);
      await saveSettings({ pinnedSkills: [...next] });
      settings = await getRawSettings();
    };
    pin.append(cb, document.createTextNode(' pin'));
    const del = el('button', 'btn danger small', t('delete'));
    del.onclick = async () => {
      await db.deleteSkill(k.id);
      await renderMemory();
    };
    const edit = el('button', 'btn small', t('editSkill'));
    edit.onclick = () => loadSkillIntoForm(k);
    row.append(name, meta, pin, edit, del);
    skillBox.append(row);
  }
}

/** Put a saved skill into the new-skill form and scroll to it, so "edit" is the
 *  same code path (and the same validation) as creating one. */
function loadSkillIntoForm(k) {
  const form = document.querySelector('.skill-new');
  if (form) form.open = true;
  const common = !(Array.isArray(k.origins) && k.origins.length);
  document.querySelector(`input[name="skill-scope"][value="${common ? 'common' : 'sites'}"]`).checked = true;
  $('skill-origins-field').classList.toggle('hidden', common);
  $('skill-name').value = k.name || '';
  $('skill-origins').value = (k.origins || []).join('\n');
  $('skill-triggers').value = (k.triggers || []).join(', ');
  $('skill-body').value = k.body || '';
  // The id travels with the form: saving updates that row instead of adding a
  // second copy with the same name.
  form.dataset.editingId = k.id;
  $('btn-skill-save').textContent = t('updateSkill');
  $('skill-status').textContent = '';
  form.scrollIntoView({ block: 'nearest' });
}

const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
};

/** A skill file is plain JSON so it can be shared and reviewed in a text
 *  editor. Anything importing one gets the same screening as a hand-typed note:
 *  a recipe is instructions the model will follow, so it must not smuggle a
 *  credential or an origin-wide command past the user. */
function validateSkill(data) {
  if (!data || typeof data !== 'object') throw new Error('Not a skill file.');
  // One validation path for all three writers (import, this form, the agent):
  // a rule that only guards one of them is a rule that can be walked around.
  const prep = prepareSkill(data);
  if (!prep.ok) throw new Error(prep.error);
  return prep.skill;
}

function bindMemory() {
  // The note form: the same prepareNote() the agent's save_site_note tool uses,
  // so a note typed here and a note proposed by the agent obey one rule set.
  $('btn-note-save').onclick = async () => {
    const status = $('note-status');
    status.classList.remove('err');
    status.textContent = '';
    try {
      const raw = $('note-origin').value.trim();
      const prep = prepareNote({
        text: $('note-text').value,
        origin: raw ? (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`) : '',
      });
      if (!prep.ok) throw new Error(prep.error);
      const existing = await db.listSiteNotes(prep.origin);
      if (existing.length >= MAX_NOTES_PER_ORIGIN) throw new Error(t('noteLimit').replace('{n}', String(MAX_NOTES_PER_ORIGIN)));
      await db.saveSiteNote({ origin: prep.origin, text: prep.text, source: 'user' });
      $('note-origin').value = '';
      $('note-text').value = '';
      status.textContent = t('saved');
      await renderMemory();
    } catch (e) {
      status.classList.add('err');
      status.textContent = `${t('noteSaveFailed')}: ${e?.message || e}`;
    }
  };

  $('btn-skill-import').onclick = async () => {
    const file = $('skill-file').files?.[0];
    if (!file) return;
    try {
      const raw = JSON.parse(await file.text());
      // An export is a list; accept a single object too, since that is what
      // hand-written files and older exports look like.
      const items = Array.isArray(raw) ? raw : [raw];
      const data = items.map((item) => validateSkill(item));
      // Any agent-written entry stays labelled as such: importing is not
      // authorship, and the badge exists to stop exactly that confusion.
      const agent = data.filter((k) => k.source === 'agent').length;
      for (const k of data) await db.saveSkill(k);
      $('skill-file').value = '';
      await renderMemory();
      const status = $('skill-status');
      status.classList.toggle('err', agent > 0);
      status.textContent = agent > 0 ? t('skillImportAgentNote').replace('{n}', String(agent)) : '';
    } catch (e) {
      alert(`${t('skillImportFailed')}: ${e?.message || e}`);
    }
  };

  // The new-skill form: "Common" stores an empty origins list, which is what the
  // prompt builder already treats as site-independent. Scope is a radio, so the
  // two kinds of skill are chosen explicitly instead of inferred from a field
  // being left blank.
  const scopeCommon = () => document.querySelector('input[name="skill-scope"]:checked')?.value !== 'sites';
  const syncScope = () => {
    $('skill-origins-field').classList.toggle('hidden', scopeCommon());
  };
  document.querySelectorAll('input[name="skill-scope"]').forEach((r) => r.addEventListener('change', syncScope));
  syncScope();

  $('btn-skill-save').onclick = async () => {
    const status = $('skill-status');
    const fail = (msg) => {
      status.textContent = msg;
      status.classList.add('err');
    };
    status.classList.remove('err');
    status.textContent = '';
    try {
      // The same screening an imported file gets: a skill is instructions the
      // model will follow, so it must not smuggle a credential or a scope it
      // does not declare.
      const data = validateSkill({
        name: $('skill-name').value,
        body: $('skill-body').value,
        origins: scopeCommon() ? [] : splitLines($('skill-origins').value),
        triggers: $('skill-triggers').value.split(','),
      });
      if (!scopeCommon() && !data.origins.length) {
        fail(t('skillNeedOrigin'));
        return;
      }
      const form = document.querySelector('.skill-new');
      const editingId = form?.dataset?.editingId || '';
      if (editingId) {
        // Keep id/createdAt and the original author: editing a skill the agent
        // wrote does not make it the user's.
        const current = await db.getSkill(editingId);
        if (!current) throw new Error('That skill no longer exists.');
        await db.saveSkill({ ...current, ...data });
      } else {
        await db.saveSkill({ ...data, source: 'user' });
      }
      $('skill-name').value = '';
      $('skill-origins').value = '';
      $('skill-triggers').value = '';
      $('skill-body').value = '';
      if (form) delete form.dataset.editingId;
      $('btn-skill-save').textContent = t('saveSkill');
      status.textContent = t('saved');
      await renderMemory();
    } catch (e) {
      fail(`${t('skillSaveFailed')}: ${e?.message || e}`);
    }
  };

  $('btn-skill-export').onclick = async () => {
    const rows = await db.listSkills();
    if (!rows.length) return;
    // `source` is exported so a round trip cannot relabel an agent-written
    // recipe as the user's. It is read back in import, where only the stricter
    // label is honoured.
    const payload = rows.map((k) => ({ name: k.name, origins: k.origins, triggers: k.triggers, body: k.body, source: k.source || 'user' }));
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'page-agent-skills.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  };
}

/** One value per line, trimmed, blanks dropped — the shape both the origin
 *  textareas and parseOrigins() use. */
function splitLines(text) {
  return String(text || '').split('\n').map((s) => s.trim()).filter(Boolean);
}

/* ---------------- boot ---------------- */

async function boot() {
  // Raw values drive the form; the normalised view is what the agent uses.
  settings = await getRawSettings();
  setLanguage(settings.language);
  applyStrings();
  fillForm();
  await renderMemory();
  // IndexedDB has no change event: without this the list only refreshed on
  // reload, so a note or skill the agent saved mid-task looked lost.
  db.onMemoryChanged(() => { renderMemory().catch(() => {}); });
  // Same idea for a page that was already open while the panel wrote: coming
  // back to this tab re-reads the list.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') renderMemory().catch(() => {});
  });
  updateModelStatus();
  bindMemory();
  bind();
  $('version').textContent = `Page Agent v${chrome.runtime.getManifest().version}`;
}

boot();
