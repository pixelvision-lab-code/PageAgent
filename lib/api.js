// Streaming client for OpenAI-compatible /chat/completions endpoints.
// Supports tool calls, reasoning_content deltas, and AbortSignal.

export class ApiError extends Error {
  constructor(message, status, body) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.body = body;
  }
}

/** The server refused this request because a model cannot take images. */
export class VisionUnsupportedError extends ApiError {
  constructor(body) {
    super('This model does not accept images', 400, body);
    this.name = 'VisionUnsupportedError';
  }
}

const VISION_REJECT = /only supports text input|unsupported content type '?image|image_url.*not supported|does not support (?:image|vision)/i;

/** How long the stream may go without producing a byte before the request is
 *  abandoned. A request that hangs used to wait forever, and the panel showed
 *  the typing dots with nothing behind them. The timer resets on every chunk,
 *  so a long generation is never cut off — only a silent one. */
export const DEFAULT_TIMEOUT_MS = 90000;

/** Errors that mean "the request does not fit the model's context window".
 *  Gateways word this many ways and some put it in a streamed frame rather
 *  than an HTTP status, so the text is the only reliable signal. */
const CONTEXT_OVERFLOW_RE = /context[_ ]length[_ ]exceeded|maximum context length|context window|too many tokens|prompt is too long|input is too long|tokens in the request|reduce the length of the messages/i;

export function isContextOverflowError(error) {
  const parts = [error?.message, error?.body, error?.code].filter(Boolean).map(String);
  return CONTEXT_OVERFLOW_RE.test(parts.join('\n'));
}

/** A gateway that streams an error object instead of a completion. */
function streamedError(payload) {
  const e = payload.error;
  if (!e) return null;
  const message = typeof e === 'string' ? e : e.message || JSON.stringify(e).slice(0, 500);
  const code = typeof e === 'object' ? e.code || e.type || '' : '';
  const err = new ApiError(`API stream error: ${message || code || 'unknown'}`, 400, message);
  err.code = code;
  return err;
}

function joinUrl(base, path) {
  return base.replace(/\/+$/, '') + (path.startsWith('/') ? path : '/' + path);
}

/** OpenRouter's server-side search is a paid fallback; expose it only after the
 *  user explicitly opts in and the configured endpoint is OpenRouter itself. */
export function openRouterSearchTools(baseUrl, enabled = false) {
  if (!enabled) return [];
  try {
    const url = new URL(baseUrl);
    if (
      url.protocol !== 'https:' ||
      url.hostname.toLowerCase() !== 'openrouter.ai' ||
      url.pathname.replace(/\/+$/, '') !== '/api/v1'
    ) return [];
  } catch {
    return [];
  }
  return [{
    type: 'openrouter:web_search',
    parameters: {
      engine: 'exa',
      max_results: 5,
      max_total_results: 5,
      max_uses: 1,
      search_context_size: 'medium',
    },
  }];
}

