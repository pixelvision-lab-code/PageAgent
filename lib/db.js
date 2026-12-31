// IndexedDB persistence for conversations, messages, site notes, artifacts and
// skills.
//
// Version history:
//   1 — conversations, messages
//   2 — siteNotes, artifacts, skills
//   3 — message order index [conversationId, order], so a conversation can be
//       paged from the store instead of read whole and sorted in memory
//
// The upgrade only creates the new stores: existing conversations and messages
// are untouched, so an installed profile keeps its history. Every new store has
// an index on the key the UI reads it by, because getAll() on a store is a full
// scan and these stores are read on every prompt build.

import { isAncestorOrigin, sameSite } from './memory.js';

const DB_NAME = 'page-agent';
const DB_VERSION = 3;
const DATA_STORES = ['conversations', 'messages', 'siteNotes', 'artifacts', 'skills'];
let dbPromise = null;

function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('conversations')) {
        const s = db.createObjectStore('conversations', { keyPath: 'id' });
        s.createIndex('updatedAt', 'updatedAt');
        s.createIndex('folder', 'folder');
      }
      if (!db.objectStoreNames.contains('messages')) {
        const s = db.createObjectStore('messages', { keyPath: 'id' });
        s.createIndex('conversationId', 'conversationId');
        s.createIndex('createdAt', 'createdAt');
        // Paging reads this one: rows of a conversation in their own order.
        s.createIndex('order', ['conversationId', 'order']);
      }
      if (!db.objectStoreNames.contains('siteNotes')) {
        const s = db.createObjectStore('siteNotes', { keyPath: 'id' });
        s.createIndex('origin', 'origin');
        s.createIndex('updatedAt', 'updatedAt');
      }
      if (!db.objectStoreNames.contains('artifacts')) {
        const s = db.createObjectStore('artifacts', { keyPath: 'id' });
        s.createIndex('conversationId', 'conversationId');
        s.createIndex('createdAt', 'createdAt');
      }
      if (!db.objectStoreNames.contains('skills')) {
        const s = db.createObjectStore('skills', { keyPath: 'id' });
        // No index: a skill list is read whole (listSkills -> getAll) and
        // filtered in memory by scope and trigger, because a skill can belong to
        // many origins and IndexedDB cannot index an array for that. An `origin`
        // index here was never read by anything.
      }
      // Add the order index to an existing profile's messages store and backfill
      // it. A fresh install already has it, so this only does work on upgrade.
      if (db.objectStoreNames.contains('messages')) {
        const store = req.transaction.objectStore('messages');
        if (!store.indexNames.contains('order')) {
          store.createIndex('order', ['conversationId', 'order']);
          const backfill = store.openCursor();
          let backfillAt = null;
          let backfillN = 0;
          backfill.onsuccess = () => {
            const cur = backfill.result;
            if (!cur) return;
            const row = cur.value;
            if (row.order == null) {
              // The backfill has no sequence number to keep, so two rows that
              // share a millisecond get distinct order keys from a counter. A
              // random fraction would sort them wrongly — a page boundary in
              // the middle of such a run could then skip or repeat a row.
              if (row.createdAt !== backfillAt) {
                backfillAt = row.createdAt;
                backfillN = 0;
              }
              const frac = Math.min(999, backfillN++) / 1000;
              cur.update({ ...row, order: orderOf(row.createdAt, frac) });
            }
            cur.continue();
          };
        }
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function tx(store, mode, fn) {
  return openDB().then(
    (db) =>
      new Promise((resolve, reject) => {
        const t = db.transaction(store, mode);
        const os = t.objectStore(store);
        let result;
        try {
          result = fn(os);
        } catch (e) {
          reject(e);
          return;
        }
        t.oncomplete = () => resolve(result);
        t.onerror = () => reject(t.error);
        t.onabort = () => reject(t.error);
      })
  );
}

const reqPromise = (req) =>
  new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });

