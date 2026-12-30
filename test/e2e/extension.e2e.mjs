// End-to-end tests: the REAL extension (manifest, service worker, content
// script, reporter) against a mock chat page and a local event stub.
//
// These are the tests the code review asked for — they exercise the
// site-specific behaviour that unit tests cannot: actual content-script
// injection, a real DOM, the real message pipe to the service worker, and
// a real HTTPS POST leaving the browser. The mock page is served for a
// registry host via route fulfillment, so the extension believes it is on
// chatgpt.com while nothing leaves the machine.
//
// Run: npm run test:e2e   (needs a Playwright Chromium; see the CI job)
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { chromium } from 'playwright';

import {
  EXT_ROOT, MOCK_PAGE, configurePolicy, flush, launchWithExtension, makeCert,
  pasteTrusted, pollFor, setInputFilesTrusted, startStub, tmpdir, unzipTo,
} from './helpers.mjs';
import { createLocalCollector } from '../../examples/collectors/local/server.mjs';

// A real image-only ("scanned") PDF, built here so the e2e exercises the
// vendored pdf.js renderer exactly as a scanner-produced document would
// arrive: one page whose only content is an embedded DeviceGray raster.
// The raster is drawn at 2 device pixels per PDF point, which is also the
// render scale the host picks, so the OCR engine reads the pixels 1:1.
function scannedPdf(gray, width, height) {
  const image = zlib.deflateSync(gray);
  const content = Buffer.from('q 550 0 0 210 0 0 cm /Im0 Do Q\n');
  const parts = [];
  const offsets = [];
  let pos = 0;
  const add = (buf) => { parts.push(buf); pos += buf.length; };
  add(Buffer.from('%PDF-1.4\n'));
  offsets[1] = pos; add(Buffer.from('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n'));
  offsets[2] = pos; add(Buffer.from('2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n'));
  offsets[3] = pos;
  add(Buffer.from('3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 550 210] '
    + '/Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>\nendobj\n'));
  offsets[4] = pos;
  add(Buffer.from(`4 0 obj\n<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} `
    + `/ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode /Length ${image.length} >>\nstream\n`));
  add(image);
  add(Buffer.from('\nendstream\nendobj\n'));
  offsets[5] = pos;
  add(Buffer.from(`5 0 obj\n<< /Length ${content.length} >>\nstream\n${content}endstream\nendobj\n`));
  const xrefAt = pos;
  let xref = 'xref\n0 6\n0000000000 65535 f \n';
  for (let i = 1; i <= 5; i++) xref += String(offsets[i]).padStart(10, '0') + ' 00000 n \n';
  xref += `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
  add(Buffer.from(xref));
  return Buffer.concat(parts);
}

const cert = makeCert(tmpdir('sam-e2e-cert-'));

// One browser per test (fresh profile = clean storage), stub per test.
async function start(t, overrides) {
  const stub = await startStub(cert);
  const profile = tmpdir('sam-e2e-profile-');
  const { context, worker } = await launchWithExtension({ chromium, profileDir: profile });
  t.after(async () => {
    await context.close();
    await stub.close();
    fs.rmSync(profile, { recursive: true, force: true });
  });
  await configurePolicy(worker, {
    governance: { endpoint: stub.url, token: 'e2e-token' },
    ...overrides,
  });
  const page = await context.newPage();
  await page.route('https://chatgpt.com/**', (route) =>
    route.fulfill({ contentType: 'text/html', body: MOCK_PAGE }));
  await page.goto('https://chatgpt.com/', { waitUntil: 'load' });
  return { stub, worker, page, context };
}

// A real clipboard paste (trusted input): the content script ignores
// synthetic ClipboardEvents (P1-11). Returns whether the composer still
// has its original value / whether the paste was allowed through by
// checking the event result after a short settle.
async function pasteText(page, text) {
  await pasteTrusted(page, '#composer', text);
  await new Promise((r) => setTimeout(r, 100));
  return true;
}

const allEvents = (stub) => stub.batches.flatMap((b) => b.events);

async function flushAndAwait(stub, worker, predicate) {
  await new Promise((r) => setTimeout(r, 250)); // the sam:event message lands
  await flush(worker);
  const found = await pollFor(() => allEvents(stub).find(predicate));
  assert.ok(found, 'the event reached the stub endpoint');
  return found;
}

test('a paste is scanned, warned about and reported', async (t) => {
  const { stub, worker, page } = await start(t, {});
  await pasteText(page, 'PAN ABCDE1234F, call 9876543210');
  const composerValue = await page.evaluate(() => document.getElementById('composer').value);
  assert.match(composerValue, /ABCDE1234F/, 'warn policy lets the submission through');
  // The warn toast appears after the toast-gate roundtrip (blocks show
  // synchronously; warns are gated one-per-tab). The host is a zero-size
  // div — its content lives in a closed shadow root — so "attached", not
  // "visible", is the observable state.
  await page.waitForSelector('#sam-toast', { state: 'attached', timeout: 5000 });

  const event = await flushAndAwait(stub, worker, (e) => e.type === 'paste');
  assert.equal(event.action, 'warned');
  assert.equal(event.schemaVersion, 1);
  assert.equal(event.site, 'chatgpt.com');
  assert.equal(event.classes.pan, 1);
  assert.equal(event.classes.mobile, 1);
  assert.equal(event.totalIdentifiers, 2);
  assert.ok(typeof event.deviceId === 'string' && event.deviceId.length > 8, 'device id attached by the worker');
  assert.ok(event.eventId, 'the event has an id');
  assert.match(event.agentVersion, /^\d+\.\d+\.\d+$/);
  assert.equal('scannedBytes' in event, false, 'pastes carry no scan metrics');

  // The toolbar badge reflects the intervention on this tab: one flagged
  // submission, amber (the warn toast colour).
  const tabId = await worker.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    return tab.id;
  });
  const badge = await worker.evaluate(async (id) => ({
    text: await chrome.action.getBadgeText({ tabId: id }),
    color: await chrome.action.getBadgeBackgroundColor({ tabId: id }),
  }), tabId);
  assert.equal(badge.text, '1', 'the badge counts flagged submissions on the tab');
  // getBadgeBackgroundColor resolves to a ColorValue — [r, g, b, a].
  const warnRgb = Array.isArray(badge.color) ? badge.color : [badge.color.r, badge.color.g, badge.color.b];
  assert.deepEqual([...warnRgb].slice(0, 3), [245, 158, 11], 'warn badge is amber');
});

test('a per-class block prevents the paste', async (t) => {
  const { stub, worker, page } = await start(t, { perClass: { pan: 'block' } });
  await pasteText(page, 'PAN ABCDE1234F, harmless text');
  const composerValue = await page.evaluate(() => document.getElementById('composer').value);
  assert.equal(composerValue, '', 'the submission is prevented');
  assert.ok(await page.evaluate(() => Boolean(document.getElementById('sam-toast'))),
    'a block always shows its toast');

  const event = await flushAndAwait(stub, worker, (e) => e.type === 'paste');
  assert.equal(event.action, 'blocked');
  assert.equal(event.classes.pan, 1);

  // The block is the most severe action this page load: the badge is red.
  const tabId = await worker.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    return tab.id;
  });
  const badge = await worker.evaluate(async (id) => ({
    text: await chrome.action.getBadgeText({ tabId: id }),
    color: await chrome.action.getBadgeBackgroundColor({ tabId: id }),
  }), tabId);
  assert.equal(badge.text, '1');
  // getBadgeBackgroundColor resolves to a ColorValue — [r, g, b, a].
  const blockRgb = Array.isArray(badge.color) ? badge.color : [badge.color.r, badge.color.g, badge.color.b];
  assert.deepEqual([...blockRgb].slice(0, 3), [239, 68, 68], 'block badge is red');
});

test('a blocking file input is cleared and the change handler stopped', async (t) => {
  const { stub, worker, page } = await start(t, { uploadAction: 'block' });
  await setInputFilesTrusted(page, '#attachment', {
    name: 'clients.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from('name,id\nPriya,ABCDE1234F\n'),
  });

  // The input is cleared synchronously for a block decision; the event
  // arrives enriched by the on-device scan.
  const cleared = await pollFor(async () =>
    (await page.evaluate(() => document.getElementById('attachment').value)) === ''
      ? true : undefined);
  assert.equal(cleared, true, 'the selection is cleared');

  const event = await flushAndAwait(stub, worker, (e) => e.type === 'upload');
  assert.equal(event.action, 'blocked');
  assert.equal(event.classes.pan, 1, 'the CSV was scanned on-device');
  assert.ok(event.scannedBytes > 0, 'scan coverage is reported');
  assert.equal(event.unscannedFiles, 0);
});

test('an office document is unpacked and scanned in the real browser', async (t) => {
  const { stub, worker, page } = await start(t, {});
  // Build the same minimal DOCX the unit tests use: a zip with one deflate
  // part carrying document text.
  const xml = '<w:p><w:r><w:t>PAN ABCDE1234F</w:t></w:r></w:p>';
  const name = Buffer.from('word/document.xml');
  const data = zlib.deflateRawSync(Buffer.from(xml));
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(8, 8);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(xml.length, 22);
  local.writeUInt16LE(name.length, 26);
  const cen = Buffer.alloc(46);
  cen.writeUInt32LE(0x02014b50, 0);
  cen.writeUInt16LE(8, 10);
  cen.writeUInt32LE(data.length, 20);
  cen.writeUInt32LE(xml.length, 24);
  cen.writeUInt16LE(name.length, 28);
  cen.writeUInt32LE(0, 42);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(46 + name.length, 12);
  eocd.writeUInt32LE(30 + name.length + data.length, 16);
  const docx = Buffer.concat([local, name, data, cen, name, eocd]);

  await setInputFilesTrusted(page, '#attachment', {
    name: 'kyc.docx',
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    buffer: docx,
  });

  const event = await flushAndAwait(stub, worker, (e) => e.type === 'upload');
  assert.equal(event.action, 'warned');
  assert.equal(event.classes.pan, 1, 'the identifier inside the DOCX was found');
  assert.ok(event.scannedBytes > 0, 'the office text was really scanned');
});

// The OCR engine must be packaged for this test to run (it is, in
// vendor/ocr); without it the image would be reported unscanned and the
// assertions below would fail for the wrong reason.
// Minimal PNG header, used to claim dimensions no real file could back:
// the pixel guard must fire on the header, before any decode.
const pngHeader = (w, h) => {
  const b = Buffer.alloc(24);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  b.writeUInt32BE(13, 8);
  b.write('IHDR', 12, 'ascii');
  b.writeUInt32BE(w, 16);
  b.writeUInt32BE(h, 20);
  return b;
};

const OCR_ASSETS = [
  'tesseract.min.js',
  'worker.min.js',
  'tesseract-core-simd-lstm.wasm.js',
  'tesseract-core-simd-lstm.wasm',
  'lang/eng.traineddata.gz',
];
const ocrPackaged = OCR_ASSETS.every((f) => fs.existsSync(path.join(EXT_ROOT, 'vendor/ocr', f)));
const PDF_ASSETS = ['pdf/pdf.min.mjs', 'pdf/pdf.worker.min.mjs'];
const pdfPackaged = PDF_ASSETS.every((f) => fs.existsSync(path.join(EXT_ROOT, 'vendor/ocr', f)));
// The wasm image decoders (CCITT fax, JBIG2, JPEG-2000) are separate
// vendored files; the host points getDocument at their directory.
const WASM_ASSETS = ['pdf/wasm/jbig2.wasm', 'pdf/wasm/openjpeg.wasm'];
const wasmPackaged = WASM_ASSETS.every((f) => fs.existsSync(path.join(EXT_ROOT, 'vendor/ocr', f)));

test('a submitted image is OCR-scanned in the real browser', {
  skip: ocrPackaged ? false : 'vendored OCR engine not packaged',
}, async (t) => {
  const { stub, worker, page } = await start(t, {});
  // Draw the "document" in the page: canvas-rendered text on white is the
  // cleanest raster the engine will ever see — if this does not read,
  // nothing would.
  const dataUrl = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 520;
    canvas.height = 200;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, 520, 200);
    ctx.fillStyle = '#000000';
    ctx.font = 'bold 36px sans-serif';
    ctx.fillText('PAN ABCDE1234F', 30, 90);
    ctx.fillText('call 9876543210', 30, 150);
    return canvas.toDataURL('image/png');
  });
  await setInputFilesTrusted(page, '#attachment', {
    name: 'screenshot.png',
    mimeType: 'image/png',
    buffer: Buffer.from(String(dataUrl).split(',')[1], 'base64'),
  });

  // The first job pays engine init (worker + WebAssembly + model load), so
  // this waits far longer than the other tests.
  await new Promise((r) => setTimeout(r, 250));
  await flush(worker);
  const event = await pollFor(
    () => allEvents(stub).find((e) => e.type === 'upload'),
    { tries: 300, ms: 100 }
  );
  assert.ok(event, 'the OCR upload event reached the stub endpoint');
  assert.equal(event.action, 'warned');
  assert.ok(event.scannedBytes > 0, 'the processed image is reported as scanned');
  assert.equal(event.unscannedFiles, 0, 'a processed image is not an unscanned one');
  assert.ok(
    event.classes.pan >= 1 || event.classes.mobile >= 1,
    `OCR text produced identifiers (got ${JSON.stringify(event.classes)})`
  );
});

test('a submitted scanned PDF is rendered and read page by page', {
  skip: ocrPackaged && pdfPackaged ? false : 'vendored OCR engine or pdf.js renderer not packaged',
}, async (t) => {
  const { stub, worker, page } = await start(t, {});
  // The "scan": canvas-rendered text, exported as a grayscale raster.
  const grayB64 = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 1100;
    canvas.height = 420;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, 1100, 420);
    ctx.fillStyle = '#000000';
    ctx.font = 'bold 80px sans-serif';
    ctx.fillText('PAN ABCDE1234F', 60, 180);
    ctx.fillText('call 9876543210', 60, 330);
    const d = ctx.getImageData(0, 0, 1100, 420).data;
    const gray = new Uint8Array(1100 * 420);
    for (let i = 0, j = 0; i < d.length; i += 4, j++) gray[j] = d[i];
    let s = '';
    for (let i = 0; i < gray.length; i += 0x8000) {
      s += String.fromCharCode.apply(null, gray.subarray(i, i + 0x8000));
    }
    return btoa(s);
  });

  // Wrap that raster in a REAL image-only PDF — one page, one image
  // XObject, no text operators anywhere, a proper xref table — exactly
  // what a desktop scanner produces. pdf.js must parse and render it; the
  // OCR engine then reads what it drew.
  const pdfBytes = scannedPdf(Buffer.from(grayB64, 'base64'), 1100, 420);
  await setInputFilesTrusted(page, '#attachment', {
    name: 'scan.pdf',
    mimeType: 'application/pdf',
    buffer: pdfBytes,
  });

  await new Promise((r) => setTimeout(r, 250));
  await flush(worker);
  const event = await pollFor(
    () => allEvents(stub).find((e) => e.type === 'upload' && e.classes && e.classes.pan >= 1),
    { tries: 300, ms: 100 }
  );
  assert.ok(event, 'the rendered page was OCR-read and its identifiers reported');
  assert.equal(event.action, 'warned');
  assert.ok(event.scannedBytes > 0, 'the read page counts as scanned bytes');
  assert.equal(event.unscannedFiles, 0, 'a one-page document is read whole');
});

// The two bilevel codecs office scanners actually emit. Both decoders live
// in the vendored jbig2.wasm (CCITT fax routes through it too in pdf.js
// v6) and fail BLANK without the wasm files — a failure mode that reads as
// a clean scan, so each codec gets its own end-to-end proof. The fixtures
// are committed binaries (test/fixtures/README.md): trusted libtiff G4
// bytes, wrapped for CCITT by pdf.js's dictionary and for JBIG2 in a
// hand-built segment stream.
for (const [name, fixture] of [
  ['CCITT-fax', 'scan-ccitt.pdf'],
  ['JBIG2', 'scan-jbig2.pdf'],
]) {
  test(`a submitted ${name} scanned PDF is decoded through the vendored wasm and read`, {
    skip: ocrPackaged && pdfPackaged && wasmPackaged ? false : 'vendored OCR engine, pdf.js renderer or wasm decoders not packaged',
  }, async (t) => {
    const { stub, worker, page } = await start(t, {});
    await setInputFilesTrusted(page, '#attachment', {
      name: 'scan.pdf',
      mimeType: 'application/pdf',
      buffer: fs.readFileSync(path.join(EXT_ROOT, 'test/fixtures', fixture)),
    });

    await new Promise((r) => setTimeout(r, 250));
    await flush(worker);
    const event = await pollFor(
      () => allEvents(stub).find((e) => e.type === 'upload' && e.classes && e.classes.pan >= 1),
      { tries: 300, ms: 100 }
    );
    assert.ok(event, `the ${name} image was wasm-decoded and OCR-read`);
    assert.equal(event.action, 'warned');
    assert.equal(event.unscannedFiles, 0, 'a one-page document is read whole');
  });
}

test('a camera-sized image is downscaled at decode time and still scanned', {
  skip: ocrPackaged ? false : 'vendored OCR engine not packaged',
}, async (t) => {
  const { stub, worker, page } = await start(t, {});
  // 12 megapixels: within the pixel budget, far over the OCR target size —
  // this is the image that used to be decoded full-size (48 MB of RGBA)
  // before any check. The header now decides, and the decode is asked for
  // the planned size, so this both scans and never materializes the
  // full-size bitmap.
  const dataUrl = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 4000;
    canvas.height = 3000;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, 4000, 3000);
    ctx.fillStyle = '#000000';
    ctx.font = 'bold 300px sans-serif';
    ctx.fillText('PAN ABCDE1234F', 200, 1500);
    return canvas.toDataURL('image/png');
  });
  await setInputFilesTrusted(page, '#attachment', {
    name: 'camera-shot.png',
    mimeType: 'image/png',
    buffer: Buffer.from(String(dataUrl).split(',')[1], 'base64'),
  });

  await new Promise((r) => setTimeout(r, 250));
  await flush(worker);
  const event = await pollFor(
    () => allEvents(stub).find((e) => e.type === 'upload' && e.classes && e.classes.pan >= 1),
    { tries: 300, ms: 100 }
  );
  assert.ok(event, 'the 12 MP image was OCR-read despite the downscale');
  assert.ok(event.scannedBytes > 0, 'reported as scanned');
  assert.equal(event.unscannedFiles, 0);
});

test('an image whose header reports over the pixel guard is refused without decoding', {
  skip: ocrPackaged ? false : 'vendored OCR engine not packaged',
}, async (t) => {
  const { stub, worker, page } = await start(t, {});
  // A PNG header claiming 20000 x 20000 (400 MP) — more than any camera
  // produces — with no valid payload behind it. The refusal must happen on
  // the header: if the implementation still decoded first, this test
  // cannot distinguish it, but a decode attempt of this header would fail
  // anyway; what the event must show is the VISIBLE refusal, not a clean
  // submission.
  await setInputFilesTrusted(page, '#attachment', {
    name: 'huge.png',
    mimeType: 'image/png',
    buffer: pngHeader(20000, 20000),
  });

  await new Promise((r) => setTimeout(r, 250));
  await flush(worker);
  const event = await pollFor(
    () => allEvents(stub).find((e) => e.type === 'upload'),
    { tries: 300, ms: 100 }
  );
  assert.ok(event, 'the submission was reported');
  assert.equal(event.scannedBytes, 0, 'nothing was scanned');
  assert.equal(event.unscannedFiles, 1, 'the oversized image is visible as unscanned');
  assert.equal(event.totalIdentifiers, 0, 'an unscanned image is never a clean one');
});

// The exact path examples/collectors/README.md documents: a local collector on
// loopback http (the one place cleartext is accepted) and an extension pointed
// at it with no token. This is the "try it in two minutes" promise, tested.
test('the local quick start works end to end: loopback http collector, no token', async (t) => {
  const dir = tmpdir('sam-e2e-local-');
  const out = path.join(dir, 'events.ndjson');
  const { server } = createLocalCollector({ out, log: () => {} });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const profile = tmpdir('sam-e2e-local-profile-');
  const { context, worker } = await launchWithExtension({ chromium, profileDir: profile });
  t.after(async () => {
    await context.close();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(profile, { recursive: true, force: true });
  });

  await configurePolicy(worker, {
    governance: { endpoint: `http://127.0.0.1:${server.address().port}/events` },
  });
  const page = await context.newPage();
  await page.route('https://chatgpt.com/**', (route) =>
    route.fulfill({ contentType: 'text/html', body: MOCK_PAGE }));
  await page.goto('https://chatgpt.com/', { waitUntil: 'load' });
  await pasteTrusted(page, '#composer', 'PAN ABCDE1234F');
  await flush(worker);

  const stored = await pollFor(() => {
    if (!fs.existsSync(out)) return undefined;
    const lines = fs.readFileSync(out, 'utf8').trim().split('\n').filter(Boolean);
    return lines.length ? lines.map((l) => JSON.parse(l)) : undefined;
  }, { tries: 100, ms: 100 });
  assert.ok(stored, 'the event reached the local collector over loopback http');
  assert.equal(stored[0].site, 'chatgpt.com');
  assert.deepEqual(stored[0].classes, { pan: 1 });
});

