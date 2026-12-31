// Origin-scoped permissions.
//
// Agent mode is a browser-wide power switch: on, or off. That is the wrong
// shape for a tool that types into forms and clicks Buy. What a user actually
// means is "read anything, but only change things I have allowed", and the unit
// they think in is the site, not the whole browser.
//
// So every tool is classified by what it does to a site:
//
//   read   — leaves no trace (snapshot, read_page, extract, screenshot, search)
//   write  — changes the site for this user (click, type, storage, cookies…)
//   danger — leaves the site or destroys data (history, downloads, site data)
//
// and the policy is: read is always allowed, write needs the origin on the allow
// list, danger needs an explicit confirmation every time unless the origin was
// marked "trusted". The default policy is `ask`, which keeps today's behaviour
// for anyone who never opens the setting.
//
// Pure: no chrome.*, so the matrix is checkable without a browser.

// Same matcher the skill/note scope uses: a site entry covers its subdomains on
// a dot boundary. A plain `endsWith` here would let evil-facebook.com inherit a
// rule written for facebook.com, which for an allow list is a real bypass and
// for a deny list is only a nuisance — so the boundary is enforced once, in one
// place, for both.
import { originMatches } from './memory.js';

export const POLICY_LEVELS = ['ask', 'readonly', 'allowlist'];

export const DEFAULT_POLICY = { mode: 'ask', allow: [], deny: [] };

/** Tools that only read. Everything not listed here is treated as a write, so a
 *  new tool added without classification is refused on a read-only site rather
 *  than silently allowed to mutate it. */
export const READ_TOOLS = new Set([
  'snapshot', 'read_page', 'extract', 'screenshot', 'list_tabs', 'list_windows',
  'web_search', 'get_network', 'get_cookies', 'get_storage', 'search_history',
  'list_bookmarks', 'get_downloads', 'clipboard_read', 'read_artifact',
  'list_artifacts', 'read_skill', 'list_skills', 'site_notes',
]);

/** Tools that leave the site or destroy data. */
export const DANGER_TOOLS = new Set([
  'clear_cookies', 'clear_site_data', 'delete_history_url', 'delete_cookie',
  'download', 'print_pdf', 'block_urls', 'set_dialog_policy',
  'raw_cdp', 'attach_debugger', 'detach_debugger', 'emulate', 'reset_emulation',
  'close_tab',
  // Memory writes are deliberately NOT danger: they are scoped to one origin,
  // visible in Settings, and one click to undo. Making them require a confirm
  // token every time would train the model to pass the token by reflex.
  //
  // save_skill / update_skill / delete_skill follow the same rule, with an extra
  // boundary in lib/memory.js: the agent may only touch skills bound to the
  // origin it is working on, never a common skill or another site's.
]);

export function classifyTool(name) {
  if (READ_TOOLS.has(name)) return 'read';
  if (DANGER_TOOLS.has(name)) return 'danger';
  return 'write';
}

const normOrigin = (o) => String(o || '').trim().replace(/\/+$/, '');

const matchOrigin = (list, origin) => (Array.isArray(list) ? list : []).some((entry) => originMatches(entry, origin));

/**
 * Decide whether a tool may run on an origin.
 * @returns {{allowed:boolean, level:'read'|'write'|'danger', reason?:string, needsConfirm?:boolean}}
 */
export function checkPermission(policy, { tool, origin, confirmToken } = {}) {
  const level = classifyTool(tool);
  const p = { ...DEFAULT_POLICY, ...(policy || {}) };
  const mode = POLICY_LEVELS.includes(p.mode) ? p.mode : 'ask';
  const org = normOrigin(origin);

  // `ask` is today's behaviour: the agent is allowed, the user is watching.
  // The other modes exist for unattended runs, where nobody is.
  if (mode === 'ask') return { allowed: true, level };

  if (matchOrigin(p.deny, org)) {
    return {
      allowed: false,
      level,
      reason: `${org || 'This page'} is on the "never" list, so ${tool} was not run. Remove it from the site list in Settings to allow it.`,
    };
  }

  if (level === 'read') return { allowed: true, level };

  if (mode === 'readonly') {
    return {
      allowed: false,
      level,
      readonly: true,
      reason: `This run is read-only: ${tool} would change ${org || 'the page'}. Read tools (snapshot, read_page, extract, screenshot, web_search) are available; switch the site to read-write in Settings to allow changes.`,
    };
  }

  // allowlist
  const ok = matchOrigin(p.allow, org);
  if (!ok) {
    return {
      allowed: false,
      level,
      reason: `${tool} would change ${org || 'this page'}, which is not on the allow list. Add the site in Settings, or run the task with the user watching.`,
    };
  }
  // Anything that leaves the site or destroys data still needs a one-off
  // confirmation, even on an allowed origin: "may edit this shop" is not "may
  // clear its cookies".
  if (level === 'danger' && confirmToken !== org) {
    return {
      allowed: false,
      level,
      needsConfirm: true,
      reason: `${tool} is destructive or leaves ${org || 'the site'}. Re-run it with confirm:"${org}" if that is really intended.`,
    };
  }
  return { allowed: true, level };
}

/** Host shown in the UI for an origin, without the scheme. */
export const hostOf = (origin) => String(origin || '').replace(/^[a-z]+:\/\//i, '').replace(/\/+$/, '');
