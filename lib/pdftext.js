// Text extraction for PDFs, inside the extension and without a dependency.
//
// It walks the object table, inflates content streams with the platform
// DecompressionStream, and maps bytes through each font's ToUnicode CMap when
// the document has one. That covers ordinary text documents. It does not do
// layout, images or OCR, and reports what it could not read instead of making
// text up.

const OBJ_RE = /(^|[\s>\]])(\d+)\s+(\d+)\s+obj\b/g;

function latin1(u8) {
  let out = '';
  const CH = 0x8000;
  for (let i = 0; i < u8.length; i += CH) out += String.fromCharCode.apply(null, u8.subarray(i, i + CH));
  return out;
}

async function inflate(u8) {
  const attempt = async (fmt) =>
    new Uint8Array(await new Response(new Blob([u8]).stream().pipeThrough(new DecompressionStream(fmt))).arrayBuffer());
  try {
    return await attempt('deflate');
  } catch {
    try {
      return await attempt('deflate-raw');
    } catch {
      return null;
    }
  }
}

/** End index (exclusive) of a `<< ... >>` dictionary starting at `start`. */
function balancedDict(s, start) {
  let depth = 0;
  for (let i = start; i < s.length - 1; i++) {
    if (s[i] === '<' && s[i + 1] === '<') {
      depth++;
      i++;
    } else if (s[i] === '>' && s[i + 1] === '>') {
      depth--;
      i++;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

/** `<<...>>` or `<num> <gen> R`, whichever follows `key` in `dict`. */
function dictValue(dict, key) {
  const m = new RegExp(`/${key}\\b`).exec(dict);
  if (!m) return null;
  let i = m.index + m[0].length;
  while (i < dict.length && /\s/.test(dict[i])) i++;
  if (dict.startsWith('<<', i)) {
    const end = balancedDict(dict, i);
    return end < 0 ? null : { raw: dict.slice(i, end), ref: null };
  }
  const ref = /^(\d+)\s+(\d+)\s+R/.exec(dict.slice(i, i + 40));
  if (ref) return { raw: null, ref: Number(ref[1]) };
  return null;
}

async function parseObjects(bytes, s) {
  const objs = new Map();
  OBJ_RE.lastIndex = 0;
  let m;
  while ((m = OBJ_RE.exec(s))) {
    const num = Number(m[2]);
    const bodyStart = m.index + m[0].length;
    const endObj = s.indexOf('endobj', bodyStart);
    const stop = endObj < 0 ? s.length : endObj;
    const streamAt = s.indexOf('stream', bodyStart);
    let dictEnd = stop;
    let data = null;
    if (streamAt >= 0 && streamAt < stop) {
      dictEnd = streamAt;
      let p = streamAt + 6;
      if (s[p] === '\r') p++;
      if (s[p] === '\n') p++;
      const dictText = s.slice(bodyStart, dictEnd);
      const lenDirect = /\/Length\s+(\d+)(?!\s+\d+\s+R)/.exec(dictText);
      let dataEnd = -1;
      if (lenDirect) {
        const candidate = p + Number(lenDirect[1]);
        // Trust a direct /Length only when it lands on the EOL before "endstream".
        if (/^\s*endstream/.test(s.slice(candidate, candidate + 20))) dataEnd = candidate;
      }
      if (dataEnd < 0) {
        const es = s.indexOf('endstream', p);
        dataEnd = es < 0 ? stop : es;
        while (dataEnd > p && (s[dataEnd - 1] === '\n' || s[dataEnd - 1] === '\r')) dataEnd--;
      }
      data = bytes.subarray(p, dataEnd);
      if (endObj < 0) OBJ_RE.lastIndex = dataEnd;
    }
    objs.set(num, { num, dict: s.slice(bodyStart, dictEnd), data, inflated: undefined });
    if (endObj < 0) break;
    OBJ_RE.lastIndex = Math.max(OBJ_RE.lastIndex, endObj + 6);
  }

  // Objects packed into object streams (PDF 1.5+) still hold page dictionaries
  // and font descriptors, so unpack them into the same map.
  for (const o of [...objs.values()]) {
    if (o.data && /\/Type\s*\/ObjStm/.test(o.dict)) {
      const inner = await inflateObject(o);
      if (!inner) continue;
      const text = latin1(inner);
      const n = Number(/\/N\s+(\d+)/.exec(o.dict)?.[1] || 0);
      const first = Number(/\/First\s+(\d+)/.exec(o.dict)?.[1] || 0);
      const head = text.slice(0, first).trim().split(/\s+/).map(Number);
      for (let i = 0; i < n; i++) {
        const num = head[i * 2];
        const off = head[i * 2 + 1];
        const nextOff = i + 1 < n ? head[(i + 1) * 2 + 1] : text.length - first;
        if (!Number.isFinite(num) || !Number.isFinite(off)) continue;
        if (objs.has(num)) continue;
        objs.set(num, { num, dict: text.slice(first + off, first + nextOff), data: null, inflated: undefined });
      }
    }
  }
  return objs;
}

async function inflateObject(o) {
  if (!o.data) return null;
  if (o.inflated !== undefined) return o.inflated;
  o.inflated = null;
  if (!/\/Filter/.test(o.dict) || /\/FlateDecode/.test(o.dict)) o.inflated = await inflate(o.data);
  return o.inflated;
}

function resolve(objs, value) {
  if (!value) return null;
  if (value.ref != null) return objs.get(value.ref) || null;
  return value.raw != null ? { num: -1, dict: value.raw, data: null } : null;
}

function collectPages(objs) {
  let root = null;
  for (const o of objs.values()) if (/\/Type\s*\/Catalog/.test(o.dict)) root = o;
  const pages = [];
  const seen = new Set();
  const walk = (node, resourcesObj) => {
    if (!node || seen.has(node.num)) return;
    seen.add(node.num);
    const ownRes = dictValue(node.dict, 'Resources');
    const resObj = ownRes ? resolve(objs, ownRes) : resourcesObj;
    const kids = /\/Kids\s*\[([^\]]*)\]/.exec(node.dict);
    if (kids) {
      const refs = [...kids[1].matchAll(/(\d+)\s+\d+\s+R/g)].map((x) => Number(x[1]));
      for (const r of refs) walk(objs.get(r), resObj);
      return;
    }
    if (/\/Type\s*\/Page\b/.test(node.dict)) pages.push({ node, resObj });
  };
  const pagesRef = root ? dictValue(root.dict, 'Pages') : null;
  if (pagesRef) walk(resolve(objs, pagesRef), null);
  if (!pages.length) {
    // No usable page tree (broken or unusual file): treat every page object as
    // a page rather than giving up.
    for (const o of objs.values()) if (/\/Type\s*\/Page\b/.test(o.dict)) pages.push({ node: o, resObj: null });
  }
  return pages;
}

function fontEntries(resObj) {
  if (!resObj?.dict) return null;
  const fontDict = dictValue(resObj.dict, 'Font');
  if (!fontDict?.raw) return null;
  const out = [];
  for (const m of fontDict.raw.matchAll(/\/([^\s/<>\[\]()]+)\s+(\d+)\s+\d+\s+R/g)) out.push({ name: m[1], num: Number(m[2]) });
  return out;
}

async function parseCMap(text) {
  const map = new Map();
  let codeLen = 1;
  const hexToStr = (hex) => {
    let out = '';
    for (let i = 0; i + 3 < hex.length + 1 && i < hex.length; i += 4) out += String.fromCharCode(parseInt(hex.slice(i, i + 4), 16));
    return out;
  };
  for (const block of text.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const pair of block[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g)) {
      codeLen = Math.max(codeLen, pair[1].length / 2);
      map.set(parseInt(pair[1], 16), hexToStr(pair[2]));
    }
  }
  for (const block of text.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    for (const r of block[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*(?:<([0-9a-fA-F]+)>|\[([^\]]*)\])/g)) {
      codeLen = Math.max(codeLen, r[1].length / 2);
      const lo = parseInt(r[1], 16);
      const hi = parseInt(r[2], 16);
      if (hi - lo > 65535) continue;
      if (r[3]) {
        const base = parseInt(r[3].slice(-4), 16);
        for (let c = lo; c <= hi; c++) map.set(c, String.fromCharCode(base + (c - lo)));
      } else if (r[4]) {
        const items = [...r[4].matchAll(/<([0-9a-fA-F]+)>/g)].map((x) => x[1]);
        items.forEach((hex, i) => map.set(lo + i, hexToStr(hex)));
      }
    }
  }
  return { map, codeLen };
}