// Detection configuration end to end: the settings page writes the stored
// configuration, the content script applies it live, and a submission is
// judged by the union of the selected regions — not by a compiled-in scope.
test('detection regions chosen in the settings page drive real scans', async (t) => {
  const { stub, worker, page, context } = await start(t, {});
  // The real options page, in the real browser.
  const options = await context.newPage();
  await options.goto(worker.url().replace(/src\/background\.js$/, '') + 'src/options.html');
  await options.check('#region-US');
  await options.selectOption('#profile-US', 'comprehensive');
  // Custom Global profile from the UI: email only.
  await options.check('#region-global');
  await options.selectOption('#profile-global', 'custom');
  for (const cb of await options.$$('#classes-global .cls input')) {
    await cb.setChecked(await cb.getAttribute('data-id') === 'email');
  }
  await options.click('#saveDetection');
  await options.waitForFunction(() =>
    document.getElementById('detectionStatus').textContent.includes('Saved'));
  const stored = await options.evaluate(() =>
    new Promise((resolve) => chrome.storage.local.get('detectionConfig', resolve)));
  assert.equal(stored.detectionConfig.regions.US, 'comprehensive');
  assert.deepEqual(stored.detectionConfig.custom.global, ['email']);
  await options.close();

  // The open chatgpt.com tab picks the change up live (no reload): an
  // Indian identifier and an American one are both counted, a class that
  // was not selected is not.
  await pasteText(page, 'PAN ABCDE1234F, SSN 123-45-6789, NIF PT123456789');
  const event = await flushAndAwait(stub, worker, (e) => e.type === 'paste');
  assert.equal(event.classes.pan, 1, 'the US selection does not disable the default Indian classes');
  assert.equal(event.classes.ssn, 1, 'US comprehensive reached the content script');
  assert.equal(event.classes.nif, undefined, 'EU stays off when only US was selected');
  assert.equal(event.classes.creditcard, undefined, 'global profile is custom: only email rides');
});