/**
 * Tell every open extension page that a memory record changed. IndexedDB has
 * no change event, so Settings only re-rendered on reload: a note or skill the
 * agent saved mid-task appeared there only after a manual refresh. Pages that
 * care subscribe with onMemoryChanged().
 */
const memoryChannel = (() => {
  if (typeof BroadcastChannel !== 'function') return null;
  try {
    const ch = new BroadcastChannel('page-agent-memory');
    // Node keeps the process alive while a BroadcastChannel is open (the test
    // runner does); a browser tab has no unref. Guarded, not assumed.
    ch.unref?.();
    return ch;
  } catch {
    return null;
  }
})();

/** Notify other tabs that notes/skills changed. Safe to call from any page or
 *  the service worker; a no-op where BroadcastChannel does not exist (tests). */
export function notifyMemoryChanged(kind = 'note') {
  try { memoryChannel?.postMessage({ kind, at: Date.now() }); } catch {}
}

/** Subscribe to memory changes made by another page. Returns an unsubscribe. */
export function onMemoryChanged(cb) {
  if (!memoryChannel || typeof cb !== 'function') return () => {};
  const handler = (ev) => { try { cb(ev.data || {}); } catch {} };
  memoryChannel.addEventListener('message', handler);
  return () => memoryChannel.removeEventListener('message', handler);
}

export const uid = () =>
  Date.now().toString(36) + Math.random().toString(36).slice(2, 9);

/* ---------------- conversations ---------------- */

export async function listConversations() {
  const db = await openDB();
  const rows = await reqPromise(
    db.transaction('conversations').objectStore('conversations').getAll()
  );
  return rows.sort((a, b) => b.updatedAt - a.updatedAt);
}

/**
 * A page of conversations, newest first.
 *
 * The drawer used to render every conversation it had ever stored; with a few
 * hundred chats that is a few hundred rows built on every open, and the list is
 * only ever read a screen at a time.
 *
 * @param {{before?:number, limit?:number}} opts
 *   before — exclusive `updatedAt` bound; pass the `updatedAt` of the newest row
 *            of the previous page to get the page below it.
 * @returns {Promise<{rows:Array, before:number|null, hasMore:boolean, total:number}>}
 */
export async function getConversationPage({ before = undefined, limit = 25 } = {}) {
  const db = await openDB();
  const idx = db.transaction('conversations').objectStore('conversations').index('updatedAt');
  // The index is on `updatedAt`, which is not unique: two chats touched in the
  // same millisecond are possible (a headless run plus the panel it was started
  // from). `before` is therefore exclusive on updatedAt and a row that shares
  // that millisecond is skipped — an acceptable loss for a history list, and
  // far cheaper than a compound index on a store that already exists.
  const upper = before == null ? Infinity : before;
  const range = IDBKeyRange.upperBound(upper, before != null);
  const n = Math.max(1, Math.min(200, Math.round(Number(limit) || 25)));
  const total = await reqPromise(idx.count());
  const rows = [];
  let last = null;
  await new Promise((resolve, reject) => {
    const req = idx.openCursor(range, 'prev');
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const cur = req.result;
      if (!cur || rows.length >= n) return resolve();
      rows.push(cur.value);
      last = cur.value;
      cur.continue();
    };
  });
  const hasMore = last
    ? (await reqPromise(idx.get(IDBKeyRange.upperBound(last.updatedAt, true)))) !== undefined
    : false;
  return { rows, before: rows.length ? rows[rows.length - 1].updatedAt : null, hasMore, total };
}

export async function getConversation(id) {
  const db = await openDB();
  return reqPromise(
    db.transaction('conversations').objectStore('conversations').get(id)
  );
}

export async function saveConversation(conv) {
  await tx('conversations', 'readwrite', (os) => os.put(conv));
  return conv;
}

export async function createConversation(partial = {}) {
  const now = Date.now();
  const conv = {
    id: uid(),
    title: '',
    createdAt: now,
    updatedAt: now,
    ...partial,
  };
  return saveConversation(conv);
}

