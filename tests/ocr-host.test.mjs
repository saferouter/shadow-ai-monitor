// The OCR host (offscreen document): the queue all tabs share and the
// per-job engine lifecycle. The real engine (Tesseract) is browser-only;
// here it is a fake whose ready/recognize promises the tests control, so
// the decisions made in ocr-host.js — serialization, when a deadline
// starts, what a failure tears down — are pinned headlessly.
//
// (2026-12-21 recheck item 2: without a host-side queue two tabs' jobs
// raced into the shared engine, the wait counted against both sides' time
// limits, and a timed-out job's teardown killed the engine a queued job
// was already using — whose own later timeouts then killed the replacement.)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const root = path.resolve(import.meta.dirname, '..');
const hostSource = fs.readFileSync(path.join(root, 'src/ocr-host.js'), 'utf8');

// A controllable fake engine: `ready` is resolved by the test (init can
// take time or be slow), `recognize` hands each call's settle functions
// back so the test decides success, failure, or a hang. `autoText` makes
// recognize settle ITSELF on a microtask with the page text the callback
// returns for that call index — the scanned-PDF policy tests need a page
// loop that runs to completion without the test interleaving.
function makeEngine(autoText) {
  const engine = { terminated: false, recognizeCalls: [] };
  engine.ready = new Promise((resolve) => { engine.resolveReady = resolve; });
  // The real API resolves recognize() with { data: { text, confidence } };
  // the fake adds that wrapper so tests hand it the plain payload.
  engine.recognize = (dataUrl) => new Promise((resolve, reject) => {
    engine.recognizeCalls.push({
      dataUrl,
      resolve: (payload) => resolve({ data: payload }),
      reject,
    });
    if (autoText) {
      const i = engine.recognizeCalls.length - 1;
      Promise.resolve().then(() => engine.recognizeCalls[i].resolve({ text: autoText(i), confidence: 1 }));
    }
  });
  engine.terminate = () => { engine.terminated = true; };
  return engine;
}

// Load ocr-host.js in a sandbox with a fake Tesseract and chrome.runtime,
// then drive it exactly as the service worker would: messages through the
// registered onMessage listener, responses via the `respond` callback.
// Init resolves immediately unless `firstInitSlow` — the late-teardown
// test needs an engine whose ready promise is still pending when its job
// times out. `deadlineMs` arms the sandbox-visible deadline override the
// same way the host reads it (globalThis inside its own document); the
// 30 s default would turn every pinned failure into a minute-long wait.
function makeHost({ deadlineMs, firstInitSlow, autoText, pdf } = {}) {
  const state = { engines: [], listeners: [], messages: [] };
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    atob, // node's decoder, for the base64 the PDF path receives
    SAM_OCR_JOB_DEADLINE_MS: deadlineMs, // absent/undefined → the 30 s default
    chrome: {
      runtime: {
        id: 'test-extension',
        getURL: (p) => `chrome-extension://test-extension/${p}`,
        onMessage: {
          addListener: (fn) => state.listeners.push(fn),
        },
        // Streamed PDF pages cross on this channel; tests assert on what
        // the host emitted.
        sendMessage: (m) => { state.messages.push(m); },
      },
    },
    Tesseract: {
      createWorker: () => {
        const engine = makeEngine(autoText);
        state.engines.push(engine);
        if (!(firstInitSlow && state.engines.length === 1)) engine.resolveReady(engine);
        return engine.ready;
      },
    },
  };
  if (pdf) {
    // The offscreen page's DOM (only canvas is used) and the vendored
    // renderer, faked; pii-recognizers.js + detection.js are loaded for
    // real so the page policy judges text with the production recognizer.
    sandbox.document = {
      createElement: (tag) => {
        if (tag !== 'canvas') throw new Error('unexpected element: ' + tag);
        return {
          width: 0,
          height: 0,
          getContext: () => ({}),
          toDataURL: () => 'data:image/png;base64,AAAA',
        };
      },
    };
    state.pdf = {
      pages: [],
      rendered: 0,
      destroyed: false,
      docArgs: null,
      getDocument: (args) => {
        state.pdf.docArgs = args;
        return {
          promise: pdf.openError
            ? Promise.reject(new Error(pdf.openError))
            : Promise.resolve({
                numPages: pdf.numPages,
                destroy: () => { state.pdf.destroyed = true; },
                getPage: (n) => {
                  state.pdf.pages.push(n);
                  if (pdf.pageError) return Promise.reject(new Error(pdf.pageError));
                  const layer = typeof pdf.textLayer === 'function'
                    ? pdf.textLayer(n)
                    : ((pdf.textPages && pdf.textPages[n]) || '');
                  // The op list the host inspects on a typed mixed page:
                  // `pdf.ops` maps page numbers to op-name arrays (a
                  // function decides lazily); absent means no image ops.
                  // `opsMissing` drops the method entirely — an older
                  // renderer the host must fail safe for.
                  const opsFor = (pageN) => {
                    if (typeof pdf.ops === 'function') return pdf.ops(pageN) || [];
                    if (pdf.ops && pdf.ops[pageN]) return pdf.ops[pageN];
                    return [];
                  };
                  const page = {
                    getViewport: ({ scale }) => ({ width: 612 * scale, height: 792 * scale }),
                    getTextContent: () => Promise.resolve({
                      items: layer ? [{ str: layer }] : [],
                    }),
                    render: () => {
                      state.pdf.rendered += 1;
                      if (pdf.renderHang) return { promise: new Promise(() => {}) };
                      if (pdf.renderError) return { promise: Promise.reject(new Error(pdf.renderError)) };
                      return { promise: Promise.resolve() };
                    },
                  };
                  if (!pdf.opsMissing) {
                    page.getOperatorList = () => (pdf.opsError
                      ? Promise.reject(new Error(pdf.opsError))
                      : Promise.resolve({
                          // An op is a name (no arguments — unmeasurable,
                          // like an older renderer's bare op list) or
                          // { name, args } for the area tests.
                          fnArray: opsFor(n).map((op) => sandbox.pdfjsLib.OPS[typeof op === 'string' ? op : op.name]),
                          argsArray: opsFor(n).map((op) => (typeof op === 'string' ? [] : op.args || [])),
                        }));
                  }
                  if (pdf.view) page.view = pdf.view;
                  return Promise.resolve(page);
                },
              }),
        };
      },
      OPS: {
        save: 10,
        restore: 11,
        transform: 12,
        paintImageXObject: 85,
        paintImageXObjectRepeat: 86,
        paintInlineImageXObject: 87,
        paintInlineImageXObjectGroup: 92,
        paintImageMaskXObject: 88,
        paintImageMaskXObjectGroup: 89,
        paintImageMaskXObjectRepeat: 90,
        paintJpegXObject: 91,
      },
    };
    sandbox.pdfjsLib = state.pdf;
  }
  vm.createContext(sandbox);
  if (pdf) {    vm.runInContext(
      fs.readFileSync(path.join(root, 'src/pii-recognizers.js'), 'utf8'),
      sandbox,
      { filename: 'src/pii-recognizers.js' }
    );
    vm.runInContext(
      fs.readFileSync(path.join(root, 'src/detection.js'), 'utf8'),
      sandbox,
      { filename: 'src/detection.js' }
    );
  }
  vm.runInContext(hostSource, sandbox, { filename: 'src/ocr-host.js' });
  assert.equal(state.listeners.length, 1, 'the host registers exactly one listener');
  const send = (msg) => new Promise((resolve, reject) => {
    if (state.listeners[0](msg, { id: 'test-extension' }, resolve) === false) {
      reject(new Error('host did not handle the message'));
    }
  });
  return { state, send, sandbox };
}