// An `input`-only site: the browser fires `input` before `change` for a
// file selection, so a page that reads files in an `input` handler must be
// governed by the same decision — under block it receives nothing, and the
// paired change carries the same fate.
test('an input-only file reader is governed like a change one', async (t) => {
  // The page records what its own handlers received — never the content
  // script's view — so the assertion is about what the SITE got.
  const INPUT_ONLY_PAGE = `<!doctype html><html><body>
    <input id="attachment" type="file">
    <pre id="received"></pre>
    <script>
      const log = (tag) => (e) => {
        const n = (e.target.files || []).length;
        document.getElementById('received').textContent += tag + ':' + n + ' ';
      };
      document.getElementById('attachment').addEventListener('input', log('input'));
      document.getElementById('attachment').addEventListener('change', log('change'));
    </script></body></html>`;
  const { worker, page, context } = await start(t, { uploadAction: 'block' });
  await page.route('https://chatgpt.com/**', (route) =>
    route.fulfill({ contentType: 'text/html', body: INPUT_ONLY_PAGE }));
  await page.goto('https://chatgpt.com/', { waitUntil: 'load' });
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  await setInputFilesTrusted(page, '#attachment', { name: 'shot.png', mimeType: 'image/png', buffer: png });
  const seen = await page.evaluate(() => document.getElementById('received').textContent);
  assert.ok(!/:\d*[1-9]/.test(seen), `the site never received a file (handler log: "${seen.trim()}")`);
  assert.equal(await page.inputValue('#attachment'), '', 'the selection was cleared');
  void context;
  void worker;
});