async function fontMaps(resObj, objs) {
  const out = new Map();
  const entries = fontEntries(resObj);
  if (!entries) return out;
  for (const { name, num } of entries) {
    const font = objs.get(num);
    if (!font) continue;
    const tu = dictValue(font.dict, 'ToUnicode');
    const cmapObj = resolve(objs, tu);
    if (!cmapObj) continue;
    const raw = (await inflateObject(cmapObj)) || cmapObj.data;
    if (!raw) continue;
    out.set(name, await parseCMap(latin1(raw)));
  }
  return out;
}

async function contentStreams(page, objs) {
  const contents = dictValue(page.node.dict, 'Contents');
  if (!contents) return [];
  const refs = contents.raw
    ? [...contents.raw.matchAll(/(\d+)\s+\d+\s+R/g)].map((x) => Number(x[1]))
    : [contents.ref];
  const out = [];
  for (const r of refs) {
    const o = objs.get(r);
    if (!o) continue;
    const raw = (await inflateObject(o)) || (/\/Filter/.test(o.dict) ? null : o.data);
    if (raw) out.push(latin1(raw));
  }
  return out;
}

/* ---------------- content stream text ---------------- */

const isWs = (c) => c === ' ' || c === '\n' || c === '\r' || c === '\t' || c === '\f' || c === '\0';
const isDelim = (c) => '()<>[]{}/%'.includes(c);

