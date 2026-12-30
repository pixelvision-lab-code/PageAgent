import assert from 'node:assert/strict';
import test from 'node:test';
import { ApiError, VisionUnsupportedError, isContextOverflowError, listModels, streamChat } from '../lib/api.js';

const originalFetch = globalThis.fetch;
const setFetch = (fn) => { globalThis.fetch = fn; };
const resetFetch = () => { globalThis.fetch = originalFetch; };

test('listModels reads and sorts model IDs from an OpenAI-compatible endpoint', async () => {
  let request;
  setFetch(async (url, options) => {
    request = { url, options };
    return new Response(JSON.stringify({ data: [{ id: 'z-model' }, { id: 'a-model' }, {}] }), { status: 200 });
  });
  try {
    assert.deepEqual(await listModels({ baseUrl: 'https://api.example.test/v1/', apiKey: 'test-key' }), ['a-model', 'z-model']);
    assert.equal(request.url, 'https://api.example.test/v1/models');
    assert.equal(request.options.headers.Authorization, 'Bearer test-key');
  } finally { resetFetch(); }
});

test('streamChat parses split SSE data, reasoning, content and fragmented tool calls', async () => {
  const lines = [
    { choices: [{ delta: { reasoning_content: 'plan ' } }] },
    { choices: [{ delta: { content: 'Searching ' } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'web_', arguments: '{"query":' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'search', arguments: '"test"}' } }] }, finish_reason: 'tool_calls' }] },
  ];
  const bytes = new TextEncoder().encode(lines.map((line) => `data: ${JSON.stringify(line)}\n\n`).join('') + 'data: [DONE]\n\n');
  const chunks = [bytes.slice(0, 31), bytes.slice(31, 93), bytes.slice(93)];
  let request;
  setFetch(async (_url, options) => {
    request = JSON.parse(options.body);
    return new Response(new ReadableStream({
      start(controller) { for (const chunk of chunks) controller.enqueue(chunk); controller.close(); },
    }), { headers: { 'Content-Type': 'text/event-stream' } });
  });
  try {
    const events = [];
    const result = await streamChat({
      baseUrl: 'https://api.example.test/v1', apiKey: 'test-key', model: 'test/model', temperature: 0.2,
      messages: [{ role: 'user', content: 'find something' }], tools: [{ type: 'function', function: { name: 'web_search' } }],
      extraBody: { reasoning_effort: 'low' }, onDelta: (event) => events.push(event),
    });
    assert.equal(result.content, 'Searching ');
    assert.equal(result.reasoning, 'plan ');
    assert.equal(result.finishReason, 'tool_calls');
    assert.deepEqual(result.toolCalls, [{ id: 'call_1', type: 'function', function: { name: 'web_search', arguments: '{"query":"test"}' } }]);
    assert.ok(events.some((event) => event.reasoning === 'plan '));
    assert.equal(request.tool_choice, 'auto');
    assert.equal(request.reasoning_effort, 'low');
    assert.equal(request.temperature, 0.2);
  } finally { resetFetch(); }
});

test('streamChat reports HTTP errors and identifies unsupported image input', async () => {
  setFetch(async () => new Response('unsupported content type image_url', { status: 400 }));
  try {
    await assert.rejects(streamChat({ baseUrl: 'https://api.example.test/v1', apiKey: 'test', model: 'm', messages: [] }), VisionUnsupportedError);
  } finally { resetFetch(); }

  setFetch(async () => new Response('bad key', { status: 401 }));
  try {
    await assert.rejects(
      streamChat({ baseUrl: 'https://api.example.test/v1', apiKey: 'test', model: 'm', messages: [] }),
      (error) => error instanceof ApiError && error.status === 401 && error.body === 'bad key',
    );
  } finally { resetFetch(); }
});