const settle = () => new Promise((r) => setImmediate(r));

test('the OCR host judges pages with the configured detection scope', async () => {
  // The offscreen page loads pii-recognizers.js + detection.js for real;
  // its stopping rule must obey the same configuration every other surface
  // uses. With detection configured to nothing, a PAN-only page is as
  // clean as a blank one.
  const { state, send, sandbox } = makeHost({ pdf: { numPages: 4 }, autoText: () => PAN });
  vm.runInContext(
    'SR.applyDetectionConfig({ schemaVersion: 1, regions: {}, global: "" }, "test");',
    sandbox
  );
  const resp = await send({ type: 'sam:ocr-pdf', pdf: PDF_B64 });
  assert.equal(resp.ok, true);
  assert.equal(resp.pagesScanned, 2, 'an identifier the configuration excludes reads as a clean page');
  // And with the upgrade default in force the same page holds the scan.
  const { state: state2, send: send2, sandbox: sandbox2 } = makeHost({ pdf: { numPages: 4 }, autoText: () => PAN });
  vm.runInContext('SR.applyDetectionConfig(undefined, "test");', sandbox2);
  const resp2 = await send2({ type: 'sam:ocr-pdf', pdf: PDF_B64 });
  assert.equal(resp2.ok, true);
  assert.equal(resp2.pagesScanned, 4, 'the full scope keeps reading while identifiers turn up');
  assert.deepEqual(pages(state2).map((m) => m.page), [1, 2, 3, 4]);
  void state;
});

test('the worker hands the job the live scope: the host is not stuck on the upgrade default', async () => {
  // The offscreen document has no chrome.storage, so the host's own
  // adapter can never read the user's configuration — the scope arrives
  // in the job message and is applied before any page is judged.
  const { send, sandbox } = makeHost({ pdf: { numPages: 4 }, autoText: () => PAN });
  // The host itself holds the upgrade default (India full scope): a
  // US-only scope must still win, because the message says so.
  const resp = await send({ type: 'sam:ocr-pdf', pdf: PDF_B64, classes: ['ssn', 'us_bank_account'] });
  assert.equal(resp.ok, true);
  assert.equal(resp.pagesScanned, 2, 'PAN is outside the handed scope: the page reads as clean');
  // And the reverse: a US user's scope handed over sees SSNs where the
  // adapter's own default would see nothing.
  const { send: send2 } = makeHost({ pdf: { numPages: 4 }, autoText: () => 'SSN 123-45-6789' });
  const resp2 = await send2({ type: 'sam:ocr-pdf', pdf: PDF_B64, classes: ['ssn'] });
  assert.equal(resp2.ok, true);
  assert.equal(resp2.pagesScanned, 4, 'the handed scope keeps reading while SSNs turn up');
  void sandbox;
});

test('the host answers the readiness ping synchronously', async () => {
  const { state, send } = makeHost();
  const resp = await send({ type: 'sam:ocr-ping' });
  // Field checks, not deepEqual: the response object was created inside
  // the sandbox realm, so strict deep-equality against a host-realm
  // literal fails on prototype identity.
  assert.equal(resp && resp.ok, true);
  assert.equal(state.engines.length, 0, 'the ping does not build an engine');
});

