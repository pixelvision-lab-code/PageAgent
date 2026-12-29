// Web search that runs on the user's own network.
//
// There is no hosted search tool here: the model endpoint is OpenAI-compatible
// (and usually self-hosted), so vendor server-side tools — Anthropic's
// `web_search_20250305`, OpenAI's `{"type":"web_search"}` — do not exist on it.
// What does work everywhere is a plain function tool the client executes, which
// is also the only variant that uses the client's network, DNS and proxy.
//
// The search is a fetch plus an HTML parse, not a browser tab: opening a tab per
// query would flash in the tab strip, steal focus in Agent mode, and leave the
// user to close it. Extensions with host_permissions may fetch cross-origin, so
// `fetch` here sees the same internet the browser does without the chrome.
//
// A list of links is not an answer, so `read` (default 2) also fetches the top
// results and extracts their text — the same page the user would land on, in
// one tool call instead of open_tab + read_page per source. PDFs go through the
// same extractor the attachment path uses, because half of what search returns
// for technical questions is a PDF.
//
// Parsing is per engine because the results markup is per engine. The selectors
// are ordered most-specific first and each engine has a fallback, so a redesign
// degrades the result list instead of returning nothing.

import { extractPdfText } from './pdftext.js';

export const SEARCH_ENGINES = ['duckduckgo', 'bing', 'google'];
export const SEARCH_MODES = ['auto', ...SEARCH_ENGINES];

const BASE_URLS = {
  duckduckgo: 'https://html.duckduckgo.com/html/',
  bing: 'https://www.bing.com/search',
  google: 'https://www.google.com/search',
};

const ENGINE_HOSTS = {
  duckduckgo: 'html.duckduckgo.com',
  bing: 'www.bing.com',
  google: 'www.google.com',
};

/** How each engine spells "newer than X". Their syntaxes share nothing, so the
 *  translation lives here rather than at the call site. */
const FRESHNESS = {
  day: { ddg: 'd', bing: 'ez1', google: 'd' },
  week: { ddg: 'w', bing: 'ez2', google: 'w' },
  month: { ddg: 'm', bing: 'ez3', google: 'm' },
  year: { ddg: 'y', bing: 'ez4', google: 'y' },
};

const LANG_RE = /^[a-z]{2,3}(-[a-z]{2,4})?$/;

/** Search engines answer a suspected bot with a challenge page, not an error
 *  status. Calling that "no results" would send the model looking for another
 *  query when the problem is the engine refusing this client. */
const CHALLENGE_RE = /unusual traffic|are you a robot|not a robot|captcha|verify you are human|automated queries|enable javascript|bots use duckduckgo|complete the following challenge|select all squares|confirm this search was made by a human|click here if you are not redirected within a few seconds|having trouble accessing google search/i;

const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();

