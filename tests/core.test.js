import assert from 'node:assert/strict';
import test from 'node:test';
import { LEVELS, normaliseLevel, reasoningBody, isTruncatedByLength, reasoningMaxTokens, reasoningPrompt } from '../lib/reasoning.js';
import { compactHistory, contentCost, contentText, trimImages } from '../lib/context.js';
import { renderMarkdown } from '../lib/markdown.js';
import { extractFileText, readZip, extOf } from '../lib/filetext.js';
import {
  LIMITS as ATTACHMENT_LIMITS,
  attachmentText,
  attachmentsToText,
  filesFrom,
  imageParts,
  isImage,
  prepareAttachment,
  shrinkForModel,
} from '../lib/attachments.js';
import { setLanguage, t, lang } from '../lib/i18n.js';
import { ALL_TOOL_NAMES, summarizeToolResult } from '../lib/agent.js';

test('reasoning levels map to stable endpoint fields', () => {
  assert.deepEqual(LEVELS, ['off', 'low', 'medium', 'high']);
  assert.equal(normaliseLevel('bad'), 'medium');
  assert.deepEqual(reasoningBody('off'), { chat_template_kwargs: { thinking: false } });
  assert.deepEqual(reasoningBody('low'), { reasoning_effort: 'low', chat_template_kwargs: { thinking: true } });
  assert.deepEqual(reasoningBody('high'), { reasoning_effort: 'high', chat_template_kwargs: { thinking: true } });
});

test('"No thinking" shortens the answer, not only the hidden reasoning', () => {
  // A preamble for the system prompt, and an output cap, only at the off level:
  // a thinking model must keep its full reasoning budget.
  for (const level of ['low', 'medium', 'high']) {
    assert.equal(reasoningPrompt(level), '');
    assert.equal(reasoningMaxTokens(level), undefined);
  }
  const off = reasoningPrompt('off');
  assert.match(off, /Do not deliberate in the answer/);
  assert.match(off, /One or two sentences per tool step/);
  // 4000: measured on deepseek-flash-latest, 1200 clipped a long report and a
  // large tool argument was cut mid-JSON at 1000, so the call never ran. The
  // cap is a truncation guard, not a switch.
  assert.equal(reasoningMaxTokens('off'), 4000);
  assert.equal(reasoningMaxTokens('off', { off: 500 }), 500);
  // An unknown level behaves like the default (medium), not like off.
  assert.equal(reasoningPrompt('nonsense'), '');
  assert.equal(reasoningMaxTokens('nonsense'), undefined);
  // A stored value that meant "off" in another spelling must not silently turn
  // reasoning back on — that is the failure this alias table exists for.
  for (const alias of ['OFF', ' Off ', 'none', 'no', 'false', 'disabled']) {
    assert.equal(normaliseLevel(alias), 'off', alias);
    assert.notEqual(reasoningPrompt(alias), '');
    assert.equal(reasoningMaxTokens(alias), 4000);
  }
});

test('a reply cut off by the output cap is flagged, not shown as complete', () => {
  assert.equal(isTruncatedByLength('length'), true);
  assert.equal(isTruncatedByLength('stop'), false);
  assert.equal(isTruncatedByLength('tool_calls'), false);
  assert.equal(isTruncatedByLength(''), false);
  assert.equal(isTruncatedByLength(undefined), false);
});

test('context budgeting counts images and keeps newest tool results', () => {
  assert.equal(contentText([{ type: 'text', text: 'a' }, { type: 'image_url', image_url: {} }]), 'a');
  assert.equal(contentCost([{ type: 'text', text: 'a' }, { type: 'image_url', image_url: {} }]), 6001);
  const messages = [
    { role: 'tool', tool_call_id: 'old', content: 'x'.repeat(25000) },
    { role: 'assistant', content: 'keep' },
    { role: 'tool', tool_call_id: 'new', content: 'newest result' },
  ];
  assert.equal(compactHistory(messages, { budget: 20000 }), messages);
  assert.match(messages[0].content, /older tool output truncated/);
  assert.equal(messages[2].content, 'newest result');
});

test('image context trimming drops oldest images and preserves their text', () => {
  const messages = [0, 1, 2].map((i) => ({ role: 'tool', content: [{ type: 'text', text: `shot ${i}` }, { type: 'image_url', image_url: { url: `data:${i}` } }] }));
  assert.equal(trimImages(messages, 2), messages);
  assert.equal(typeof messages[0].content, 'string');
  assert.match(messages[0].content, /earlier screenshot dropped/);
  assert.equal(messages[1].content[1].image_url.url, 'data:1');
});