test('jobs run one at a time, in arrival order', async () => {
  const { state, send } = makeHost();
  const a = send({ type: 'sam:ocr-run', dataUrl: 'a' });
  const b = send({ type: 'sam:ocr-run', dataUrl: 'b' });
  await settle();
  assert.equal(state.engines.length, 1, 'one engine for the first job');
  assert.equal(state.engines[0].recognizeCalls.length, 1, 'only the first job reached the engine');
  assert.equal(state.engines[0].recognizeCalls[0].dataUrl, 'a');
  state.engines[0].recognizeCalls[0].resolve({ text: 'first', confidence: 9 });
  const ra = await a;
  assert.equal(ra.text, 'first');
  await settle();
  assert.equal(state.engines[0].recognizeCalls.length, 2, 'the queued job started only after the first finished');
  assert.equal(state.engines[0].recognizeCalls[1].dataUrl, 'b');
  state.engines[0].recognizeCalls[1].resolve({ text: 'second', confidence: 9 });
  const rb = await b;
  assert.equal(rb.text, 'second');
  assert.equal(state.engines.length, 1, 'a healthy engine is reused, not rebuilt');
  assert.equal(state.engines[0].terminated, false);
});

test('a failed job does not jam the queue, and its teardown spares the next engine', async () => {
  const { state, send } = makeHost();
  const a = send({ type: 'sam:ocr-run', dataUrl: 'bad' });
  const b = send({ type: 'sam:ocr-run', dataUrl: 'good' });
  await settle();
  state.engines[0].recognizeCalls[0].reject(new Error('boom'));
  const ra = await a;
  assert.equal(ra.ok, false);
  assert.equal(ra.error, 'boom');
  assert.equal(state.engines[0].terminated, true, 'the failed job tore down ITS engine');
  await settle();
  assert.equal(state.engines.length, 2, 'the next job rebuilt the engine');
  state.engines[1].recognizeCalls[0].resolve({ text: 'ok', confidence: null });
  const rb = await b;
  assert.equal(rb.text, 'ok');
  assert.equal(state.engines[1].terminated, false, 'the replacement engine was not killed by the earlier failure');
});

test('a timed-out job disposes only the engine it used, even if init resolves late', async () => {
  // The race the recheck called out: job A's deadline fires while its
  // engine is still initializing; the disposal terminates that instance
  // when it eventually resolves — and nothing else. Job B, already
  // queued, rebuilds and must survive A's late teardown.
  const { state, send } = makeHost({ deadlineMs: 40, firstInitSlow: true });
  const a = send({ type: 'sam:ocr-run', dataUrl: 'a' });
  const b = send({ type: 'sam:ocr-run', dataUrl: 'b' });
  await settle();
  assert.equal(state.engines.length, 1);
  // Engine one's init is slow: the deadline fires before it resolves.
  await new Promise((r) => setTimeout(r, 60));
  const ra = await a;
  assert.match(ra.error, /deadline exceeded/, 'the deadline covers engine init');
  assert.equal(state.engines[0].terminated, false, 'termination is queued behind the init promise');
  await settle();
  assert.equal(state.engines.length, 2, 'job B rebuilt an engine of its own');
  // B's init completes at once; A's resolves LATE, after the disposal.
  state.engines[1].resolveReady(state.engines[1]);
  state.engines[0].resolveReady(state.engines[0]);
  await settle();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(state.engines[0].terminated, true, 'the late-resolved instance is torn down');
  assert.equal(state.engines[1].terminated, false, 'job B\'s engine is untouched by it');
  const call = state.engines[1].recognizeCalls[0];
  assert.ok(call, 'job B reached the engine');
  call.resolve({ text: 'ok', confidence: null });
  const rb = await b;
  assert.equal(rb.text, 'ok', 'job B completed on its own engine');
});

test('a queued job\'s deadline starts when its job starts, not when it was sent', async () => {
  // Job A hangs past the deadline; job B was sent while A was running and
  // starts only after A is torn down. B then gets a FULL deadline window
  // on a fresh engine — the wait behind A must not have consumed it.
  const { state, send } = makeHost({ deadlineMs: 40 });
  const sentAt = Date.now();
  const a = send({ type: 'sam:ocr-run', dataUrl: 'a' });
  const b = send({ type: 'sam:ocr-run', dataUrl: 'b' });
  // A's recognize hangs; nothing resolves it. Its deadline fires at ~40 ms.
  const ra = await a;
  assert.match(ra.error, /deadline exceeded/);
  await settle();
  const call = state.engines[1].recognizeCalls[0];
  assert.ok(call, 'job B started on a rebuilt engine');
  // Well past one deadline window since B was SENT — and still running,
  // because its window opened when its job started.
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(Date.now() - sentAt > 40, 'the queue wait would have consumed the deadline');
  call.resolve({ text: 'late but fine', confidence: null });
  const rb = await b;
  assert.equal(rb.text, 'late but fine');
});

// --- scanned (image-only) PDFs -------------------------------------------
//
// The file crosses once (base64), the renderer runs HERE, and pages are
// read under the stopping rule (2026-12-22): pages in order, stop at the
// first two consecutive pages with no identifiers, never past five pages
// of one document. Each page's text streams to the client as it is read,
// so a job cut short keeps what it read.

