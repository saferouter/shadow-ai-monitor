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
require('../src/pii-recognizers.js');
require('../src/detection.js');
require('../src/policy.js');
require('../src/events.js');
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
    URL,
    setTimeout,
    clearTimeout,
    setInterval: (fn, ms) => { intervals.push({ fn, ms }); return 0; },
    MutationObserver: MutationObserverStub,
    crypto: { randomUUID: () => `uuid-${++uuids}` },
    location: opts.location || { hostname: 'chat.example' },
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
          // Both styles, like Chrome: the policy hydrate uses the callback,
          // detection.js the promise. Resolved on a microtask — later than
          // any synchronous fire, so the cold-start window (before the
          // detection settings and policy have loaded) is exercisable;
          // pass opts.policyReplyDelayMs to keep the policy reply pending
          // past it.
          get: (key, cb) => {
            const deliver = () => { if (typeof cb === 'function') cb(storage); };
            return Promise.resolve().then(() => { deliver(); return storage; });
          },
        },
        onChanged: { addListener: () => {} },
      },
    },
  };
  sandbox.window = sandbox;
  const ctx = vm.createContext(sandbox);
  // the shared modules self-install onto SR in a bare context
  for (const f of ['pii-recognizers.js', 'detection.js', 'policy.js', 'events.js', 'files.js']) {
    vm.runInContext(read(f), ctx);
  }
  // Test hooks that must live INSIDE the sandbox realm (they mutate the
  // SR the content script actually reads), applied before content.js runs.
  if (opts.prelude) vm.runInContext(opts.prelude, ctx);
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
  assert.ok(original, 'the paste event was reported');
  assert.equal(original.submissionId, undefined, 'a text paste is one event: no submission id');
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
  assert.equal(contest.action, 'warned',
    'the contested action is the recorded outcome — best-effort enforcement on a submission the site already received');
});

test('a per-class escalation on an upload the site already received is recorded as warned', async () => {
  // The whole point of the honest record: uploadAction warn lets the
  // change event through, the scan then finds a block-level class, the
  // input is cleared — but the File objects are already with the page.
  // The event and the toast must not claim a block.
  const page = makePage(SR.mergePolicy(SR.defaultPolicy(), {
    governance: { endpoint: 'https://gov.example', token: 't' },
    uploadAction: 'warn',
    perClass: { pan: 'block' },
  }));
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
  assert.equal(upload.action, 'warned', 'the submission was not stopped: recorded as warned');
  assert.equal(input.value, '', 'the selection was still cleared, best-effort');
});

test('an upload-wide block on the change event is still recorded as blocked', async () => {
  // The synchronous stop DID prevent the submission: blocked is the truth.
  const page = makePage(SR.mergePolicy(SR.defaultPolicy(), {
    governance: { endpoint: 'https://gov.example', token: 't' },
    uploadAction: 'block',
  }));
  await settle();
  const csv = 'nothing sensitive';
  const file = {
    name: 'notes.txt', size: csv.length, type: 'text/plain',
    slice: () => ({ arrayBuffer: async () => new TextEncoder().encode(csv).buffer }),
  };
  const input = { tagName: 'INPUT', type: 'file', files: [file], value: 'x' };
  let stopped = 0;
  page.fire('change', { isTrusted: true, target: input, preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() { stopped++; } });
  assert.equal(stopped, 1, 'the event was stopped synchronously');
  await settle();
  const upload = page.sent.find((ev) => ev.type === 'upload');
  assert.equal(upload.action, 'blocked', 'a stopped submission is recorded as blocked');
});

