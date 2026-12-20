// Content-script tests.
//
// content.js is a classic content script wired to DOM events, so it runs in
// a `vm` sandbox against a minimal DOM stub: the capture-phase listeners are
// captured so tests can drive paste/drop/change events directly, chrome.*
// answers asynchronously like the real API, and created elements are
// recorded so toast behaviour (the escape-hatch link) can be inspected.
// These cover the submission-dispatch logic — what gets scanned, what gets
// prevented, when the contest link exists — which is where the review found
// its gaps.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
require('../src/policy.js');
require('../src/events.js');
require('../src/pii-classes.js');
require('../src/files.js');
const SR = globalThis.SR;

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const read = (f) => fs.readFileSync(path.join(root, 'src', f), 'utf8');
const tick = () => new Promise((r) => setImmediate(r));
const settle = async () => { for (let i = 0; i < 25; i++) await tick(); };

function makeElement(tag) {
  const el = {
    tagName: String(tag).toUpperCase(),
    style: {},
    dataset: {},
    children: [],
    handlers: {},
    appendChild(child) { el.children.push(child); return child; },
    replaceChildren(...kids) { el.children = kids; },
    addEventListener(type, fn) { (el.handlers[type] = el.handlers[type] || []).push(fn); },
    setAttribute() {},
    attachShadow() {
      return { appendChild: (c) => { (el.shadowChildren = el.shadowChildren || []).push(c); return c; } };
    },
    remove() { el.removed = true; },
  };
  return el;
}

function makePage(policy) {
  const created = [];
  const listeners = {};
  const sent = [];
  const state = { failSends: false }; // simulates an invalidated context
  let uuids = 0;
  const documentStub = {
    body: makeElement('body'),
    createElement: (tag) => { const el = makeElement(tag); created.push(el); return el; },
    addEventListener: (type, fn) => { (listeners[type] = listeners[type] || []).push(fn); },
  };
  const sandbox = {
    console,
    Date,
    TextEncoder,
    TextDecoder,
    setTimeout,
    clearTimeout,
    setInterval: () => 0, // the real one would hold the test process open
    crypto: { randomUUID: () => `uuid-${++uuids}` },
    location: { hostname: 'chat.example' },
    document: documentStub,
    chrome: {
      runtime: {
        // failSends simulates an invalidated extension context: the send
        // itself throws (report() catches and returns null).
        sendMessage: (msg, cb) => {
          if (state.failSends && msg.type === 'sam:event') throw new Error('Extension context invalidated.');
          setImmediate(() => {
            let reply;
            if (msg.type === 'sam:policy-request') reply = { policy };
            else if (msg.type === 'sam:event') { sent.push(msg.event); reply = { ok: true }; }
            else if (msg.type === 'sam:toast-gate') reply = { gated: false };
            else reply = {};
            if (typeof cb === 'function') cb(reply); // fire-and-forget sends pass none
          });
        },
      },
    },
  };
  sandbox.window = sandbox;
  const ctx = vm.createContext(sandbox);
  // the shared modules self-install onto SR in a bare context
  for (const f of ['policy.js', 'events.js', 'pii-classes.js', 'files.js']) {
    vm.runInContext(read(f), ctx);
  }
  vm.runInContext('SR.REGISTRY = [{ domain: "chat.example", name: "Chat Example" }];', ctx);
  // content.js starts with a top-level guard `return`, illegal for a Script:
  // wrap it in a function body like a classic content script effectively is.
  vm.runInContext(`(function(){\n${read('content.js')}\n})()`, ctx);

  const fire = (type, event) => {
    assert.ok(listeners[type] && listeners[type].length, `a ${type} listener is registered`);
    for (const fn of listeners[type]) fn(event);
  };
  return { created, listeners, sent, fire, state };
}

const fakeFile = (name, size) => ({ name, size, type: '' });

function pasteEvent(overrides = {}) {
  return {
    clipboardData: {
      files: [],
      getData: () => '',
      ...overrides,
    },
    prevented: 0,
    stopped: 0,
    preventDefault() { this.prevented += 1; },
    stopPropagation() { this.stopped += 1; },
  };
}

