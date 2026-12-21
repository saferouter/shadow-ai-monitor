// Wiring test: the content-script bundle must expose everything content.js
// uses. This is the test that would have caught the two P1s (registry global
// mismatch and events.js missing from the manifest).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

test('manifest loads every module content.js needs', () => {
  const manifest = JSON.parse(fs.readFileSync(new URL('../manifest.json', import.meta.url)));
  const js = manifest.content_scripts[0].js;
  for (const need of [
    'src/pii-classes.js',
    'src/registry.js',
    'src/policy.js',
    'src/events.js',
    'src/files.js',
    'src/content.js',
  ]) {
    assert.ok(js.includes(need), `${need} missing from manifest content scripts`);
  }
});

test('the manifest runs the content script in all frames', () => {
  const manifest = JSON.parse(fs.readFileSync(new URL('../manifest.json', import.meta.url)));
  assert.equal(manifest.content_scripts[0].all_frames, true, 'embedded iframed chats must be covered');
});

test('the manifest declares optional — never standing — host permissions', () => {
  const manifest = JSON.parse(fs.readFileSync(new URL('../manifest.json', import.meta.url)));
  // Nothing is granted at install: the user grants per-origin access at
  // options-save time. Host permissions gate the service worker's
  // cross-origin fetches; CORS alone is only ever a fallback.
  assert.equal(manifest.host_permissions, undefined, 'no standing host_permissions');
  assert.deepEqual(
    [...manifest.optional_host_permissions].sort(),
    ['https://*/*'],
    'optional_host_permissions covers the https-only origins the options page accepts'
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
  for (const m of ['pii-classes', 'registry', 'policy', 'events', 'files']) {
    require(`../src/${m}.js`);
  }
  const SR = globalThis.SR;
  assert.ok(Array.isArray(SR.REGISTRY) && SR.REGISTRY.length > 0, 'SR.REGISTRY missing');
  assert.equal(typeof SR.buildEvent, 'function', 'SR.buildEvent missing');
  assert.equal(typeof SR.countMatches, 'function', 'SR.countMatches missing');
  assert.equal(typeof SR.effectiveAction, 'function', 'SR.effectiveAction missing');
  assert.equal(typeof SR.uploadDecision, 'function', 'SR.uploadDecision missing');
  assert.equal(typeof SR.uploadScanDecision, 'function', 'SR.uploadScanDecision missing');
  assert.equal(typeof SR.scanFiles, 'function', 'SR.scanFiles missing');
  assert.equal(typeof SR.SCAN_LIMIT, 'number', 'SR.SCAN_LIMIT missing');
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
