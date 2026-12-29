// Packages the extension for distribution.
//
//   node build.mjs          -> dist/page-agent-<version>.zip
//   node build.mjs --crx    -> also dist/page-agent-<version>.crx (needs Chrome)
//
// The zip has manifest.json at its root, which is the layout both the Chrome
// Web Store and "Load unpacked" expect. The file list is an allowlist rather
// than a copy of the working tree, so .git/, dist/, test fixtures and editor
// leftovers can never end up inside something a user installs.
//
// Dependency-free: no node_modules in a repo that ships a browser extension,
// and zlib already provides raw deflate and crc32.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.join(ROOT, 'dist');
const STAGE = path.join(DIST, 'unpacked');

const CHROME = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  path.join(os.homedir(), 'AppData/Local/Google/Chrome/Application/chrome.exe'),
].find((p) => fs.existsSync(p));

/** What ships. Everything here is loaded by the browser at runtime. */
const INCLUDE = [
  'manifest.json',
  'background.js',
  'sidepanel.html',
  'sidepanel.css',
  'sidepanel.js',
  'options.html',
  'options.css',
  'options.js',
  'options-headless.js',
  'lib',
  'content',
  'icons',
  '_locales',
  'LICENSE',
];

/** Must be present after collection, even if nothing imports them directly. */
const REQUIRED = [
  'manifest.json',
  'background.js',
  'sidepanel.html',
  'sidepanel.js',
  'options.html',
  'options.js',
  'content/page.js',
  'lib/agent.js',
  'lib/api.js',
  'lib/settings.js',
  'lib/db.js',
  'lib/cdp.js',
  'lib/memory.js',
  'lib/permissions.js',
  'lib/run.js',
  'icons/16.png',
  'icons/128.png',
];

function walk(rel, out = []) {
  const abs = path.join(ROOT, rel);
  if (fs.statSync(abs).isDirectory()) {
    for (const name of fs.readdirSync(abs).sort()) walk(path.join(rel, name), out);
  } else {
    out.push(rel.split(path.sep).join('/'));
  }
  return out;
}

function collect() {
  const files = [];
  for (const entry of INCLUDE) {
    if (!fs.existsSync(path.join(ROOT, entry))) continue; // LICENSE is optional
    walk(entry, files);
  }
  for (const need of REQUIRED) {
    if (!files.includes(need)) throw new Error(`required file not collected: ${need}`);
  }
  const uniq = [...new Set(files)].sort();
  // Nothing generated, hidden or temporary belongs in a package.
  const bad = uniq.filter((f) => /(^|\/)(\.|dist\/)|\.(pem|crx|zip|log|map)$|~$/.test(f));
  if (bad.length) throw new Error(`refusing to package: ${bad.join(', ')}`);
  return uniq;
}

/** A credential inside a package anyone can unzip is a leaked credential. */
function assertNoSecrets(files) {
  const patterns = [
    [/\bsk-[A-Za-z0-9_-]{20,}/, 'API key'],
    [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, 'private key'],
  ];
  for (const f of files.filter((x) => /\.(js|json|html)$/.test(x))) {
    const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
    for (const [re, what] of patterns) {
      const m = src.match(re);
      if (m) throw new Error(`possible ${what} in ${f}: ${m[0].slice(0, 12)}…`);
    }
  }
}

/* ---------------- zip ---------------- */

function dosStamp(d) {
  return {
    time: ((d.getHours() & 0x1f) << 11) | ((d.getMinutes() & 0x3f) << 5) | (Math.floor(d.getSeconds() / 2) & 0x1f),
    date: (((d.getFullYear() - 1980) & 0x7f) << 9) | (((d.getMonth() + 1) & 0xf) << 5) | (d.getDate() & 0x1f),
  };
}

