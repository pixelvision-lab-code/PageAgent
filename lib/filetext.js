// Turns a user-attached file into text the model can read, in the extension and
// with no libraries. Images are handled by the API client (as vision parts);
// everything textual goes through here.
//
// Formats: PDF, DOCX/XLSX/PPTX (OOXML), ODT/ODS/ODP (ODF), EPUB, HTML/XML,
// CSV/JSON/Markdown and plain text. Anything it cannot read is reported as such
// rather than being sent as mojibake.

import { extractPdfText } from './pdftext.js';

export const TEXT_EXT = new Set([
  'txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'jsonl', 'xml', 'yaml', 'yml', 'toml', 'ini', 'cfg',
  'log', 'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'py', 'rb', 'go', 'rs', 'java', 'kt', 'c', 'h', 'cpp',
  'hpp', 'cs', 'php', 'sh', 'bash', 'ps1', 'sql', 'css', 'scss', 'html', 'htm', 'svg', 'srt', 'vtt',
]);

export const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'avif']);
export const IMAGE_MIME = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp',
  gif: 'image/gif', bmp: 'image/bmp', avif: 'image/avif',
};

export const extOf = (name) => String(name || '').toLowerCase().split('.').pop() || '';

/** Rough, deliberately small markup → text for OOXML / ODF / EPUB bodies. */
function markupToText(xml) {
  return xml
    // keep the visible text, drop everything structural
    .replace(/<w:p\b[^>]*\/>/g, '\n')
    .replace(/<\/(w:p|w:tr|a:p|text:p|text:h|text:list-item|table:table-row|p|div|h[1-6]|li|tr|br)>/gi, '\n')
    .replace(/<w:tab\b[^>]*\/>/g, '\t')
    .replace(/<w:br\b[^>]*\/>/g, '\n')
    .replace(/<\/(w:tc|table:table-cell|td)>/gi, '\t')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\t+\t/g, '\t')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/* ---------------- zip ---------------- */

/**
 * Minimal ZIP reader: enough for OOXML/ODF/EPUB, which are stored or deflated.
 * Central-directory based so sizes are always correct even when data
 * descriptors are used.
 */
export async function readZip(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u8 = bytes;
  let eocd = -1;
  for (let i = u8.length - 22; i >= Math.max(0, u8.length - 22 - 65535); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('not a zip archive');
  const count = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  const entries = new Map();
  const decoder = new TextDecoder('utf-8');

  for (let n = 0; n < count; n++) {
    if (p + 46 > u8.length || dv.getUint32(p, true) !== 0x02014b50) break;
    const method = dv.getUint16(p + 10, true);
    const compSize = dv.getUint32(p + 20, true);
    const rawSize = dv.getUint32(p + 24, true);
    const nameLen = dv.getUint16(p + 28, true);
    const extraLen = dv.getUint16(p + 30, true);
    const commentLen = dv.getUint16(p + 32, true);
    const localOff = dv.getUint32(p + 42, true);
    const name = decoder.decode(u8.subarray(p + 46, p + 46 + nameLen));
    entries.set(name, { method, compSize, rawSize, localOff });
    p += 46 + nameLen + extraLen + commentLen;
  }

  const read = async (name) => {
    const e = entries.get(name);
    if (!e) return null;
    const lo = e.localOff;
    if (dv.getUint32(lo, true) !== 0x04034b50) return null;
    const nameLen = dv.getUint16(lo + 26, true);
    const extraLen = dv.getUint16(lo + 28, true);
    const start = lo + 30 + nameLen + extraLen;
    const raw = u8.subarray(start, start + e.compSize);
    if (e.method === 0) return raw;
    if (e.method === 8) {
      const stream = new Blob([raw]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
      return new Uint8Array(await new Response(stream).arrayBuffer());
    }
    throw new Error(`unsupported zip compression ${e.method}`);
  };

  return { names: [...entries.keys()], read };
}

const xmlOf = (u8) => (u8 ? new TextDecoder('utf-8').decode(u8) : '');

/* ---------------- per-format readers ---------------- */

async function readDocx(zip) {
  const parts = zip.names.filter((n) => /^word\/(document|header\d*|footer\d*|footnotes|endnotes)\.xml$/.test(n));
  parts.sort((a, b) => (a.includes('document') ? -1 : b.includes('document') ? 1 : a.localeCompare(b)));
  const out = [];
  for (const p of parts) {
    const text = markupToText(xmlOf(await zip.read(p)));
    if (text) out.push(parts.length > 1 ? `[${p.replace(/^word\//, '').replace(/\.xml$/, '')}]\n${text}` : text);
  }
  return { text: out.join('\n\n') };
}

async function readPptx(zip) {
  const slides = zip.names
    .filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n))
    .sort((a, b) => Number(a.match(/slide(\d+)/)[1]) - Number(b.match(/slide(\d+)/)[1]));
  const out = [];
  for (const [i, s] of slides.entries()) {
    const text = markupToText(xmlOf(await zip.read(s)));
    if (text) out.push(`[slide ${i + 1}]\n${text}`);
  }
  // Speaker notes carry real content surprisingly often.
  const notes = zip.names
    .filter((n) => /^ppt\/notesSlides\/notesSlide\d+\.xml$/.test(n))
    .sort((a, b) => Number(a.match(/notesSlide(\d+)/)[1]) - Number(b.match(/notesSlide(\d+)/)[1]));
  for (const [i, n] of notes.entries()) {
    const text = markupToText(xmlOf(await zip.read(n)));
    if (text && text.length > 8 && !/^\d+$/.test(text)) out.push(`[notes ${i + 1}]\n${text}`);
  }
  return { text: out.join('\n\n'), slides: slides.length };
}

