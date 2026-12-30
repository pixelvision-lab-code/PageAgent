// Settings live in chrome.storage.local so the service worker and every
// extension page see the same values.

export const DEFAULT_MODELS = [
  'deepseek-latest',
  'deepseek-flash-latest',
  'glm-latest',
  'glm-flash-latest',
  'kimi-latest',
  'minimax-latest',
];

export const DEFAULTS = {
  // No endpoint or key is shipped with the extension: a credential baked into a
  // file anyone can read is a leaked credential. Both start empty and the panel
  // sends you to Settings until they are filled in.
  baseUrl: '',
  apiKey: '',
  model: 'deepseek-latest',
  models: DEFAULT_MODELS,
  temperature: 0.7,
  reasoning: 'medium', // see lib/reasoning.js for the level -> request mapping
  language: 'en',
  systemPrompt: '',
  pageContext: true,
  agentMode: false,
  openRouterSearchFallback: false,
  maxPageChars: 10000,
  maxSteps: 100,

  // ---- context budget ----
  // The message history is compacted once it outgrows this many tokens (see
  // lib/history.js). Without it a long conversation is re-sent whole on every
  // turn until the endpoint refuses it, which reads in the panel as a hang.
  // 48000 is well inside the window of every model in DEFAULT_MODELS and still
  // leaves room for a long reply.
  maxContextTokens: 48000,
  // Silence allowed before a request is abandoned. 0 disables the timeout.
  requestTimeoutSec: 90,

  // ---- depth / power ----
  // One switch, two tiers. Agent mode is everything that works with ordinary
  // extension APIs: page actions, tabs, cookies/storage/history/bookmarks,
  // execute_js, clipboard. Root adds the tools that need chrome.debugger:
  // trusted input, network, emulation, full-page screenshots, raw CDP.
  advancedCdp: false,
  autoHandleDialogs: true, // auto-accept alert/confirm/prompt so pages never hang
  followNewTabs: true, // switch target when a click opens target=_blank
  autoPickFrame: true, // include iframe content in snapshots
  maxFrames: 12,

  // ---- memory & permissions ----
  // Site notes are injected only when the toggle is on: a user who never wants
  // the agent carrying context between tasks should not have to delete notes to
  // get that.
  siteNotes: true,
  // 'ask' keeps the old behaviour (the user is watching); 'readonly' and
  // 'allowlist' are for unattended runs — see lib/permissions.js.
  sitePolicy: { mode: 'ask', allow: [], deny: [] },
  // A skill the user pinned in Settings is always offered, whatever the trigger
  // match says. Stored as ids so renaming/editing a skill keeps it pinned.
  pinnedSkills: [],
  // Rendering: a long conversation is drawn a page at a time instead of all at
  // once. 60 rows ≈ a screenful of tool calls plus some history.
  messagesPerPage: 60,
  conversationsPerPage: 25,
};

// Bounds for the two numeric settings, exported so the options page, the
// background worker and the panel all clamp to the same numbers instead of
// each carrying its own copy of the limit.
export const LIMITS = {
  maxSteps: { min: 3, max: 10000 },
  maxPageChars: { min: 1000, max: 1000000 },
  maxContextTokens: { min: 4000, max: 1000000 },
  requestTimeoutSec: { min: 0, max: 600 },
  messagesPerPage: { min: 10, max: 500 },
  conversationsPerPage: { min: 5, max: 200 },
};

const clampNum = (n, { min, max }, fallback) => {
  const v = Number(n);
  return Number.isFinite(v) ? Math.min(Math.max(Math.round(v), min), max) : fallback;
};

/** The site policy is an object edited by the options page, so a hand-edited or
 *  legacy value has to be reduced to its three known fields before the agent
 *  reads it: a typo must not turn into "allow everything". */
function normPolicy(p) {
  const src = p && typeof p === 'object' ? p : {};
  const mode = ['ask', 'readonly', 'allowlist'].includes(src.mode) ? src.mode : 'ask';
  const list = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim()) : []);
  return { mode, allow: list(src.allow), deny: list(src.deny) };
}

