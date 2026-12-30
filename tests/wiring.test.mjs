// Wiring test: the content-script bundle must expose everything content.js
// uses. This is the test that would have caught the two P1s (registry global
// mismatch and events.js missing from the manifest).
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

test('manifest loads every module content.js needs', () => {
  const manifest = JSON.parse(fs.readFileSync(new URL('../manifest.json', import.meta.url)));
  const js = manifest.content_scripts[0].js;
  for (const need of [
    'src/pii-recognizers.js',
    'src/detection.js',
    'src/registry.js',
    'src/policy.js',
    'src/events.js',
    'src/files.js',
    'src/ocr.js',
    'src/content.js',
  ]) {
    assert.ok(js.includes(need), `${need} missing from manifest content scripts`);
  }
  // The recognizer bundle is generated from the pinned dependency and the
  // adapter must sit between it and everything that consumes counts.
  assert.ok(
    js.indexOf('src/pii-recognizers.js') < js.indexOf('src/detection.js') &&
      js.indexOf('src/detection.js') < js.indexOf('src/content.js'),
    'recognizer bundle, then adapter, before content.js'
  );
  // ocr.js must come after files.js only matters for readability — both run
  // before any event — but it must come BEFORE content.js, which dispatches
  // the submissions files.js scans.
  assert.ok(js.indexOf('src/ocr.js') < js.indexOf('src/content.js'), 'ocr.js loaded before content.js');
});

test('the OCR host is declared and the engine is packaged', () => {
  const manifest = JSON.parse(fs.readFileSync(new URL('../manifest.json', import.meta.url)));
  assert.ok(manifest.permissions.includes('offscreen'), 'chrome.offscreen needs the permission');
  const root = new URL('..', import.meta.url).pathname;
  const exists = (p) => fs.existsSync(path.join(root, p));
  // The offscreen host page and every asset it loads must ship in the
  // package: OCR is deliberately not a network event (see vendor/ocr/VENDOR.md).
  for (const p of [
    'src/offscreen.html',
    'src/ocr-host.js',
    'src/pdf-glue.mjs',
    'src/pii-recognizers.js',
    'src/detection.js',
    'vendor/ocr/tesseract.min.js',
    'vendor/ocr/worker.min.js',
    'vendor/ocr/tesseract-core-simd-lstm.wasm.js',
    'vendor/ocr/tesseract-core-simd-lstm.wasm',
    'vendor/ocr/lang/eng.traineddata.gz',
    'vendor/ocr/pdf/pdf.min.mjs',
    'vendor/ocr/pdf/pdf.worker.min.mjs',
    'vendor/ocr/pdf/wasm/jbig2.wasm',
    'vendor/ocr/pdf/wasm/openjpeg.wasm',
  ]) {
    assert.ok(exists(p), `${p} missing from the package`);
  }
  // The host page loads the vendored main script and the host module.
  const html = fs.readFileSync(path.join(root, 'src/offscreen.html'), 'utf8');
  assert.ok(html.includes('../vendor/ocr/tesseract.min.js'), 'offscreen.html must load the vendored engine');
  assert.ok(html.includes('pii-recognizers.js'), 'offscreen.html must load the bundled recognizer');
  assert.ok(html.includes('detection.js'), 'offscreen.html must load the scope adapter');
  assert.ok(html.includes('pdf-glue.mjs'), 'offscreen.html must load the pdf.js bridge');
  assert.ok(html.includes('ocr-host.js'), 'offscreen.html must load the host module');
  // The host loads the pinned core variant by file (verbatim corePath, no
  // feature detect) and the packaged language data.
  const host = fs.readFileSync(path.join(root, 'src/ocr-host.js'), 'utf8');
  assert.ok(host.includes('tesseract-core-simd-lstm.wasm.js'), 'host must pin the vendored core');
  assert.ok(host.includes("langPath: base + 'lang/'"), 'host must use the packaged language data');
  assert.ok(host.includes("workerBlobURL: false"), 'a blob worker cannot importScripts chrome-extension:// files');
});