// A per-identifier block on an upload the site already received is
// best-effort: the record and the toast say warned, never blocked.
test('a per-class upload block the site already received is recorded as warned', async (t) => {
  const { stub, worker, page } = await start(t, { uploadAction: 'warn', perClass: { pan: 'block' } });
  const csv = 'name,id\nPriya,ABCDE1234F\n';
  await setInputFilesTrusted(page, '#attachment', {
    name: 'clients.csv', mimeType: 'text/csv', buffer: Buffer.from(csv),
  });
  await new Promise((r) => setTimeout(r, 300));
  await flush(worker);
  const event = await pollFor(() => allEvents(stub).find((e) => e.type === 'upload'));
  assert.ok(event, 'the upload was reported');
  assert.equal(event.action, 'warned', 'the submission was not stopped: warned, not blocked');
  assert.deepEqual({ ...event.classes }, { pan: 1 });
  // The block was still enforced where it can be: the input was cleared.
  assert.equal(await page.inputValue('#attachment'), '', 'the selection was cleared best-effort');
});

// Editors embedded in `about:blank`/`srcdoc` iframes: the manifest's
// origin fallback injects the content script there, and the host is
// attributed to the creator origin — the editor is monitored like any
// other frame on the registered site.
test('an editor embedded in an about:srcdoc iframe is monitored', async (t) => {
  // Registered AI sites commonly embed their editors in origin-less frames
  // (srcdoc/about:blank). The manifest's match_origin_as_fallback injects
  // the content script there — the frame has no origin of its own, so
  // content.js attributes it through the creator origin.
  const FRAME_HOST_PAGE = `<!doctype html><html><body>
    <iframe id="editor" style="width:640px;height:220px;border:0"
      srcdoc='<input id="composer" placeholder="say something"></input>'></iframe>
  </body></html>`;
  const { stub, worker, page } = await start(t, {});
  await page.route('https://chatgpt.com/**', (route) =>
    route.fulfill({ contentType: 'text/html', body: FRAME_HOST_PAGE }));
  await page.goto('https://chatgpt.com/', { waitUntil: 'load' });
  const frame = await pollFor(() =>
    page.frames().find((f) => f !== page.mainFrame() && f.url().startsWith('about:')));
  assert.ok(frame, 'the srcdoc editor frame exists');
  await frame.waitForSelector('#composer', { timeout: 5000 });
  // A real clipboard paste inside the embedded editor: the frame's
  // document must be focused before the clipboard write.
  await frame.click('#composer');
  await frame.evaluate(() => navigator.clipboard.writeText('PAN ABCDE1234F'));
  await page.keyboard.press('Control+V');
  // The toast (and its closed shadow root) lives in the frame's document.
  await frame.waitForSelector('#sam-toast', { state: 'attached', timeout: 5000 });
  const event = await flushAndAwait(stub, worker, (e) => e.type === 'paste');
  assert.equal(event.site, 'chatgpt.com', 'attributed to the creator origin, not the blank frame');
  assert.equal(event.classes.pan, 1);
});