// There used to be four separate switches here (execute_js, raw CDP, data
// access, trusted input) plus a Root switch that force-enabled them. That asked
// the user to reason about a permission grid that did not match reality: three
// of the four work through plain extension APIs and need no debugger at all, so
// the agent was refusing to use powers it already had. Now there are exactly two
// tiers — Agent mode, and Root on top of it — and no stored flags to migrate.

// Keys from the old four-switch model. They are ignored now, and dropping them
// on read means an upgraded profile does not keep carrying dead switches that
// look like they still do something if you inspect storage.
const DROPPED_KEYS = ['allowEval', 'allowRawCdp', 'allowDataAccess', 'trustedInput'];

/** Stored values exactly as written. Numeric limits are clamped here so a
 *  hand-edited or legacy profile cannot ask for 200 000 steps or send the whole
 *  page as context. */
export async function getRawSettings() {
  const stored = await chrome.storage.local.get('settings');
  const s = { ...DEFAULTS, ...(stored.settings || {}) };
  for (const k of DROPPED_KEYS) delete s[k];
  s.maxSteps = clampNum(s.maxSteps, LIMITS.maxSteps, DEFAULTS.maxSteps);
  s.maxPageChars = clampNum(s.maxPageChars, LIMITS.maxPageChars, DEFAULTS.maxPageChars);
  s.maxContextTokens = clampNum(s.maxContextTokens, LIMITS.maxContextTokens, DEFAULTS.maxContextTokens);
  s.requestTimeoutSec = clampNum(s.requestTimeoutSec, LIMITS.requestTimeoutSec, DEFAULTS.requestTimeoutSec);
  s.messagesPerPage = clampNum(s.messagesPerPage, LIMITS.messagesPerPage, DEFAULTS.messagesPerPage);
  s.conversationsPerPage = clampNum(s.conversationsPerPage, LIMITS.conversationsPerPage, DEFAULTS.conversationsPerPage);
  s.sitePolicy = normPolicy(s.sitePolicy);
  s.pinnedSkills = Array.isArray(s.pinnedSkills) ? s.pinnedSkills.filter((x) => typeof x === 'string') : [];
  return s;
}

export async function getSettings() {
  return getRawSettings();
}

export async function saveSettings(patch) {
  const next = { ...(await getRawSettings()), ...patch };
  for (const k of DROPPED_KEYS) delete next[k];
  await chrome.storage.local.set({ settings: next });
  return next;
}

export function onSettingsChanged(cb) {
  const handler = (changes, area) => {
    if (area === 'local' && changes.settings) {
      // Same clamping as getRawSettings: a change event can arrive from a page
      // that wrote a value outside the limits.
      const s = { ...DEFAULTS, ...(changes.settings.newValue || {}) };
      for (const k of DROPPED_KEYS) delete s[k];
      s.maxSteps = clampNum(s.maxSteps, LIMITS.maxSteps, DEFAULTS.maxSteps);
      s.maxPageChars = clampNum(s.maxPageChars, LIMITS.maxPageChars, DEFAULTS.maxPageChars);
      s.maxContextTokens = clampNum(s.maxContextTokens, LIMITS.maxContextTokens, DEFAULTS.maxContextTokens);
      s.requestTimeoutSec = clampNum(s.requestTimeoutSec, LIMITS.requestTimeoutSec, DEFAULTS.requestTimeoutSec);
      s.messagesPerPage = clampNum(s.messagesPerPage, LIMITS.messagesPerPage, DEFAULTS.messagesPerPage);
      s.conversationsPerPage = clampNum(s.conversationsPerPage, LIMITS.conversationsPerPage, DEFAULTS.conversationsPerPage);
      s.sitePolicy = normPolicy(s.sitePolicy);
      s.pinnedSkills = Array.isArray(s.pinnedSkills) ? s.pinnedSkills.filter((x) => typeof x === 'string') : [];
      cb(s, changes.settings.newValue);
    }
  };
  chrome.storage.onChanged.addListener(handler);
  return () => chrome.storage.onChanged.removeListener(handler);
}
