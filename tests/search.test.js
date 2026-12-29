import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isSearchChallenge,
  searchQualityWarning,
  unwrapSearchRedirect,
} from '../lib/search.js';
import { openRouterSearchTools, streamChat } from '../lib/api.js';

test('recognizes DuckDuckGo and Google bot/interstitial pages', () => {
  assert.equal(isSearchChallenge('Unfortunately, bots use DuckDuckGo too. Select all squares containing a duck.'), true);
  assert.equal(isSearchChallenge('Please click here if you are not redirected within a few seconds.'), true);
  assert.equal(isSearchChallenge('No results found for this query.'), false);
});

test('unwraps Bing, DuckDuckGo, and Google outbound links', () => {
  const destination = 'https://developer.chrome.com/docs/extensions/reference/api/sidePanel';
  const encoded = Buffer.from(destination).toString('base64url');
  assert.equal(
    unwrapSearchRedirect(`https://www.bing.com/ck/a?u=a1${encoded}&ntb=1`),
    destination,
  );
  assert.equal(
    unwrapSearchRedirect(`https://duckduckgo.com/l/?uddg=${encodeURIComponent(destination)}`),
    destination,
  );
  assert.equal(
    unwrapSearchRedirect(`https://www.google.com/url?q=${encodeURIComponent(destination)}&sa=U`),
    destination,
  );
});

test('flags off-topic results but leaves relevant and short queries alone', () => {
  const offTopic = [{
    title: 'Google Chrome - Download the Fast, Secure Browser',
    url: 'https://www.google.com/chrome/',
    snippet: 'Get Chrome for your computer and phone.',
  }];
  const relevant = [{
    title: 'Chrome Developers: Side panel API in Manifest V3 extensions',
    url: 'https://developer.chrome.com/docs/extensions/reference/api/sidePanel',
    snippet: 'Use the side panel API in your Chrome extension.',
  }];

  assert.match(searchQualityWarning('Chrome extension Manifest V3 side panel', offTopic), /possibly off-topic/);
  assert.match(searchQualityWarning('Tìm tài liệu về Chrome extension Manifest V3', offTopic), /possibly off-topic/);
  assert.equal(searchQualityWarning('Chrome extension Manifest V3 side panel', relevant), '');
  assert.equal(searchQualityWarning('Chrome', offTopic), '');
});

test('OpenRouter search fallback is opt-in, endpoint-scoped, and cost-capped', () => {
  assert.deepEqual(openRouterSearchTools('https://openrouter.ai/api/v1', false), []);
  assert.deepEqual(openRouterSearchTools('https://example.com/api/v1', true), []);
  const [tool] = openRouterSearchTools('https://openrouter.ai/api/v1/', true);
  assert.equal(tool.type, 'openrouter:web_search');
  assert.equal(tool.parameters.engine, 'exa');
  assert.equal(tool.parameters.max_uses, 1);
  assert.equal(tool.parameters.max_total_results, 5);
});

test('streamChat sets a one-call server-tool budget without dropping client tools', async () => {
  const originalFetch = globalThis.fetch;
  let request;
  globalThis.fetch = async (_url, options) => {
    request = JSON.parse(options.body);
    return new Response(
      'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":null}]}\n\n' +
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n' +
      'data: [DONE]\n\n',
      { headers: { 'Content-Type': 'text/event-stream' } },
    );
  };

  try {
    await streamChat({
      baseUrl: 'https://openrouter.ai/api/v1',
      apiKey: 'test-key',
      model: 'test/model',
      messages: [{ role: 'user', content: 'test' }],
      tools: [
        { type: 'function', function: { name: 'web_search', parameters: { type: 'object' } } },
        ...openRouterSearchTools('https://openrouter.ai/api/v1', true),
      ],
    });
    assert.equal(request.max_tool_calls, 1);
    assert.equal(request.tools.length, 2);
    assert.equal(request.tools[0].function.name, 'web_search');
    assert.equal(request.tools[1].type, 'openrouter:web_search');
  } finally {
    globalThis.fetch = originalFetch;
  }
});
