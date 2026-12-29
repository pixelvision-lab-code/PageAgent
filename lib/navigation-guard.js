// Stop navigation loops only when the same page has been revisited without
// new evidence from the page. A task can revisit a URL as often as it needs
// when snapshot/read_page/extract/screenshot shows progress between visits.
export const NO_PROGRESS_REVISIT_LIMIT = 2;

function canonicalUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const url = new URL(value.trim());
    if (!['http:', 'https:', 'file:'].includes(url.protocol)) return null;
    url.searchParams.sort();
    return url.href;
  } catch {
    return null;
  }
}

function stableObservation(toolName, result) {
  if (toolName === 'snapshot') {
    // Snapshot refs are regenerated as a page is read; they do not prove that
    // the page changed. Keep the rest of the observed page state in the hash.
    return String(result?.text || '').replace(/\b(?:f-?\d+:)?e\d+\b/g, '<ref>');
  }
  if (toolName === 'read_page') {
    return JSON.stringify({ title: result?.title, url: result?.url, text: result?.text });
  }
  if (toolName === 'screenshot') return String(result?.dataUrl || '');
  return JSON.stringify(result);
}

function fingerprint(value) {
  // Small non-cryptographic hash: retain only a short signature, not page text
  // or screenshot data, in the per-task guard.
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `${(hash >>> 0).toString(16)}:${value.length}`;
}

/**
 * Track navigation and page observations for one task. A repeated URL is
 * blocked only after repeated visits produced the same page evidence. Changed
 * snapshots/content/screenshots reset the no-progress counter.
 */
export function createNavigationGuard({ noProgressLimit = NO_PROGRESS_REVISIT_LIMIT } = {}) {
  const pages = new Map();
  const limit = Math.max(1, Math.floor(Number(noProgressLimit) || NO_PROGRESS_REVISIT_LIMIT));

  function pageState(value) {
    const url = canonicalUrl(value);
    if (!url) return null;
    if (!pages.has(url)) {
      pages.set(url, {
        lastObservation: null,
        observationAtLastNavigation: null,
        stagnantRevisits: 0,
        visits: 0,
      });
    }
    return pages.get(url);
  }

  return {
    before(toolName, args = {}) {
      if (toolName !== 'navigate' && toolName !== 'open_tab') return null;
      const state = pageState(args.url);
      if (!state) return null;

      if (state.visits > 0) {
        if (state.lastObservation === state.observationAtLastNavigation) state.stagnantRevisits += 1;
        else state.stagnantRevisits = 0;
        if (state.stagnantRevisits >= limit) {
          return {
            ok: false,
            error: `Repeated navigation stopped: the page at ${canonicalUrl(args.url)} has been revisited without new page evidence. Use the current tab and inspect it with snapshot/read_page, or wait for content to change before trying again.`,
          };
        }
      }

      state.visits += 1;
      state.observationAtLastNavigation = state.lastObservation;
      return null;
    },

    observe(toolName, result, url) {
      if (!['snapshot', 'read_page', 'extract', 'screenshot'].includes(toolName) || result?.ok === false) return;
      const state = pageState(url || result?.url);
      if (!state) return;
      const observation = fingerprint(stableObservation(toolName, result));
      if (state.lastObservation !== observation) {
        state.stagnantRevisits = 0;
        state.lastObservation = observation;
      }
      // The first successful read establishes the baseline for this page,
      // whether it happened before or after its first navigation.
      if (state.observationAtLastNavigation === null) {
        state.observationAtLastNavigation = observation;
      }
    },
  };
}