export async function listModels({ baseUrl, apiKey }) {
  const res = await fetch(joinUrl(baseUrl, '/models'), {
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  if (!res.ok) {
    throw new ApiError(`List models failed (${res.status})`, res.status, await res.text());
  }
  const json = await res.json();
  const ids = (json.data || []).map((m) => m.id).filter(Boolean);
  return ids.sort();
}

function mergeToolCallDelta(acc, delta, index) {
  if (!acc[index]) {
    acc[index] = { id: '', type: 'function', function: { name: '', arguments: '' } };
  }
  const slot = acc[index];
  if (delta.id) slot.id = delta.id;
  if (delta.function?.name) slot.function.name += delta.function.name;
  if (delta.function?.arguments) slot.function.arguments += delta.function.arguments;
  return acc;
}

/**
 * Streams a chat completion.
 * @param {object} opts
 * @param {string} opts.baseUrl
 * @param {string} opts.apiKey
 * @param {string} opts.model
 * @param {Array}  opts.messages
 * @param {Array=} opts.tools
 * @param {number=} opts.temperature
 * @param {AbortSignal=} opts.signal
 * @param {number=} opts.timeoutMs  silence allowed between chunks; 0 disables
 * @param {(evt:object)=>void} opts.onDelta  receives {content?, reasoning?, toolCalls?}
 * @returns {Promise<{content:string, reasoning:string, toolCalls:Array, finishReason:string}>}
 */
export async function streamChat(opts) {
  const {
    baseUrl,
    apiKey,
    model,
    messages,
    tools,
    temperature,
    signal,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    onDelta = () => {},
    extraBody = {},
  } = opts;

  const body = {
    model,
    messages,
    stream: true,
    temperature: temperature ?? 0.7,
    ...extraBody,
  };
  if (tools?.length) {
    body.tools = tools;
    if (body.tool_choice == null) body.tool_choice = 'auto';
    if (tools.some((tool) => tool.type === 'openrouter:web_search')) body.max_tool_calls = 1;
  }

  // The user's Stop must still win: the caller's signal is handed to fetch, and
  // the timeout only aborts its own controller. The read loop also races the
  // timer, so a transport that ignores the abort (a proxy holding the socket
  // open) cannot keep a silent request alive forever.
  const timeout = new AbortController();
  let timedOut = false;
  let timer = null;
  let onSilence = null;
  const silence = () => {
    // The user pressing Stop is not a timeout: if their signal is already
    // aborted, leave `timedOut` false so the caller still reports "stopped".
    if (signal?.aborted) return;
    timedOut = true;
    timeout.abort();
    // Unblocks a read() the abort did not settle.
    onSilence?.();
  };
  const arm = () => {
    if (!(timeoutMs > 0)) return;
    clearTimeout(timer);
    timer = setTimeout(silence, timeoutMs);
  };
  const disarm = () => clearTimeout(timer);
  arm();

  const silenceError = () =>
    new ApiError(`The model stopped sending data for ${Math.round(timeoutMs / 1000)}s.`, 0, '');

  const res = await fetch(joinUrl(baseUrl, '/chat/completions'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(body),
    signal: signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal,
  }).catch((e) => {
    disarm();
    // A timeout must not look like the user pressing Stop.
    if (timedOut) throw new ApiError(`No response from the model for ${Math.round(timeoutMs / 1000)}s. Check the endpoint, or raise the timeout.`, 0, '');
    throw e;
  });

  if (!res.ok) {
    disarm();
    const text = await res.text().catch(() => '');
    if (res.status === 400 && VISION_REJECT.test(text)) throw new VisionUnsupportedError(text.slice(0, 2000));
    throw new ApiError(`API error ${res.status}`, res.status, text.slice(0, 2000));
  }
  if (!res.body) {
    disarm();
    throw new ApiError('No response body', 0, '');
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let content = '';
  let reasoning = '';
  const toolAcc = [];
  let finishReason = '';
  /** First error frame seen, thrown after the body closes. A gateway that sends
   *  `{"error": …}` instead of a completion used to end the turn with empty
   *  content, which the panel drew as nothing at all. */
  let streamError = null;

  const handleLine = (line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) return;
    const payload = trimmed.slice(5).trim();
    if (!payload || payload === '[DONE]') return;
    let json;
    try {
      json = JSON.parse(payload);
    } catch {
      return;
    }
    const err = streamedError(json);
    if (err) {
      if (!streamError) streamError = err;
      return;
    }
    const choice = json.choices?.[0];
    if (!choice) return;
    if (choice.finish_reason) finishReason = choice.finish_reason;
    if (choice.error && !streamError) streamError = streamedError({ error: choice.error });
    const delta = choice.delta || {};
    const evt = {};

    if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
      reasoning += delta.reasoning_content;
      evt.reasoning = delta.reasoning_content;
    }
    if (typeof delta.reasoning === 'string' && delta.reasoning) {
      reasoning += delta.reasoning;
      evt.reasoning = delta.reasoning;
    }
    if (typeof delta.content === 'string' && delta.content) {
      content += delta.content;
      evt.content = delta.content;
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        mergeToolCallDelta(toolAcc, tc, tc.index ?? 0);
      }
      evt.toolCalls = toolAcc;
    }
    if (Object.keys(evt).length) onDelta(evt);
  };

  // Only a silence timeout is reported as such. The user's own Stop (or a
  // network error after partial data) is re-thrown like before — the caller
  // knows how to show an abort.
  try {
    while (true) {
      // Race the read against the silence timer: an abort that the transport
      // ignores would otherwise leave this awaiting a promise nobody settles.
      const read = reader.read();
      const raced = await new Promise((resolve, reject) => {
        onSilence = () => reject(silenceError());
        read.then(resolve, reject);
      }).finally(() => {
        onSilence = null;
      });
      const { done, value } = raced;
      if (done) break;
      // A chunk arrived: the endpoint is alive, so the silence timer starts over.
      arm();
      buffer += decoder.decode(value, { stream: true });
      let nl;
      while ((nl = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        handleLine(line);
      }
    }
  } catch (e) {
    if (timedOut) throw e?.status === 0 ? e : silenceError();
    throw e;
  } finally {
    disarm();
    onSilence = null;
  }
  if (buffer.trim()) handleLine(buffer);

  // A streamed error only counts if the turn produced nothing usable: some
  // gateways send a warning-shaped error alongside a real answer.
  if (streamError && !content && !toolAcc.length) throw streamError;

  const toolCalls = toolAcc
    .filter(Boolean)
    .map((t, i) => ({
      id: t.id || `call_${Date.now()}_${i}`,
      type: 'function',
      function: { name: t.function.name, arguments: t.function.arguments || '{}' },
    }));

  return { content, reasoning, toolCalls, finishReason };
}