async function readXlsx(zip) {
  const shared = [];
  const sst = await zip.read('xl/sharedStrings.xml');
  if (sst) {
    for (const si of xmlOf(sst).matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)) {
      const line = [...si[1].matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)]
        .map((t) => t[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&'))
        .join('');
      shared.push(line);
    }
  }
  const rels = xmlOf(await zip.read('xl/_rels/workbook.xml.rels'));
  const wb = xmlOf(await zip.read('xl/workbook.xml'));
  const nameByRid = new Map([...wb.matchAll(/<sheet\b[^>]*name="([^"]*)"[^>]*r:id="([^"]*)"/g)].map((m) => [m[2], m[1]]));
  const targetByRid = new Map([...rels.matchAll(/<Relationship\b[^>]*Id="([^"]*)"[^>]*Target="([^"]*)"/g)].map((m) => [m[1], m[2]]));

  const sheets = zip.names.filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/.test(n));
  sheets.sort((a, b) => Number(a.match(/sheet(\d+)/)[1]) - Number(b.match(/sheet(\d+)/)[1]));
  const out = [];
  for (const [i, sheetPath] of sheets.entries()) {
    let label = `sheet ${i + 1}`;
    for (const [rid, name] of nameByRid) if (targetByRid.get(rid)?.replace(/^\//, '').endsWith(sheetPath.replace(/^xl\//, ''))) label = name;
    const rows = [];
    for (const row of xmlOf(await zip.read(sheetPath)).matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
      const cells = [];
      for (const c of row[1].matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/g)) {
        const attrs = c[1];
        const body = c[2];
        const v = /<v>([\s\S]*?)<\/v>/.exec(body)?.[1] ?? '';
        const inline = [...body.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((t) => t[1]).join('');
        let value = v;
        if (/t="s"/.test(attrs)) value = shared[Number(v)] ?? '';
        else if (/t="inlineStr"/.test(attrs)) value = inline;
        else if (/t="str"/.test(attrs)) value = v;
        cells.push(value.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&'));
      }
      if (cells.some((x) => x.trim())) rows.push(cells.join('\t'));
      if (rows.length > 2000) { rows.push('… (sheet truncated)'); break; }
    }
    if (rows.length) out.push(`[${label}]\n${rows.join('\n')}`);
  }
  return { text: out.join('\n\n'), sheets: sheets.length };
}

async function readOdf(zip) {
  return { text: markupToText(xmlOf(await zip.read('content.xml'))) };
}

async function readEpub(zip) {
  const out = [];
  const html = zip.names.filter((n) => /\.x?html?$/i.test(n)).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const decoder = new TextDecoder('utf-8');
  for (const [i, n] of html.entries()) {
    if (i >= 60) {
      out.push('… (more chapters omitted)');
      break;
    }
    const raw = await zip.read(n);
    if (!raw) continue;
    const text = markupToText(decoder.decode(raw));
    if (text) out.push(text);
  }
  return { text: out.join('\n\n'), chapters: html.length };
}

/** Decode bytes that may be UTF-8, UTF-16 or a Windows codepage. */
function decodeText(bytes) {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes.subarray(2));
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    // Not UTF-8: Windows-1252 is a superset of Latin-1 for printable text and is
    // what most "plain text" exports on Windows actually are.
    return new TextDecoder('windows-1252').decode(bytes);
  }
}

/**
 * @returns {Promise<{ok:boolean, text:string, kind:string, chars:number, note?:string}>}
 */
export async function extractFileText(bytes, name) {
  const ext = extOf(name);
  const kind = ext || 'txt';
  const fail = (note) => ({ ok: false, text: '', kind, chars: 0, note });

  try {
    if (kind === 'pdf') {
      const r = await extractPdfText(bytes);
      if (!r.text) {
        return fail(
          `No text layer found across ${r.pages} page(s) — this PDF is scans or images only. ` +
            'Nothing was extracted, so I will not guess at its contents.'
        );
      }
      const note = r.emptyPages ? `${r.emptyPages} of ${r.pages} page(s) had no text layer.` : undefined;
      return { ok: true, text: r.text, kind: 'pdf', chars: r.text.length, note };
    }

    const isZip = bytes.length > 4 && bytes[0] === 0x50 && bytes[1] === 0x4b;
    if (['docx', 'xlsx', 'pptx', 'odt', 'ods', 'odp', 'epub'].includes(kind)) {
      if (!isZip) return fail(`This ${kind.toUpperCase()} does not look like a valid archive.`);
      const zip = await readZip(bytes);
      const r =
        kind === 'docx' ? await readDocx(zip)
        : kind === 'xlsx' ? await readXlsx(zip)
        : kind === 'pptx' ? await readPptx(zip)
        : kind === 'epub' ? await readEpub(zip)
        : await readOdf(zip);
      if (!r.text?.trim()) return fail(`No readable text found in this ${kind.toUpperCase()}.`);
      return { ok: true, text: r.text, kind, chars: r.text.length };
    }

    if (['html', 'htm', 'xml', 'svg'].includes(kind)) {
      const text = markupToText(decodeText(bytes));
      return text ? { ok: true, text, kind, chars: text.length } : fail('No readable text found.');
    }

    const text = decodeText(bytes);
    return { ok: true, text, kind: kind || 'txt', chars: text.length };
  } catch (e) {
    return fail(`Could not read this ${kind.toUpperCase()}: ${e?.message || e}`);
  }
}