const PDF_B64 = Buffer.from('%PDF-1.4 fake bytes').toString('base64');
const PAN = 'PAN ABCDE1234F';
const CLEAN = 'no identifiers on this page';
const pages = (state) => state.messages.filter((m) => m.type === 'sam:ocr-pdf-page');

test('a one-page scanned ID is read whole and the document is released', async () => {
  const { state, send } = makeHost({ pdf: { numPages: 1 }, autoText: (i) => (i === 0 ? PAN : '') });
  const resp = await send({ type: 'sam:ocr-pdf', pdf: PDF_B64, job: 'j1' });
  assert.equal(resp.ok, true);
  assert.equal(resp.pagesScanned, 1);
  assert.equal(resp.totalPages, 1);
  assert.deepEqual(state.pdf.pages, [1], 'only page 1 was requested');
  assert.equal(state.pdf.rendered, 1);
  assert.equal(state.pdf.destroyed, true, 'the parsed document does not outlive the job');
  assert.equal(state.engines[0].terminated, false);
  // The page's text streamed to the client the moment it was read. (The
  // message crosses the vm realm, so copy it into plain objects first.)
  assert.deepEqual(pages(state).map((m) => ({ ...m })), [
    { type: 'sam:ocr-pdf-page', job: 'j1', page: 1, totalPages: 1, text: PAN, typed: null },
  ]);
  // The wasm image decoders (CCITT/JBIG2/JPEG-2000) must be wired to the
  // packaged files — without them a scanned page renders BLANK, which
  // reads as a clean document rather than a failed one.
  assert.equal(state.pdf.docArgs.wasmUrl, 'chrome-extension://test-extension/vendor/ocr/pdf/wasm/');
});

test('a mixed PDF skips text-layer pages and renders/OCRs only image pages', async () => {
  const { state, send } = makeHost({
    pdf: { numPages: 2, textPages: { 1: PAN } },
    autoText: () => 'PAN BCDEF2345G',
  });
  const resp = await send({ type: 'sam:ocr-pdf', pdf: PDF_B64, job: 'mix1', mixed: true });
  assert.equal(resp.ok, true);
  assert.equal(resp.pagesScanned, 2);
  assert.equal(resp.totalPages, 2);
  assert.equal(state.pdf.rendered, 1, 'only the image-only page was rendered');
  assert.equal(state.engines[0].recognizeCalls.length, 1, 'only the image-only page was OCRd');
  // The typed page streams an empty coverage marker; its text was already
  // counted from extraction, so it is not repeated here.
  assert.deepEqual(pages(state).map((m) => ({ page: m.page, text: m.text })), [
    { page: 1, text: '' },
    { page: 2, text: 'PAN BCDEF2345G' },
  ]);
});

test('a mixed PDF does not let clean typed pages stop before a scanned page is OCRd', async () => {
  const { state, send } = makeHost({
    pdf: { numPages: 3, textPages: { 1: 'Invoice', 2: 'Summary' } },
    autoText: () => PAN,
  });
  const resp = await send({ type: 'sam:ocr-pdf', pdf: PDF_B64, job: 'mix2', mixed: true });
  assert.equal(resp.ok, true);
  assert.equal(resp.pagesScanned, 3, 'typed clean pages did not trigger the OCR stopping rule');
  assert.equal(state.pdf.rendered, 1, 'only the scanned page was rendered');
  assert.equal(state.engines[0].recognizeCalls.length, 1, 'only the scanned page was OCRd');
  assert.deepEqual(pages(state).map((m) => ({ page: m.page, text: m.text })), [
    { page: 1, text: '' },
    { page: 2, text: '' },
    { page: 3, text: PAN },
  ]);
});

test('a typed mixed page that paints an image is OCRd too', async () => {
  // A page stamp over a scanned ID: the text layer exists, so extraction
  // read the typed part — but the image under it is only in the render.
  // Skipping every text-layer page would pass the ID as fully read. Both
  // inline shapes count: a single inline image and a grouped one.
  const { state, send } = makeHost({
    pdf: {
      numPages: 2,
      textPages: { 1: 'Page 1', 2: 'Page 2' },
      ops: { 1: ['paintImageXObject', 'paintInlineImageXObjectGroup'] },
    },
    autoText: () => 'PAN BCDEF2345G',
  });
  const resp = await send({ type: 'sam:ocr-pdf', pdf: PDF_B64, job: 'mix3', mixed: true });
  assert.equal(resp.ok, true);
  assert.equal(resp.pagesScanned, 2);
  assert.equal(state.pdf.rendered, 1, 'the image-bearing typed page was rendered');
  assert.equal(state.engines[0].recognizeCalls.length, 1, 'the image-bearing typed page was OCRd');
  // The OCR text streams like any scanned page — alongside the typed
  // text the render includes, which the client already counted from
  // extraction and subtracts — and the clean typed page still skips.
  assert.deepEqual(pages(state).map((m) => ({ page: m.page, text: m.text, typed: m.typed })), [
    { page: 1, text: 'PAN BCDEF2345G', typed: 'Page 1' },
    { page: 2, text: '', typed: null },
  ]);
});