test('streamChat returns a clear error when the endpoint omits an SSE body', async () => {
  setFetch(async () => new Response(null, { status: 200 }));
  try {
    await assert.rejects(
      streamChat({ baseUrl: 'https://api.example.test/v1', apiKey: 'test', model: 'm', messages: [] }),
      (error) => error instanceof ApiError && /No response body/.test(error.message),
    );
  } finally { resetFetch(); }
});

test('streamChat throws a streamed error frame instead of returning empty content', async () => {
  const body = 'data: {"error":{"message":"This model\'s maximum context length is 65536 tokens","code":"context_length_exceeded"}}\n\ndata: [DONE]\n\n';
  setFetch(async () => new Response(body, { headers: { 'Content-Type': 'text/event-stream' } }));
  try {
    await assert.rejects(
      streamChat({ baseUrl: 'https://api.example.test/v1', apiKey: 'test', model: 'm', messages: [] }),
      (error) => {
        assert.ok(error instanceof ApiError);
        assert.match(error.message, /maximum context length/);
        assert.equal(isContextOverflowError(error), true);
        return true;
      },
    );
  } finally { resetFetch(); }
});

test('streamChat keeps an answer that arrives alongside a warning-shaped error frame', async () => {
  const body =
    'data: {"error":{"message":"rate limit notice"}}\n\n' +
    'data: {"choices":[{"delta":{"content":"real answer"}}]}\n\n' +
    'data: [DONE]\n\n';
  setFetch(async () => new Response(body, { headers: { 'Content-Type': 'text/event-stream' } }));
  try {
    const result = await streamChat({ baseUrl: 'https://api.example.test/v1', apiKey: 'test', model: 'm', messages: [] });
    assert.equal(result.content, 'real answer');
  } finally { resetFetch(); }
});

test('isContextOverflowError recognises the wordings gateways use', () => {
  const yes = [
    { message: 'context_length_exceeded' },
    { body: 'This model\'s maximum context length is 4096 tokens' },
    { message: 'API error 400', body: 'prompt is too long: 200000 tokens > 128000 maximum' },
    { message: 'reduce the length of the messages' },
  ];
  const no = [
    { message: 'API error 401' },
    { message: 'This model does not accept images' },
    new Error('network down'),
  ];
  for (const e of yes) assert.equal(isContextOverflowError(e), true, JSON.stringify(e));
  for (const e of no) assert.equal(isContextOverflowError(e), false, JSON.stringify(e));
});

test('streamChat abandons a silent stream after timeoutMs and does not report it as a stop', async () => {
  // A body that never yields: the read() promise stays pending forever.
  setFetch(async () => new Response(new ReadableStream({ start() {} }), { headers: { 'Content-Type': 'text/event-stream' } }));
  try {
    await assert.rejects(
      streamChat({ baseUrl: 'https://api.example.test/v1', apiKey: 'test', model: 'm', messages: [], timeoutMs: 60 }),
      (error) => {
        assert.ok(error instanceof ApiError);
        assert.equal(error.name, 'ApiError');
        assert.equal(error.status, 0);
        assert.match(error.message, /stopped sending data/);
        return true;
      },
    );
  } finally { resetFetch(); }
});

test('streamChat resets the silence timer while chunks keep arriving', async () => {
  // Chunks every 40ms for ~200ms, with a timeout of 120ms: a timer armed once
  // would fire, a timer reset per chunk does not.
  setFetch(async () => {
    const enc = new TextEncoder();
    let i = 0;
    return new Response(new ReadableStream({
      async pull(controller) {
        if (i === 5) { controller.close(); return; }
        i += 1;
        await new Promise((r) => setTimeout(r, 40));
        controller.enqueue(enc.encode(`data: {"choices":[{"delta":{"content":"${i}"}}]}\n\n`));
      },
    }), { headers: { 'Content-Type': 'text/event-stream' } });
  });
  try {
    const result = await streamChat({ baseUrl: 'https://api.example.test/v1', apiKey: 'test', model: 'm', messages: [], timeoutMs: 120 });
    assert.equal(result.content, '12345');
  } finally { resetFetch(); }
});

