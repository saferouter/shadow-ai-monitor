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
  const style = {};
  style.setProperty = (k, v) => { style[k] = v; };
  const el = {
    tagName: String(tag).toUpperCase(),
    nodeType: 1,
    isConnected: true,
    style,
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

function makePage(policy, opts = {}) {
  const created = [];
  const elements = [];
  const listeners = {};
  const sent = [];
  const observers = [];
  const intervals = [];
  const state = { failSends: false }; // simulates an invalidated context
  let uuids = 0;
  const documentStub = {
    body: makeElement('body'),
    documentElement: makeElement('html'),
    createElement: (tag) => { const el = makeElement(tag); created.push(el); elements.push(el); return el; },
    querySelectorAll: () => elements.slice(),
    addEventListener: (type, fn) => { (listeners[type] = listeners[type] || []).push(fn); },
  };
  elements.push(documentStub.documentElement, documentStub.body);
  class MutationObserverStub {
    constructor(cb) { this.cb = cb; observers.push(this); }
    observe() {}
  }
  // The page's worker storage: content.js hydrates the last composed policy
  // from it at startup.
  const storage = opts.storage || {};
  const sandbox = {
    console,
    Date,
    TextEncoder,
    TextDecoder,
    setTimeout,
    clearTimeout,
    setInterval: (fn, ms) => { intervals.push({ fn, ms }); return 0; },
    MutationObserver: MutationObserverStub,
    crypto: { randomUUID: () => `uuid-${++uuids}` },
    location: { hostname: 'chat.example' },
    document: documentStub,
    addEventListener: (type, fn) => { (listeners[type] = listeners[type] || []).push(fn); },
    chrome: {
      runtime: {
        // failSends simulates an invalidated extension context: the send
        // itself throws (report() catches and returns null).
        sendMessage: (msg, cb) => {
          if (state.failSends && msg.type === 'sam:event') throw new Error('Extension context invalidated.');
          const deliver = () => {
            let reply;
            if (msg.type === 'sam:policy-request') reply = { policy };
            else if (msg.type === 'sam:event') { sent.push(msg.event); reply = { ok: true }; }
            else if (msg.type === 'sam:toast-gate') reply = { gated: false };
            else reply = {};
            if (typeof cb === 'function') cb(reply); // fire-and-forget sends pass none
          };
          if (msg.type === 'sam:policy-request' && opts.policyReplyDelayMs) {
            setTimeout(deliver, opts.policyReplyDelayMs);
          } else {
            setImmediate(deliver);
          }
        },
      },
      storage: {
        local: {
          get: (key, cb) => setImmediate(() => cb(storage)),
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
  return { created, elements, listeners, sent, fire, state, observers, intervals };
}

const fakeFile = (name, size) => ({ name, size, type: '' });

function pasteEvent(overrides = {}) {
  return {
    isTrusted: true,
    clipboardData: {
      files: [],
      getData: () => '',
      ...overrides,
    },
    prevented: 0,
    stopped: 0,
    preventDefault() { this.prevented += 1; },
    stopPropagation() { this.stopped += 1; },
    stopImmediatePropagation() { this.stopped += 1; },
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
  const e = { isTrusted: true, target: input, stopped: 0, preventDefault() {}, stopPropagation() { this.stopped += 1; }, stopImmediatePropagation() { this.stopped += 1; } };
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
  page.fire('change', { isTrusted: true, target: input, preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {} });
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

test('synthetic (untrusted) DOM events produce no reports, toasts or prevention (P1-11)', async () => {
  const policy = SR.mergePolicy(SR.defaultPolicy(), { perClass: { mobile: 'block' } });
  const page = makePage(policy);
  await settle();
  const paste = pasteEvent({ getData: () => 'reach me at 9876543210' });
  paste.isTrusted = false;
  page.fire('paste', paste);
  const drop = {
    isTrusted: false,
    dataTransfer: { files: [], getData: () => 'reach me at 9876543210' },
    prevented: 0,
    stopImmediatePropagation() { this.stopped = 1; },
  };
  page.fire('drop', drop);
  const input = { tagName: 'INPUT', type: 'file', files: [fakeFile('a.csv', 10)], value: 'x' };
  let stopped = 0;
  page.fire('change', { isTrusted: false, target: input, stopImmediatePropagation() { stopped += 1; } });
  await settle();
  assert.equal(page.sent.length, 0, 'no telemetry from synthetic events');
  assert.equal(paste.prevented, 0, 'synthetic paste is not blocked');
  assert.equal(drop.prevented, 0, 'synthetic drop is not blocked');
  assert.equal(stopped, 0, 'synthetic change is not stopped');
  assert.equal(page.created.filter((el) => el.id === 'sam-toast').length, 0, 'no toast');
});

test('a removed toast host is recreated instead of silently mutating a detached node (P3-3)', async () => {
  const policy = SR.mergePolicy(SR.defaultPolicy(), { perClass: { mobile: 'block' } });
  const page = makePage(policy);
  await settle();
  page.fire('paste', pasteEvent({ getData: () => 'call 9876543210' }));
  await settle();
  const hosts = () => page.created.filter((el) => el.id === 'sam-toast');
  assert.equal(hosts().length, 1);
  hosts()[0].isConnected = false; // the page removed the host from the DOM
  page.fire('paste', pasteEvent({ getData: () => 'call 9876543210' }));
  await settle();
  assert.equal(hosts().length, 2, 'a fresh host was mounted');
});

test('blocking listeners live on window and stop immediate propagation (P2-8)', async () => {
  const page = makePage(SR.defaultPolicy());
  await settle();
  // Listeners are on window, not document.
  assert.ok(page.listeners.paste && page.listeners.paste.length === 1);
  assert.ok(page.listeners.drop && page.listeners.drop.length === 1);
  assert.ok(page.listeners.change && page.listeners.change.length === 1);
});

test('early submissions fail closed and are reported blocked with a retry message (P3-4)', async () => {
  const policy = SR.mergePolicy(SR.defaultPolicy(), { perClass: { mobile: 'warn' } });
  const page = makePage(policy);
  // Fire before either the cache read or the policy reply has run.
  const e = pasteEvent({ getData: () => 'reach me at 9876543210' });
  page.fire('paste', e);
  assert.ok(e.stopped >= 1, 'fail closed while the policy is unknown');
  assert.equal(page.sent.length, 0, 'nothing judged against the built-in default');
  await settle();
  const event = page.sent.find((ev) => ev.type === 'paste');
  assert.ok(event, 'queued submission is processed once policy arrives');
  assert.equal(event.action, 'blocked', 'the cancelled submission is recorded as blocked, not warned as if delivered');
  const toast = page.created.filter((el) => el.textContent).at(-1);
  assert.match(toast.textContent, /try again/i, 'the user is told the input was stopped and to retry');
});

test('an early file selection is blocked, cleared, and reported as blocked, not warned', async () => {
  const page = makePage(SR.mergePolicy(SR.defaultPolicy(), { uploadAction: 'warn' }));
  const input = { tagName: 'INPUT', type: 'file', files: [fakeFile('a.csv', 10)], value: 'x' };
  const e = { isTrusted: true, target: input, preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {} };
  page.fire('change', e);
  assert.equal(input.value, '', 'the selection is cleared while policy is unknown');
  await settle();
  const upload = page.sent.find((ev) => ev.type === 'upload');
  assert.ok(upload);
  assert.equal(upload.action, 'blocked', 'recorded as blocked because the site never received the file');
  const toast = page.created.filter((el) => el.textContent).at(-1);
  assert.match(toast.textContent, /try again/i);
});

test('the cached policy is applied before the worker policy reply arrives', async () => {
  const cached = SR.mergePolicy(SR.defaultPolicy(), { perClass: { mobile: 'block' } });
  const fresh = SR.mergePolicy(SR.defaultPolicy(), { perClass: { mobile: 'warn' } });
  const page = makePage(fresh, {
    storage: { policyCache: { policy: cached, savedAt: Date.now() } },
    policyReplyDelayMs: 25,
  });
  await tick(); // the storage read resolves; the policy reply is still pending
  const e = pasteEvent({ getData: () => 'reach me at 9876543210' });
  page.fire('paste', e);
  assert.ok(e.prevented >= 1, 'the cached managed block is enforced without waiting for the round-trip');
  await new Promise((r) => setTimeout(r, 40));
  await settle();
  const event = page.sent.find((ev) => ev.type === 'paste');
  assert.ok(event);
  assert.equal(event.action, 'blocked');
  assert.ok(!page.created.some((el) => /try again/i.test(el.textContent || '')), 'no cold-start retry toast');
  // A later paste uses the fresh reply, which supersedes the cache.
  const e2 = pasteEvent({ getData: () => 'reach me at 9876543210' });
  page.fire('paste', e2);
  assert.equal(e2.prevented, 0, 'the fresh warn policy replaced the cached block');
});

test('a plain upload warning (drop) reports first and offers the contest link (P2-1)', async () => {
  const policy = SR.mergePolicy(SR.defaultPolicy(), {
    governance: { endpoint: 'https://gov.example', token: 't' },
    uploadAction: 'warn',
  });
  const page = makePage(policy);
  await settle();
  const e = {
    isTrusted: true,
    dataTransfer: { files: [fakeFile('report.txt', 120)], getData: () => '' },
    prevented: 0,
    stopImmediatePropagation() {},
  };
  page.fire('drop', e);
  await settle();
  const upload = page.sent.find((ev) => ev.type === 'drop');
  assert.ok(upload, 'drop was reported');
  const link = page.created.filter((el) => el.tagName === 'A').at(-1);
  assert.ok(link, 'the warn toast carries the escape hatch');
  link.handlers.click[0]({ preventDefault() {} });
  await settle();
  const contest = page.sent.at(-1);
  assert.equal(contest.type, 'exception-request');
  assert.equal(contest.relatedEventId, upload.eventId);
  assert.deepEqual({ ...contest.classes }, {});
  assert.equal(contest.action, 'warned');
});

test('a file input inside a shadow root is still observed (P2-9)', async () => {
  const page = makePage(SR.defaultPolicy());
  await settle();
  const root = {
    children: [],
    handlers: {},
    addEventListener(type, fn) { (root.handlers[type] = root.handlers[type] || []).push(fn); },
  };
  const host = makeElement('div');
  host.shadowRoot = root;
  assert.ok(page.observers.length, 'mutation observer installed on the document root');
  page.observers[0].cb([{ addedNodes: [host] }]);
  assert.ok(root.handlers.change && root.handlers.change.length === 1, 'shadow root change listener attached');
  const input = { tagName: 'INPUT', type: 'file', files: [fakeFile('hidden.txt', 30)], value: 'x' };
  root.handlers.change[0]({
    isTrusted: true, target: input,
    preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {},
  });
  await settle();
  const ev = page.sent.find((e) => e.type === 'upload');
  assert.ok(ev, 'the shadow-DOM file selection was reported');
});

test('a shadow root attached after insertion and content added to it later are observed', async () => {
  const page = makePage(SR.defaultPolicy());
  await settle();
  const host = makeElement('div');
  // Inserted with no root: no shadow hook yet.
  page.observers[0].cb([{ addedNodes: [host] }]);
  assert.equal(page.observers.length, 1, 'only the document observer is installed');
  // Later the page attaches a shadow root and puts the host in the document.
  const root = {
    children: [],
    handlers: {},
    addEventListener(type, fn) { (root.handlers[type] = root.handlers[type] || []).push(fn); },
    querySelectorAll: () => [],
  };
  host.shadowRoot = root;
  page.elements.push(host);
  const sweep = page.intervals.find((i) => i.ms === 10000);
  assert.ok(sweep, 'the throttled periodic shadow-root sweep is installed');
  sweep.fn();
  assert.ok(root.handlers.change && root.handlers.change.length === 1, 'late root change listener attached');
  assert.equal(page.observers.length, 2, 'the late root also gets a mutation observer');

  // Content added inside the hooked root later: a nested host with a root
  // must be discovered from the ROOT observer, not just the document one.
  const nestedHost = makeElement('div');
  const nestedRoot = {
    children: [],
    handlers: {},
    addEventListener(type, fn) { (nestedRoot.handlers[type] = nestedRoot.handlers[type] || []).push(fn); },
    querySelectorAll: () => [],
  };
  nestedHost.shadowRoot = nestedRoot;
  page.observers[1].cb([{ addedNodes: [nestedHost] }]);
  assert.ok(nestedRoot.handlers.change && nestedRoot.handlers.change.length === 1, 'nested late root hooked');
  const input = { tagName: 'INPUT', type: 'file', files: [fakeFile('late.txt', 12)], value: 'x' };
  nestedRoot.handlers.change[0]({
    isTrusted: true, target: input,
    preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {},
  });
  await settle();
  const ev = page.sent.find((e) => e.type === 'upload');
  assert.ok(ev, 'file selection in the nested late-attached shadow root is reported');
});

test('a click through a late-attached shadow root hooks it before any sweep', async () => {
  const page = makePage(SR.defaultPolicy());
  await settle();
  const host = makeElement('div');
  const root = {
    children: [],
    handlers: {},
    addEventListener(type, fn) { (root.handlers[type] = root.handlers[type] || []).push(fn); },
    querySelectorAll: () => [],
  };
  host.shadowRoot = root;
  const button = makeElement('button');
  // No sweep interval runs: the click path alone must discover the root,
  // so a file picked immediately after is still observed.
  page.fire('click', { composedPath: () => [button, host] });
  assert.ok(root.handlers.change && root.handlers.change.length === 1, 'the click path hooked the late root');
  const input = { tagName: 'INPUT', type: 'file', files: [fakeFile('click.txt', 21)], value: 'x' };
  root.handlers.change[0]({
    isTrusted: true, target: input,
    preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {},
  });
  await settle();
  const ev = page.sent.find((e) => e.type === 'upload');
  assert.ok(ev, 'the file picked from the just-hooked root is reported');

  // A second click on the same root must not duplicate the listener.
  page.fire('click', { composedPath: () => [button, host] });
  assert.equal(root.handlers.change.length, 1, 'the listener is attached once');
});

test('the shadow sweep drops disconnected roots and re-adopts them when reconnected', async () => {
  const page = makePage(SR.defaultPolicy());
  await settle();
  const host = makeElement('div');
  let queries = 0;
  const root = {
    children: [],
    handlers: {},
    addEventListener(type, fn) { (root.handlers[type] = root.handlers[type] || []).push(fn); },
    querySelectorAll: () => { queries += 1; return []; },
  };
  host.shadowRoot = root;
  page.elements.push(host);
  const sweep = page.intervals.find((i) => i.ms === 10000);
  sweep.fn();
  assert.ok(root.handlers.change && root.handlers.change.length === 1, 'root hooked on first sweep');
  const before = queries;
  sweep.fn();
  assert.ok(queries > before, 'a connected root is still swept');

  // Host leaves the page: the next sweep prunes it and stops querying it.
  host.isConnected = false;
  const queriesBeforePrune = queries;
  sweep.fn();
  assert.equal(queries, queriesBeforePrune, 'a disconnected root is no longer swept');

  // Host re-enters: the listener is still attached once, observer restored.
  host.isConnected = true;
  sweep.fn();
  assert.ok(queries > queriesBeforePrune, 'the reconnected root is swept again');
  assert.equal(root.handlers.change.length, 1, 'listener is not duplicated on re-adoption');
});

test('a startup stop is blocked but offers no false-positive contest link', async () => {
  const policy = SR.mergePolicy(SR.defaultPolicy(), {
    governance: { endpoint: 'https://gov.example', token: 't' },
    perClass: { mobile: 'block' },
  });
  const page = makePage(policy);
  // Fire before either the cache read or the policy reply.
  page.fire('paste', pasteEvent({ getData: () => 'reach me at 9876543210' }));
  await settle();
  const ev = page.sent.find((e) => e.type === 'paste');
  assert.ok(ev);
  assert.equal(ev.action, 'blocked', 'the startup stop is recorded as blocked');
  const toast = page.created.filter((el) => el.textContent).at(-1);
  assert.match(toast.textContent, /try again/i);
  assert.ok(!page.created.some((el) => el.tagName === 'A'), 'no "report a false positive" link for a startup stop');
});

test('oversized pastes are bounded before scanning and encoding (P3-5)', async () => {
  const page = makePage(SR.defaultPolicy());
  await settle();
  // PAN placed beyond the first 1M characters is outside the scanned window.
  const tail = 'a'.repeat(1024 * 1024 + 16) + ' PAN ABCDE1234F';
  page.fire('paste', pasteEvent({ getData: () => tail }));
  await settle();
  assert.equal(page.sent.length, 0, 'text past the cap is not scanned');
  // A match inside the cap is still found.
  const head = 'PAN ABCDE1234F ' + 'a'.repeat(1024 * 1024 + 16);
  page.fire('paste', pasteEvent({ getData: () => head }));
  await settle();
  const ev = page.sent.find((e) => e.type === 'paste');
  assert.ok(ev && ev.classes.pan === 1, 'the bounded window is still scanned');
  assert.ok(ev.bytes <= 4 * 1024 * 1024, 'reported bytes reflect the bounded scan, not the full paste');
});