test('a paste carrying files AND text scans both', async () => {
  // A cells-and-image copy from a spreadsheet: the file branch used to
  // return before the text was ever scanned, so per-class blocks on the
  // text never applied.
  const page = makePage(SR.defaultPolicy());
  await settle();
  const e = pasteEvent({
    files: [fakeFile('book1.xlsx', 12345)],
    getData: () => 'reach me at 9876543210',
  });
  page.fire('paste', e);
  await settle();
  assert.equal(page.sent.length, 2, 'the upload and the text are separate events');
  const upload = page.sent.find((ev) => ev.bytes === 12345);
  const textEv = page.sent.find((ev) => ev.classes && ev.classes.mobile === 1);
  assert.ok(upload, 'the upload event carries the file size');
  assert.ok(textEv, 'the text event carries the phone number');
  assert.equal(e.prevented, 0, 'warn policy does not prevent');
});

test('a per-class block applies to the text of a file-and-text paste', async () => {
  const policy = SR.mergePolicy(SR.defaultPolicy(), { perClass: { mobile: 'block' } });
  const page = makePage(policy);
  await settle();
  const e = pasteEvent({
    files: [fakeFile('book1.xlsx', 12345)],
    getData: () => 'reach me at 9876543210',
  });
  page.fire('paste', e);
  await settle();
  assert.ok(e.prevented >= 1, 'the text is prevented, not just the file');
});

test('plain text paste is unchanged', async () => {
  const page = makePage(SR.defaultPolicy());
  await settle();
  const e = pasteEvent({ getData: () => 'nothing sensitive' });
  page.fire('paste', e);
  await settle();
  assert.equal(page.sent.length, 0, 'no identifiers, no event');
});

test('a blocking upload decision clears the file input', async () => {
  const policy = SR.mergePolicy(SR.defaultPolicy(), { uploadAction: 'block' });
  const page = makePage(policy);
  await settle();
  const input = { tagName: 'INPUT', type: 'file', files: [fakeFile('a.csv', 10)], value: 'x' };
  const e = { target: input, stopped: 0, preventDefault() {}, stopPropagation() { this.stopped += 1; } };
  page.fire('change', e);
  await settle();
  assert.equal(input.value, '', 'the selection is cleared');
  assert.equal(e.stopped, 1, 'the site change handlers are stopped');
});

test('the escape-hatch link exists when governed and links to the event', async () => {
  const policy = SR.mergePolicy(SR.defaultPolicy(), {
    governance: { endpoint: 'https://gov.example', token: 't' },
  });
  const page = makePage(policy);
  await settle();
  const e = pasteEvent({ getData: () => 'reach me at 9876543210' });
  page.fire('paste', e);
  await settle();
  const link = page.created.find((el) => el.tagName === 'A');
  assert.ok(link, 'governed: the contest link is offered');
  const original = page.sent.find((ev) => ev.classes && ev.classes.mobile === 1);
  link.handlers.click[0]({ preventDefault() {} });
  await settle();
  const contest = page.sent.at(-1);
  assert.equal(contest.type, 'exception-request');
  assert.equal(contest.relatedEventId, original.eventId, 'the contest references the flagged event');
  // The contest must carry the COUNTS OBJECT, not the display names
  // array: an array serialized as ["mobile"] with a NaN total is
  // rejected by the collector (2026-12-20 review, §1-ter-1). The spread
  // unwraps the sandbox realm's prototype so deepEqual compares shapes.
  assert.deepEqual({ ...contest.classes }, { mobile: 1 }, 'classes is the counts object');
  assert.equal(contest.totalIdentifiers, 1, 'the total is the real count, not NaN');
  assert.ok(link.removed, 'the link is spent after one click');
});

test('a toast whose report failed offers no escape hatch (follow-up 4)', async () => {
  // report() returns null when the extension context is invalidated; a
  // contest built from that state carries no relatedEventId and the
  // collector rejects it. The link must not be offered when there is no
  // event to reference.
  const page = makePage(SR.mergePolicy(SR.defaultPolicy(), {
    governance: { endpoint: 'https://gov.example', token: 't' },
  }));
  // The sandbox records sends; make the event send FAIL like an
  // invalidated context does.
  page.state.failSends = true;
  await settle();
  const e = pasteEvent({ getData: () => 'reach me at 9876543210' });
  page.fire('paste', e);
  await settle();
  assert.equal(page.sent.length, 0, 'the paste event was not delivered');
  assert.ok(!page.created.some((el) => el.tagName === 'A'), 'no link without an event to link to');
  assert.ok(page.created.some((el) => el.id === 'sam-toast'), 'the block/warn toast itself still shows');
});