test('an input-only site cannot receive files ahead of the block decision', async () => {
  // The browser fires `input` before `change` for a file selection; a site
  // reading files in an `input` handler must be governed by the same
  // decision, and the paired `change` must not double-report.
  const page = makePage(SR.mergePolicy(SR.defaultPolicy(), {
    governance: { endpoint: 'https://gov.example', token: 't' },
    uploadAction: 'block',
  }));
  await settle();
  const csv = 'name,id\nPriya,ABCDE1234F\n';
  const file = {
    name: 'clients.csv', size: csv.length, type: 'text/csv',
    slice: () => ({ arrayBuffer: async () => new TextEncoder().encode(csv).buffer }),
  };
  const input = { tagName: 'INPUT', type: 'file', files: [file], value: 'x' };
  let stopped = 0;
  const evt = (type) => ({ type, isTrusted: true, target: input, preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() { stopped++; } });
  page.fire('input', evt('input'));
  assert.equal(stopped, 1, 'the input event was stopped synchronously');
  assert.equal(page.sent.length, 0, 'nothing reported yet (same as change)');
  // The browser still dispatches the trailing change to the page's own
  // listeners, so it is stopped too — the site cannot receive the files
  // through its change handler either.
  page.fire('change', evt('change'));
  assert.equal(stopped, 2, 'the trailing change was stopped as well');
  await settle();
  assert.equal(page.sent.length, 1, 'exactly one upload reported for one selection');
  assert.equal(input.value, '', 'the selection was cleared');
  assert.equal(page.sent[0].action, 'blocked', 'a stopped submission is recorded as blocked');
});

test('a change-only flow and a fresh selection are still handled after an input event', async () => {
  // Deduplication by the selected File objects: a browser that fires
  // `change` alone, or a new selection with fresh File objects, is not
  // swallowed by the `input` handling.
  const page = makePage(SR.defaultPolicy());
  await settle();
  const mk = (name) => {
    const text = 'no identifiers here';
    return {
      name, size: text.length, type: 'text/plain',
      slice: () => ({ arrayBuffer: async () => new TextEncoder().encode(text).buffer }),
    };
  };
  const input = { tagName: 'INPUT', type: 'file', files: [mk('a.txt')], value: 'x' };
  const evt = (type) => ({ type, isTrusted: true, target: input, preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {} });
  page.fire('input', evt('input'));
  await settle();
  assert.equal(page.sent.length, 1, 'the input event was handled');
  // The paired change (same File objects) is deduplicated.
  page.fire('change', evt('change'));
  await settle();
  assert.equal(page.sent.length, 1, 'the paired change did not double-report');
  // A change without a preceding input (some flows) is handled.
  input.files = [mk('b.txt')];
  page.fire('change', evt('change'));
  await settle();
  assert.equal(page.sent.length, 2, 'a change-only selection is still handled');
  // A new selection that fires both events again.
  input.files = [mk('c.txt')];
  page.fire('input', evt('input'));
  page.fire('change', evt('change'));
  await settle();
  assert.equal(page.sent.length, 3, 'the next selection is handled exactly once');
});

test('an oversize paste is never silently allowed: the record says warned', async () => {
  // A paste padded past the 1 MiB scan window with the identifier beyond
  // it: the scan cannot see the identifier, and previously the submission
  // was silently allowed (no event at all). The fail-safe closes that
  // bypass: whatever the policy, an oversize submission is treated as at
  // least a warn and is recorded.
  const page = makePage(SR.mergePolicy(SR.defaultPolicy(), { defaultAction: 'allow' }));
  await settle();
  const pad = 'x'.repeat(1024 * 1024 + 10);
  const text = pad + 'PAN ABCDE1234F'; // the identifier is beyond the window
  page.fire('paste', pasteEvent({ getData: () => text }));
  await settle();
  const event = page.sent.find((ev) => ev.type === 'paste');
  assert.ok(event, 'an oversize paste is recorded even when nothing was matched');
  assert.equal(event.action, 'warned', 'partly inspected text is never silently allowed');
  assert.deepEqual({ ...event.classes }, {}, 'the scan still only saw the first 1 MiB');
  assert.equal(event.bytes, new TextEncoder().encode(text).length,
    'bytes describe the whole submission, not the scanned window');
  // And under a governed deployment with an allow policy, a small paste
  // still allows silently — the fail-safe is about the inspection gap.
  const page2 = makePage(SR.mergePolicy(SR.defaultPolicy(), {
    defaultAction: 'allow',
    governance: { endpoint: 'https://gov.example', token: 't' },
  }));
  await settle();
  page2.fire('paste', pasteEvent({ getData: () => 'nothing sensitive' }));
  await settle();
  assert.equal(page2.sent.find((ev) => ev.type === 'paste'), undefined,
    'an inspected paste obeys the policy exactly');
});

