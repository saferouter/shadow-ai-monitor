import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
require('../src/policy.js');
const SR = globalThis.SR;

test('merge overrides defaults and normalises actions', () => {
  const p = SR.mergePolicy(SR.defaultPolicy(), {
    defaultAction: 'nonsense',
    perSite: { 'chatgpt.com': 'block', 'x.com': 'nonsense' },
    perClass: { aadhaar: 'block' },
    governance: { endpoint: 'https://gov.example/events' },
  });
  assert.equal(p.defaultAction, 'warn');
  assert.equal(p.perSite['chatgpt.com'], 'block');
  assert.equal(p.perSite['x.com'], 'warn');
  assert.equal(p.perClass.aadhaar, 'block');
  assert.equal(p.governance.endpoint, 'https://gov.example/events');
});

test('the strictest rule wins', () => {
  const p = SR.mergePolicy(SR.defaultPolicy(), {
    defaultAction: 'warn',
    perSite: { 'chatgpt.com': 'audit' },
    perClass: { aadhaar: 'block' },
  });
  assert.equal(SR.actionFor(p, 'chatgpt.com', ['email']), 'audit');
  assert.equal(SR.actionFor(p, 'chatgpt.com', ['email', 'aadhaar']), 'block');
});

test('local-only mode cannot silently allow', () => {
  const local = SR.mergePolicy(SR.defaultPolicy(), { defaultAction: 'allow' });
  assert.equal(SR.isGoverned(local), false);
  assert.equal(SR.effectiveAction(local, 'chatgpt.com', ['pan']), 'warn');
  const governed = SR.mergePolicy(local, { governance: { endpoint: 'https://gov.example' } });
  assert.equal(SR.effectiveAction(governed, 'chatgpt.com', ['pan']), 'allow');
});

test('uploads take the stricter of site and upload action', () => {
  const p = SR.mergePolicy(SR.defaultPolicy(), {
    defaultAction: 'warn',
    perSite: { 'chatgpt.com': 'block' },
    uploadAction: 'audit',
  });
  assert.equal(SR.uploadDecision(p, 'chatgpt.com'), 'block');
  assert.equal(SR.uploadDecision(p, 'gemini.google.com'), 'warn');
});

test('local-only uploads cannot silently allow either', () => {
  const local = SR.mergePolicy(SR.defaultPolicy(), { defaultAction: 'allow', uploadAction: 'allow' });
  assert.equal(SR.uploadDecision(local, 'chatgpt.com'), 'warn');
});

test('per-site rules match subdomains', () => {
  const p = SR.mergePolicy(SR.defaultPolicy(), { perSite: { 'perplexity.ai': 'block' } });
  assert.equal(SR.actionFor(p, 'www.perplexity.ai', []), 'block');
  assert.equal(SR.uploadDecision(p, 'www.perplexity.ai'), 'block');
  assert.equal(SR.actionFor(p, 'notperplexity.ai', []), 'warn');
});

test('managed policy wins over local overrides', () => {
  // precedence: defaults < local overrides < managed
  const local = SR.mergePolicy(SR.defaultPolicy(), { defaultAction: 'allow', perSite: { 'chatgpt.com': 'allow' } });
  const managed = { defaultAction: 'block', perSite: { 'chatgpt.com': 'warn' } };
  const effective = SR.mergePolicy(local, managed);
  assert.equal(effective.defaultAction, 'block');
  assert.equal(effective.perSite['chatgpt.com'], 'warn');
});

test('uploadScan defaults on and only an explicit false disables it', () => {
  assert.equal(SR.defaultPolicy().uploadScan, true);
  assert.equal(SR.mergePolicy(SR.defaultPolicy(), {}).uploadScan, true);
  assert.equal(SR.mergePolicy(SR.defaultPolicy(), { uploadScan: false }).uploadScan, false);
  assert.equal(SR.mergePolicy(SR.mergePolicy(SR.defaultPolicy(), { uploadScan: false }), {}).uploadScan, false, 'stays off when re-merged');
});

test('upload scan decision: the stricter of size-only and per-class rules', () => {
  const p = SR.mergePolicy(SR.defaultPolicy(), { uploadAction: 'warn', perClass: { aadhaar: 'block' } });
  assert.equal(SR.uploadScanDecision(p, 'x.com', []), 'warn', 'nothing found: size-only decision');
  assert.equal(SR.uploadScanDecision(p, 'x.com', ['aadhaar']), 'block', 'scan found aadhaar: block');
  const strict = SR.mergePolicy(SR.defaultPolicy(), { uploadAction: 'block' });
  assert.equal(SR.uploadScanDecision(strict, 'x.com', []), 'block', 'size-only block stands');
  const localOnly = SR.mergePolicy(SR.defaultPolicy(), { defaultAction: 'allow', uploadAction: 'allow' });
  assert.equal(SR.uploadScanDecision(localOnly, 'x.com', []), 'warn', 'local-only never silently allows');
});