test('local-only mode offers no escape hatch', async () => {
  const page = makePage(SR.defaultPolicy()); // no endpoint
  await settle();
  const e = pasteEvent({ getData: () => 'reach me at 9876543210' });
  page.fire('paste', e);
  await settle();
  assert.ok(!page.created.some((el) => el.tagName === 'A'), 'nothing would be sent, so no link');
});

test('a scan-escalated upload offers a contest linked to the upload event (§1-ter-1)', async () => {
  // The scan-path toast used to carry neither an eventId nor the counts
  // object: the collector rejected the contest twice over (missing
  // relatedEventId, array classes). Report first, then toast, so the
  // link can reference the stored upload event.
  const policy = SR.mergePolicy(SR.defaultPolicy(), {
    governance: { endpoint: 'https://gov.example', token: 't' },
    uploadAction: 'warn',
    perClass: { pan: 'block' },
  });
  const page = makePage(policy);
  await settle();
  const csv = 'name,id\nPriya,ABCDE1234F\n';
  const file = {
    name: 'clients.csv', size: csv.length, type: 'text/csv',
    slice: () => ({ arrayBuffer: async () => new TextEncoder().encode(csv).buffer }),
  };
  const input = { tagName: 'INPUT', type: 'file', files: [file], value: 'x' };
  page.fire('change', { target: input, preventDefault() {}, stopPropagation() {} });
  await settle();

  const upload = page.sent.find((ev) => ev.type === 'upload');
  assert.ok(upload, 'the upload event was reported with scan metrics');
  assert.ok(upload.scannedBytes > 0, 'the csv was really scanned');
  assert.deepEqual({ ...upload.classes }, { pan: 1 });

  const link = page.created.filter((el) => el.tagName === 'A').at(-1);
  assert.ok(link, 'the escalated toast offers the contest link');
  link.handlers.click[0]({ preventDefault() {} });
  await settle();
  const contest = page.sent.at(-1);
  assert.equal(contest.type, 'exception-request');
  assert.equal(contest.relatedEventId, upload.eventId, 'the contest references the stored upload');
  assert.deepEqual({ ...contest.classes }, { pan: 1 }, 'classes is the counts object, not a names array');
  assert.equal(contest.totalIdentifiers, 1);
  assert.equal(contest.action, 'blocked', 'the contested action rides along');
});

test('a pasted file is reported as an upload, not a paste (§1-ter-2)', async () => {
  // scannedBytes/unscannedFiles describe file submissions, which the
  // contract allows on upload and drop only — a paste-typed event
  // carrying them was rejected wholesale by the collector.
  const page = makePage(SR.defaultPolicy());
  await settle();
  const file = fakeFile('shot.png', 2048);
  page.fire('paste', pasteEvent({ files: [file], getData: () => '' }));
  await settle();
  const event = page.sent.at(-1);
  assert.equal(event.type, 'upload', 'the file reports under the file-carrying type');
  assert.equal(event.totalIdentifiers, 0, 'the unscannable file carries no counts');
  // The scan metrics ride upload, which the contract allows — the point
  // is the TYPE, not the absence of the fields (§1-ter-2).
  assert.equal(event.scannedBytes, 0, 'the image was never scanned');
  assert.equal(event.unscannedFiles, 0, 'images are unscanned by design, not an unscanned count');
});

test('the administrator-set identity rides on events', async () => {
  const policy = Object.assign(SR.defaultPolicy(), {
    subject: { user: 'priya', email: 'priya@corp.example' },
  });
  const page = makePage(policy);
  await settle();
  page.fire('paste', pasteEvent({ getData: () => 'reach me at 9876543210' }));
  await settle();
  const named = page.sent.find((ev) => ev.type === 'paste');
  // field-wise: the event was built inside the sandbox realm
  assert.equal(named.subject.user, 'priya');
  assert.equal(named.subject.email, 'priya@corp.example');

  const plain = makePage(SR.defaultPolicy());
  await settle();
  plain.fire('paste', pasteEvent({ getData: () => 'reach me at 9876543210' }));
  await settle();
  const unnamed = plain.sent.find((ev) => ev.type === 'paste');
  assert.equal('subject' in unnamed, false, 'no identity without an administrator');
});