export async function touchConversation(id, patch = {}) {
  const conv = await getConversation(id);
  if (!conv) return null;
  Object.assign(conv, patch, { updatedAt: Date.now() });
  return saveConversation(conv);
}

export async function deleteConversation(id) {
  const msgs = await getMessages(id);
  const arts = await listArtifacts(id);
  await tx('messages', 'readwrite', (os) => {
    for (const m of msgs) os.delete(m.id);
  });
  await tx('artifacts', 'readwrite', (os) => {
    for (const a of arts) os.delete(a.id);
  });
  await tx('conversations', 'readwrite', (os) => os.delete(id));
}

export async function clearAllConversations() {
  await tx('messages', 'readwrite', (os) => os.clear());
  await tx('artifacts', 'readwrite', (os) => os.clear());
  await tx('conversations', 'readwrite', (os) => os.clear());
}

/* ---------------- messages ---------------- */

/** A row's position in its conversation as one sortable number. Two rows can
 *  share a millisecond (a user turn and the assistant row written right after
 *  it), so the older `seq` breaks the tie. Multiplied by 1000 and floored so
 *  the fraction of `seq` is preserved without floating-point drift at the
 *  magnitude of a Date.now() (1.7e12 * 1000 is still exact in a double). */
export const orderOf = (createdAt, seq = 0) => createdAt * 1000 + Math.floor((seq - Math.floor(seq)) * 1000);

const cmpMessages = (a, b) => a.order - b.order || a.createdAt - b.createdAt;

/** Order keys must be strictly increasing within a conversation, or a page
 *  boundary that falls inside a run of equal keys skips rows. The clock alone
 *  is not enough — a loop writing messages in one millisecond is normal — so
 *  each new row takes the larger of its millisecond slot and one past the last
 *  key handed out in this session. */
let lastOrder = 0;
function nextOrder(createdAt) {
  const base = createdAt * 1000;
  lastOrder = base > lastOrder ? base : lastOrder + 1;
  return lastOrder;
}

export async function getMessages(conversationId) {
  const db = await openDB();
  const idx = db
    .transaction('messages')
    .objectStore('messages')
    .index('order');
  const rows = await reqPromise(idx.getAll(IDBKeyRange.bound([conversationId, -Infinity], [conversationId, Infinity])));
  return rows.sort(cmpMessages);
}

/**
 * One window of a conversation, oldest first, for rendering.
 *
 * @param {string} conversationId
 * @param {{before?:number, limit?:number}} opts
 *   before — exclusive upper bound on `order`; pass the `order` of the first
 *            row currently on screen to get the page above it.
 *   limit  — rows per page.
 * @returns {Promise<{rows:Array, before:number|null, hasMore:boolean, total:number}>}
 *   `before` is the bound to pass next for the page below (undefined for "the
 *   newest page"), `hasMore` says whether older rows exist.
 */
export async function getMessagePage(conversationId, { before = undefined, limit = 60 } = {}) {
  const db = await openDB();
  const store = db.transaction('messages').objectStore('messages');
  const idx = store.index('order');
  const n = Math.max(1, Math.min(500, Math.round(Number(limit) || 60)));
  const lower = [conversationId, -Infinity];
  const upper = [conversationId, before == null ? Infinity : before];
  // `before` is exclusive: it is the order of the row already on screen, and an
  // inclusive bound would hand that row back as the first row of every next
  // page — a duplicate at each boundary, which is exactly what paging must not
  // do. (The newest page has no bound and is inclusive of Infinity, which no
  // real key can equal.)
  const range = IDBKeyRange.bound(lower, upper, false, before != null);
  const total = await reqPromise(idx.count(IDBKeyRange.bound([conversationId, -Infinity], [conversationId, Infinity])));

  // Walk the index backwards from `upper` and collect n rows, newest first.
  const rows = [];
  let last = null;
  await new Promise((resolve, reject) => {
    const req = idx.openCursor(range, 'prev');
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const cur = req.result;
      if (!cur || rows.length >= n) return resolve();
      rows.push(cur.value);
      last = cur.value;
      cur.continue();
    };
  });
  rows.reverse();
  // One more row above the window is enough to know whether to offer "older":
  // counting the whole range would be a second full scan per page.
  const hasMore = last
    ? (await reqPromise(idx.get(IDBKeyRange.bound([conversationId, -Infinity], [conversationId, last.order], false, true)))) !== undefined
    : false;
  return { rows, before: rows.length ? rows[0].order : null, hasMore, total };
}