test('markdown rendering escapes HTML and supports links, lists, headings and code', () => {
  const html = renderMarkdown('# Title\n\n<script>alert(1)</script> **bold**\n\n- one\n- two\n\n[site](https://example.test)\n\n```js\nconst x = "<tag>";\n```');
  assert.match(html, /<h2>Title<\/h2>/);
  assert.match(html, /&lt;script&gt;/);
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /<strong>bold<\/strong>/);
  assert.match(html, /<ul><li>one<\/li><li>two<\/li><\/ul>/);
  assert.match(html, /rel="noopener noreferrer"/);
  assert.match(html, /&lt;tag&gt;/);
});

test('file extraction handles text, UTF encodings, markup, and invalid archives', async () => {
  assert.equal(extOf('REPORT.CSV'), 'csv');
  assert.equal((await extractFileText(new TextEncoder().encode('hello'), 'note.txt')).text, 'hello');
  const html = await extractFileText(new TextEncoder().encode('<p>Hello &amp; bye</p><p>Next</p>'), 'page.html');
  assert.equal(html.ok, true);
  assert.match(html.text, /Hello & bye/);
  assert.match(html.text, /Next/);
  const utf16 = new Uint8Array([0xff, 0xfe, 0x48, 0x00, 0x69, 0x00]);
  assert.equal((await extractFileText(utf16, 'utf16.txt')).text, 'Hi');
  const invalid = await extractFileText(new TextEncoder().encode('not a zip'), 'bad.docx');
  assert.equal(invalid.ok, false);
  assert.match(invalid.note, /valid archive/);
});

