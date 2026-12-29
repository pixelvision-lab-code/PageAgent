// Context budget for a long agent run.
//
// Every tool result goes back to the model as a `tool` message, and a run can be
// hundreds of steps. Older outputs are cut down to a stub; the recent ones are
// kept verbatim only while they fit a character budget, so raising maxPageChars
// to its 1,000,000 maximum cannot turn six old tool results into more context
// than the model accepts.
//
// A tool result can be a plain string or an array of parts (text + image_url,
// used when the agent takes a screenshot). Images are counted as a fixed
// equivalent because their real cost is in pixels, not characters, and a page
// of base64 would otherwise look free.
//
// Pure and dependency-free so it can be checked without a browser.

export const OLD_OUTPUT_CHARS = 400;
export const MIN_RECENT_BUDGET = 20000;
/** Rough cost of one image part, in characters, for budget purposes. */
export const IMAGE_COST_CHARS = 6000;

const isImagePart = (p) => p && p.type === 'image_url';

/** Text of a message whose content may be a string or an array of parts. */
export function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((p) => p?.type === 'text')
    .map((p) => p.text || '')
    .join('\n');
}

/** Size of a message for budget purposes, counting images at a flat cost. */
export function contentCost(content) {
  if (typeof content === 'string') return content.length;
  if (!Array.isArray(content)) return 0;
  return content.reduce((a, p) => a + (isImagePart(p) ? IMAGE_COST_CHARS : (p?.text || '').length), 0);
}

/**
 * Replace a message's content with a shortened text stub, dropping any images.
 * Idempotent enough to be safe to call on an already-compacted message.
 */
function stub(message, chars) {
  const text = contentText(message.content);
  const hadImage = Array.isArray(message.content) && message.content.some(isImagePart);
  const cut = text.length > chars;
  const kept = cut ? text.slice(0, chars) : text;
  const markers = [cut ? '…[older tool output truncated]' : '', hadImage ? '…[image dropped from older step]' : '']
    .filter(Boolean)
    .join('\n');
  return { ...message, content: markers ? `${kept}\n${markers}` : kept };
}

/**
 * @param {Array<{role:string, content:any}>} messages mutated in place
 * @param {{keepLast?:number, budget?:number}} opts
 * @returns {Array} the same array
 */
export function compactHistory(messages, { keepLast = 6, budget = MIN_RECENT_BUDGET } = {}) {
  const toolIdx = [];
  messages.forEach((m, i) => {
    if (m.role === 'tool') toolIdx.push(i);
  });
  const recent = toolIdx.slice(Math.max(0, toolIdx.length - keepLast));
  const cap = Math.max(MIN_RECENT_BUDGET, Number(budget) || 0);

  // Newest first, so a burst of big outputs keeps the ones the model is most
  // likely to still need. The newest is always kept even if it alone exceeds
  // the budget — truncating the result of the step that just ran would leave
  // the model unable to see what it just did.
  const keep = new Set();
  let used = 0;
  for (const i of [...recent].reverse()) {
    const cost = contentCost(messages[i].content);
    if (keep.size && used + cost > cap) continue;
    used += cost;
    keep.add(i);
  }

  for (const i of toolIdx) {
    if (keep.has(i)) continue;
    const m = messages[i];
    if (contentCost(m.content) > OLD_OUTPUT_CHARS) {
      messages[i] = stub(m, OLD_OUTPUT_CHARS);
    }
  }
  return messages;
}

/**
 * Keep at most `max` images in the conversation, oldest dropped first.
 *
 * A screenshot stays in history forever otherwise: every later turn re-sends
 * it, so a ten-step run with three screenshots pays for those images on every
 * remaining step. The newest ones are the ones the model is actually reasoning
 * about. Dropped images leave a text marker so the transcript stays readable.
 */
export function trimImages(messages, max = 2) {
  const slots = [];
  messages.forEach((m, i) => {
    if (Array.isArray(m.content) && m.content.some(isImagePart)) slots.push(i);
  });
  const drop = slots.slice(0, Math.max(0, slots.length - max));
  for (const i of drop) {
    const m = messages[i];
    const text = contentText(m.content);
    messages[i] = {
      ...m,
      content: `${text}\n…[earlier screenshot dropped from context to save tokens]`.trim(),
    };
  }
  return messages;
}
