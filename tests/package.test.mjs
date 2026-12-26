/*
 * The production package: what `npm run package` produces must be exactly
 * loadable — every manifest reference present, nothing stray, and the
 * manifest inside the archive identical to the one in the repo. This is
 * the artifact a non-developer installs, so it is tested like code.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

// Minimal ZIP central-directory reader (the writer is scripts/package.mjs;
// reading is deliberately independent, so a writer bug cannot hide here).
function readZip(file) {
  const buf = fs.readFileSync(file);
  const entries = new Map();
  let eocd = buf.length - 22;
  for (; eocd >= 0; eocd--) {
    if (buf.readUInt32LE(eocd) === 0x06054b50) break;
  }
  assert.ok(eocd >= 0, 'zip end-of-central-directory found');
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  for (let i = 0; i < count; i++) {
    assert.equal(buf.readUInt32LE(off), 0x02014b50, 'central directory record');
    const method = buf.readUInt16LE(off + 10);
    const compressedSize = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28);
    const localOff = buf.readUInt32LE(off + 42);
    const name = buf.subarray(off + 46, off + 46 + nameLen).toString('utf8');
    entries.set(name, { method, compressedSize, localOff });
    off += 46 + nameLen;
  }
  return { buf, entries };
}

function unzipEntry({ buf, entries }, name) {
  const e = entries.get(name);
  assert.ok(e, `${name} present in the archive`);
  const local = e.localOff;
  assert.equal(buf.readUInt32LE(local), 0x04034b50, `${name} local header`);
  const nameLen = buf.readUInt16LE(local + 26);
  const extraLen = buf.readUInt16LE(local + 28);
  const dataStart = local + 30 + nameLen + extraLen;
  const data = buf.subarray(dataStart, dataStart + e.compressedSize);
  return e.method === 0 ? data : inflateRawSync(data);
}

const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));

// Every file the manifest names, plus the runtime-loaded ones (the
// offscreen page's scripts and the worker's importScripts targets) —
// scripts/package.mjs validates the same closure, so this test fails if
// either the package list or the runtime references drift.
function referencedFiles() {
  const refs = new Set();
  const add = (f) => f && refs.add(path.normalize(f));
  add(manifest.background && manifest.background.service_worker);
  add(manifest.options_ui && manifest.options_ui.page);
  add(manifest.action && manifest.action.default_popup);
  for (const icon of Object.values(manifest.icons || {})) add(icon);
  for (const cs of manifest.content_scripts || []) {
    for (const f of [...(cs.js || []), ...(cs.css || [])]) add(f);
  }
  for (const war of manifest.web_accessible_resources || []) {
    for (const f of war.resources || []) add(f);
  }
  const offscreen = fs.readFileSync(path.join(root, 'src/offscreen.html'), 'utf8');
  for (const m of offscreen.matchAll(/src="([^"]+)"/g)) add(path.normalize(path.join('src', m[1])));
  const worker = fs.readFileSync(path.join(root, 'src/background.js'), 'utf8');
  for (const m of worker.matchAll(/importScripts\(([^)]+)\)/g)) {
    for (const n of m[1].split(',').map((s) => s.trim().replace(/['"]/g, '')).filter(Boolean)) {
      add(path.normalize(path.join('src', n)));
    }
  }
  const onboarding = fs.readFileSync(path.join(root, 'src/onboarding.html'), 'utf8');
  for (const m of onboarding.matchAll(/src="([^"]+)"/g)) add(path.normalize(path.join('src', m[1])));
  return refs;
}

test('the production package builds, matches the manifest and carries no strays', () => {
  const pkg = spawnSync('node', ['scripts/package.mjs'], { cwd: root, encoding: 'utf8' });
  assert.equal(pkg.status, 0, `npm run package must succeed: ${pkg.stderr}`);

  const zipPath = path.join(root, 'dist', `shadow-ai-monitor-${manifest.version}.zip`);
  assert.ok(fs.existsSync(zipPath), 'the zip exists for the manifest version');

  const { entries } = readZip(zipPath);
  // No stray files: only the package layout the extension needs.
  const TOP = new Set([
    'manifest.json', 'managed-schema.json', 'LICENSE', 'NOTICE',
    'icons', 'src', 'vendor',
  ]);
  for (const name of entries.keys()) {
    assert.ok(TOP.has(name.split('/')[0]), `${name} belongs to the package layout`);
  }
  // Every referenced file is in the archive — checked as content too.
  for (const ref of referencedFiles()) {
    assert.ok(entries.has(ref), `${ref} (referenced by the manifest/runtime) is in the zip`);
  }
  // The packaged manifest is the repo manifest, byte for byte.
  const packagedManifest = unzipEntry({ buf: fs.readFileSync(zipPath), entries }, 'manifest.json');
  assert.equal(
    packagedManifest.toString(),
    fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'),
    'the archived manifest is current'
  );
  // The packaged recognizer bundle names the pinned commit it was built
  // from — the drift guard travels with the artifact.
  const pkgPii = unzipEntry({ buf: fs.readFileSync(zipPath), entries }, 'src/pii-recognizers.js');
  const pin = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
    .devDependencies['@saferouter/pii-recognizers'];
  const sha = pin.slice(pin.indexOf('#') + 1);
  assert.ok(pkgPii.toString().includes(sha), 'the packaged recognizer bundle names its pin');
});
