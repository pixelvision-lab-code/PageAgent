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

  const res = await fetch(joinUrl(baseUrl, '/chat/completions'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(body),
    signal,
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    if (res.status === 400 && VISION_REJECT.test(text)) throw new VisionUnsupportedError(text.slice(0, 2000));
    throw new ApiError(`API error ${res.status}`, res.status, text.slice(0, 2000));
  }
  if (!res.body) throw new ApiError('No response body', 0, '');

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let content = '';
  let reasoning = '';
  const toolAcc = [];
  let finishReason = '';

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
    const choice = json.choices?.[0];
    if (!choice) return;
    if (choice.finish_reason) finishReason = choice.finish_reason;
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

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let nl;
    while ((nl = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      handleLine(line);
    }
  }
  if (buffer.trim()) handleLine(buffer);

  const toolCalls = toolAcc
    .filter(Boolean)
    .map((t, i) => ({
      id: t.id || `call_${Date.now()}_${i}`,
      type: 'function',
      function: { name: t.function.name, arguments: t.function.arguments || '{}' },
    }));

  return { content, reasoning, toolCalls, finishReason };
}