// The onboarding screen opens exactly once, on install — and the fresh
// install really starts on the scope that screen promises: India + Global
// Recommended, enforced by the scanner, displayed by the settings page.
test('a fresh install opens the plain-language onboarding and starts on the promised scope', async (t) => {
  const { stub, worker, page, context } = await start(t, {});
  const onboard = await pollFor(() =>
    context.pages().find((p) => p.url().endsWith('src/onboarding.html')));
  assert.ok(onboard, 'the install hook opened the onboarding tab');
  const text = await onboard.textContent('body');
  for (const phrase of ['paste', 'on your device only', 'India + Global (Recommended)']) {
    assert.ok(text.includes(phrase), `onboarding mentions "${phrase}"`);
  }
  await onboard.close();

  // The install wrote the promised configuration (a missing one only —
  // nothing else may write it), and the settings page displays it.
  const stored = await worker.evaluate(() =>
    new Promise((resolve) => chrome.storage.local.get('detectionConfig', resolve)));
  assert.equal(stored.detectionConfig.regions.IN, 'recommended');
  assert.equal(stored.detectionConfig.global, 'recommended');
  const options = await context.newPage();
  await options.goto(worker.url().replace(/src\/background\.js$/, '') + 'src/options.html');
  assert.equal(await options.isChecked('#region-IN'), true, 'India shown as selected');
  assert.equal(await options.inputValue('#profile-IN'), 'recommended', 'India shown as Recommended');
  await options.close();

  // And the scanner enforces it, not the legacy full scope: an IEC code is
  // off the Recommended list, so the shape falls through to the (weak)
  // bank class instead of being counted as IEC.
  await pasteText(page, 'IEC 0505001234');
  const event = await flushAndAwait(stub, worker, (e) => e.type === 'paste');
  assert.equal(event.classes.iec, undefined, 'IEC is not in the Recommended profile');
  assert.equal(event.classes.bank, 1, 'the 10-digit shape is still weakly bank-shaped, as ever');
  assert.ok(!('cin' in event.classes), 'other comprehensive-only classes stay off too');
});

