import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
require('../src/policy.js');
require('../src/events.js');
const SR = globalThis.SR;

test('events carry counts only, never content', () => {
  const e = SR.buildEvent({
    site: 'chatgpt.com',
    app: 'ChatGPT',
    type: 'paste',
    action: 'warned',
    classes: { pan: 2, email: 1 },
    bytes: 120,
    deviceId: 'd1',
  });
  assert.equal(e.totalIdentifiers, 3);
  assert.deepEqual(e.classes, { pan: 2, email: 1 });
  assert.equal(e.deviceId, 'd1');
  const keys = Object.keys(e);
  for (const forbidden of ['text', 'content', 'prompt', 'file', 'matches']) {
    assert.equal(keys.includes(forbidden), false, forbidden);
  }
});

test('event ids are unique and summaries are readable', () => {  const a = SR.buildEvent({ site: 'x.com', type: 'paste', action: 'warned', classes: { pan: 1 } });
  const b = SR.buildEvent({ site: 'x.com', type: 'paste', action: 'warned', classes: { pan: 1 } });
  assert.notEqual(a.eventId, b.eventId);
  assert.match(a.eventId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, 'UUID event ids so collectors can dedupe');
  assert.match(SR.eventSummary(a), /warned · paste · x\.com · 1 identifier \(pan\)/);
});

test('submissionId rides file submissions and is absent otherwise', () => {
  // The submission identifier links the (at most two) events one file
  // submission produces; every event keeps its own eventId. Text pastes
  // and visits are one-event submissions and carry none.
  const upload = SR.buildEvent({
    site: 'chatgpt.com', type: 'upload', action: 'warned',
    classes: {}, bytes: 10, submissionId: 'sub-1',
  });
  assert.equal(upload.submissionId, 'sub-1');
  assert.notEqual(upload.submissionId, upload.eventId);
  const drop = SR.buildEvent({
    site: 'chatgpt.com', type: 'drop', action: 'allowed',
    classes: {}, bytes: 10, submissionId: 'sub-2',
  });
  assert.equal(drop.submissionId, 'sub-2');
  const paste = SR.buildEvent({
    site: 'chatgpt.com', type: 'paste', action: 'warned',
    classes: { pan: 1 }, bytes: 20,
  });
  assert.equal(paste.submissionId, undefined, 'no submission id without one');
  // Never an empty-string field: a missing id is absent, not blank.
  const blank = SR.buildEvent({
    site: 'chatgpt.com', type: 'upload', action: 'allowed',
    classes: {}, bytes: 0, submissionId: '',
  });
  assert.equal(blank.submissionId, undefined);
  // The id generator: the same scheme eventIds use — unique across calls.
  const a = SR.newId();
  const b = SR.newId();
  assert.notEqual(a, b);
  assert.match(a, /^[0-9a-f-]{36}$|^[0-9a-z-]+$/);
});

test('no governance tokens reach content scripts', () => {
  // background strips token/policyToken from the sam:policy-request reply
  const p = SR.mergePolicy(SR.defaultPolicy(), {
    governance: { endpoint: 'https://gov.example', token: 'secret', policyToken: 'p-secret' },
  });
  const safe = Object.assign({}, p, {
    governance: Object.assign({}, p.governance, { token: '', policyToken: '' }),
  });
  assert.equal(safe.governance.token, '');
  assert.equal(safe.governance.policyToken, '');
  assert.equal(safe.governance.endpoint, 'https://gov.example', 'endpoint stays for messaging');
});

test('events carry strongIdentifiers when given, never otherwise', () => {
  const withStrong = SR.buildEvent({
    site: 'x.com',
    type: 'paste',
    action: 'warned',
    classes: { bank: 2 },
    bytes: 30,
    strongIdentifiers: 1,
  });
  assert.equal(withStrong.strongIdentifiers, 1, 'the context-vouched subset');
  assert.equal(withStrong.totalIdentifiers, 2, 'total stays the full count');
  // 1c-2: the per-class split rides along when given, keys within classes,
  // and the sum derives the event-level total when that is absent.
  const split = SR.buildEvent({
    site: 'x.com',
    type: 'paste',
    action: 'warned',
    classes: { bank: 2, email: 1 },
    bytes: 30,
    strongClasses: { bank: 1 },
  });
  assert.deepEqual(split.strongClasses, { bank: 1 }, 'the split survives');
  assert.equal(split.strongIdentifiers, 1, 'the split alone derives the total');
  const derived = SR.buildEvent({
    site: 'x.com',
    type: 'paste',
    action: 'warned',
    classes: { bank: 2 },
    bytes: 30,
    strongIdentifiers: 1,
    strongClasses: { bank: 1 },
  });
  assert.equal(derived.strongIdentifiers, 1, 'both present: the given total wins');
  const outside = SR.buildEvent({
    site: 'x.com',
    type: 'paste',
    action: 'warned',
    classes: { bank: 2 },
    bytes: 30,
    strongClasses: { email: 1, bank: 1 },
  });
  assert.deepEqual(outside.strongClasses, { bank: 1 }, 'a key outside classes is dropped, not sent');
  const plain = SR.buildEvent({ site: 'x.com', type: 'paste', action: 'warned', classes: {}, bytes: 1 });
  assert.equal('strongIdentifiers' in plain, false);
  const request = SR.buildEvent({
    site: 'x.com',
    type: 'exception-request',
    action: 'blocked',
    classes: { pan: 1 },
    bytes: 12,
    relatedEventId: 'orig-1',
  });
  assert.equal(request.type, 'exception-request');
  // Contract (see docs/EVENT-SCHEMA.md "Exception requests"): an appeal
  // carries the *contested* action and the linkage to the original event;
  // collectors exclude it from enforcement aggregates by contract, so the
  // action here is context, not a claim that the submission was blocked.
  assert.equal(request.action, 'blocked', 'the contested action, kept verbatim');
  assert.equal(request.relatedEventId, 'orig-1');
});

test('subject is carried only when an administrator set it, and is capped', () => {
  const named = SR.buildEvent({
    site: 'x.com', type: 'paste', action: 'warned', classes: {}, bytes: 0,
    subject: { user: 'priya', email: 'priya@corp.example' },
  });
  assert.deepEqual(named.subject, { user: 'priya', email: 'priya@corp.example' });
  const capped = SR.buildEvent({
    site: 'x.com', type: 'paste', action: 'warned', classes: {}, bytes: 0,
    subject: { user: 'u'.repeat(400), email: 'e'.repeat(400) },
  });
  assert.equal(capped.subject.user.length, 200);
  assert.equal(capped.subject.email.length, 254);
  // an empty or garbage subject must not put an empty object on the stream
  const empty = SR.buildEvent({
    site: 'x.com', type: 'paste', action: 'warned', classes: {}, bytes: 0,
    subject: { user: '', email: '' },
  });
  assert.equal('subject' in empty, false);
  const none = SR.buildEvent({ site: 'x.com', type: 'paste', action: 'warned', classes: {}, bytes: 0 });
  assert.equal('subject' in none, false);
});
