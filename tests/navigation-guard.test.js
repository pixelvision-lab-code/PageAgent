import assert from 'node:assert/strict';
import test from 'node:test';
import { createNavigationGuard, NO_PROGRESS_REVISIT_LIMIT } from '../lib/navigation-guard.js';

const read = (guard, url, text) => guard.observe('read_page', { ok: true, url, title: 'Example', text }, url);

test('stops a same-URL loop only after repeated visits show no new page evidence', () => {
  const guard = createNavigationGuard();
  const url = 'https://example.test/account?b=2&a=1';

  assert.equal(NO_PROGRESS_REVISIT_LIMIT, 2);
  assert.equal(guard.before('navigate', { url }), null);
  read(guard, url, 'account settings');

  assert.equal(guard.before('open_tab', { url: 'https://EXAMPLE.test/account?a=1&b=2' }), null);
  read(guard, url, 'account settings');
  const blocked = guard.before('navigate', { url });
  assert.equal(blocked.ok, false);
  assert.match(blocked.error, /revisited without new page evidence/);
  assert.match(blocked.error, /Use the current tab and inspect it/);
});

test('allows any number of revisits when page observations keep changing', () => {
  const guard = createNavigationGuard();
  const url = 'https://example.test/wizard';

  assert.equal(guard.before('navigate', { url }), null);
  read(guard, url, 'Step 1');
  for (let step = 2; step <= 8; step++) {
    assert.equal(guard.before('navigate', { url }), null);
    read(guard, url, `Step ${step}`);
  }
});

test('ignores regenerated snapshot element refs when checking for page progress', () => {
  const guard = createNavigationGuard();
  const url = 'https://example.test/form';
  const snapshot = (ref) => ({ ok: true, text: `title: Form\nurl: ${url}\n[e${ref}] button "Continue"` });

  assert.equal(guard.before('navigate', { url }), null);
  guard.observe('snapshot', snapshot(1), url);
  assert.equal(guard.before('navigate', { url }), null);
  guard.observe('snapshot', snapshot(99), url);
  assert.equal(guard.before('navigate', { url }).ok, false);
});

test('tracks URLs independently and ignores unrelated tools and invalid URLs', () => {
  const guard = createNavigationGuard();
  for (let i = 0; i < 5; i++) {
    assert.equal(guard.before('snapshot', { url: 'https://example.test' }), null);
    assert.equal(guard.before('navigate', { url: 'not a URL' }), null);
    assert.equal(guard.before('open_tab', { url: 'javascript:alert(1)' }), null);
  }

  const url = 'https://example.test';
  assert.equal(guard.before('navigate', { url }), null);
  read(guard, url, 'same');
  assert.equal(guard.before('navigate', { url }), null);
  read(guard, url, 'same');
  assert.equal(guard.before('navigate', { url }).ok, false);
  assert.equal(guard.before('navigate', { url: 'https://example.test/other' }), null);
  assert.equal(guard.before('navigate', { url: 'file:///C:/tmp/report.txt' }), null);
});

test('each task receives independent progress state', () => {
  const first = createNavigationGuard();
  const second = createNavigationGuard();
  const url = 'https://example.test';

  assert.equal(first.before('navigate', { url }), null);
  read(first, url, 'same');
  assert.equal(first.before('navigate', { url }), null);
  read(first, url, 'same');
  assert.equal(first.before('navigate', { url }).ok, false);
  assert.equal(second.before('navigate', { url }), null);
});