test('the manifest CSP allows WebAssembly for the extension pages', () => {
  // Measured, not assumed (see vendor/ocr/VENDOR.md): without this
  // allowance the engine's wasm compile aborts — silently, so OCR would
  // fail as a timeout on every image rather than as a visible error.
  const manifest = JSON.parse(fs.readFileSync(new URL('../manifest.json', import.meta.url)));
  const csp = manifest.content_security_policy && manifest.content_security_policy.extension_pages;
  assert.ok(csp, 'an explicit extension_pages CSP is declared');
  assert.match(csp, /'wasm-unsafe-eval'/, 'wasm compilation is allowed');
  assert.match(csp, /script-src 'self'/, 'scripts stay same-origin only');
  assert.doesNotMatch(csp, /'unsafe-eval'/, 'general eval stays forbidden');
  assert.doesNotMatch(csp, /https?:/, 'no remote script sources');
});

test('the manifest runs the content script in all frames and inside origin-less editors', () => {
  const manifest = JSON.parse(fs.readFileSync(new URL('../manifest.json', import.meta.url)));
  assert.equal(manifest.content_scripts[0].all_frames, true, 'embedded iframed chats must be covered');
  // Editors embedded in about:blank / srcdoc frames take the creator
  // origin: both fallback flags are needed for the content script to run
  // there (content.js attributes the frame through ancestorOrigins).
  assert.equal(manifest.content_scripts[0].match_about_blank, true);
  assert.equal(manifest.content_scripts[0].match_origin_as_fallback, true);
  const template = JSON.parse(fs.readFileSync(new URL('../manifest.template.json', import.meta.url)));
  assert.equal(template.content_scripts[0].match_about_blank, true);
  assert.equal(template.content_scripts[0].match_origin_as_fallback, true);
});

test('the version is declared once and agrees everywhere it is shipped', () => {
  // Four files carry a version and only one is authoritative (package.json);
  // the manifests are generated/checked in and policy.js declares the
  // SR.VERSION that every event's agentVersion and the popup display carry.
  // A bump that misses one of them ships a store listing (or events) that
  // disagree with the npm metadata. This test is the drift guard: they must
  // move together.
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url)));
  const manifest = JSON.parse(fs.readFileSync(new URL('../manifest.json', import.meta.url)));
  const template = JSON.parse(fs.readFileSync(new URL('../manifest.template.json', import.meta.url)));
  assert.equal(manifest.version, pkg.version, 'manifest.json tracks package.json');
  assert.equal(template.version, pkg.version, 'manifest.template.json tracks package.json');
  require('../src/policy.js');
  assert.equal(globalThis.SR.VERSION, pkg.version, 'SR.VERSION (event agentVersion, popup) tracks package.json');
});

test('the manifest declares optional — never standing — host permissions', () => {
  const manifest = JSON.parse(fs.readFileSync(new URL('../manifest.json', import.meta.url)));
  // Nothing is granted at install: the user grants per-origin access at
  // options-save time. Host permissions gate the service worker's
  // cross-origin fetches; CORS alone is only ever a fallback.
  assert.equal(manifest.host_permissions, undefined, 'no standing host_permissions');
  assert.deepEqual(
    [...manifest.optional_host_permissions].sort(),
    ['http://127.0.0.1/*', 'http://localhost/*', 'https://*/*'],
    'optional_host_permissions covers every origin the options page accepts: https anywhere, http only on loopback'
  );
});

test('the managed schema uses only attributes Chrome validates', () => {
  // Chrome's managed-storage schema validator rejects
  // `additionalProperties` (boolean or schema object) outright with
  // "Invalid type for attribute 'additionalProperties'" — which refused to
  // install the whole extension (found by the real-Chrome pass). Value
  // validation for perSite/perClass lives in policy.js instead.
  const schema = JSON.parse(fs.readFileSync(new URL('../managed-schema.json', import.meta.url)));
  const hasAdditionalProperties = (node) => {
    if (Array.isArray(node)) return node.some(hasAdditionalProperties);
    if (node && typeof node === 'object') {
      return Object.entries(node).some(([k, v]) =>
        k === 'additionalProperties' || hasAdditionalProperties(v));
    }
    return false;
  };
  assert.equal(hasAdditionalProperties(schema), false,
    'no additionalProperties: Chrome refuses to install the extension with it');
});

