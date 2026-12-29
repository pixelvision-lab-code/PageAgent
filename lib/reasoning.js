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