export async function addMessage(conversationId, msg) {
  const now = Date.now();
  const seq = now + Math.random() / 1000;
  const row = {
    id: uid(),
    conversationId,
    createdAt: now,
    seq,
    // Stored, not derived: an IndexedDB index can only be on real properties,
    // and paging relies on it being on the store itself.
    order: nextOrder(now),
    ...msg,
  };
  if (row.order == null) row.order = nextOrder(Number(row.createdAt) || now);
  await tx('messages', 'readwrite', (os) => os.put(row));
  return row;
}

export async function updateMessage(id, patch) {
  const db = await openDB();
  const row = await reqPromise(
    db.transaction('messages').objectStore('messages').get(id)
  );
  if (!row) return null;
  const next = { ...row, ...patch };
  await tx('messages', 'readwrite', (os) => os.put(next));
  return next;
}

export async function deleteMessage(id) {
  await tx('messages', 'readwrite', (os) => os.delete(id));
}

export async function deleteMessagesFrom(conversationId, createdAt) {
  const rows = await getMessages(conversationId);
  const doomed = rows.filter((m) => m.createdAt >= createdAt);
  await tx('messages', 'readwrite', (os) => {
    for (const m of doomed) os.delete(m.id);
  });
  return doomed;
}

/* ---------------- site notes ---------------- */

/** Notes are scoped by origin, never by URL: a login page and a dashboard on
 *  the same host share what was learned about the site, a redirect to another
 *  host does not inherit it.
 *
 *  An exact-origin lookup alone would mean a note saved on web.facebook.com is
 *  invisible on www.facebook.com — the same split that made skills silently not
 *  fire. Notes are keyed by an exact origin, so the fallback widens at read time
 *  instead of rewriting stored rows: the exact match, then notes for any
 *  ancestor host, then notes for the same registrable site (sameSite: both
 *  web.facebook.com and www.facebook.com are facebook.com). A note saved on one
 *  Facebook subdomain therefore shows on the others; `evil-facebook.com` is a
 *  different site and never inherits one. */
