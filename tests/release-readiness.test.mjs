/*
 * Release-readiness checks: the store artifact and the documents a
 * reviewer asks for. These guard structure and consistency — versions,
 * assets, package hygiene, dependency pinning, documentation presence —
 * not exact wording, so rephrasing a sentence never breaks them and a
 * real gap (a missing privacy doc, a stray secret, a drifted pin) does.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

// Same independent central-directory reader as tests/package.test.mjs
// (kept local: a writer bug must not be able to hide in a shared helper).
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
  const nameLen = buf.readUInt16LE(e.localOff + 26);
  const extraLen = buf.readUInt16LE(e.localOff + 28);
  const dataStart = e.localOff + 30 + nameLen + extraLen;
  const data = buf.subarray(dataStart, dataStart + e.compressedSize);
  return e.method === 0 ? data : inflateRawSync(data);
}

function builtZip() {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
  const zipPath = path.join(root, 'dist', `shadow-ai-monitor-${manifest.version}.zip`);
  if (!fs.existsSync(zipPath)) {
    const pkg = spawnSync('node', ['scripts/package.mjs'], { cwd: root, encoding: 'utf8' });
    assert.equal(pkg.status, 0, `packaging must succeed: ${pkg.stderr}`);
  }
  assert.ok(fs.existsSync(zipPath), 'the zip exists for the manifest version');
  return { manifest, zipPath, zip: readZip(zipPath) };
}

// ── Versions ─────────────────────────────────────────────────────────────

test('the shipped zip is named for the manifest and package version', () => {
  // package.test.mjs checks the manifest inside the archive; this checks
  // the artifact name, which is what a release page and a store upload
  // are keyed by.
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const { manifest, zipPath } = builtZip();
  assert.equal(manifest.version, pkg.version, 'manifest.json tracks package.json');
  assert.equal(
    path.basename(zipPath),
    `shadow-ai-monitor-${pkg.version}.zip`,
    'the artifact filename carries the same version'
  );
});

// ── Assets ───────────────────────────────────────────────────────────────

test('every icon the manifest declares exists and is a PNG of the declared size', () => {
  const { manifest } = builtZip();
  for (const [size, rel] of Object.entries(manifest.icons || {})) {
    const file = path.join(root, rel);
    assert.ok(fs.existsSync(file), `${rel} missing`);
    const buf = fs.readFileSync(file);
    assert.deepEqual([...buf.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
      `${rel} is a PNG`);
    // IHDR carries the intrinsic size; the store wants each declared
    // density to actually be that density, not a scaled copy.
    assert.equal(buf.readUInt32BE(16), Number(size), `${rel} width matches its declared size`);
    assert.equal(buf.readUInt32BE(20), Number(size), `${rel} height matches its declared size`);
  }
  for (const ref of [
    manifest.background && manifest.background.service_worker,
    manifest.options_ui && manifest.options_ui.page,
    manifest.action && manifest.action.default_popup,
    ...((manifest.content_scripts || []).flatMap((cs) => cs.js || [])),
  ].filter(Boolean)) {
    assert.ok(fs.existsSync(path.join(root, ref)), `${ref} referenced by the manifest exists`);
  }
});

// ── Package hygiene ──────────────────────────────────────────────────────

test('the package carries no development files, source maps or fixtures', () => {
  const { zip } = builtZip();
  const forbidden = [
    /\.map$/,                       // source maps
    /\.md$/,                        // docs belong in the repo, not the store upload
    /\.(jsx|ts|tsx)$/,              // sources the runtime never loads (src/*.js IS runtime)
    /(^|\/)\.git/, /(^|\/)\.github\//,
    /(^|\/)(test|tests|test\/|fixtures|node_modules|examples|registry|scripts|docs)(\/|$)/,
    /(^|\/)\.env/, /(^|\/)id_rsa/, /\.(pem|key|p12|pfx)$/,
  ];
  for (const name of zip.entries.keys()) {
    // Runtime JavaScript under src/ is expected; the patterns above are
    // anchored to whole path segments so src/background.js never matches.
    for (const re of forbidden) {
      assert.ok(!re.test(name), `${name} must not ship in the package (${re})`);
    }
    assert.ok(!name.includes('..'), `${name} must not escape the archive root`);
    assert.ok(!name.startsWith('/'), `${name} must be a relative path`);
  }
  assert.ok(zip.entries.has('manifest.json'), 'manifest.json is at the package root');
  assert.equal(
    path.basename([...zip.entries.keys()].find((n) => n === 'manifest.json')),
    'manifest.json'
  );
  // Exactly at the root: no manifest.json nested one folder deep.
  assert.ok(![...zip.entries.keys()].some((n) => n.endsWith('/manifest.json') && n !== 'manifest.json'),
    'no nested manifest.json');
});

test('every packaged file belongs to the runtime layout', () => {
  const { zip } = builtZip();
  const rootFiles = new Set(['manifest.json', 'managed-schema.json', 'LICENSE', 'NOTICE']);
  for (const name of zip.entries.keys()) {
    if (rootFiles.has(name)) continue;
    assert.ok(
      /^(icons\/[^/]+\.png|src\/[^/]+|vendor\/ocr\/.+)$/.test(name),
      `${name} is not part of the expected runtime layout`
    );
    assert.ok(!name.includes('/../'), `${name} stays inside its directory`);
  }
});

test('the package contains no credential-shaped material', () => {
  const { zip } = builtZip();
  const secretPatterns = [
    { name: 'private key block', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
    { name: 'AWS access key id', re: /\bAKIA[0-9A-Z]{16}\b/ },
    { name: 'GitHub token', re: /\bgh[pousr]_[A-Za-z0-9]{30,}\b/ },
    { name: 'Slack token', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
    { name: 'generic secret assignment', re: /\b(api[_-]?key|secret|password)\s*[:=]\s*["'][^"']{16,}["']/i },
  ];
  for (const [name, meta] of zip.entries) {
    // Binary assets (icons, wasm, traineddata, png/gz) cannot carry
    // readable secrets and only slow the scan; text is what matters.
    if (/\.(png|wasm|gz|jpg|jpeg|webp|ico)$/.test(name)) continue;
    const text = unzipEntry(zip, name).toString('utf8');
    for (const { name: what, re } of secretPatterns) {
      assert.ok(!re.test(text), `${name} looks like it contains a ${what}`);
    }
  }
});

// ── Recognizer pin consistency ───────────────────────────────────────────

test('package.json and the lockfile pin the same recognizer commit', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
  const spec = pkg.devDependencies['@saferouter/pii-recognizers'];
  const pin = spec.slice(spec.indexOf('#') + 1);
  assert.match(pin, /^[0-9a-f]{40}$/, 'pinned to a full commit SHA');
  const locked = (lock.packages && lock.packages['node_modules/@saferouter/pii-recognizers']) || {};
  assert.equal(
    String(locked.resolved || '').split('#')[1],
    pin,
    'the lockfile resolves the exact commit package.json pins'
  );
  // The committed bundle must name that same commit: the artifact a store
  // uploads is built from the working tree, not from node_modules.
  const bundle = fs.readFileSync(path.join(root, 'src/pii-recognizers.js'), 'utf8');
  assert.ok(bundle.includes(pin), 'the generated recognizer bundle names the pin');
  // ...and the copy in the zip is the copy in the tree.
  const { zip } = builtZip();
  assert.ok(unzipEntry(zip, 'src/pii-recognizers.js').toString('utf8').includes(pin),
    'the packaged recognizer bundle names the pin');
});

test('the packaged recognizer body matches the pinned bundle checksum', () => {
  // The checksum is the body copied from the pinned dependency (the
  // generated header names the commit). test/wiring pins the installed copy;
  // this guards the artifact a reviewer would actually upload.
  const PINNED_BUNDLE_SHA256 = 'caa025f9e51cd7739082095c2882efeb1a972ee2120de3db7a0ef4260e0e18ee';
  const { zip } = builtZip();
  const body = unzipEntry(zip, 'src/pii-recognizers.js').toString('utf8').replace(/^\/\*.*?\*\/\n/s, '');
  const digest = crypto.createHash('sha256').update(Buffer.from(body)).digest('hex');
  assert.equal(digest, PINNED_BUNDLE_SHA256,
    'the packaged source matches the pinned recognizer bundle');
});

test('packaging is byte-reproducible', () => {
  const { zipPath } = builtZip();
  const first = fs.readFileSync(zipPath);
  const pkg = spawnSync('node', ['scripts/package.mjs'], { cwd: root, encoding: 'utf8' });
  assert.equal(pkg.status, 0, `packaging must succeed again: ${pkg.stderr}`);
  const second = fs.readFileSync(zipPath);
  assert.ok(first.equals(second), 'rebuilding the same tree yields the same zip bytes');
});

// ── Documentation presence ───────────────────────────────────────────────

test('the privacy and release documentation a reviewer asks for is present', () => {
  // Presence and structure only — never exact wording, so the prose can be
  // improved freely. A missing file or a missing required section is what
  // fails here.
  const requiredFiles = [
    'docs/PRIVACY.md',            // extension privacy policy
    'docs/DATA-FLOW.md',          // technical data-flow reference
    'docs/PERMISSIONS.md',        // permission audit and rationale
    'docs/PRIVACY-POLICY-PROPOSAL.md', // proposed public-policy changes, for review
    'docs/chrome-web-store/STORE-LISTING.md',
    'docs/chrome-web-store/REVIEWER-GUIDE.md',
    'SECURITY.md',
  ];
  for (const rel of requiredFiles) {
    const file = path.join(root, rel);
    assert.ok(fs.existsSync(file), `${rel} is required release documentation`);
    assert.ok(fs.statSync(file).size > 400, `${rel} is not a stub`);
  }

  const store = fs.readFileSync(path.join(root, 'docs/chrome-web-store/STORE-LISTING.md'), 'utf8');
  for (const heading of [
    /^##\s+Short description/m,
    /^##\s+Full description/m,
    /^##\s+Single-purpose statement/m,
    /^##\s+Permission justification/m,
    /^##\s+Privacy and data use/m,
    /^##\s+Supported AI applications/m,
    /^##\s+Known limitations/m,
    /^##\s+(Installation and )?First run/mi,
    /^##\s+Reviewer (test )?instructions/mi,
    /^##\s+Release notes/m,
  ]) {
    assert.match(store, heading, `store listing needs a "${heading.source}" section`);
  }

  const reviewer = fs.readFileSync(path.join(root, 'docs/chrome-web-store/REVIEWER-GUIDE.md'), 'utf8');
  // Reviewer steps must be runnable with synthetic data only.
  for (const concept of [/unpacked/i, /synthetic|fake|dummy/i, /local-only/i, /permission/i]) {
    assert.match(reviewer, concept, `reviewer guide must cover ${concept}`);
  }
});

test('the data-flow document records processing, storage, transmission and retention', () => {
  const doc = fs.readFileSync(path.join(root, 'docs/DATA-FLOW.md'), 'utf8');
  for (const heading of [
    /^##\s+Data categories/m,
    /processing location/i,
    /storage location/i,
    /transmission/i,
    /retention/i,
    /deletion/i,
  ]) {
    assert.match(doc, heading, `data-flow document needs "${heading}"`);
  }
  // The table must exist and be populated: a header row with the four
  // dimensions plus at least a handful of category rows.
  assert.match(doc, /\|[^\n]*Processing[^\n]*\|/i, 'table column for processing location');
  assert.match(doc, /\|[^\n]*Storage[^\n]*\|/i, 'table column for storage location');
  assert.match(doc, /\|[^\n]*Transmission[^\n]*\|/i, 'table column for transmission');
  const rows = doc.split('\n').filter((l) => /^\|\s*[^|-]/.test(l));
  assert.ok(rows.length >= 6, 'the data-category table has rows, not just a header');
});