test('a typed page with only a small logo keeps its text layer', async () => {
  // A letterhead logo is drawn a fraction of the page: decoration, not
  // content. The page's text layer stands for it — no render, no OCR —
  // and the following scanned page is the only one that renders.
  const logo = [
    { name: 'transform', args: [60, 0, 0, 20, 480, 700] },
    { name: 'paintImageXObject', args: ['Im0', 240, 80] },
  ];
  const { state, send } = makeHost({
    pdf: {
      numPages: 2,
      textPages: { 1: 'typed one' },
      ops: { 1: logo },
      view: [0, 0, 612, 792],
    },
    autoText: () => 'PAN BCDEF2345G',
  });
  const resp = await send({ type: 'sam:ocr-pdf', pdf: PDF_B64, job: 'logo1', mixed: true });
  assert.equal(resp.ok, true);
  assert.equal(state.pdf.rendered, 1, 'the logo page was not rendered');
  assert.deepEqual(pages(state).map((m) => ({ page: m.page, text: m.text, typed: m.typed })), [
    { page: 1, text: '', typed: null },
    { page: 2, text: 'PAN BCDEF2345G', typed: null },
  ]);
  assert.equal(resp.pagesScanned, 2);
});

test('a typed letter with a logo on every page is covered whole', async () => {
  // Six typed pages, each carrying a letterhead logo: nothing paints a
  // large image, so nothing renders and nothing is OCRd; the classify
  // walk past the page cap covers the rest. The job reports the whole
  // document read — a letter is not partly unread for its stationery.
  // Page 1 also nests a full-page transform inside q/Q to prove the
  // transform stack pops back before the logo's own transform.
  const logo = [
    { name: 'transform', args: [60, 0, 0, 20, 480, 700] },
    { name: 'paintImageXObject', args: ['Im0', 240, 80] },
  ];
  const textPages = {};
  const ops = {};
  for (let n = 1; n <= 6; n++) {
    textPages[n] = 'letter page ' + n;
    ops[n] = n === 1
      ? ['save', { name: 'transform', args: [612, 0, 0, 792, 0, 0] }, 'restore', ...logo]
      : logo;
  }
  const { state, send } = makeHost({
    pdf: { numPages: 6, textPages, ops, view: [0, 0, 612, 792] },
    autoText: () => 'nothing personal here',
  });
  const resp = await send({ type: 'sam:ocr-pdf', pdf: PDF_B64, job: 'letter1', mixed: true });
  assert.equal(resp.ok, true);
  assert.equal(resp.pagesScanned, 6, 'every page is covered by its text layer');
  assert.equal(state.pdf.rendered, 0, 'a decorated page costs no render');
  assert.equal(state.engines[0].recognizeCalls.length, 0, 'a decorated page costs no OCR');
});

test('pages past the stopping rule are covered when a mixed document types them', async () => {
  // Pages 1-2 are image-only and hold no identifiers: the stopping rule
  // ends OCR there. Pages 3-5 are typed with a small logo — extraction
  // read them, and the classify walk counts them read; coverage follows.
  const logo = [
    { name: 'transform', args: [60, 0, 0, 20, 480, 700] },
    { name: 'paintImageXObject', args: ['Im0', 240, 80] },
  ];
  const { state, send } = makeHost({
    pdf: {
      numPages: 5,
      textPages: { 3: 'typed three', 4: 'typed four', 5: 'typed five' },
      ops: { 3: logo, 4: logo, 5: logo },
      view: [0, 0, 612, 792],
    },
    autoText: () => '',
  });
  const resp = await send({ type: 'sam:ocr-pdf', pdf: PDF_B64, job: 'mix4', mixed: true });
  assert.equal(resp.ok, true);
  assert.equal(state.pdf.rendered, 2, 'only the two scanned pages rendered');
  assert.equal(resp.pagesScanned, 5, 'the typed pages past the stop are covered');
});

test('a scan past the stopping rule still reads as unread', async () => {
  // Page 3 carries a full-page scan: the classify walk stops there —
  // everything past a page the job could not read stays uncounted, so
  // the file remains visibly partly unread. The typed page after the
  // scan is not claimed as covered either (contiguous accounting).
  const scan = [
    { name: 'transform', args: [612, 0, 0, 792, 0, 0] },
    { name: 'paintImageXObject', args: ['Im0', 2550, 3300] },
  ];
  const logo = [
    { name: 'transform', args: [60, 0, 0, 20, 480, 700] },
    { name: 'paintImageXObject', args: ['Im0', 240, 80] },
  ];
  const { send } = makeHost({
    pdf: {
      numPages: 5,
      textPages: { 3: 'typed three', 4: 'typed four', 5: 'typed five' },
      ops: { 3: scan, 4: logo, 5: logo },
      view: [0, 0, 612, 792],
    },
    autoText: () => '',
  });
  const resp = await send({ type: 'sam:ocr-pdf', pdf: PDF_B64, job: 'mix5', mixed: true });
  assert.equal(resp.ok, true);
  assert.equal(resp.pagesScanned, 2, 'the full-page scan past the stop is not claimed as read');
});