function buildZip(entries) {
  const parts = [];
  const central = [];
  // Fixed timestamp: rebuilding the same sources produces the same bytes, so
  // "did the package change?" is answerable by comparing hashes.
  const { time, date } = dosStamp(new Date('2020-01-01T00:00:00Z'));
  let offset = 0;

  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const deflated = zlib.deflateRawSync(data, { level: 9 });
    const stored = deflated.length >= data.length;
    const body = stored ? data : deflated;
    const crc = zlib.crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(stored ? 0 : 8, 8); // 0 = store, 8 = deflate
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    parts.push(local, nameBuf, body);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4); // version made by
    cd.writeUInt16LE(20, 6); // version needed
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(stored ? 0 : 8, 10);
    cd.writeUInt16LE(time, 12);
    cd.writeUInt16LE(date, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(body.length, 20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(offset, 42);
    central.push(cd, nameBuf);

    offset += local.length + nameBuf.length + body.length;
  }

  const cdBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cdBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cdBuf, end]);
}

/* ---------------- crx ---------------- */

function packCrx(stageDir, outBase) {
  if (!CHROME) throw new Error('Chrome not found; cannot make a .crx');
  const keyPath = path.join(DIST, 'page-agent.pem');
  fs.rmSync(`${outBase}.crx`, { force: true });
  // Chrome writes the .crx and .pem next to the input folder, so the staged
  // copy is the input and both outputs are moved into dist/ afterwards. Without
  // an existing key Chrome generates one — and with it, a NEW extension ID.
  const args = fs.existsSync(keyPath)
    ? [`--pack-extension=${stageDir}`, `--pack-extension-key=${keyPath}`]
    : [`--pack-extension=${stageDir}`];
  try {
    execFileSync(CHROME, args, { stdio: 'pipe', timeout: 60000 });
  } catch (e) {
    // Chrome exits non-zero even on success in some builds; the artefacts on
    // disk are the real answer, so fall through and check for them.
    if (!fs.existsSync(`${stageDir}.crx`)) {
      const msg = e?.stderr?.toString?.() || e?.message || String(e);
      throw new Error(`Chrome could not pack the extension: ${msg.slice(0, 300)}`);
    }
  }
  const produced = `${stageDir}.crx`;
  if (!fs.existsSync(produced)) throw new Error('Chrome did not produce a .crx');
  fs.renameSync(produced, `${outBase}.crx`);

  let key = keyPath;
  if (fs.existsSync(`${stageDir}.pem`)) {
    fs.renameSync(`${stageDir}.pem`, keyPath);
    key = keyPath;
  }
  return { crx: `${outBase}.crx`, key };
}

/* ---------------- main ---------------- */

const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
if (manifest.manifest_version !== 3) throw new Error('expected a Manifest V3 extension');

const files = collect();
assertNoSecrets(files);

const entries = files.map((f) => ({ name: f, data: fs.readFileSync(path.join(ROOT, f)) }));
const raw = entries.reduce((a, e) => a + e.data.length, 0);

fs.rmSync(STAGE, { recursive: true, force: true });
fs.mkdirSync(STAGE, { recursive: true });
for (const e of entries) {
  const dest = path.join(STAGE, e.name);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, e.data);
}

const base = path.join(DIST, `page-agent-${manifest.version}`);
const zip = buildZip(entries);
fs.writeFileSync(`${base}.zip`, zip);

console.log(`page-agent ${manifest.version} (Manifest V${manifest.manifest_version})`);
console.log(`  ${entries.length} files, ${(raw / 1024).toFixed(1)} KiB raw -> ${(zip.length / 1024).toFixed(1)} KiB zipped`);
for (const e of entries) console.log(`    ${String(e.data.length).padStart(8)}  ${e.name}`);
console.log(`\n  ${path.relative(ROOT, `${base}.zip`)}`);
console.log(`  ${path.relative(ROOT, STAGE)}/  (same content, loadable unpacked)`);

if (process.argv.includes('--crx')) {
  const { crx, key } = packCrx(STAGE, base);
  console.log(`  ${path.relative(ROOT, crx)}`);
  console.log(`  signing key: ${key}`);
  console.log('  note: a .crx signed with a new key gets a different extension ID than the');
  console.log('  unpacked copy, so it installs as a separate extension with empty storage.');
}