const norm = (s) => String(s || '').replace(/\r/g, '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();

const langCode = (v) => {
  const s = String(v || '').toLowerCase().trim();
  return LANG_RE.test(s) ? s : '';
};
const regionCode = (v) => {
  const s = String(v || '').toLowerCase().trim();
  return /^[a-z]{2}$/.test(s) ? s : '';
};

/** Build a results URL with the locale and freshness the caller asked for.
 *  DuckDuckGo has no language-only switch: `kl` is a region-language pair, so a
 *  bare `lang` is dropped there rather than sending something it will ignore. */
export function searchUrl(engine, { q, limit = 8, lang = '', region = '', freshness = '' } = {}) {
  const f = FRESHNESS[freshness] || null;
  if (engine === 'duckduckgo') {
    const p = new URLSearchParams({ q, kl: region && lang ? `${region}-${lang}` : 'wt-wt' });
    if (f) p.set('df', f.ddg);
    return `${BASE_URLS.duckduckgo}?${p}`;
  }
  if (engine === 'bing') {
    const p = new URLSearchParams({ q, count: String(limit), setlang: lang || 'en' });
    if (region && lang) p.set('setmkt', `${region}-${lang.toUpperCase()}`);
    else if (region) p.set('cc', region.toUpperCase());
    if (f) p.set('filters', `ex1:"${f.bing}"`);
    return `${BASE_URLS.bing}?${p}`;
  }
  const p = new URLSearchParams({ q, num: String(limit), hl: lang || 'en' });
  if (region) p.set('gl', region);
  if (f) p.set('tbs', `qdr:${f.google}`);
  return `${BASE_URLS.google}?${p}`;
}

/** Search engines wrap outbound links. Unwrap them to real URLs so the model
 *  can open the destination directly instead of another search-engine page. */
export function unwrapSearchRedirect(href) {
  const h = String(href || '');
  // Search engines wrap outbound links. URLSearchParams handles parameter
  // order and percent decoding more reliably than matching the raw query.
  try {
    const u = new URL(h, 'https://www.google.com');
    const ddg = u.searchParams.get('uddg');
    if (ddg) return ddg;
    if (/\/url\/?$/.test(u.pathname)) {
      const target = u.searchParams.get('q') || u.searchParams.get('url');
      if (target) return target;
    }
    if (/\/ck\/a\/?$/.test(u.pathname)) {
      const encoded = u.searchParams.get('u') || '';
      if (encoded.startsWith('a1')) {
        const base64 = encoded.slice(2).replace(/-/g, '+').replace(/_/g, '/');
        const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
        const target = atob(padded);
        if (/^https?:\/\//i.test(target)) return target;
      }
      const target = u.searchParams.get('url');
      if (target) return target;
    }
  } catch {
    return '';
  }
  if (h.startsWith('//')) return 'https:' + h;
  return h;
}

const searchFold = (value) => String(value || '')
  .toLocaleLowerCase()
  .normalize('NFD')
  .replace(/[\u0300-\u036f]/g, '')
  .replace(/đ/g, 'd');

const SEARCH_STOP_WORDS = new Set([
  'about', 'and', 'are', 'can', 'current', 'find', 'for', 'from', 'get', 'how', 'into', 'latest', 'more', 'new',
  'of', 'on', 'or', 'please', 'search', 'the', 'this', 'to', 'use', 'what', 'when', 'where', 'which', 'with', 'you',
  'cho', 'của', 'đâu', 'được', 'giúp', 'hiện', 'là', 'mới', 'nào', 'nay', 'như', 'những', 'sao', 'trên',
  'trong', 'tìm', 'và', 'về', 'với', 'các', 'có', 'tại', 'theo',
].map(searchFold));

function searchTokens(value) {
  return searchFold(value).match(/[\p{L}\p{N}]{2,}/gu) || [];
}

/** Flag a plausible-looking result page that shares almost none of the query's
 *  useful terms. This is a guardrail for proxy/search-engine failures, not a
 *  semantic relevance ranker. */
export function searchQualityWarning(query, results) {
  const terms = [...new Set(searchTokens(query).filter((word) => !SEARCH_STOP_WORDS.has(word)))];
  if (terms.length < 2 || !results?.length) return '';

  const best = results.slice(0, 5).reduce((score, result) => {
    const found = new Set(searchTokens(`${result.title || ''} ${result.url || ''} ${result.snippet || ''}`));
    const overlap = terms.filter((word) => found.has(word)).length / terms.length;
    return Math.max(score, overlap);
  }, 0);
  return best < 0.35
    ? `The best result matched only ${Math.round(best * 100)}% of the query terms. Treat these results as possibly off-topic; refine the query or use a different search source.`
    : '';
}

export function isSearchChallenge(text) {
  return CHALLENGE_RE.test(String(text || ''));
}

const absolute = (href, base) => {
  const h = unwrapSearchRedirect(href);
  if (!h) return '';
  try {
    return new URL(h, base).href;
  } catch {
    return '';
  }
};

/** Ads share the result markup on every engine; they are paid placements, not
 *  answers, so they are dropped rather than passed off as search results. */
function isAd(el) {
  return !!(
    el.matches?.('[data-text-ad], .result--ad, .b_ad, .ads-ad, #tads, .commercial-unit-desktop-top') ||
    el.querySelector?.('[data-text-ad], .result--ad, .b_ad, .ads-ad') ||
    /(^|\s)(ad|ads|advertisement)(\s|$)/i.test(el.getAttribute?.('data-type') || '')
  );
}

function pushResult(out, seen, title, url, snippet) {
  const t = clean(title);
  if (!t || !url) return;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return;
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname) return;
  parsed.hash = '';
  for (const key of [...parsed.searchParams.keys()]) {
    if (/^(utm_.+|gclid|dclid|fbclid|msclkid|mc_cid|mc_eid)$/i.test(key)) parsed.searchParams.delete(key);
  }
  const normalizedUrl = parsed.href;
  const identityUrl = new URL(normalizedUrl);
  identityUrl.searchParams.sort();
  const identity = identityUrl.href.replace(/^(https?:\/\/)(?:www\.)/i, '$1');
  if (seen.has(identity)) return;
  seen.add(identity);
  out.push({ title: t, url: normalizedUrl, snippet: clean(snippet).slice(0, 400) });
}

/** DuckDuckGo's own result links point at duckduckgo.com/l/?uddg=<target>; the
 *  fallback scan must not offer those as results. */
function isSearchEngineOwnLink(href, engine) {
  const host = String(href || '').replace(/^[a-z]+:\/\//i, '').split('/')[0].toLowerCase();
  const own = {
    duckduckgo: /(^|\.)duckduckgo\.com$/,
    bing: /(^|\.)bing\.com$/,
    google: /(^|\.)google\.[a-z.]+$/,
  }[engine];
  return own ? own.test(host) : false;
}

function parseDuckDuckGo(doc, baseUrl) {
  const out = [];
  const seen = new Set();
  const blocks = [...doc.querySelectorAll('.result, .results_links, .web-result')].filter((el) => !isAd(el));
  for (const el of blocks) {
    const a = el.querySelector('a.result__a, h2 a, .result__title a');
    if (!a) continue;
    const snippet = el.querySelector('.result__snippet, .result__body .result__snippet');
    const url = absolute(a.getAttribute('href'), baseUrl);
    if (isSearchEngineOwnLink(url, 'duckduckgo')) continue;
    pushResult(out, seen, a.textContent, url, snippet?.textContent);
  }
  if (!out.length) {
    // Markup drift fallback: any heading link inside a "results" region.
    for (const a of doc.querySelectorAll('.results a[href], #links a[href]')) {
      const href = absolute(a.getAttribute('href'), baseUrl);
      if (!/^https?:/i.test(href) || isSearchEngineOwnLink(href, 'duckduckgo')) continue;
      pushResult(out, seen, a.textContent, href, a.parentElement?.textContent);
    }
  }
  return out;
}

function parseBing(doc, baseUrl) {
  const out = [];
  const seen = new Set();
  for (const el of [...doc.querySelectorAll('li.b_algo')].filter((n) => !isAd(n))) {
    const a = el.querySelector('h2 a[href], a[href] h2, h2 a');
    if (!a) continue;
    const snippet = el.querySelector('.b_caption p, .b_lineclamp2, .b_lineclamp3, .b_lineclamp4, p');
    const url = absolute(a.getAttribute('href'), baseUrl);
    if (isSearchEngineOwnLink(url, 'bing')) continue;
    pushResult(out, seen, a.textContent || a.querySelector('h2')?.textContent, url, snippet?.textContent);
  }
  return out;
}

function parseGoogle(doc, baseUrl) {
  const out = [];
  const seen = new Set();
  // Modern Google wraps the heading link in a block with no stable class, so
  // anchor on the <h3> itself and climb to the nearest result container for the
  // snippet. That survives their frequent class churn better than `div.g`.
  for (const h3 of doc.querySelectorAll('h3')) {
    const a = h3.closest('a') || h3.parentElement?.querySelector('a');
    if (!a) continue;
    const block = h3.closest('div.g, div[data-hveid], div.MjjYud') || h3.parentElement?.parentElement;
    if (block && isAd(block)) continue;
    const url = absolute(a.getAttribute('href'), baseUrl);
    if (!/^https?:/i.test(url) || isSearchEngineOwnLink(url, 'google')) continue;
    const snippet =
      block?.querySelector('.VwiC3b, .yXK7lf, .lEBKkf, [data-sncf], span.aCOpRe')?.textContent ||
      block?.textContent;
    pushResult(out, seen, h3.textContent, url, snippet);
  }
  return out;
}

/** Layout fallback shared by all engines. Search result titles are usually
 *  heading links even when the surrounding result classes change. */
function parseHeadingFallback(doc, engine, baseUrl) {
  const out = [];
  const seen = new Set();
  for (const a of doc.querySelectorAll('a[href]')) {
    const heading = a.querySelector('h1,h2,h3,h4') || a.closest('h1,h2,h3,h4');
    if (!heading) continue;
    const url = absolute(a.getAttribute('href'), baseUrl);
    if (!/^https?:/i.test(url) || isSearchEngineOwnLink(url, engine)) continue;
    const block = heading.closest('article,li,div') || heading.parentElement;
    if (block && isAd(block)) continue;
    const snippet = block?.querySelector('p,[class*="snippet"],[class*="caption"]')?.textContent || '';
    pushResult(out, seen, heading.textContent, url, snippet);
  }
  return out;
}

const PARSERS = { duckduckgo: parseDuckDuckGo, bing: parseBing, google: parseGoogle };

/** Turn one engine's HTML into [{title, url, snippet}]. Pure and testable: no
 *  network, no chrome.* — the caller supplies the HTML. */
export function parseSearchResults(engine, html, baseUrl) {
  const parse = PARSERS[engine];
  if (!parse) throw new Error(`Unknown search engine: ${engine}`);
  const DOMParserCtor = globalThis.DOMParser;
  if (!DOMParserCtor) throw new Error('DOMParser is not available in this context');
  const doc = new DOMParserCtor().parseFromString(String(html || ''), 'text/html');
  const resolvedBase = baseUrl || BASE_URLS[engine];
  const results = parse(doc, resolvedBase);
  const text = clean(doc.body?.textContent || '');
  const challenged = !results.length && isSearchChallenge(text);
  if (!results.length && !challenged) results.push(...parseHeadingFallback(doc, engine, resolvedBase));
  return { results, challenged };
}

/* ---------------- reading a result page ---------------- */

const NOISE = 'script,style,noscript,svg,canvas,iframe,nav,aside,footer,header,form,[aria-hidden="true"],.ad,.ads,.advert,[role="navigation"],[role="banner"],[role="complementary"],[role="search"]';
const BLOCKS = 'p,div,section,article,li,tr,h1,h2,h3,h4,h5,h6,blockquote,pre,figcaption,dd,dt';

/** The whole page includes menus, cookie banners and related-links rails; the
 *  answer is in the densest block of text that is not mostly links. Same score
 *  the content script uses, so a page read here and read via read_page agree. */
function pickRoot(doc) {
  const candidates = [...doc.querySelectorAll('article, main, [role="main"], section, div')];
  let best = null;
  let bestScore = -Infinity;
  for (const node of candidates) {
    const len = (node.textContent || '').trim().length;
    if (len < 80) continue;
    let linkLen = 0;
    for (const a of node.querySelectorAll('a')) linkLen += (a.textContent || '').length;
    const score = len * (1 - linkLen / len) - node.querySelectorAll('div').length * 8;
    if (score > bestScore) {
      bestScore = score;
      best = node;
    }
  }
  return best || doc.body;
}

function htmlToText(doc) {
  const root = pickRoot(doc);
  if (!root) return '';
  const clone = root.cloneNode(true);
  clone.querySelectorAll(NOISE).forEach((n) => n.remove());
  // Parsed documents have no layout, so innerText is unavailable and
  // textContent alone runs paragraphs together. A newline after every block
  // element restores the boundaries without needing a renderer.
  for (const el of clone.querySelectorAll(BLOCKS)) el.append('\n');
  return norm(clone.textContent);
}

/** Meta date, when the page publishes one. Recency is a claim the model should
 *  be able to check rather than assume from the snippet. */
function pageDate(doc) {
  const meta = (sel) => doc.querySelector(sel)?.getAttribute('content') || '';
  return clean(
    meta('meta[property="article:published_time"]') ||
      meta('meta[name="date"]') ||
      meta('meta[itemprop="datePublished"]') ||
      doc.querySelector('time[datetime]')?.getAttribute('datetime') ||
      ''
  ).slice(0, 40);
}

/** Decode a body using the charset the server declared, then the one the page
 *  declares, then UTF-8 — falling back to Windows-1252 only when UTF-8 produced
 *  replacement characters (the classic mislabelled European/Vietnamese page). */
function decodeBytes(buf, contentType) {
  const bytes = new Uint8Array(buf);
  const tryDecode = (label) => {
    try {
      return new TextDecoder(label, { fatal: false }).decode(bytes);
    } catch {
      return null;
    }
  };
  let charset = (/charset=["']?([\w-]+)/i.exec(contentType || '') || [])[1] || '';
  if (!charset) {
    const head = new TextDecoder('latin1').decode(bytes.subarray(0, 4096));
    charset =
      (/<meta[^>]+charset=["']?([\w-]+)/i.exec(head) || [])[1] ||
      (/content=["'][^"']*charset=([\w-]+)/i.exec(head) || [])[1] ||
      '';
  }
  let text = charset ? tryDecode(charset) : null;
  if (text == null) text = tryDecode('utf-8');
  if (text && (text.match(/�/g) || []).length > 3) text = tryDecode('windows-1252') || text;
  return text || '';
}

const cut = (text, maxChars) => {
  const t = String(text || '');
  if (t.length <= maxChars) return { text: t, truncated: false };
  return { text: t.slice(0, maxChars), truncated: true };
};

/**
 * Fetch one result page and return its readable text.
 * `fetchImpl` is injectable for the regression suite, like `searchWeb`.
 */
export async function fetchPageText({ url, fetchImpl, timeoutMs = 10000, maxChars = 1400, lang = 'en' } = {}) {
  const doFetch = fetchImpl || globalThis.fetch;
  if (typeof doFetch !== 'function') return { ok: false, url, error: 'No fetch available in this context.' };
  if (!/^https?:/i.test(String(url || ''))) return { ok: false, url, error: 'Not an http(s) URL.' };

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let res;
  try {
    res = await doFetch(url, {
      method: 'GET',
      signal: ctrl.signal,
      credentials: 'omit',
      redirect: 'follow',
      headers: {
        Accept: 'text/html,application/xhtml+xml,application/pdf,text/plain;q=0.9,*/*;q=0.8',
        'Accept-Language': lang ? `${lang},en;q=0.8` : 'en-US,en;q=0.9',
      },
    });
  } catch (e) {
    const why = e?.name === 'AbortError' ? `timed out after ${timeoutMs} ms` : String(e?.message || e);
    return { ok: false, url, error: `could not be opened (${why})` };
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) return { ok: false, url, status: res.status, error: `answered HTTP ${res.status}` };

  let buf;
  try {
    buf = await res.arrayBuffer();
  } catch (e) {
    return { ok: false, url, error: `body could not be read (${String(e?.message || e)})` };
  }
  const bytes = new Uint8Array(buf);
  const type = String(res.headers?.get?.('content-type') || '').toLowerCase();
  const isPdf = type.includes('pdf') || (bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46);

  if (isPdf) {
    let r;
    try {
      r = await extractPdfText(bytes);
    } catch (e) {
      return { ok: false, url, kind: 'pdf', error: `PDF could not be read (${String(e?.message || e)})` };
    }
    if (!r.text || !r.text.trim()) {
      return { ok: false, url, kind: 'pdf', error: 'PDF has no text layer (scans or images only)' };
    }
    const c = cut(norm(r.text), maxChars);
    return { ok: true, url, kind: 'pdf', title: '', chars: r.text.length, text: c.text, truncated: c.truncated };
  }

  const decoded = decodeBytes(buf, type);
  const looksHtml = type.includes('html') || type.includes('xml') || /^\s*<(!doctype|html|head|body)/i.test(decoded);
  if (!looksHtml) {
    const c = cut(norm(decoded), maxChars);
    return { ok: true, url, kind: 'text', title: '', chars: decoded.length, text: c.text, truncated: c.truncated };
  }

  const DOMParserCtor = globalThis.DOMParser;
  if (!DOMParserCtor) return { ok: false, url, error: 'DOMParser is not available in this context' };
  const doc = new DOMParserCtor().parseFromString(decoded, 'text/html');
  const title = clean(doc.querySelector('title')?.textContent || doc.querySelector('h1')?.textContent || '');
  const text = htmlToText(doc);
  if (text.length < 200) {
    // Shell pages ("enable JavaScript") return 200 with almost no text. Saying
    // so lets the model switch to a real tab instead of concluding the page is
    // empty and the topic unverifiable.
    return {
      ok: false,
      url,
      kind: 'html',
      title,
      error: `only ${text.length} characters of text — the page is probably rendered by JavaScript, so open_tab + read_page it`,
    };
  }
  const c = cut(text, maxChars);
  return {
    ok: true,
    url,
    kind: 'html',
    title,
    published: pageDate(doc),
    chars: text.length,
    text: c.text,
    truncated: c.truncated,
  };
}

/* ---------------- the search call ---------------- */

const clampLimit = (n, fallback = 8) => {
  const v = Math.round(Number(n));
  return Number.isFinite(v) ? Math.min(Math.max(v, 1), 20) : fallback;
};

const clampRead = (n, fallback = 2) => {
  if (n === undefined || n === null || n === '') return fallback;
  const v = Math.round(Number(n));
  return Number.isFinite(v) ? Math.min(Math.max(v, 0), 3) : fallback;
};

/** A host that just failed to answer will fail the same way for the next
 *  minute: on a machine with no outside network every call burns the full
 *  timeout, and a model that keeps retrying stalls the whole turn. Remember the
 *  failure per host and refuse immediately instead. Cleared by any success. */
const FAIL_TTL_MS = 60000;
const failedAt = new Map();

const recentFailure = (host, now) => {
  const t = failedAt.get(host);
  if (t == null) return null;
  const age = now - t;
  if (age >= FAIL_TTL_MS) {
    failedAt.delete(host);
    return null;
  }
  return Math.ceil((FAIL_TTL_MS - age) / 1000);
};

/** The same question is usually asked twice in a row — once to look, once to
 *  quote — and every repeat is a chance to get rate-limited. Cached for five
 *  minutes per exact query+options, successes only, small enough that it never
 *  grows without bound in a long side-panel session. */
const CACHE_TTL_MS = 300000;
const CACHE_MAX = 24;
const cache = new Map();

const cacheKey = (p) => [p.engine, p.query, p.limit, p.lang, p.region, p.freshness, p.read].join('\u0000');

const cacheGet = (key, now) => {
  const hit = cache.get(key);
  if (!hit) return null;
  if (now - hit.at >= CACHE_TTL_MS) {
    cache.delete(key);
    return null;
  }
  // Refresh recency so a query in use is not the first to be evicted.
  cache.delete(key);
  cache.set(key, hit);
  return { ...hit.value, cached: true };
};

const cacheSet = (key, value, now) => {
  cache.delete(key);
  cache.set(key, { at: now, value });
  while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
};

async function fetchEngineResults({ engine, query, limit, lang, region, freshness, fetchImpl, timeoutMs, now }) {
  const url = searchUrl(engine, { q: query, limit, lang, region, freshness });
  const host = ENGINE_HOSTS[engine];
  if (typeof fetchImpl !== 'function') return { ok: false, engine, error: 'No fetch available in this context.' };

  const wait = recentFailure(host, now());
  if (wait != null) {
    return {
      ok: false,
      engine,
      error: `${host} did not answer ${wait} s ago either, so this search was not attempted. Do not retry this source during this turn.`,
    };
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let res;
  try {
    res = await fetchImpl(url, {
      method: 'GET',
      signal: ctrl.signal,
      credentials: 'omit',
      redirect: 'follow',
      headers: {
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': lang ? `${lang},en;q=0.8` : 'en-US,en;q=0.9,vi;q=0.8',
      },
    });
  } catch (e) {
    const why = e?.name === 'AbortError' ? `timed out after ${timeoutMs} ms` : String(e?.message || e);
    failedAt.set(host, now());
    return {
      ok: false,
      engine,
      error: `The search request failed (${why}); this machine could not reach ${host}. Do not retry this source during this turn.`,
    };
  } finally {
    clearTimeout(timer);
  }

  // The host answered; subsequent errors concern its response, not connectivity.
  failedAt.delete(host);
  if (!res.ok) return { ok: false, engine, error: `${engine} answered HTTP ${res.status}; it may be refusing automated requests.` };

  let html;
  try {
    html = await res.text();
  } catch (e) {
    return { ok: false, engine, error: `Could not read the response (${String(e?.message || e)}).` };
  }

  let parsed;
  try {
    parsed = parseSearchResults(engine, html, url);
  } catch (e) {
    return { ok: false, engine, error: `Could not parse the results page (${String(e?.message || e)}).` };
  }
  if (parsed.challenged) return { ok: false, engine, error: 'The engine returned a bot check instead of search results.' };
  if (!parsed.results.length) return { ok: false, engine, error: 'No results were found; the page layout may have changed.' };
  return { ok: true, engine, results: parsed.results };
}

function resultIdentity(url) {
  try {
    const u = new URL(url);
    u.hash = '';
    u.hostname = u.hostname.replace(/^www\./i, '').toLowerCase();
    for (const key of [...u.searchParams.keys()]) {
      if (/^(utm_.+|gclid|dclid|fbclid|msclkid|mc_cid|mc_eid)$/i.test(key)) u.searchParams.delete(key);
    }
    u.searchParams.sort();
    return u.href;
  } catch {
    return String(url || '');
  }
}

/** Merge engine rankings with reciprocal-rank fusion. A result that appears
 *  near the top in several independent engines gets promoted naturally. */
function mergeEngineResults(outcomes, limit) {
  const merged = new Map();
  let order = 0;
  for (const outcome of outcomes) {
    if (!outcome.ok) continue;
    outcome.results.forEach((result, index) => {
      const key = resultIdentity(result.url);
      let item = merged.get(key);
      if (!item) {
        item = { ...result, sources: [], rank: 0, order: order++ };
        merged.set(key, item);
      }
      if (!item.sources.includes(outcome.engine)) item.sources.push(outcome.engine);
      item.rank += 1 / (60 + index + 1);
      if (result.snippet && result.snippet.length > (item.snippet || '').length) item.snippet = result.snippet;
    });
  }
  return [...merged.values()]
    .sort((a, b) => b.rank - a.rank || a.order - b.order)
    .slice(0, limit)
    .map(({ rank, order: _order, ...result }) => result);
}

/**
 * Search the client's network. `auto` queries all three engines in parallel
 * and merges their rankings; a named engine preserves single-engine behavior.
 * `fetchImpl`, `now` and `cache:false` are injectable for saved-response checks.
 */
export async function searchWeb({
  query,
  engine = 'auto',
  limit = 8,
  read = 2,
  lang = '',
  region = '',
  freshness = '',
  maxPageChars = 1400,
  fetchImpl,
  timeoutMs = 12000,
  now = Date.now,
  cache: useCache = true,
} = {}) {
  const q = clean(query);
  if (!q) return { ok: false, error: 'query is required.' };
  const name = String(engine || 'auto').toLowerCase().trim();
  if (!SEARCH_MODES.includes(name)) {
    return { ok: false, error: `Unknown search engine "${engine}". Use one of: ${SEARCH_MODES.join(', ')}.` };
  }
  const fresh = String(freshness || '').toLowerCase().trim();
  if (fresh && !FRESHNESS[fresh]) {
    return { ok: false, error: `Unknown freshness "${freshness}". Use one of: ${Object.keys(FRESHNESS).join(', ')}.` };
  }
  const L = langCode(lang);
  const R = regionCode(region);
  const n = clampLimit(limit);
  const readN = clampRead(read);
  const doCache = useCache !== false;
  const key = cacheKey({ engine: name, query: q, limit: n, lang: L, region: R, freshness: fresh, read: readN });
  const hit = doCache ? cacheGet(key, now()) : null;
  if (hit) return hit;

  const doFetch = fetchImpl || globalThis.fetch;
  const engines = name === 'auto' ? SEARCH_ENGINES : [name];
  const outcomes = await Promise.all(engines.map((source) => fetchEngineResults({
    engine: source,
    query: q,
    limit: n,
    lang: L,
    region: R,
    freshness: fresh,
    fetchImpl: doFetch,
    timeoutMs,
    now,
  })));
  const successful = outcomes.filter((outcome) => outcome.ok);
  const results = mergeEngineResults(successful, n);
  if (!results.length) {
    if (name !== 'auto') {
      const failure = outcomes[0];
      return { ok: false, engine: name, query: q, error: `${name}: ${failure.error} Try a different engine; if this was a no-results response, also try a shorter query.` };
    }
    const details = outcomes.map((outcome) => `${outcome.engine}: ${outcome.error}`).join(' ');
    return { ok: false, engine: 'auto', query: q, error: `No search engine returned results. ${details} Do not keep retrying the same search.` };
  }

  const sources = successful.map((outcome) => outcome.engine);
  const engineErrors = outcomes.filter((outcome) => !outcome.ok).map(({ engine: source, error }) => ({ engine: source, error }));
  const qualityWarning = searchQualityWarning(q, results);
  // Read after merging so the pages reflect cross-engine relevance, not the
  // arbitrary order in which one search provider responded.
  if (readN > 0 && !qualityWarning) {
    await Promise.all(results.slice(0, readN).map(async (result) => {
      try {
        result.page = await fetchPageText({ url: result.url, fetchImpl: doFetch, maxChars: maxPageChars, lang: L || 'en' });
      } catch (e) {
        result.page = { ok: false, url: result.url, error: `could not be read (${String(e?.message || e)})` };
      }
    }));
  }

  const value = {
    ok: true,
    engine: name,
    sources,
    engineErrors,
    qualityWarning,
    query: q,
    results,
    count: results.length,
    read: results.filter((result) => result.page?.ok).length,
    note: 'Each result has a title, URL and snippet; the first ones also carry `page`, the text of that page. Snippets and page text can be out of date — if the answer must be current or exact, open the URL with open_tab and read_page it.',
  };
  // A partial auto-search should be retried later so a temporarily blocked
  // engine can contribute when it recovers.
  if (doCache && !engineErrors.length) cacheSet(key, value, now());
  return value;
}