// Configuration propagation without a restart: a change saved in the
// settings page governs a submission whose text only exists after OCR —
// the extraction pipeline must classify with the live scope, not one
// baked in at inject time.
test('a detection-config change governs OCR-extracted text without a restart', {
  skip: ocrPackaged ? false : 'vendored OCR engine not packaged',
}, async (t) => {
  const { stub, worker, page, context } = await start(t, {});
  // The drawing: canvas-rendered text, the cleanest raster the engine gets.
  const dataUrl = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 520;
    canvas.height = 200;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, 520, 200);
    ctx.fillStyle = '#000000';
    ctx.font = 'bold 36px sans-serif';
    ctx.fillText('PAN ABCDE1234F', 30, 90);
    return canvas.toDataURL('image/png');
  });
  const image = {
    name: 'screenshot.png',
    mimeType: 'image/png',
    buffer: Buffer.from(String(dataUrl).split(',')[1], 'base64'),
  };

  // Turn everything off through the real settings UI, while the page (and
  // its content script) stays open.
  const options = await context.newPage();
  await options.goto(worker.url().replace(/src\/background\.js$/, '') + 'src/options.html');
  await options.evaluate(() => {
    // Uncheck every scope: nothing at all is detected.
    for (const cb of document.querySelectorAll('#regions input[type=checkbox]')) {
      if (cb.checked) cb.click();
    }
  });
  await options.click('#saveDetection');
  await options.waitForFunction(() =>
    document.getElementById('detectionStatus').textContent.includes('Saved'));
  await options.close();

  await setInputFilesTrusted(page, '#attachment', image);
  await new Promise((r) => setTimeout(r, 250));
  await flush(worker);
  const event = await pollFor(
    () => allEvents(stub).find((e) => e.type === 'upload' && e.classes),
    { tries: 300, ms: 100 }
  );
  assert.ok(event, 'the image was still OCR-read and reported');
  assert.deepEqual(event.classes, {}, 'with an empty scope, the OCR text counts nothing');
  assert.equal(event.totalIdentifiers, 0);
});