test('the loaded modules expose the content-script API', () => {
  for (const m of ['pii-recognizers', 'detection', 'secrets', 'registry', 'policy', 'events', 'files', 'ocr']) {
    require(`../src/${m}.js`);
  }
  const SR = globalThis.SR;
  assert.ok(Array.isArray(SR.REGISTRY) && SR.REGISTRY.length > 0, 'SR.REGISTRY missing');
  assert.equal(typeof SR.buildEvent, 'function', 'SR.buildEvent missing');
  assert.equal(typeof SR.detect, 'function', 'SR.detect missing (the recognizer package API)');
  assert.equal(typeof SR.scanPII, 'function', 'SR.scanPII missing (the Monitor adapter)');
  assert.equal(typeof SR.effectiveAction, 'function', 'SR.effectiveAction missing');
  assert.equal(typeof SR.uploadDecision, 'function', 'SR.uploadDecision missing');
  assert.equal(typeof SR.uploadScanDecision, 'function', 'SR.uploadScanDecision missing');
  assert.equal(typeof SR.scanFiles, 'function', 'SR.scanFiles missing');
  assert.equal(typeof SR.SCAN_LIMIT, 'number', 'SR.SCAN_LIMIT missing');
  assert.equal(typeof SR.ocrRecognizeImage, 'function', 'SR.ocrRecognizeImage missing');
  assert.equal(typeof SR.ocrPlanPixels, 'function', 'SR.ocrPlanPixels missing');
  assert.equal(typeof SR.OCR_TIMEOUT_MS, 'number', 'SR.OCR_TIMEOUT_MS missing');
});

test('the bundled recognizer is generated from the pinned dependency', () => {
  // src/pii-recognizers.js is a build artefact (scripts/build.mjs copies the
  // pinned package's classic build over it). It is committed so the
  // extension loads without an npm step, and this test keeps the copy from
  // drifting. The expected content is pinned by CHECKSUM, not by comparing
  // against node_modules: a stale or swapped node_modules copy must fail
  // here, not pass against itself. (Recompute the constant only when
  // moving the pin: sha256 of the pinned bundle.)
  const PINNED_BUNDLE_SHA256 = 'cc83b22a3d994b221534b6a539654942e7258c85fd1c39d784545fc6c0be5078';
  const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
  const root2 = path.join(new URL('..', import.meta.url).pathname);
  const installed = path.join(root2, 'node_modules/@saferouter/pii-recognizers/js/pii-recognizers.global.js');
  const generated = path.join(root2, 'src/pii-recognizers.js');
  if (!fs.existsSync(installed)) {
    // The dependency is not installed in a bare checkout; the CI step that
    // regenerates and diffs the artefact covers the currency check there.
    return;
  }
  assert.equal(sha256(fs.readFileSync(installed)), PINNED_BUNDLE_SHA256,
    'the installed recognizer package is not the pinned content');
  const generatedBody = fs.readFileSync(generated, 'utf8').replace(/^\/\*.*?\*\/\n/s, '');
  const installedBody = fs.readFileSync(installed, 'utf8');
  assert.equal(sha256(Buffer.from(generatedBody)), PINNED_BUNDLE_SHA256,
    'src/pii-recognizers.js is stale — run npm run build');
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url)));
  const spec = pkg.devDependencies['@saferouter/pii-recognizers'] || '';
  const pin = spec.slice(spec.indexOf('#') + 1);
  assert.match(pin, /^[0-9a-f]{40}$/, 'the recognizer dependency is pinned to a commit SHA');
  assert.ok(
    fs.readFileSync(generated, 'utf8').includes(pin),
    'the generated bundle names the commit it was generated from'
  );
});

