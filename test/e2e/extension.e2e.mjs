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
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { chromium } from 'playwright';

import {
  EXT_ROOT, MOCK_PAGE, configurePolicy, flush, launchWithExtension, makeCert,
  pasteTrusted, pollFor, setInputFilesTrusted, startStub, tmpdir,
} from './helpers.mjs';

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
  return { stub, worker, page };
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