test('an unmeasurable op list keeps the fail-toward-OCR behavior', async () => {
  // An op list without arguments (an older renderer, an unexpected
  // shape) cannot size the raster: the typed page is treated as
  // image-bearing and OCRd, as before the drawn-area test existed.
  const { state, send } = makeHost({
    pdf: {
      numPages: 2,
      textPages: { 1: 'Page 1', 2: 'Page 2' },
      ops: { 1: ['paintImageXObject'] },
      view: [0, 0, 612, 792],
    },
    autoText: () => 'PAN BCDEF2345G',
  });
  const resp = await send({ type: 'sam:ocr-pdf', pdf: PDF_B64, job: 'mix7', mixed: true });
  assert.equal(resp.ok, true);
  assert.equal(state.pdf.rendered, 1, 'the unmeasurable page was rendered');
});

test('a typed mixed page the renderer cannot inspect is OCRd too', async () => {
  // Fail safe in both directions an op list can be missing: the method
  // itself absent (an older renderer), and the call failing (a job the
  // renderer choked on). Either way the page is rendered and OCRd rather
  // than passed as read on the strength of its stamp alone.
  for (const [name, flag] of [['no op-list method', { opsMissing: true }], ['a failing op list', { opsError: 'renderer choked' }]]) {
    const { state, send } = makeHost({
      pdf: Object.assign({ numPages: 1, textPages: { 1: 'Page 1' } }, flag),
      autoText: () => 'PAN BCDEF2345G',
    });
    const resp = await send({ type: 'sam:ocr-pdf', pdf: PDF_B64, job: 'mix4', mixed: true });
    assert.equal(resp.ok, true, name);
    assert.equal(state.pdf.rendered, 1, name);
    assert.equal(state.engines[0].recognizeCalls.length, 1, name);
    assert.deepEqual(pages(state).map((m) => ({ page: m.page, text: m.text })), [
      { page: 1, text: 'PAN BCDEF2345G' },
    ], name);
  }
});

test('two consecutive clean pages stop a long document at two', async () => {
  const { state, send } = makeHost({ pdf: { numPages: 8 }, autoText: () => CLEAN });
  const resp = await send({ type: 'sam:ocr-pdf', pdf: PDF_B64 });
  assert.equal(resp.ok, true);
  assert.equal(resp.pagesScanned, 2, 'a clean first page alone never ends the scan');
  assert.equal(resp.totalPages, 8, 'the client learns the document was only partly read');
  assert.deepEqual(state.pdf.pages, [1, 2]);
  assert.deepEqual(pages(state).map((m) => m.page), [1, 2]);
});

test('identifiers on page 1 hold the scan until two clean pages in a row', async () => {
  const { state, send } = makeHost({
    pdf: { numPages: 8 },
    autoText: (i) => (i === 0 ? PAN : CLEAN),
  });
  const resp = await send({ type: 'sam:ocr-pdf', pdf: PDF_B64 });
  assert.equal(resp.ok, true);
  assert.equal(resp.pagesScanned, 3, 'pages 2 and 3 were read clean before the job stopped');
  assert.deepEqual(state.pdf.pages, [1, 2, 3]);
});

test('a clean cover page does not hide the identifiers on page 2', async () => {
  const { state, send } = makeHost({
    pdf: { numPages: 8 },
    autoText: (i) => (i === 1 ? PAN : CLEAN),
  });
  const resp = await send({ type: 'sam:ocr-pdf', pdf: PDF_B64 });
  assert.equal(resp.ok, true);
  assert.equal(resp.pagesScanned, 4, 'page 2 held identifiers, so the job read on to page 4');
  assert.deepEqual(state.pdf.pages, [1, 2, 3, 4]);
  assert.match(pages(state)[1].text, /ABCDE1234F/, 'the page-2 identifiers streamed to the client');
});

test('identifiers on every page stop only at the five-page cap', async () => {
  const atFive = makeHost({ pdf: { numPages: 5 }, autoText: () => PAN });
  const five = await atFive.send({ type: 'sam:ocr-pdf', pdf: PDF_B64 });
  assert.equal(five.pagesScanned, 5, 'a five-page document with identifiers throughout reads whole');
  assert.deepEqual(atFive.state.pdf.pages, [1, 2, 3, 4, 5]);

  const atSix = makeHost({ pdf: { numPages: 6 }, autoText: () => PAN });
  const six = await atSix.send({ type: 'sam:ocr-pdf', pdf: PDF_B64 });
  assert.equal(six.pagesScanned, 5, 'the cap holds whatever the pages hold');
  assert.equal(six.totalPages, 6, 'and the document is reported partly read');
  // The budget is spent after five pages of engine work: page six is
  // fetched for classification but never rendered or recognized — the
  // OCR'd set stops at five.
  assert.deepEqual(atSix.state.pdf.pages, [1, 2, 3, 4, 5, 6]);
  assert.equal(atSix.state.pdf.rendered, 5);
});

test('a page that will not render answers the job without killing the engine', async () => {
  const { state, send } = makeHost({
    pdf: { numPages: 3, renderError: 'cannot render' },
    autoText: () => PAN,
  });
  const resp = await send({ type: 'sam:ocr-pdf', pdf: PDF_B64 });
  assert.equal(resp.ok, false);
  assert.match(resp.error, /^pdf: render/);
  assert.equal(state.engines[0].terminated, false, 'the renderer failed, not the engine');
  // The very next job reuses that engine instead of paying for a rebuild.
  const img = send({ type: 'sam:ocr-run', dataUrl: 'data:image/png;base64,AAAA' });
  await settle();
  assert.equal(state.engines.length, 1, 'no engine was rebuilt for the next job');
  const r = await img;
  assert.equal(r.ok, true, 'the engine still serves jobs');
});