test('the onboarding page exists, is self-contained and opens once on install', () => {
  const root = new URL('..', import.meta.url).pathname;
  for (const p of ['src/onboarding.html', 'src/onboarding.js']) {
    assert.ok(fs.existsSync(path.join(root, p)), `${p} missing from the package`);
  }
  const html = fs.readFileSync(path.join(root, 'src/onboarding.html'), 'utf8');
  // Plain-language coverage of the required disclosures, kept current by
  // this test: what is watched, what is looked for, best-effort blocking,
  // what stays local, what leaves, what can never be seen.
  for (const phrase of [
    'paste', 'drag-and-drop', 'file upload',
    'on your device', 'Recommended',
    'best-effort',
    'never leave the browser',
    'nothing is transmitted anywhere',
    'type by hand', 'Voice input', 'IDE', 'API',
  ]) {
    assert.ok(html.includes(phrase), `onboarding must mention "${phrase}"`);
  }
  // No remote scripts: the tour is local like everything else.
  assert.doesNotMatch(html, /src="https?:/, 'onboarding loads no remote scripts');
  // The adapter needs the recognizer bundle: the package must load first,
  // in this page like in every other one that uses detection.js.
  assert.ok(
    html.indexOf('src="pii-recognizers.js"') < html.indexOf('src="detection.js"'),
    'onboarding loads the recognizer bundle before the adapter'
  );
  // The worker opens it once, on install only, guarded by storage.
  const worker = fs.readFileSync(path.join(root, 'src/background.js'), 'utf8');
  assert.match(worker, /reason === 'install'/, 'onboarding opens on install only');
  assert.match(worker, /onboardedAt/, 'the install guard is the storage flag');
});

test('the options page loads the recognizer and configuration adapter', () => {
  const root = new URL('..', import.meta.url).pathname;
  const html = fs.readFileSync(path.join(root, 'src/options.html'), 'utf8');
  for (const script of ['pii-recognizers.js', 'detection.js', 'policy.js', 'options.js']) {
    assert.ok(html.includes(`src="${script}"`), `options page must load ${script}`);
  }
  // The detection catalogue is derived, not hardcoded: the UI module uses
  // the registry-derived API.
  const js = fs.readFileSync(path.join(root, 'src/options.js'), 'utf8');
  assert.match(js, /detectionCatalogue\(\)/, 'options.js builds the UI from the registry catalogue');
  assert.match(js, /detectionConfig/, 'options.js persists the detection configuration');
});

test('the options page links the canonical published privacy policy', () => {
  const root = new URL('..', import.meta.url).pathname;
  const html = fs.readFileSync(path.join(root, 'src/options.html'), 'utf8');
  // The in-product disclosure must point at the published policy the store
  // listing also uses — not at a moving GitHub blob of this repository.
  assert.match(
    html,
    /<a href="https:\/\/saferouter\.in\/privacy\.html" target="_blank" rel="noopener noreferrer"/,
    'options page must link https://saferouter.in/privacy.html in a new tab'
  );
  assert.ok(
    !html.includes('github.com/saferouter/shadow-ai-monitor/blob/main/docs/PRIVACY.md'),
    'options page must not link the repository privacy doc'
  );
});

test('the popup exposes monitoring scope and reporting state', () => {
  const root = new URL('..', import.meta.url).pathname;
  const html = fs.readFileSync(path.join(root, 'src/popup.html'), 'utf8');
  for (const id of ['scope', 'reporting', 'permissionRow']) {
    assert.ok(html.includes(`id="${id}"`), `popup must carry the ${id} row`);
  }
  const js = fs.readFileSync(path.join(root, 'src/popup.js'), 'utf8');
  assert.match(js, /permissionHealth/, 'popup surfaces stale-site-access cleanup failures');
  assert.match(js, /resolveDetectionConfig/, 'popup resolves the stored configuration');
  assert.match(js, /legacyDetectionConfig/, 'popup falls back to the upgrade default');
  assert.match(js, /normalizeDetectionConfig/, 'popup normalizes stored values like the scanner');
  // ...and so does the settings page: what is displayed is what is enforced.
  const options = fs.readFileSync(path.join(root, 'src/options.js'), 'utf8');
  assert.match(options, /normalizeDetectionConfig/, 'options normalizes stored values like the scanner');
});

test('manifest match patterns cover subdomains as well as the apex (P2-7)', () => {
  const manifest = JSON.parse(fs.readFileSync(new URL('../manifest.json', import.meta.url)));
  const matches = manifest.content_scripts[0].matches;
  assert.ok(matches.includes('https://chatgpt.com/*'), 'apex pattern present');
  assert.ok(matches.includes('https://*.chatgpt.com/*'), 'subdomain wildcard present');
  assert.ok(matches.every((m) => /^https:\/\/(?:\*\.)?[a-z0-9.-]+\//.test(m)),
    'every pattern is an https host (optionally wildcarded)');
});

test('registry entries and schema carry no unused policy field (P3-2)', () => {
  const registry = JSON.parse(fs.readFileSync(new URL('../registry/registry.json', import.meta.url)));
  const schema = JSON.parse(fs.readFileSync(new URL('../registry/schema.json', import.meta.url)));
  assert.equal(schema.$defs.app.properties.policy, undefined);
  assert.ok(!schema.$defs.app.required.includes('policy'));
  assert.ok(registry.apps.every((a) => !('policy' in a)), 'no app carries a policy field');
});
