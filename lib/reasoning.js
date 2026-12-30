// Maps the "thinking level" the user picks to what is actually sent to the
// endpoint. Kept separate from api.js so the mapping can be tested without a
// network call, and so there is one place to change when a gateway wants a
// different knob.
//
// Measured against this gateway (see README; do not trust it blindly on another):
//   chat_template_kwargs.thinking = false  -> zero reasoning on deepseek, kimi and
//                                             minimax; glm-latest ignores it and
//                                             even reasons longer
//   reasoning_effort                       -> ordered on deepseek (low < medium) and
//                                             kimi, but inverted on glm-latest, where
//                                             effort "none" also hangs past 60s
// Sending both is deliberate: models that understand effort use it, models that do
// not still get the template flag, and unknown keys are ignored rather than 400'd.
// "off" therefore is not a guarantee on every model — only on the ones above.
//
// Measured 2026-12 on deepseek-flash-latest through this gateway, thinking off:
// reasoning_tokens was 0 at every max_tokens from "unset" to 16000, over six
// runs. A raised cap does not bring reasoning back; it only gives the visible
// answer more room. Where it does matter is truncation — a hard question
// answered at cap 1200 finished with finish_reason "length", at 4000 it
// finished cleanly. Hence the 2000 default below.

export const LEVELS = ['off', 'low', 'medium', 'high'];

export function normaliseLevel(v) {
  return LEVELS.includes(v) ? v : 'medium';
}

/**
 * The extra body fields for a level.
 * @param {string} level
 * @returns {object} fields to spread into the request body (never null)
 */
export function reasoningBody(level) {
  const lvl = normaliseLevel(level);
  if (lvl === 'off') return { chat_template_kwargs: { thinking: false } };
  return {
    reasoning_effort: lvl,
    // Explicit "on": glm-latest keeps thinking even when asked not to, and some
    // models stay disabled if the template flag was ever sent false.
    chat_template_kwargs: { thinking: true },
  };
}

/**
 * Preamble added to the system prompt at the "off" level.
 *
 * A model with the thinking switch off does not become terse — it still
 * deliberates, just out loud in its visible answer, looping over options and
 * hedging. Two things shorten that: telling it the deliberation is not wanted,
 * and taking away the room to ramble (a hard output cap in the request).
 *
 * Returned only when the level is off, so a thinking model keeps its full
 * reasoning budget.
 */
export const NO_THINKING_RULES = [
  'Do not deliberate in the answer. Decide from what you already have and act.',
  '- No restating the task, no weighing options aloud, no "let me think", no plan you then repeat.',
  '- One or two sentences per tool step, at most. The tool result is the progress report.',
  '- If something is genuinely ambiguous, ask once with the single question that unblocks you — do not speculate about what the answer might be.',
  '- When the task is done, report it in a few lines. Do not narrate what you were about to do.',
].join('\n');

/** The system-prompt preamble for a level ('' when the level is not off). */
export function reasoningPrompt(level) {
  return normaliseLevel(level) === 'off' ? NO_THINKING_RULES : '';
}

/** Output-token cap for the request, or undefined to leave the server's
 *  default alone. "off" gets a cap because an uncapped model without the
 *  thinking switch tends to fill the whole allowance with visible rumination.
 *
 *  2000 is measured, not guessed (deepseek-flash-latest): with thinking off the
 *  visible answer settles around 300–1100 completion tokens, so 1200 clipped a
 *  long report (`finish_reason: length`) while 2000 leaves room and still stops
 *  a rambling reply. A tool call costs ~22 tokens, so the cap never threatens
 *  the agent loop. Raise only if a genuinely long final report is being cut. */
export function reasoningMaxTokens(level, { off = 2000 } = {}) {
  return normaliseLevel(level) === 'off' ? off : undefined;
}

/** True when the server stopped the answer because it hit a token cap. The
 *  panel says so instead of presenting a clipped reply as complete. */
export function isTruncatedByLength(finishReason) {
  return String(finishReason || '').toLowerCase() === 'length';
}