function readLiteralString(s, start) {
  let depth = 1;
  let out = '';
  let i = start + 1;
  while (i < s.length) {
    const c = s[i];
    if (c === '\\') {
      const n = s[i + 1];
      if (n === 'n') out += '\n';
      else if (n === 'r') out += '\r';
      else if (n === 't') out += '\t';
      else if (n === 'b') out += '\b';
      else if (n === 'f') out += '\f';
      else if (n === '\n') {
        /* line continuation */
      } else if (n >= '0' && n <= '7') {
        const oct = /^[0-7]{1,3}/.exec(s.slice(i + 1, i + 4))[0];
        out += String.fromCharCode(parseInt(oct, 8));
        i += oct.length;
        continue;
      } else out += n;
      i += 2;
      continue;
    }
    if (c === '(') depth++;
    if (c === ')') {
      depth--;
      if (depth === 0) return { value: out, end: i + 1 };
    }
    out += c;
    i++;
  }
  return { value: out, end: s.length };
}

function decodeWith(font, str) {
  if (!font?.map?.size) {
    return str.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');
  }
  let out = '';
  if (font.codeLen === 2) {
    for (let i = 0; i + 1 < str.length; i += 2) {
      const code = (str.charCodeAt(i) << 8) | str.charCodeAt(i + 1);
      out += font.map.get(code) ?? '';
    }
  } else {
    for (let i = 0; i < str.length; i++) out += font.map.get(str.charCodeAt(i)) ?? str[i];
  }
  return out;
}