function storedZip(entries) {
  const chunks = [];
  const records = [];
  let offset = 0;
  for (const [name, text] of Object.entries(entries)) {
    const filename = new TextEncoder().encode(name);
    const data = new TextEncoder().encode(text);
    const local = new Uint8Array(30 + filename.length + data.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(8, 0, true);
    lv.setUint32(18, data.length, true);
    lv.setUint32(22, data.length, true);
    lv.setUint16(26, filename.length, true);
    local.set(filename, 30);
    local.set(data, 30 + filename.length);
    chunks.push(local);

    const central = new Uint8Array(46 + filename.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(10, 0, true);
    cv.setUint32(20, data.length, true);
    cv.setUint32(24, data.length, true);
    cv.setUint16(28, filename.length, true);
    cv.setUint32(42, offset, true);
    central.set(filename, 46);
    records.push(central);
    offset += local.length;
  }
  const directorySize = records.reduce((n, r) => n + r.length, 0);
  const directoryOffset = offset;
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, records.length, true);
  ev.setUint16(10, records.length, true);
  ev.setUint32(12, directorySize, true);
  ev.setUint32(16, directoryOffset, true);
  const all = [...chunks, ...records, end];
  const result = new Uint8Array(all.reduce((n, b) => n + b.length, 0));
  let p = 0;
  for (const b of all) { result.set(b, p); p += b.length; }
  return result;
}

test('ZIP reader and DOCX extraction read stored XML entries', async () => {
  const zipBytes = storedZip({ 'word/document.xml': '<w:document><w:p><w:r><w:t>Project status</w:t></w:r></w:p></w:document>' });
  const zip = await readZip(zipBytes);
  assert.deepEqual(zip.names, ['word/document.xml']);
  assert.equal(new TextDecoder().decode(await zip.read('word/document.xml')), '<w:document><w:p><w:r><w:t>Project status</w:t></w:r></w:p></w:document>');
  const docx = await extractFileText(zipBytes, 'report.docx');
  assert.equal(docx.ok, true);
  assert.equal(docx.text, 'Project status');
});

test('attachment helpers preserve text/image structure and reject oversize files', async () => {
  const image = { kind: 'image', ok: true, name: 'shot.png', dataUrl: 'data:image/png;base64,AA==', width: 2, height: 3 };
  const textFile = { kind: 'json', ok: true, name: 'data.json', chars: 7, text: '{"x":1}' };
  assert.equal(isImage(image), true);
  assert.match(attachmentText(image), /shot.png, 2×3/);
  assert.match(attachmentsToText([textFile]), /```\{"x":1\}```/);
  assert.equal(imageParts([image])[0].image_url.detail, 'auto');
  assert.deepEqual(filesFrom({ files: [{ name: 'a.txt' }] }), [{ name: 'a.txt' }]);
  assert.equal(filesFrom({ items: [{ kind: 'file', getAsFile: () => ({ name: 'b.txt' }) }] })[0].name, 'b.txt');
  assert.equal((await shrinkForModel('data:image/png;base64,AA==')).url, 'data:image/png;base64,AA==');

  const tooLarge = await prepareAttachment({ name: 'large.txt', size: ATTACHMENT_LIMITS.fileBytes + 1, type: 'text/plain' });
  assert.equal(tooLarge.ok, false);
  assert.match(tooLarge.note, /limit/);
});

test('text attachments use the browser FileReader contract and honor limits', async () => {
  const original = globalThis.FileReader;
  globalThis.FileReader = class {
    readAsArrayBuffer(blob) { blob.arrayBuffer().then((value) => { this.result = value; this.onload(); }); }
    readAsDataURL(blob) { blob.arrayBuffer().then((value) => { this.result = `data:${blob.type};base64,${Buffer.from(value).toString('base64')}`; this.onload(); }); }
  };
  try {
    const file = new Blob([new TextEncoder().encode('alpha,beta\n1,2')], { type: 'text/csv' });
    file.name = 'rows.csv';
    const result = await prepareAttachment(file);
    assert.equal(result.ok, true);
    assert.equal(result.kind, 'csv');
    assert.match(attachmentText(result), /alpha,beta/);
  } finally {
    if (original === undefined) delete globalThis.FileReader;
    else globalThis.FileReader = original;
  }
});

test('settings load defaults, clamp values, persist patches and normalize storage events', async () => {
  let stored = { maxSteps: 20000, maxPageChars: 'bad', allowEval: true, openRouterSearchFallback: true };
  const listeners = new Set();
  globalThis.chrome = {
    storage: {
      local: {
        get: async () => ({ settings: stored }),
        set: async (value) => { stored = value.settings; },
      },
      onChanged: { addListener: (fn) => listeners.add(fn), removeListener: (fn) => listeners.delete(fn) },
    },
  };
  const settings = await import('../lib/settings.js');
  const read = await settings.getRawSettings();
  assert.equal(read.maxSteps, 10000);
  assert.equal(read.maxPageChars, settings.DEFAULTS.maxPageChars);
  assert.equal(read.maxContextTokens, settings.DEFAULTS.maxContextTokens);
  assert.equal(read.requestTimeoutSec, settings.DEFAULTS.requestTimeoutSec);
  assert.equal(read.openRouterSearchFallback, true);
  assert.equal('allowEval' in read, false);
  const saved = await settings.saveSettings({ language: 'en', openRouterSearchFallback: false });
  assert.equal(saved.language, 'en');
  assert.equal(stored.openRouterSearchFallback, false);

  let changed;
  const unsubscribe = settings.onSettingsChanged((value, raw) => { changed = { value, raw }; });
  for (const listener of listeners) listener({ settings: { newValue: { maxSteps: 1, maxPageChars: 1000001 } } }, 'local');
  assert.equal(changed.value.maxSteps, settings.LIMITS.maxSteps.min);
  assert.equal(changed.value.maxPageChars, settings.LIMITS.maxPageChars.max);
  // Missing in the stored value -> default; out of range -> clamped.
  assert.equal(changed.value.maxContextTokens, settings.DEFAULTS.maxContextTokens);
  assert.equal(changed.value.requestTimeoutSec, settings.DEFAULTS.requestTimeoutSec);
  for (const listener of listeners) listener({ settings: { newValue: { maxContextTokens: 10, requestTimeoutSec: 9999 } } }, 'local');
  assert.equal(changed.value.maxContextTokens, settings.LIMITS.maxContextTokens.min);
  assert.equal(changed.value.requestTimeoutSec, settings.LIMITS.requestTimeoutSec.max);
  // 0 is a valid timeout (off) and must survive the clamp as 0, not become the default.
  for (const listener of listeners) listener({ settings: { newValue: { requestTimeoutSec: 0 } } }, 'local');
  assert.equal(changed.value.requestTimeoutSec, 0);
  assert.equal(listeners.size, 1);
  unsubscribe();
  assert.equal(listeners.size, 0);
});

test('Vietnamese and English translations fall back for unknown keys', () => {
  setLanguage('vi');
  assert.equal(lang(), 'vi');
  assert.equal(t('send'), 'Gửi');
  setLanguage('en');
  assert.equal(t('send'), 'Send');
  assert.equal(t('notAStringKey'), 'notAStringKey');
});

test('tool result summaries render common outputs and preserve upstream credential masking', () => {
  assert.match(summarizeToolResult('snapshot', { text: 'title: example' }), /title: example/);
  assert.match(summarizeToolResult('web_search', { ok: true, count: 1, engine: 'auto', sources: ['bing'], query: 'test', qualityWarning: 'possibly off-topic', engineErrors: [{ engine: 'google', error: 'blocked' }], results: [{ title: 'Result', url: 'https://example.test', sources: ['bing'] }] }), /Search quality warning/);
  assert.match(summarizeToolResult('get_storage', { ok: true, local: { apiKey: '«4 chars, hidden»', theme: 'dark' }, session: {}, masked: true }), /apiKey = «4 chars, hidden»/);
  assert.match(summarizeToolResult('get_cookies', { ok: true, count: 1, filtered: true, cookies: [{ name: 'session', value: '«6 chars, hidden»', domain: 'example.test', path: '/' }] }), /1 cookie\(s\) matching the filter/);
  assert.match(summarizeToolResult('finish', { ok: true, summary: 'done' }), /done/);
  assert.ok(ALL_TOOL_NAMES.length >= 60);
});
