import assert from 'node:assert/strict';
import test from 'node:test';
import { ApiError, VisionUnsupportedError, listModels, streamChat } from '../lib/api.js';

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