function contentToText(src, fonts) {
  let out = '';
  let font = null;
  let i = 0;
  let pendingNewline = false;
  const operands = [];
  const push = (chunk) => {
    if (!chunk) return;
    if (pendingNewline) {
      out += '\n';
      pendingNewline = false;
    }
    out += chunk;
  };

  while (i < src.length) {
    const c = src[i];
    if (isWs(c)) {
      i++;
      continue;
    }
    if (c === '%') {
      while (i < src.length && src[i] !== '\n' && src[i] !== '\r') i++;
      continue;
    }
    if (c === '(') {
      const { value, end } = readLiteralString(src, i);
      operands.push({ t: 'str', v: value });
      i = end;
      continue;
    }
    if (c === '<' && src[i + 1] === '<') {
      const end = balancedDict(src, i);
      i = end < 0 ? src.length : end;
      continue;
    }
    if (c === '<') {
      const end = src.indexOf('>', i);
      const hex = src.slice(i + 1, end < 0 ? src.length : end).replace(/[^0-9a-fA-F]/g, '');
      let str = '';
      for (let k = 0; k + 1 < hex.length; k += 2) str += String.fromCharCode(parseInt(hex.slice(k, k + 2), 16));
      operands.push({ t: 'str', v: str });
      i = end < 0 ? src.length : end + 1;
      continue;
    }
    if (c === '[') {
      // Array operand: collect its strings and numbers (TJ).
      i++;
      const items = [];
      while (i < src.length && src[i] !== ']') {
        if (specPre(src, i)) {
          const op = readOperator(src, i);
          i = op.end;
          continue;
        }
        if (src[i] === '(') {
          const { value, end } = readLiteralString(src, i);
          items.push({ t: 'str', v: value });
          i = end;
        } else if (src[i] === '<') {
          const end = src.indexOf('>', i);
          const hex = src.slice(i + 1, end).replace(/[^0-9a-fA-F]/g, '');
          let str = '';
          for (let k = 0; k + 1 < hex.length; k += 2) str += String.fromCharCode(parseInt(hex.slice(k, k + 2), 16));
          items.push({ t: 'str', v: str });
          i = end < 0 ? src.length : end + 1;
        } else if (/[-+.\d]/.test(src[i])) {
          const m = /^[-+]?\d*\.?\d+/.exec(src.slice(i, i + 32));
          if (m) {
            items.push({ t: 'num', v: Number(m[0]) });
            i += m[0].length;
          } else i++;
        } else i++;
      }
      i++;
      operands.push({ t: 'arr', v: items });
      continue;
    }
    if (c === '/') {
      const m = /^\/[^\s/<>\[\]()%{}]*/.exec(src.slice(i, i + 128));
      operands.push({ t: 'name', v: m[0].slice(1) });
      i += m[0].length;
      continue;
    }
    if (c === ']' || c === '>' || c === ')' || c === '{' || c === '}') {
      i++;
      continue;
    }
    const num = /^[-+]?\d*\.?\d+/.exec(src.slice(i, i + 32));
    if (num && /[-+.\d]/.test(c)) {
      operands.push({ t: 'num', v: Number(num[0]) });
      i += num[0].length;
      continue;
    }
    const op = readOperator(src, i);
    i = op.end;
    const name = op.v;

    if (name === 'BI') {
      // Inline image: binary payload runs to a bare "EI".
      const idAt = src.indexOf('ID', i);
      if (idAt < 0) break;
      const ei = /\sEI(?=[\s]|$)/g;
      ei.lastIndex = idAt + 2;
      const found = ei.exec(src);
      i = found ? found.index + 3 : src.length;
      operands.length = 0;
      continue;
    }
    if (name === 'Tf') {
      const f = operands.find((o) => o.t === 'name');
      if (f) font = fonts.get(f.v) || null;
      operands.length = 0;
      continue;
    }
    if (name === 'Tj' || name === "'" || name === '"') {
      const str = [...operands].reverse().find((o) => o.t === 'str');
      if (name !== 'Tj') pendingNewline = true;
      if (str) push(decodeWith(font, str.v));
      operands.length = 0;
      continue;
    }
    if (name === 'TJ') {
      const arr = operands.find((o) => o.t === 'arr');
      if (arr) {
        for (const item of arr.v) {
          if (item.t === 'str') push(decodeWith(font, item.v));
          else if (item.t === 'num' && item.v < -180) push(' ');
        }
      }
      operands.length = 0;
      continue;
    }
    if (name === 'Td' || name === 'TD') {
      const nums = operands.filter((o) => o.t === 'num');
      const ty = nums[nums.length - 1]?.v ?? 0;
      const tx = nums[nums.length - 2]?.v ?? 0;
      if (Math.abs(ty) > 0.01) pendingNewline = true;
      else if (tx > 0.01) push(' ');
      operands.length = 0;
      continue;
    }
    if (name === 'T*' || name === 'ET') {
      pendingNewline = true;
      operands.length = 0;
      continue;
    }
    operands.length = 0;
  }
  return out;
}

function specPre(src, i) {
  return src[i] === '%';
}

function readOperator(src, i) {
  let j = i;
  if (src[j] === "'" || src[j] === '"') return { v: src[j], end: j + 1 };
  while (j < src.length && !isWs(src[j]) && !isDelim(src[j]) && !/[-+.\d]/.test(src[j])) j++;
  return { v: src.slice(i, j), end: Math.max(j, i + 1) };
}

/* ---------------- public API ---------------- */

export async function extractPdfText(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const s = latin1(bytes);
  if (s.indexOf('%PDF') < 0) throw new Error('this is not a PDF file');
  const objs = await parseObjects(bytes, s);
  const pages = collectPages(objs);
  if (!objs.size) throw new Error('this PDF is truncated or its object table is unreadable');

  const chunks = [];
  let emptyPages = 0;
  for (const page of pages) {
    const fonts = await fontMaps(page.resObj, objs).catch(() => new Map());
    const streams = await contentStreams(page, objs);
    const text = streams.map((cs) => contentToText(cs, fonts)).join('\n');
    if (text.replace(/\s+/g, '')) chunks.push(text);
    else emptyPages += 1;
  }

  if (!chunks.length) {
    // Unreadable page tree: try every stream that looks like page content.
    const seen = new Set();
    for (const o of objs.values()) {
      const raw = (await inflateObject(o)) || o.data;
      if (!raw || raw.length < 8) continue;
      const text = latin1(raw);
      if (!/\bBT\b/.test(text) || !/(Tj|TJ)\b/.test(text)) continue;
      const body = contentToText(text, new Map());
      if (body.replace(/\s+/g, '') && !seen.has(body)) {
        seen.add(body);
        chunks.push(body);
      }
    }
  }

  const text = chunks
    .join('\n\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { text, pages: pages.length, emptyPages, extractedPages: chunks.length };
}