test('a document that refuses to open answers without disposing the engine', async () => {
  const { state, send } = makeHost({ pdf: { numPages: 0, openError: 'encrypted' }, autoText: () => PAN });
  const resp = await send({ type: 'sam:ocr-pdf', pdf: PDF_B64 });
  assert.equal(resp.ok, false);
  assert.match(resp.error, /^pdf: open/);
  assert.equal(state.engines[0].terminated, false);
  assert.deepEqual(state.pdf.pages, []);
});

test('without the renderer the job fails plainly and the engine is untouched', async () => {
  const { state, send } = makeHost({ autoText: () => PAN });
  const resp = await send({ type: 'sam:ocr-pdf', pdf: PDF_B64 });
  assert.equal(resp.ok, false);
  assert.match(resp.error, /renderer unavailable/);
  assert.equal(state.engines.length, 1, 'the shared engine singleton was built');
  assert.equal(state.engines[0].terminated, false, 'and the failure did not tear it down');
});

test('the deadline still tears the engine down when a render hangs', async () => {
  // The renderer failing is not the engine's fault; the deadline firing
  // is the engine's protection and keeps its teeth: a job wedged inside
  // pdf.js cannot leave the shared worker occupied forever.
  const { state, send } = makeHost({
    deadlineMs: 40,
    pdf: { numPages: 3, renderHang: true },
    autoText: () => PAN,
  });
  const resp = await send({ type: 'sam:ocr-pdf', pdf: PDF_B64 });
  assert.match(resp.error, /deadline exceeded/);
  assert.equal(state.engines[0].terminated, true);
});

test('a small but meaningful raster on a typed page is inspected', async () => {
  // A cropped ID drawn over a fifth of the page: small by the old
  // quarter-page rule, but it is the page's content. The typed text rides
  // along in the render and the page marker carries it.
  const id = [
    { name: 'transform', args: [180, 0, 0, 220, 60, 100] },
    { name: 'paintImageXObject', args: ['Im0', 640, 480] },
  ];
  const { state, send } = makeHost({
    pdf: {
      numPages: 2,
      textPages: { 1: 'typed one' },
      ops: { 1: id },
      view: [0, 0, 612, 792],
    },
    autoText: () => 'PAN BCDEF2345G',
  });
  const resp = await send({ type: 'sam:ocr-pdf', pdf: PDF_B64, job: 'small1', mixed: true });
  assert.equal(resp.ok, true);
  assert.equal(state.pdf.rendered, 2, 'the content page and the scanned page rendered');
  assert.equal(state.engines[0].recognizeCalls.length, 2);
  assert.deepEqual(pages(state).map((m) => ({ page: m.page, text: m.text, typed: m.typed })), [
    { page: 1, text: 'PAN BCDEF2345G', typed: 'typed one' },
    { page: 2, text: 'PAN BCDEF2345G', typed: null },
  ]);
  assert.equal(resp.rasterInspected, 2, 'both pages went through the engine');
  assert.equal(resp.rasterUninspected, 0);
});

test('a small-drawn high-resolution image is not decoration', async () => {
  // The second axis: a pasted photo can be drawn tiny yet carry a real
  // document's worth of pixels. Drawn area alone would wave it through as
  // stationery; the bitmap's size does not.
  const tiny = [
    { name: 'transform', args: [30, 0, 0, 40, 500, 700] },
    { name: 'paintImageXObject', args: ['Im0', 640, 480] },
  ];
  const { state, send } = makeHost({
    pdf: {
      numPages: 1,
      textPages: { 1: 'typed one' },
      ops: { 1: tiny },
      view: [0, 0, 612, 792],
    },
    autoText: () => 'PAN BCDEF2345G',
  });
  const resp = await send({ type: 'sam:ocr-pdf', pdf: PDF_B64, job: 'small2', mixed: true });
  assert.equal(resp.ok, true);
  assert.equal(state.pdf.rendered, 1, 'the high-resolution raster was rendered');
  assert.equal(state.engines[0].recognizeCalls.length, 1);
});

test('a decoration bitmap past the page budget still reads as covered', async () => {
  // Five image-only pages with identifiers spend the OCR budget — the
  // clean-page stop never fires because every page holds one. Page six is
  // typed with only a letterhead logo: the budget break hands the rest to
  // the classify walk, which counts a decoration-only page as read — the
  // letter is not partly unread for its stationery.
  const logo = [
    { name: 'transform', args: [60, 0, 0, 20, 480, 700] },
    { name: 'paintImageXObject', args: ['Im0', 240, 80] },
  ];
  const textPages = { 6: 'six' };
  const ops = { 6: logo };
  const { state, send } = makeHost({
    pdf: { numPages: 6, textPages, ops, view: [0, 0, 612, 792] },
    autoText: () => PAN,
  });
  const resp = await send({ type: 'sam:ocr-pdf', pdf: PDF_B64, job: 'budget1', mixed: true });
  assert.equal(resp.ok, true);
  assert.equal(state.engines[0].recognizeCalls.length, 5, 'the budget bounds the engine work');
  assert.equal(resp.pagesScanned, 6, 'the decoration page past the budget is covered');
  assert.equal(resp.rasterUninspected, 0);
  assert.equal(resp.rasterDecorated, 1, 'the skipped logo is counted, not silently');
});

