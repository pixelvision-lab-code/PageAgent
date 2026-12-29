// Turns files the user picks, drops or pastes into attachments the model can
// read: images become vision parts, everything else is extracted to text.

import { extractFileText, IMAGE_EXT, IMAGE_MIME, extOf } from './filetext.js';

export const LIMITS = {
  files: 8,
  imageBytes: 12 * 1024 * 1024,
  fileBytes: 40 * 1024 * 1024,
  // Downscaled before sending: vision models bill by pixels and most cap the
  // long edge well below a camera photo.
  imageMaxEdge: 1568,
  imageMaxBytes: 900 * 1024,
  textCharsPerFile: 60000,
  textCharsTotal: 120000,
};

const newId = () => `att-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

function readAsDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(String(fr.result));
    fr.onerror = () => reject(fr.error || new Error('read failed'));
    fr.readAsDataURL(blob);
  });
}

const readAsBytes = (blob) =>
  new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(new Uint8Array(fr.result));
    fr.onerror = () => reject(fr.error || new Error('read failed'));
    fr.readAsArrayBuffer(blob);
  });


/** Downscale + re-encode so a phone screenshot doesn't cost a megabyte. */
async function shrink(dataUrl, declaredMime, maxEdge = LIMITS.imageMaxEdge, maxBytes = LIMITS.imageMaxBytes) {
  const img = await new Promise((resolve, reject) => {
    const i = new Image();
    i.onload = () => resolve(i);
    i.onerror = () => reject(new Error('not a decodable image'));
    i.src = dataUrl;
  }).catch(() => null);
  const mime = declaredMime || dataUrl.slice(5, dataUrl.indexOf(';')) || 'image/png';
  if (!img) return { dataUrl, mime, width: 0, height: 0 };

  const scale = Math.min(1, maxEdge / Math.max(img.naturalWidth, img.naturalHeight));
  const w = Math.max(1, Math.round(img.naturalWidth * scale));
  const h = Math.max(1, Math.round(img.naturalHeight * scale));
  if (scale === 1 && dataUrl.length <= maxBytes) {
    return { dataUrl, mime, width: w, height: h };
  }
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(img, 0, 0, w, h);
  const hasAlpha = /^image\/(png|webp|gif|avif)$/i.test(mime);
  const outMime = hasAlpha ? 'image/webp' : 'image/jpeg';
  let out = canvas.toDataURL(outMime, 0.86);
  if (out.length > maxBytes && outMime !== 'image/jpeg') out = canvas.toDataURL('image/jpeg', 0.82);
  return { dataUrl: out, mime: out.slice(5, out.indexOf(';')), width: w, height: h };
}

async function prepareImage(file, ext) {
  return shrink(await readAsDataUrl(file), file.type || IMAGE_MIME[ext] || 'image/png');
}

/**
 * Shrink a screenshot the agent just took before it goes to the model. A
 * full-page Root-mode capture can be several thousand pixels tall and half a
 * megabyte, and every vision request pays for it.
 * @param {string} dataUrl
 * @returns {Promise<{url:string, mime:string, width:number, height:number}>}
 */
export async function shrinkForModel(dataUrl) {
  if (!dataUrl?.startsWith('data:image/')) return { url: dataUrl, mime: '', width: 0, height: 0 };
  const r = await shrink(dataUrl);
  return { url: r.dataUrl, mime: r.mime, width: r.width, height: r.height };
}

/**
 * @param {File} file
 * @returns {Promise<object>} attachment record; `ok:false` carries a note and
 *   is still returned so the UI can show exactly what failed.
 */
export async function prepareAttachment(file) {
  const name = file.name || 'pasted-file';
  const ext = extOf(name) || (file.type.startsWith('image/') ? file.type.split('/')[1] : '');
  const base = { id: newId(), name, size: file.size, mime: file.type || '' };

  try {
    if (IMAGE_EXT.has(ext) || /^image\/(png|jpeg|webp|gif|bmp|avif)$/i.test(file.type)) {
      if (file.size > LIMITS.imageBytes) {
        return { ...base, kind: 'image', ok: false, note: `Image is ${(file.size / 1048576).toFixed(1)} MB; the limit is ${LIMITS.imageBytes / 1048576} MB.` };
      }
      const img = await prepareImage(file, ext);
      return { ...base, kind: 'image', ok: true, ...img };
    }

    if (file.size > LIMITS.fileBytes) {
      return { ...base, kind: ext || 'file', ok: false, note: `File is ${(file.size / 1048576).toFixed(1)} MB; the limit is ${LIMITS.fileBytes / 1048576} MB.` };
    }
    const bytes = await readAsBytes(file);
    const res = await extractFileText(bytes, name);
    if (!res.ok) return { ...base, kind: res.kind, ok: false, note: res.note };
    let text = res.text;
    let truncated = false;
    if (text.length > LIMITS.textCharsPerFile) {
      text = text.slice(0, LIMITS.textCharsPerFile);
      truncated = true;
    }
    return {
      ...base,
      kind: res.kind,
      ok: true,
      text,
      chars: text.length,
      truncated,
      note: [res.note, truncated ? `Truncated to the first ${LIMITS.textCharsPerFile.toLocaleString()} characters.` : '']
        .filter(Boolean)
        .join(' '),
    };
  } catch (e) {
    return { ...base, kind: ext || 'file', ok: false, note: String(e?.message || e) };
  }
}

/** Files from a drop or paste event, filtered to the ones we can attempt. */
export function filesFrom(dataTransfer) {
  const out = [];
  for (const f of dataTransfer?.files || []) out.push(f);
  if (!out.length && dataTransfer?.items) {
    for (const item of dataTransfer.items) if (item.kind === 'file') {
      const f = item.getAsFile();
      if (f) out.push(f);
    }
  }
  return out;
}

export const isImage = (a) => a?.kind === 'image' && a.ok;

/** The text handed to the model for one attachment. */
export function attachmentText(a) {
  if (!a) return '';
  if (a.kind === 'image') {
    return `[Image attached: ${a.name}${a.width ? `, ${a.width}×${a.height}` : ''}]`;
  }
  if (!a.ok) return `[File could not be read: ${a.name} — ${a.note || 'unknown error'}]`;
  const head = `[File attached: ${a.name} (${a.kind.toUpperCase()}, ${a.chars?.toLocaleString?.() ?? a.text.length} characters)]`;
  const foot = a.truncated ? '\n[… file continues, truncated]' : '';
  const wrapped = a.kind === 'csv' || a.kind === 'tsv' || a.kind === 'json' ? '```' : '';
  return `${head}\n${wrapped}${a.text}${wrapped}${foot}`;
}

/**
 * Text block for a user turn with attachments. Text files are inlined here so
 * the model reads them as context; images travel as separate vision parts.
 */
export function attachmentsToText(attachments) {
  if (!attachments?.length) return '';
  const parts = attachments.filter((a) => a.kind !== 'image' || !a.ok).map(attachmentText);
  return parts.filter(Boolean).join('\n\n');
}

export function imageParts(attachments) {
  return (attachments || [])
    .filter(isImage)
    .map((a) => ({ type: 'image_url', image_url: { url: a.dataUrl, detail: 'auto' } }));
}