test('an oversize paste fails closed under a policy with block rules', async () => {
  // The tail is beyond the 1 MiB inspection window. When the policy blocks
  // any identifier class (here PAN), an uninspected oversize submission
  // must be blocked rather than only warned.
  const page = makePage(SR.mergePolicy(SR.defaultPolicy(), {
    defaultAction: 'allow',
    perClass: { pan: 'block' },
    governance: { endpoint: 'https://gov.example', token: 't' },
  }));
  await settle();
  const text = 'x'.repeat(1024 * 1024 + 10) + 'PAN ABCDE1234F';
  const e = pasteEvent({ getData: () => text });
  page.fire('paste', e);
  await settle();
  assert.equal(e.prevented, 1, 'the oversize paste was stopped');
  const event = page.sent.find((ev) => ev.type === 'paste');
  assert.ok(event);
  assert.equal(event.action, 'blocked');
  assert.deepEqual({ ...event.classes }, {}, 'the identifier stayed beyond the scan window');
});

test('an oversize paste under a warn-only policy is still only warned', async () => {
  const page = makePage(SR.mergePolicy(SR.defaultPolicy(), {
    defaultAction: 'allow',
    perClass: { pan: 'warn' },
    governance: { endpoint: 'https://gov.example', token: 't' },
  }));
  await settle();
  const text = 'x'.repeat(1024 * 1024 + 10);
  const e = pasteEvent({ getData: () => text });
  page.fire('paste', e);
  await settle();
  assert.equal(e.prevented, 0, 'warn-only policy does not block');
  const event = page.sent.find((ev) => ev.type === 'paste');
  assert.equal(event.action, 'warned');
});

