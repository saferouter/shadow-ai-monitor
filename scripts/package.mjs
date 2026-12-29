#!/usr/bin/env node
// Produce the distributable extension package: dist/shadow-ai-monitor-<version>.zip
//
// The archive is everything the extension needs to run, and nothing else —
// no tests, no docs, no scripts, no node_modules. A user (or a store
// reviewer) loads/unpacks it directly; no Node.js or build step involved.
//
//   npm run build && npm run package
//
// Nothing here publishes anything: the zip is a local artifact for manual
// installation, review or an approved store/release upload.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const root = path.resolve(import.meta.dirname, '..');
const dist = path.join(root, 'dist');

// A minimal, dependency-free ZIP writer. Chrome's extension loader reads a
// plain deflate zip; timestamps are fixed so builds of the same tree are
// byte-reproducible, and files are written in the order listed.
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const DOS_TIME = 0;              // 00:00:00
const DOS_DATE = (10 << 9) | (1 << 5) | 1; // 1990-01-01, fixed for reproducibility

function zipArchive(files) {
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const [name, data] of files) {
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = crc32(data);
    const deflated = zlib.deflateRawSync(data, { level: 9 });
    const useDeflate = deflated.length < data.length;
    const payload = useDeflate ? deflated : data;
    const method = useDeflate ? 8 : 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0, 6); // flags
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, nameBuf, payload);
    central.push({ nameBuf, crc, compressed: payload.length, size: data.length, offset, method });
    offset += local.length + nameBuf.length + payload.length;
  }
  const centralStart = offset;
  for (const e of central) {
    const h = Buffer.alloc(46);
    h.writeUInt32LE(0x02014b50, 0);
    h.writeUInt16LE(20, 4);  // version made by
    h.writeUInt16LE(20, 6);  // version needed
    h.writeUInt16LE(0, 8);   // flags
    h.writeUInt16LE(e.method, 10);
    h.writeUInt16LE(DOS_TIME, 12);
    h.writeUInt16LE(DOS_DATE, 14);
    h.writeUInt32LE(e.crc, 16);
    h.writeUInt32LE(e.compressed, 20);
    h.writeUInt32LE(e.size, 24);
    h.writeUInt16LE(e.nameBuf.length, 28);
    h.writeUInt16LE(0, 30);  // extra len
    h.writeUInt16LE(0, 32);  // comment len
    h.writeUInt16LE(0, 34);  // disk start
    h.writeUInt16LE(0, 36);  // internal attrs
    h.writeUInt32LE(0, 38);  // external attrs
    h.writeUInt32LE(e.offset, 42);
    chunks.push(h, e.nameBuf);
    offset += h.length + e.nameBuf.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);  // disk
  end.writeUInt16LE(0, 6);  // cd disk
  end.writeUInt16LE(central.length, 8);
  end.writeUInt16LE(central.length, 10);
  end.writeUInt32LE(offset - centralStart, 12);
  end.writeUInt32LE(centralStart, 16);
  end.writeUInt16LE(0, 20); // comment len
  chunks.push(end);
  return Buffer.concat(chunks);
}

const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
const version = manifest.version;

// Every file the manifest itself names (content scripts, worker, options,
// offscreen page via the OCR host, icons, managed schema) plus the runtime
// assets those files load (the recognizer bundle, the adapter, the glue
// module, the packaged OCR engine) and the licence documents a reviewer
// expects. Anything else (tests, docs, registry sources, build scripts)
// stays out on purpose.
const REQUIRED = [
  'manifest.json',
  'managed-schema.json',
  'LICENSE',
  'NOTICE',
  'icons/icon16.png',
  'icons/icon32.png',
  'icons/icon48.png',
  'icons/icon128.png',
  'src/background.js',
  'src/content.js',
  'src/detection.js',
  'src/events.js',
  'src/files.js',
  'src/ocr-host.js',
  'src/ocr.js',
  'src/offscreen.html',
  'src/onboarding.html',
  'src/onboarding.js',
  'src/options.html',
  'src/options.js',
  'src/pdf-glue.mjs',
  'src/policy.js',
  'src/pii-recognizers.js',
  'src/popup.html',
  'src/popup.js',
  'src/registry.js',
  'src/reporter.js',
  'src/secrets.js',
];

// The vendored OCR engine the offscreen document loads (see vendor/ocr/VENDOR.md).
// Markdown notes stay in the repository: the package carries runtime assets
// and their licences, never developer documentation.
const vendorRoot = path.join(root, 'vendor/ocr');
for (const entry of fs.readdirSync(vendorRoot, { recursive: true })) {
  const rel = path.join('vendor/ocr', entry);
  if (/\.md$/i.test(entry)) continue;
  if (fs.statSync(path.join(root, rel)).isFile()) REQUIRED.push(rel);
}

// The manifest's own references must all be in the package — a missing
// content script or icon here is a broken install for the user, so the
// check is explicit rather than trusting the hand-maintained list.
const referenced = [
  manifest.background && manifest.background.service_worker,
  manifest.options_ui && manifest.options_ui.page,
  manifest.action && manifest.action.default_popup,
  ...Object.values(manifest.icons || {}),
  ...((manifest.content_scripts || []).flatMap((cs) => cs.js || [])),
  ...((manifest.content_scripts || []).flatMap((cs) => cs.css || [])),
  ...((manifest.web_accessible_resources || []).flatMap((r) => r.resources || [])),
].filter(Boolean);
for (const ref of referenced) {
  if (!REQUIRED.includes(ref)) {
    throw new Error(`manifest references ${ref}, which the package list does not carry`);
  }
}
// Files the runtime loads that the manifest does not name (the offscreen
// page's scripts and the worker's importScripts targets).
const offscreen = fs.readFileSync(path.join(root, 'src/offscreen.html'), 'utf8');
for (const m of offscreen.matchAll(/src="([^"]+)"/g)) {
  const rel = path.normalize(path.join('src', m[1]));
  if (!REQUIRED.includes(rel)) throw new Error(`offscreen.html loads ${rel}, missing from the package`);
}
const worker = fs.readFileSync(path.join(root, 'src/background.js'), 'utf8');
for (const m of worker.matchAll(/importScripts\(([^)]+)\)/g)) {
  for (const name of m[1].split(',').map((s) => s.trim().replace(/['"]/g, '')).filter(Boolean)) {
    const rel = path.normalize(path.join('src', name));
    if (!REQUIRED.includes(rel)) throw new Error(`background.js imports ${rel}, missing from the package`);
  }
}

for (const rel of REQUIRED) {
  if (!fs.existsSync(path.join(root, rel))) throw new Error(`missing from the build: ${rel}`);
}

fs.mkdirSync(dist, { recursive: true });
const zip = path.join(dist, `shadow-ai-monitor-${version}.zip`);
fs.rmSync(zip, { force: true });
fs.writeFileSync(zip, zipArchive(REQUIRED.map((rel) => [rel, fs.readFileSync(path.join(root, rel))])));

const size = fs.statSync(zip).size;
console.log(`packaged ${REQUIRED.length} files -> ${path.relative(root, zip)} (${Math.round(size / 1024)} KiB, v${version})`);
