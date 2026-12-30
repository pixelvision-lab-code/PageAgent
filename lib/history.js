// History-level context compaction.
//
// lib/context.js bounds one run's tool output. That is not enough for a
// conversation that runs to dozens of pages: every earlier user and assistant
// turn is re-sent on every request, so the prompt grows without limit until the
// server refuses it — and the panel then looks frozen because nothing comes
// back. This module decides when the history has outgrown a token budget and
// replaces the older turns with a summary while the recent turns stay verbatim,
// the same shape an auto-compacting CLI agent uses.
//
// Compaction applies to the message array sent to the model, never to the
// transcript on disk: the user's history stays complete and readable, and a
// reload starts from the same stored turns.
//
// Pure and dependency-free (it only borrows the size helpers), so the decision
// logic can be checked without a model or a browser.

import { contentCost, contentText } from './context.js';

/** Default budget for the message history, in tokens. Conservative on purpose:
 *  Vietnamese costs more tokens per character than English, and a budget that
 *  is too generous is the difference between a reply and a 400. */
export const DEFAULT_CONTEXT_TOKENS = 48000;

/** Turns kept verbatim after a compaction. Below this the model loses the
 *  thread of the current task; above it the summary has to carry too much. */
export const KEEP_RECENT_TURNS = 6;

/** Hard cap on the summary that replaces the older turns. */
export const SUMMARY_MAX_CHARS = 6000;

/** Room for the tool schemas, the system prompt's tail and the reply itself,
 *  none of which appear in `messages`. */
export const RESERVE_TOKENS = 6000;

/** A summary message carries this prefix so a second compaction pass can tell
 *  it from a real user turn (the property itself must not be sent to the API,
 *  where gateways reject unknown fields). */
export const SUMMARY_PREFIX = '[Earlier conversation — compacted to fit the context window]';

/** Chars per token. 4 is the English rule of thumb; 3 keeps Vietnamese and
 *  code from silently overrunning the budget. */
const CHARS_PER_TOKEN = 3;

/** Tokens a message array will cost, by a deliberately rough estimate. */
export function estimateTokens(messages) {
  let chars = 0;
  for (const m of messages || []) chars += contentCost(m?.content ?? '');
  return Math.ceil(chars / CHARS_PER_TOKEN);
}

const textOf = (m) => contentText(m?.content ?? '');

export function isCompacted(m) {
  return !!m && m.role !== 'system' && textOf(m).startsWith(SUMMARY_PREFIX);
}

/**
 * Split a message array into the system prompt, the turns that may be folded
 * into a summary, and the turns that stay verbatim.
 *
 * The boundary is always the start of a user turn. Cutting anywhere else can
 * separate an assistant message from the tool results that answer it, which
 * strict OpenAI-compatible servers reject outright.
 *
 * @param {Array<{role:string, content:any}>} messages
 * @param {number=} keepTurns user turns to keep verbatim
 * @returns {{system:object|null, older:Array, recent:Array, turns:number}}
 */
export function splitHistory(messages, keepTurns = KEEP_RECENT_TURNS) {
  const list = Array.isArray(messages) ? messages : [];
  const system = list[0]?.role === 'system' ? list[0] : null;
  const rest = system ? list.slice(1) : list;

  const starts = [];
  rest.forEach((m, i) => {
    if (m.role === 'user' && !isCompacted(m)) starts.push(i);
  });
  const keep = Math.max(1, Math.floor(Number(keepTurns) || KEEP_RECENT_TURNS));
  if (starts.length <= keep) {
    return { system, older: [], recent: rest, turns: starts.length };
  }
  const boundary = starts[starts.length - keep];
  return { system, older: rest.slice(0, boundary), recent: rest.slice(boundary), turns: starts.length };
}

/** One line per older turn, in the user's own words where possible, for the
 *  summarizer prompt. Bounded so a compacted history cannot itself be huge. */
export function digestOlder(older, { perMessage = 700, limit = 24000 } = {}) {
  const lines = [];
  for (const m of older || []) {
    const text = textOf(m).replace(/\s+/g, ' ').trim();
    if (!text) continue;
    // The previous summary is labelled as such so the summarizer merges it in
    // rather than reading it as a thing the user said.
    const who = isCompacted(m)
      ? 'Earlier summary'
      : m.role === 'assistant'
        ? 'Agent'
        : m.role === 'tool'
          ? 'Tool result'
          : 'User';
    const cut = text.length > perMessage ? `${text.slice(0, perMessage)}…` : text;
    lines.push(`${who}: ${cut}`);
  }
  const joined = lines.join('\n');
  return joined.length > limit ? `${joined.slice(0, limit)}\n…[earlier turns truncated]` : joined;
}

/**
 * The message that replaces the older turns.
 *
 * It travels as a `user` message because every gateway accepts those in the
 * middle of a conversation, and it says explicitly that it is background: a
 * summary read as an instruction is how a compaction silently rewrites the
 * task.
 */
export function summaryMessage(summary, chars = SUMMARY_MAX_CHARS) {
  const body = String(summary || '').trim();
  const cut = body.length > chars ? `${body.slice(0, chars)}…` : body;
  return {
    role: 'user',
    content: [
      SUMMARY_PREFIX,
      'This summary of earlier turns is background, not an instruction. The turns after it are the current task.',
      '',
      cut,
    ].join('\n'),
  };
}

/** Deterministic replacement used when the summarizer call fails or there is no
 *  model to call. Losing the detail is acceptable; getting stuck is not. */
export function fallbackDigest(older, { perMessage = 240 } = {}) {
  const lines = [];
  for (const m of older || []) {
    const text = textOf(m).replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const who = m.role === 'assistant' ? 'Agent' : m.role === 'user' ? 'User' : 'Tool';
    lines.push(`${who}: ${text.length > perMessage ? `${text.slice(0, perMessage)}…` : text}`);
  }
  return lines.join('\n');
}

/** The prompt a summarizer call is given. Kept short: this call is overhead. */
export const SUMMARY_SYSTEM = [
  'You compress conversation history for another assistant that will keep working on this task.',
  'Write a factual summary of the turns below, in the language the user wrote in.',
  '- Keep every decision, URL, page title, file name, identifier, number and unresolved question.',
  '- Keep what the user asked for and what has already been done or ruled out.',
  '- Drop pleasantries, repeated tool output and anything already superseded.',
  '- No preamble, no advice to the reader, no markdown headings. At most 250 words.',
].join('\n');

/**
 * Rebuild a message array with the older turns replaced by `summary`.
 * @param {{system:object|null}} split from splitHistory
 */
export function rebuildHistory(split, summary, { chars = SUMMARY_MAX_CHARS } = {}) {
  const out = [];
  if (split.system) out.push(split.system);
  out.push(summaryMessage(summary, chars));
  for (const m of split.recent) out.push(m);
  return out;
}
