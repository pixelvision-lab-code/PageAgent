import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_CONTEXT_TOKENS,
  KEEP_RECENT_TURNS,
  SUMMARY_PREFIX,
  digestOlder,
  estimateTokens,
  fallbackDigest,
  isCompacted,
  rebuildHistory,
  splitHistory,
  summaryMessage,
} from '../lib/history.js';

const user = (t) => ({ role: 'user', content: t });
const asst = (t) => ({ role: 'assistant', content: t });

/** n user/assistant pairs, each `size` chars, prefixed by a system message. */
const conversation = (n, size = 100) => {
  const out = [{ role: 'system', content: 'sys' }];
  for (let i = 0; i < n; i++) {
    out.push(user(`u${i} ${'a'.repeat(size)}`));
    out.push(asst(`a${i} ${'b'.repeat(size)}`));
  }
  return out;
};

test('estimateTokens is a rough chars/3 count and grows with content', () => {
  const short = [{ role: 'user', content: 'hello' }];
  const long = [{ role: 'user', content: 'hello'.repeat(100) }];
  assert.equal(estimateTokens(short), Math.ceil(5 / 3));
  assert.ok(estimateTokens(long) > estimateTokens(short));
  assert.equal(estimateTokens([]), 0);
  // An image part counts at a flat cost, not as zero, or screenshots look free.
  const withImage = [{ role: 'user', content: [{ type: 'text', text: 'x' }, { type: 'image_url', image_url: {} }] }];
  assert.ok(estimateTokens(withImage) > 1000);
});

test('splitHistory keeps the most recent user turns verbatim and folds the rest', () => {
  const msgs = conversation(10);
  const split = splitHistory(msgs, 4);
  assert.equal(split.system.role, 'system');
  assert.equal(split.older.length, 12); // 6 user turns x 2 messages
  assert.equal(split.recent.length, 8); // 4 user turns x 2 messages
  assert.equal(split.recent[0].role, 'user');
  assert.match(split.recent[0].content, /^u6 /);
  assert.equal(split.turns, 10);
});

test('splitHistory never cuts inside a tool exchange', () => {
  const msgs = [
    { role: 'system', content: 'sys' },
    user('old task'),
    asst('old answer'),
    user('new task'),
    { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'snapshot', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: 'result' },
    asst('done'),
  ];
  const split = splitHistory(msgs, 1);
  assert.equal(split.recent[0].role, 'user');
  assert.equal(split.recent[0].content, 'new task');
  // The tool call and its result stay together in the recent half.
  assert.ok(split.recent.some((m) => m.role === 'tool'));
  assert.equal(split.older.length, 2);
});

test('splitHistory returns everything as recent when the conversation is short', () => {
  const msgs = [{ role: 'system', content: 'sys' }, user('a'), asst('b')];
  const split = splitHistory(msgs, KEEP_RECENT_TURNS);
  assert.equal(split.older.length, 0);
  assert.equal(split.recent.length, 2);
  assert.equal(split.turns, 1);
});

test('splitHistory does not treat a compaction summary as a user turn', () => {
  const msgs = [
    { role: 'system', content: 'sys' },
    summaryMessage('earlier summary'),
    user('first ask'),
    asst('first reply'),
    user('now'),
    asst('reply'),
  ];
  const split = splitHistory(msgs, 1);
  // Only the two real user turns count; the summary is not one of them.
  assert.equal(split.turns, 2);
  assert.equal(split.recent.length, 2);
  assert.equal(split.recent[0].content, 'now');
  // The summary stays in the older half, where the next fold will replace it.
  assert.equal(isCompacted(split.older[0]), true);
  assert.equal(split.older.length, 3);
});

test('summaryMessage is marked, bounded and carries the summary text', () => {
  const m = summaryMessage('the summary', 500);
  assert.equal(m.role, 'user');
  assert.ok(m.content.startsWith(SUMMARY_PREFIX));
  assert.match(m.content, /background, not an instruction/);
  assert.match(m.content, /the summary/);
  const long = summaryMessage('x'.repeat(1000), 100);
  assert.ok(long.content.length < 400);
  assert.match(long.content, /…$/);
});

test('rebuildHistory keeps the system prompt first and the recent turns intact', () => {
  const msgs = conversation(8);
  const split = splitHistory(msgs, 2);
  const out = rebuildHistory(split, 'summary text');
  assert.equal(out[0].role, 'system');
  assert.ok(isCompacted(out[1]));
  assert.match(out[1].content, /summary text/);
  assert.equal(out.length, 2 + split.recent.length);
  // The recent turns are the same objects, untouched.
  assert.equal(out[out.length - 1], split.recent[split.recent.length - 1]);
});

test('digestOlder and fallbackDigest label speakers and bound their output', () => {
  const older = [user('please open the page'), asst('I opened example.test'), { role: 'tool', content: 'page text' }];
  const digest = digestOlder(older, { perMessage: 20 });
  assert.match(digest, /^User: please open the page$/m);
  assert.match(digest, /^Agent: I opened example\.tes…$/m);
  assert.match(digest, /^Tool result: page text$/m);
  // A previous summary keeps its own label so it is merged, not re-read as a
  // thing the user said.
  assert.match(digestOlder([summaryMessage('old context')]), /^Earlier summary: /m);
  const fb = fallbackDigest([user('x'.repeat(500))], { perMessage: 50 });
  assert.ok(fb.length < 100);
  assert.match(fb, /^User: /);
});

test('a compacted request is far smaller than the original', () => {
  const msgs = conversation(40, 200); // ~16k chars
  const before = estimateTokens(msgs);
  const split = splitHistory(msgs, KEEP_RECENT_TURNS);
  const after = estimateTokens(rebuildHistory(split, 'a short summary'));
  assert.ok(after < before / 2, `expected ${after} < ${before / 2}`);
  assert.ok(before > DEFAULT_CONTEXT_TOKENS / 10);
});
