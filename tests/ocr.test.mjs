// OCR client: the pixel-budget math and the transport to the offscreen
// host. The image-acquisition path (createImageBitmap/OffscreenCanvas) is
// browser-only and is covered by the e2e suite; everything decided in this
// module headlessly is decided here.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
require('../src/pii-classes.js');
require('../src/ocr.js');
const SR = globalThis.SR;

// ocr.js must load with no `chrome` and no DOM: guards live at call time,
// not load time (content scripts always have chrome, but the test harness
// and any future embedding may not).
test('the OCR client loads without chrome or DOM and exposes its seam', () => {
  assert.equal(typeof SR.ocrRecognizeImage, 'function');
  assert.equal(typeof SR.ocrRecognize, 'function');
  assert.equal(typeof SR.ocrPrepare, 'function');
  assert.equal(typeof SR.ocrPlanPixels, 'function');
  assert.equal(typeof SR.OCR_TIMEOUT_MS, 'number');
});

// ---- the pixel budget ----------------------------------------------------

test('large images are downscaled on the long side, aspect preserved', () => {
  assert.deepEqual(SR.ocrPlanPixels(4000, 3000), { width: 1600, height: 1200 });
  assert.deepEqual(SR.ocrPlanPixels(3000, 4000), { width: 1200, height: 1600 });
});

test('small images are never upscaled', () => {
  assert.deepEqual(SR.ocrPlanPixels(800, 600), { width: 800, height: 600 });
  assert.deepEqual(SR.ocrPlanPixels(1600, 100), { width: 1600, height: 100 });
});

test('images over the decode guard are refused, not downscaled', () => {
  // 8192 x 4096 = 33.5MP > 16MP: decoding it would spike ~134 MB of RGBA
  // in the page's renderer to produce a thumbnail. Refusal is reported as
  // an OCR failure by the caller, never silently shrunk.
  assert.equal(SR.ocrPlanPixels(8192, 4096), null);
  assert.equal(SR.ocrPlanPixels(SR.OCR_MAX_PIXELS + 1, 1), null);
  // Exactly at the guard is still allowed — the boundary is inclusive.
  assert.deepEqual(SR.ocrPlanPixels(4096, 4096), { width: 1600, height: 1600 });
});

test('degenerate dimensions have no plan', () => {
  assert.equal(SR.ocrPlanPixels(0, 100), null);
  assert.equal(SR.ocrPlanPixels(-3, 100), null);
  assert.equal(SR.ocrPlanPixels(NaN, 100), null);
  assert.equal(SR.ocrPlanPixels('wide', 100), null);
});

// ---- transport (chrome.runtime stubbed) ----------------------------------

function useChrome(sendMessage) {
  const saved = globalThis.chrome;
  globalThis.chrome = { runtime: { sendMessage } };
  return () => {
    if (saved === undefined) delete globalThis.chrome;
    else globalThis.chrome = saved;
  };
}

test('a successful host reply resolves with text and confidence', async () => {
  const restore = useChrome((msg, cb) => {
    assert.equal(msg.type, 'sam:ocr');
    setTimeout(() => cb({ ok: true, text: 'PAN ABCDE1234F', confidence: 91, ms: 5 }), 5);
  });
  try {
    const res = await SR.ocrRecognize({ dataUrl: 'data:image/jpeg;base64,AAAA' });
    assert.equal(res.text, 'PAN ABCDE1234F');
    assert.equal(res.confidence, 91);
  } finally {
    restore();
  }
});

test('a host error reply rejects — it must never read as an empty scan', async () => {
  const restore = useChrome((msg, cb) => {
    setTimeout(() => cb({ ok: false, error: 'engine unavailable' }), 5);
  });
  try {
    await assert.rejects(
      () => SR.ocrRecognize({ dataUrl: 'data:image/jpeg;base64,AAAA' }),
      /engine unavailable/
    );
  } finally {
    restore();
  }
});

test('a vanished host (lastError) rejects instead of resolving undefined', async () => {
  const restore = useChrome((msg, cb) => {
    globalThis.chrome.runtime.lastError = new Error('The message port closed');
    cb(undefined);
    delete globalThis.chrome.runtime.lastError;
  });
  try {
    await assert.rejects(
      () => SR.ocrRecognize({ dataUrl: 'data:image/jpeg;base64,AAAA' }),
      /message port closed/
    );
  } finally {
    restore();
  }
});

test('a hung host hits the client timeout', async () => {
  const restore = useChrome(() => { /* never answers */ });
  try {
    await assert.rejects(
      () => SR.ocrRecognize({ dataUrl: 'data:image/jpeg;base64,AAAA' }, { timeoutMs: 25 }),
      /timed out/
    );
  } finally {
    restore();
  }
});

test('jobs are serialized: the second image waits for the first', async () => {
  const events = [];
  const restore = useChrome((msg, cb) => {
    events.push(msg.dataUrl + ':start');
    setTimeout(() => {
      events.push(msg.dataUrl + ':end');
      cb({ ok: true, text: '', confidence: null, ms: 1 });
    }, 10);
  });
  try {
    // Both jobs submitted at once — as a paste racing a file-input change
    // would be. The engine worker is a singleton; overlap would only double
    // peak memory.
    const a = SR.ocrRecognize({ dataUrl: 'a' });
    const b = SR.ocrRecognize({ dataUrl: 'b' });
    await Promise.all([a, b]);
    assert.deepEqual(events, ['a:start', 'a:end', 'b:start', 'b:end']);
  } finally {
    restore();
  }
});

test('a failed job does not jam the queue behind it', async () => {
  const restore = useChrome((msg, cb) => {
    if (msg.dataUrl === 'bad') {
      setTimeout(() => cb({ ok: false, error: 'boom' }), 5);
      return;
    }
    setTimeout(() => cb({ ok: true, text: 'ok', confidence: null, ms: 1 }), 5);
  });
  try {
    await assert.rejects(() => SR.ocrRecognize({ dataUrl: 'bad' }), /boom/);
    const res = await SR.ocrRecognize({ dataUrl: 'good' });
    assert.equal(res.text, 'ok');
  } finally {
    restore();
  }
});