test('a content raster past the OCR budget leaves the page uninspected', async () => {
  // Five image-only pages with identifiers spend the budget; page six is
  // typed and carries a pasted scan. It was detected and not inspected:
  // the reply says so, the page stays uncounted — the file is partly
  // read, never clean.
  const scan = [
    { name: 'transform', args: [300, 0, 0, 300, 100, 200] },
    { name: 'paintImageXObject', args: ['Im0', 800, 600] },
  ];
  const textPages = { 6: 'six' };
  const ops = { 6: scan };
  const { state, send } = makeHost({
    pdf: { numPages: 6, textPages, ops, view: [0, 0, 612, 792] },
    autoText: () => PAN,
  });
  const resp = await send({ type: 'sam:ocr-pdf', pdf: PDF_B64, job: 'budget2', mixed: true });
  assert.equal(resp.ok, true);
  assert.equal(resp.pagesScanned, 5, 'the uninspected page is not claimed as read');
  assert.equal(resp.rasterUninspected, 1, 'the detected, uninspected raster is named');
});

test('a thousand decoration draws on one page cost no render', async () => {
  // A page tiled with tiny image ops must not become OCR work: the
  // classification walks the op list once, every draw is stationery, and
  // the text layer stands. Real tiling wraps each draw in its own q/Q so
  // the transforms do not compound — as a real producer's would.
  const ops1 = [];
  for (let i = 0; i < 1000; i++) {
    ops1.push('save');
    ops1.push({ name: 'transform', args: [8, 0, 0, 8, (i % 40) * 15, Math.floor(i / 40) * 15] });
    ops1.push({ name: 'paintImageXObject', args: ['Im0', 16, 16] });
    ops1.push('restore');
  }
  const { state, send } = makeHost({
    pdf: {
      numPages: 1,
      textPages: { 1: 'typed one' },
      ops: { 1: ops1 },
      view: [0, 0, 612, 792],
    },
    autoText: () => 'nothing personal',
  });
  const resp = await send({ type: 'sam:ocr-pdf', pdf: PDF_B64, job: 'tiles1', mixed: true });
  assert.equal(resp.ok, true);
  assert.equal(state.pdf.rendered, 0, 'tiled decoration is not OCR work');
  assert.equal(resp.rasterDecorated, 1000);
  assert.equal(resp.pagesScanned, 1);
});

test('one content-sized tile in a tiled page sends the page to OCR', async () => {
  // A page of tiny tiles with ONE meaningful draw among them: the text
  // layer cannot stand for the page, because that one draw may be the
  // pasted document.
  const ops1 = [];
  for (let i = 0; i < 500; i++) {
    ops1.push('save');
    ops1.push({ name: 'transform', args: [8, 0, 0, 8, (i % 40) * 15, Math.floor(i / 40) * 15] });
    ops1.push({ name: 'paintImageXObject', args: ['Im0', 16, 16] });
    ops1.push('restore');
  }
  ops1.push({ name: 'transform', args: [400, 0, 0, 300, 50, 300] });
  ops1.push({ name: 'paintImageXObject', args: ['Im1', 900, 700] });
  const { state, send } = makeHost({
    pdf: {
      numPages: 1,
      textPages: { 1: 'typed one' },
      ops: { 1: ops1 },
      view: [0, 0, 612, 792],
    },
    autoText: () => 'PAN BCDEF2345G',
  });
  const resp = await send({ type: 'sam:ocr-pdf', pdf: PDF_B64, job: 'tiles2', mixed: true });
  assert.equal(resp.ok, true);
  assert.equal(state.pdf.rendered, 1, 'the one content draw was inspected');
  assert.equal(resp.rasterInspected, 1);
});

test('an inline mask without measurable pixels fails toward OCR', async () => {
  // A mask op whose arguments carry no bitmap dimensions cannot be sized:
  // the page is treated as image-bearing, not as stationery.
  const { state, send } = makeHost({
    pdf: {
      numPages: 1,
      textPages: { 1: 'typed one' },
      ops: { 1: [{ name: 'paintImageMaskXObject', args: [{}] }] },
      view: [0, 0, 612, 792],
    },
    autoText: () => 'PAN BCDEF2345G',
  });
  const resp = await send({ type: 'sam:ocr-pdf', pdf: PDF_B64, job: 'mask1', mixed: true });
  assert.equal(resp.ok, true);
  assert.equal(state.pdf.rendered, 1, 'the unmeasurable mask was rendered');
});

test('an image mask group is sized by its largest member', async () => {
  // A grouped mask's bitmaps ride in an array: the group is decoration
  // only when every member is tiny — here one is, and the group's largest
  // sets the classification.
  const group = [
    { name: 'transform', args: [100, 0, 0, 100, 0, 0] },
    { name: 'paintImageMaskXObjectGroup', args: [[{ width: 60, height: 40 }, { width: 200, height: 200 }]] },
  ];
  const { state, send } = makeHost({
    pdf: {
      numPages: 1,
      textPages: { 1: 'typed one' },
      ops: { 1: group },
      view: [0, 0, 612, 792],
    },
    autoText: () => 'PAN BCDEF2345G',
  });
  const resp = await send({ type: 'sam:ocr-pdf', pdf: PDF_B64, job: 'mask2', mixed: true });
  assert.equal(resp.ok, true);
  assert.equal(state.pdf.rendered, 1, 'a 200x200 member is not stationery');
});