// The release artifact itself: `npm run package` output, extracted to a
// clean directory and loaded as an unpacked extension — the exact steps a
// non-developer follows. It must install, start, and detect locally with
// nothing configured and nothing running beyond the browser.
test('the packaged zip installs and detects as an unpacked extension', async (t) => {  const pkg = spawnSync('node', ['scripts/package.mjs'], { cwd: EXT_ROOT, encoding: 'utf8' });
  assert.equal(pkg.status, 0, `packaging must succeed: ${pkg.stderr}`);
  const version = JSON.parse(fs.readFileSync(path.join(EXT_ROOT, 'manifest.json'), 'utf8')).version;
  const zipPath = path.join(EXT_ROOT, 'dist', `shadow-ai-monitor-${version}.zip`);
  const dir = tmpdir('sam-e2e-zip-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  unzipTo(zipPath, dir);

  const { context, worker } = await launchWithExtension({ chromium, profileDir: tmpdir('sam-e2e-zip-profile-'), extensionDir: dir });
  t.after(async () => { await context.close(); });
  assert.ok(worker, 'the packaged extension started its service worker');
  // Warm the worker the way the other tests do: a paste racing the worker's
  // first policy load is stopped with a retry notice (that cold-start race
  // has its own tests); this test verifies the artifact's steady state.
  await worker.evaluate(() => ready().then(() => (typeof rebuildBase === 'function' ? rebuildBase() : undefined)));

  // Local-only mode: no governance endpoint, no stub — and a paste on a
  // registered AI site is still inspected and warned about.
  const page = await context.newPage();
  await page.route('https://chatgpt.com/**', (route) =>
    route.fulfill({ contentType: 'text/html', body: MOCK_PAGE }));
  await page.goto('https://chatgpt.com/', { waitUntil: 'load' });
  await pasteTrusted(page, '#composer', 'PAN ABCDE1234F');
  await page.waitForSelector('#sam-toast', { state: 'attached', timeout: 5000 });
  await new Promise((r) => setTimeout(r, 150)); // the native paste settles
  // The default action is warn: the submission goes through.
  const value = await page.evaluate(() => document.getElementById('composer').value);
  assert.match(value, /ABCDE1234F/, 'warn policy lets the submission through');
});