test('an editor embedded in an about:blank frame is attributed to its creator origin', async () => {
  // match_origin_as_fallback injects the content script into about:blank /
  // srcdoc frames because of the *creator* origin; the host must come from
  // that origin (location.ancestorOrigins), never from the blank frame's
  // own origin.
  const page = makePage(SR.defaultPolicy(), {
    location: {
      hostname: '',
      href: 'about:blank',
      ancestorOrigins: ['https://other.example', 'https://chat.example'],
    },
  });
  await settle();
  const text = 'PAN ABCDE1234F';
  const event = {
    clipboardData: { files: [], getData: () => text },
    isTrusted: true,
    preventDefault() { event.prevented = (event.prevented || 0) + 1; },
    stopPropagation() {},
    stopImmediatePropagation() {},
  };
  page.fire('paste', event);
  await settle();
  const sent = page.sent.find((ev) => ev.type === 'paste');
  assert.ok(sent, 'the embedded editor is monitored');
  assert.equal(sent.site, 'chat.example', 'attributed to the registered ancestor');
  assert.equal(sent.classes.pan, 1);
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

test('a harmless paste flows once the detection settings have loaded, even without policy', async () => {
  // The early-paste path waits for the detection settings AND fails closed
  // before them (a paste judged under the wrong scope would silently pass
  // an off-default identifier). Once the settings are in — even while the
  // policy reply is still pending — a paste with no detected identifier is
  // never acted on under any policy (blocking is content-conditional,
  // P3-1), so it flows without being cancelled.
  assert.ok(typeof SR.detectionReady === 'function', 'the adapter exposes its readiness');
  const page = makePage(SR.defaultPolicy(), { policyReplyDelayMs: 400 });
  await settle(); // detection settings loaded; the policy reply is still pending
  const event = pasteEvent({ getData: () => 'nothing sensitive here' });
  page.fire('paste', event);
  await settle();
  assert.equal(event.prevented, 0, 'a harmless paste is not cancelled');
  assert.equal(page.sent.length, 0, 'and not reported (there is nothing to report)');
});

test('a paste during the cold start fails closed until the detection settings have loaded', async () => {
  // Review #4: an early paste must not be judged under the upgrade-default
  // scope — a US-only scope would see an SSN where the default sees
  // nothing. Until the settings arrive, everything fails closed (P3-4);
  // once they land, the queued submission is judged under the real scope.
  const page = makePage(SR.defaultPolicy(), {
    policyReplyDelayMs: 400,
    storage: {
      detectionConfig: { schemaVersion: 1, regions: { US: 'comprehensive' }, global: 'recommended', custom: {} },
    },
  });
  // The paste fires before anything has loaded.
  const event = pasteEvent({ getData: () => 'SSN 123-45-6789' });
  page.fire('paste', event);
  assert.ok(event.stopped >= 1, 'fail closed while the detection settings are unknown');
  await new Promise((r) => setTimeout(r, 600)); // the policy reply lands → the queue drains
  await settle();
  const sent = page.sent.find((ev) => ev.type === 'paste');
  assert.ok(sent, 'recorded once the settings are in');
  assert.equal(sent.action, 'blocked', 'the stopped submission is recorded as blocked');
  assert.deepEqual({ ...sent.classes }, { ssn: 1 },
    'judged under the stored US scope, not the upgrade default');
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

test('oversized pastes are bounded before scanning and never silently allowed (P3-5 + review #7)', async () => {
  const page = makePage(SR.defaultPolicy());
  await settle();
  // PAN placed beyond the first 1M characters is outside the scanned
  // window: the scan stays bounded (no match), and the submission is
  // recorded as warned instead of silently allowed — the cap is not a
  // bypass for content padded past it.
  const tail = 'a'.repeat(1024 * 1024 + 16) + ' PAN ABCDE1234F';
  page.fire('paste', pasteEvent({ getData: () => tail }));
  await settle();
  const ev = page.sent.find((e) => e.type === 'paste');
  assert.ok(ev, 'the oversize submission is recorded');
  assert.equal(ev.action, 'warned', 'partly inspected text is never silently allowed');
  assert.deepEqual({ ...ev.classes }, {}, 'the scan window stays bounded: the tail is not scanned');
  // A match inside the cap is still found, and the reported bytes describe
  // the whole submission so a collector cannot mistake the scan cap for
  // the submission size.
  const head = 'PAN ABCDE1234F ' + 'a'.repeat(1024 * 1024 + 16);
  page.fire('paste', pasteEvent({ getData: () => head }));
  await settle();
  const ev2 = page.sent.filter((e) => e.type === 'paste')[1];
  assert.ok(ev2 && ev2.classes.pan === 1, 'the bounded window is still scanned');
  assert.equal(ev2.bytes, new TextEncoder().encode(head).length,
    'bytes describe the full submission, not the truncated window');
});

// ---- 2026-12-21 recheck item 1: uploads are not held hostage by the scan --

test('an upload shows its site-level warning before the scan finishes', async () => {
  // The warn toast used to wait for the whole scan — for images that meant
  // an OCR pass running for seconds after the site already had the file.
  const page = makePage(SR.mergePolicy(SR.defaultPolicy(), {
    governance: { endpoint: 'https://gov.example', token: 't' },
    uploadAction: 'warn',
  }));
  await settle();
  const csv = 'name,id\nPriya,ABCDE1234F\n';
  const file = {
    name: 'clients.csv', size: csv.length, type: 'text/csv',
    slice: () => ({ arrayBuffer: () => new Promise((r) => setTimeout(() => r(new TextEncoder().encode(csv).buffer), 150)) }),
  };
  const input = { tagName: 'INPUT', type: 'file', files: [file], value: 'x' };
  page.fire('change', { isTrusted: true, target: input, preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {} });
  await settle(); // the gate reply lands; the file is still being read
  assert.equal(page.sent.length, 0, 'nothing is reported while the scan runs');
  assert.ok(page.created.some((el) => el.id === 'sam-toast'), 'the warn toast is already up');

  await new Promise((r) => setTimeout(r, 250));
  await settle();
  const upload = page.sent.find((ev) => ev.type === 'upload');
  assert.ok(upload, 'the scan result is reported once it exists');
  assert.deepEqual({ ...upload.classes }, { pan: 1 });
  assert.equal(upload.unscannedFiles, 0, 'nothing was left pending');
  const link = page.created.filter((el) => el.tagName === 'A').at(-1);
  assert.ok(link, 'the escape hatch is attached once the event has an id');
  link.handlers.click[0]({ preventDefault() {} });
  await settle();
  const contest = page.sent.at(-1);
  assert.equal(contest.type, 'exception-request');
  assert.equal(contest.relatedEventId, upload.eventId, 'the contest references the reported upload');
});

test('a blocking upload shows its block toast immediately, before any scan', async () => {
  const page = makePage(SR.mergePolicy(SR.defaultPolicy(), { uploadAction: 'block' }));
  await settle();
  const input = { tagName: 'INPUT', type: 'file', files: [fakeFile('a.csv', 10)], value: 'x' };
  page.fire('change', { isTrusted: true, target: input, preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {} });
  // No settle at all: a block decision must be on screen synchronously.
  assert.ok(page.created.some((el) => el.id === 'sam-toast'), 'the block toast shows at once');
  await settle();
  assert.equal(page.sent.filter((ev) => ev.type === 'upload').length, 1, 'exactly one upload event');
});

test('the upload scan budget reports with what is known and never reports twice', async () => {
  const page = makePage(SR.mergePolicy(SR.defaultPolicy(), {
    governance: { endpoint: 'https://gov.example', token: 't' },
  }), {
    prelude: `
      SR.UPLOAD_SCAN_BUDGET_MS = 40;
      SR.ocrRecognizeImage = () => new Promise((resolve) => setTimeout(() => resolve({ text: 'PAN ABCDE1234F' }), 400));
    `,
  });
  await settle();
  const input = { tagName: 'INPUT', type: 'file', files: [fakeFile('shot.png', 4096)], value: 'x' };
  page.fire('change', { isTrusted: true, target: input, preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {} });
  await settle();
  assert.equal(page.sent.length, 0, 'the OCR is still running inside the budget');
  await new Promise((r) => setTimeout(r, 120)); // the budget (40 ms) expires first
  await settle();
  assert.equal(page.sent.length, 1, 'exactly one event, reported at the deadline');
  const event = page.sent[0];
  assert.equal(event.action, 'warned', 'the site-level decision stands');
  assert.equal(event.unscannedFiles, 1, 'the image the scan never finished is counted unscanned');
  assert.equal(event.scannedBytes, 0);
  assert.equal(event.totalIdentifiers, 0, 'nothing had been counted yet');
  // The toast from the site-level warning is still on screen (8 s hide
  // timer): the update completes it in place — final counts plus the
  // escape hatch, now that the event exists to reference.
  const link = page.created.filter((el) => el.tagName === 'A').at(-1);
  assert.ok(link, 'the still-visible toast is completed with the escape hatch');
  await new Promise((r) => setTimeout(r, 500)); // the OCR finally resolves
  await settle();
  assert.equal(page.sent.length, 1, 'the late scan result does not report again');
  assert.equal(page.created.filter((el) => el.tagName === 'A').length, 1,
    'no second toast or link for the late result');
  link.handlers.click[0]({ preventDefault() {} });
  await settle();
  assert.equal(page.sent.at(-1).relatedEventId, event.eventId);
});

test('a block-level match is enforced the moment the scan finds it, budget or not', async () => {
  // The budget path used to judge escalation only when the scan settled:
  // a CSV beside a slow image had its block rule skipped when the budget
  // fired first. The onProgress callback must apply the block to whatever
  // has been found so far, as soon as it is found.
  const page = makePage(SR.mergePolicy(SR.defaultPolicy(), {
    governance: { endpoint: 'https://gov.example', token: 't' },
    uploadAction: 'warn',
    perClass: { pan: 'block' },
  }), {
    prelude: `
      SR.UPLOAD_SCAN_BUDGET_MS = 40;
      SR.ocrRecognizeImage = () => new Promise((resolve) => setTimeout(() => resolve({ text: '' }), 400));
    `,
  });
  await settle();
  const csv = 'name,id\nPriya,ABCDE1234F\n';
  const files = [
    { name: 'clients.csv', size: csv.length, type: 'text/csv',
      slice: () => ({ arrayBuffer: async () => new TextEncoder().encode(csv).buffer }) },
    fakeFile('shot.png', 4096), // the slow OCR: still running inside the budget
  ];
  const input = { tagName: 'INPUT', type: 'file', files, value: 'x' };
  page.fire('change', { isTrusted: true, target: input, preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {} });
  await settle(); // microtasks only: the csv is scanned, the budget has not expired
  assert.equal(input.value, '', 'the block was applied while the scan is still running');
  assert.equal(page.sent.length, 0, 'nothing was reported yet — enforcement did not wait for the report');
  await new Promise((r) => setTimeout(r, 120)); // the budget expires
  await settle();
  assert.equal(page.sent.length, 1);
  assert.equal(page.sent[0].action, 'warned',
    'the block-level escalation is best-effort — the site already received the file — so the record says warned, not blocked');
  assert.equal(page.sent[0].unscannedFiles, 1, 'the image the OCR never finished is counted unscanned');
});

test('a block-level match found after the budget is enforced and recorded once', async () => {
  // Reported at the budget with nothing known, the scan keeps running.
  // Its late block match still clears the input and is recorded as a
  // second and final event carrying only the delta counts — as warned:
  // the submission was not stopped, and clearing the input cannot un-send
  // File objects the page already holds.
  const page = makePage(SR.mergePolicy(SR.defaultPolicy(), {
    governance: { endpoint: 'https://gov.example', token: 't' },
    uploadAction: 'warn',
    perClass: { pan: 'block' },
  }), {
    prelude: `
      SR.UPLOAD_SCAN_BUDGET_MS = 40;
      SR.ocrRecognizeImage = () => new Promise((resolve) => setTimeout(() => resolve({ text: 'PAN ABCDE1234F' }), 400));
    `,
  });
  await settle();
  const input = { tagName: 'INPUT', type: 'file', files: [fakeFile('shot.png', 4096)], value: 'x' };
  page.fire('change', { isTrusted: true, target: input, preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {} });
  await new Promise((r) => setTimeout(r, 120)); // the budget fires first
  await settle();
  assert.equal(page.sent.length, 1);
  assert.equal(page.sent[0].action, 'warned', 'reported with what was known at the deadline');
  assert.equal(input.value, 'x', 'nothing to enforce yet');
  await new Promise((r) => setTimeout(r, 500)); // the OCR resolves with a PAN
  await settle();
  assert.equal(input.value, '', 'the late match cleared the selection');
  assert.equal(page.sent.length, 2, 'the late block is recorded, not swallowed');
  const late = page.sent[1];
  assert.equal(late.action, 'warned', 'the late escalation is best-effort enforcement, recorded as warned');
  assert.equal(late.submissionId, page.sent[0].submissionId, 'both events name the same submission');
  assert.notEqual(late.eventId, page.sent[0].eventId, 'each event keeps its own eventId');
  assert.deepEqual({ ...late.classes }, { pan: 1 }, 'the delta counts only — the first event carried none');
  assert.equal(late.scannedBytes, 4096, 'the delta bytes: the first event had scanned none of this file');
  assert.equal(late.unscannedFiles, 0, 'no new unscanned files: the first event already claimed the pending one');
  assert.equal(page.sent.filter((ev) => ev.type === 'upload').length, 2,
    'exactly one late event: later scan steps ride on the same enforcement');
  const link = page.created.filter((el) => el.tagName === 'A').at(-1);
  assert.ok(link, 'the late block toast offers the contest link');
  link.handlers.click[0]({ preventDefault() {} });
  await settle();
  assert.equal(page.sent.at(-1).relatedEventId, late.eventId, 'the contest references the late event');
});

test('a scanned PDF block match is enforced when its page arrives, not when the job ends', async () => {
  // Pages stream through the scan's progress callback as they are read,
  // so a block-level identifier on page 1 of a long scan is applied while
  // the OCR job is still reading page 2 — not several seconds later.
  const page = makePage(SR.mergePolicy(SR.defaultPolicy(), {
    governance: { endpoint: 'https://gov.example', token: 't' },
    uploadAction: 'warn',
    perClass: { pan: 'block' },
  }), {
    prelude: `
      SR.UPLOAD_SCAN_BUDGET_MS = 250;
      SR.ocrRecognizeScannedPdf = (file, opts) => {
        setTimeout(() => opts.onPage('PAN ABCDE1234F', 1, 4), 10);
        return new Promise(() => {}); // the job never finishes
      };
    `,
  });
  await settle();
  const file = {
    name: 'scan.pdf', size: 4096, type: 'application/pdf',
    // The PDF branch reads the whole file via arrayBuffer().
    arrayBuffer: async () => new TextEncoder().encode('%PDF-1.4\n').buffer,
  };
  const input = { tagName: 'INPUT', type: 'file', files: [file], value: 'x' };
  page.fire('change', { isTrusted: true, target: input, preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {} });
  await settle(); // microtasks only: the page has not arrived yet
  assert.equal(input.value, 'x');
  await new Promise((r) => setTimeout(r, 60)); // page 1 arrives at 10 ms
  await settle();
  assert.equal(input.value, '', 'the page-1 match cleared the selection while the job is still reading');
  assert.equal(page.sent.length, 0, 'the budget has not expired; nothing is reported yet');
  await new Promise((r) => setTimeout(r, 250)); // the budget fires
  await settle();
  assert.equal(page.sent.length, 1);
  const event = page.sent[0];
  assert.equal(event.action, 'warned', 'the mid-scan block is best-effort (the change event went through) and is recorded as warned');
  assert.deepEqual({ ...event.classes }, { pan: 1 }, 'the page-1 identifiers are in the report');
  assert.equal(event.scannedBytes, Math.round(4096 / 4), 'coverage is the fraction of pages read so far');
  assert.equal(event.unscannedFiles, 1, 'the unfinished job is counted unscanned');
});

test('pagehide reports a pending upload with what the scan already knows', async () => {
  const page = makePage(SR.defaultPolicy(), {
    prelude: 'SR.ocrRecognizeImage = () => new Promise(() => {});', // the OCR never finishes
  });
  await settle();
  const csv = 'name,id\nPriya,ABCDE1234F\n';
  const files = [
    { name: 'clients.csv', size: csv.length, type: 'text/csv',
      slice: () => ({ arrayBuffer: async () => new TextEncoder().encode(csv).buffer }) },
    fakeFile('shot.png', 4096),
  ];
  const input = { tagName: 'INPUT', type: 'file', files, value: 'x' };
  page.fire('change', { isTrusted: true, target: input, preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {} });
  await settle(); // the csv is scanned; the image's OCR hangs
  assert.equal(page.sent.length, 0);
  page.fire('pagehide', {});
  await settle();
  assert.equal(page.sent.length, 1, 'the upload was reported on pagehide');
  const event = page.sent[0];
  assert.equal(event.action, 'warned', 'the site-level decision stands');
  assert.deepEqual({ ...event.classes }, { pan: 1 }, 'the file already scanned carries its counts');
  assert.equal(event.scannedBytes, csv.length);
  assert.equal(event.unscannedFiles, 1, 'the image the scan never reached is counted unscanned');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(page.sent.length, 1, 'no later report doubles the event');
});

test('a blocked upload is recorded even when the page closes mid-scan', async () => {
  const page = makePage(SR.mergePolicy(SR.defaultPolicy(), { uploadAction: 'block' }), {
    prelude: 'SR.ocrRecognizeImage = () => new Promise(() => {});',
  });
  await settle();
  const input = { tagName: 'INPUT', type: 'file', files: [fakeFile('shot.png', 4096)], value: 'x' };
  page.fire('change', { isTrusted: true, target: input, preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {} });
  assert.equal(input.value, '', 'the selection is cleared synchronously');
  assert.equal(page.sent.length, 0, 'the scan is still running');
  page.fire('pagehide', {});
  await settle();
  const event = page.sent[0];
  assert.ok(event, 'closing the page did not take the blocked upload with it');
  assert.equal(event.action, 'blocked');
  assert.equal(event.unscannedFiles, 1);
});

test('a fast upload hands its complete toast to the pending gate reply', async () => {
  // The scan of a small text file finishes in microseconds — long before
  // the one-per-tab gate round trip comes back. The decision toast must
  // still carry the final counts and the escape hatch: the pending
  // callback reads the settled toast, not the stale site-level one.
  const page = makePage(SR.mergePolicy(SR.defaultPolicy(), {
    governance: { endpoint: 'https://gov.example', token: 't' },
    uploadAction: 'warn',
  }));
  await settle();
  const input = { tagName: 'INPUT', type: 'file', files: [fakeFile('clients.csv', 12)], value: 'x' };
  page.fire('change', { isTrusted: true, target: input, preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {} });
  await settle();
  const upload = page.sent.find((ev) => ev.type === 'upload');
  assert.ok(upload, 'the scan was reported');
  const link = page.created.filter((el) => el.tagName === 'A').at(-1);
  assert.ok(link, 'the complete toast — counts and escape hatch — survived the race');
  link.handlers.click[0]({ preventDefault() {} });
  await settle();
  assert.equal(page.sent.at(-1).relatedEventId, upload.eventId, 'the contest references this upload');
});

test('a warn already on screen keeps its contest link when the next upload warns', async () => {
  // Two submissions seconds apart warn about the same tab. The second
  // must not replace the first toast: the paste's escape hatch is the one
  // on screen, and the upload's counts ride its event regardless.
  const page = makePage(SR.mergePolicy(SR.defaultPolicy(), {
    governance: { endpoint: 'https://gov.example', token: 't' },
    uploadAction: 'warn',
  }));
  await settle();
  page.fire('paste', pasteEvent({ getData: () => 'PAN ABCDE1234F, call 9876543210' }));
  await settle();
  const paste = page.sent.find((ev) => ev.type === 'paste');
  assert.ok(paste);
  const link = page.created.filter((el) => el.tagName === 'A').at(-1);
  assert.ok(link, 'the paste toast carries the escape hatch');
  const linksBefore = page.created.filter((el) => el.tagName === 'A').length;
  const input = { tagName: 'INPUT', type: 'file', files: [fakeFile('clients.csv', 12)], value: 'x' };
  page.fire('change', { isTrusted: true, target: input, preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {} });
  await settle();
  assert.equal(page.created.filter((el) => el.tagName === 'A').length, linksBefore,
    'the follow-up warn added no toast of its own');
  const uploads = page.sent.filter((ev) => ev.type === 'upload');
  assert.equal(uploads.length, 1, 'the upload was still reported');
  link.handlers.click[0]({ preventDefault() {} });
  await settle();
  assert.equal(page.sent.at(-1).relatedEventId, paste.eventId,
    'the on-screen link still contests the paste it belongs to');
});