export async function listSiteNotes(origin) {
  const db = await openDB();
  const read = async (key) => {
    const idx = db.transaction('siteNotes').objectStore('siteNotes').index('origin');
    return reqPromise(key ? idx.getAll(key) : idx.getAll());
  };
  if (!origin) return (await read(null)).sort((a, b) => b.updatedAt - a.updatedAt);
  // Two transactions on purpose: an IndexedDB transaction that has finished
  // awaiting a request is committed and cannot be reused. Exact match first,
  // then the wider fallbacks.
  const [rows, every] = await Promise.all([read(origin), read(null)]);
  const extra = every.filter((n) => n.origin !== origin && (isAncestorOrigin(n.origin, origin) || sameSite(n.origin, origin)));
  const byId = new Map();
  for (const n of [...rows, ...extra]) byId.set(n.id, n);
  return [...byId.values()].sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function saveSiteNote(note) {
  const now = Date.now();
  const row = {
    id: note.id || uid(),
    origin: note.origin,
    text: note.text,
    createdAt: note.createdAt || now,
    updatedAt: now,
    source: note.source || 'user',
  };
  await tx('siteNotes', 'readwrite', (os) => os.put(row));
  notifyMemoryChanged('note');
  return row;
}

export async function deleteSiteNote(id) {
  await tx('siteNotes', 'readwrite', (os) => os.delete(id));
  notifyMemoryChanged('note');
}

export async function deleteSiteNotesFor(origin) {
  const rows = await listSiteNotes(origin);
  await tx('siteNotes', 'readwrite', (os) => {
    for (const r of rows) os.delete(r.id);
  });
  notifyMemoryChanged('note');
  return rows.length;
}

/* ---------------- artifacts ---------------- */

export async function listArtifacts(conversationId) {
  const db = await openDB();
  const idx = db.transaction('artifacts').objectStore('artifacts').index('conversationId');
  const rows = await reqPromise(idx.getAll(conversationId));
  return rows.sort((a, b) => b.createdAt - a.createdAt);
}

export async function getArtifact(id) {
  const db = await openDB();
  return reqPromise(db.transaction('artifacts').objectStore('artifacts').get(id));
}

export async function saveArtifact(art) {
  const now = Date.now();
  const row = {
    id: art.id || uid().slice(0, 8),
    conversationId: art.conversationId || null,
    name: String(art.name || 'artifact'),
    kind: art.kind || 'text',
    text: String(art.text || ''),
    createdAt: now,
    source: art.source || '',
  };
  // A model-chosen id could collide with an earlier artifact; ids are short on
  // purpose because the model has to type them, so make a clash an error
  // instead of silently overwriting something the user may still need.
  if (art.id) {
    const existing = await getArtifact(art.id);
    if (existing) throw new Error(`artifact id "${art.id}" is already used`);
  }
  await tx('artifacts', 'readwrite', (os) => os.put(row));
  return row;
}

export async function deleteArtifact(id) {
  await tx('artifacts', 'readwrite', (os) => os.delete(id));
}

/* ---------------- skills ---------------- */

export async function listSkills() {
  const db = await openDB();
  const rows = await reqPromise(db.transaction('skills').objectStore('skills').getAll());
  return rows.sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function getSkill(id) {
  const db = await openDB();
  return reqPromise(db.transaction('skills').objectStore('skills').get(id));
}

export async function saveSkill(skill) {
  const now = Date.now();
  const row = {
    id: skill.id || uid().slice(0, 8),
    name: String(skill.name || 'Skill'),
    origins: Array.isArray(skill.origins) ? skill.origins.filter(Boolean) : [],
    triggers: Array.isArray(skill.triggers) ? skill.triggers.filter(Boolean) : [],
    body: String(skill.body || ''),
    // Who wrote it: 'user' from the Settings form or an import, 'agent' when the
    // agent saved it mid-task. Shown in Settings so a recipe the model wrote is
    // never mistaken for one the user did.
    source: skill.source === 'agent' ? 'agent' : 'user',
    createdAt: skill.createdAt || now,
    updatedAt: now,
  };
  await tx('skills', 'readwrite', (os) => os.put(row));
  notifyMemoryChanged('skill');
  return row;
}

export async function deleteSkill(id) {
  await tx('skills', 'readwrite', (os) => os.delete(id));
  notifyMemoryChanged('skill');
}

/** Read every persisted Page Agent record for a portable backup. */
export async function exportDatabase() {
  const db = await openDB();
  const rows = {};
  await Promise.all(DATA_STORES.map(async (name) => {
    rows[name] = await reqPromise(db.transaction(name).objectStore(name).getAll());
  }));
  return rows;
}

/** Replace all persistent rows in one IndexedDB transaction. */
export async function replaceDatabase(rows) {
  if (!rows || DATA_STORES.some((name) => !Array.isArray(rows[name]))) {
    throw new Error('Backup is missing one or more database tables.');
  }
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(DATA_STORES, 'readwrite');
    try {
      for (const name of DATA_STORES) {
        const store = transaction.objectStore(name);
        store.clear();
        for (const row of rows[name]) store.put(row);
      }
    } catch (e) {
      transaction.abort();
      reject(e);
      return;
    }
    transaction.oncomplete = () => resolve(true);
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error || new Error('Database restore was cancelled.'));
  });
}
