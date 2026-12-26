// OCR client: the pixel-budget math and the transport to the offscreen
// host. The image-acquisition path (createImageBitmap/OffscreenCanvas) is
// browser-only and is covered by the e2e suite; everything decided in this
// module headlessly is decided here.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
require('../src/pii-recognizers.js');
require('../src/detection.js');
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

// ---- image headers: the pre-decode budget ---------------------------------
//
// The pixel budget must be decided BEFORE any decode (a decoded 50MP
// camera photo is ~200 MB of RGBA that already happened by the time a
// post-decode check rejects it). ocrSniffPixels reads dimensions from the
// file's own header — every format Chromium decodes states its size in the
// first bytes. Each parser below is exercised with hand-built headers:
// the bytes are the contract, not the codec.

const pngHeader = (w, h) => {
  const b = Buffer.alloc(24);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  b.writeUInt32BE(13, 8);
  b.write('IHDR', 12, 'ascii');
  b.writeUInt32BE(w, 16);
  b.writeUInt32BE(h, 20);
  return b;
};

const jpegHeader = (w, h, opts = {}) => {
  const parts = [Buffer.from([0xff, 0xd8])];
  if (opts.orientation) {
    // APP1 carrying a minimal Exif IFD0 with one entry: orientation.
    const tiff = Buffer.alloc(26);
    tiff.write('II', 0, 'ascii');
    tiff.writeUInt16LE(42, 2);
    tiff.writeUInt32LE(8, 4); // IFD0 offset
    tiff.writeUInt16LE(1, 8); // one entry
    tiff.writeUInt16LE(0x0112, 10);
    tiff.writeUInt16LE(3, 12); // type SHORT
    tiff.writeUInt32LE(1, 14);
    tiff.writeUInt16LE(opts.orientation, 18); // inline value
    const payload = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff]);
    const seg = Buffer.alloc(4);
    seg[0] = 0xff;
    seg[1] = 0xe1;
    seg.writeUInt16BE(payload.length + 2, 2);
    parts.push(seg, payload);
  }
  // SOF0: precision 8, height then width (big-endian), 3 components.
  parts.push(Buffer.from([0xff, 0xc0, 0x00, 0x0b, 0x08, (h >> 8) & 255, h & 255, (w >> 8) & 255, w & 255, 0x03, 0x01, 0x22, 0x00]));
  return Buffer.concat(parts);
};

const gifHeader = (w, h) => {
  const b = Buffer.alloc(10);
  b.write('GIF89a', 0, 'ascii');
  b.writeUInt16LE(w, 6);
  b.writeUInt16LE(h, 8);
  return b;
};

const bmpHeader = (w, h) => {
  const b = Buffer.alloc(26);
  b.write('BM', 0, 'ascii');
  b.writeUInt32LE(40, 14); // BITMAPINFOHEADER
  b.writeInt32LE(w, 18);
  b.writeInt32LE(h, 22);
  return b;
};

const webpVp8 = (w, h) => {
  const b = Buffer.alloc(30);
  b.write('RIFF', 0, 'ascii');
  b.write('WEBP', 8, 'ascii');
  b.write('VP8 ', 12, 'ascii');
  b.writeUInt32LE(10, 16);
  b.set([0x9d, 0x01, 0x2a], 23); // sync code
  b.writeUInt16LE((w - 1) & 0x3fff, 26);
  b.writeUInt16LE((h - 1) & 0x3fff, 28);
  return b;
};

const webpVp8l = (w, h) => {
  const b = Buffer.alloc(26);
  b.write('RIFF', 0, 'ascii');
  b.write('WEBP', 8, 'ascii');
  b.write('VP8L', 12, 'ascii');
  b.writeUInt32LE(5, 16);
  b[20] = 0x2f; // signature
  b.writeUInt32LE(((w - 1) & 0x3fff) | (((h - 1) & 0x3fff) << 14), 21);
  return b;
};

const webpVp8x = (w, h) => {
  const b = Buffer.alloc(30);
  b.write('RIFF', 0, 'ascii');
  b.write('WEBP', 8, 'ascii');
  b.write('VP8X', 12, 'ascii');
  b.writeUInt32LE(10, 16);
  for (let i = 0; i < 3; i++) {
    b[24 + i] = ((w - 1) >> (8 * i)) & 0xff; // 24-bit canvas size minus one
    b[27 + i] = ((h - 1) >> (8 * i)) & 0xff;
  }
  return b;
};

const avifHeader = (w, h) => {
  const box = (type, payload) => {
    const b = Buffer.alloc(8 + payload.length);
    b.writeUInt32BE(payload.length + 8, 0);
    b.write(type, 4, 'ascii');
    payload.copy(b, 8);
    return b;
  };
  const ispe = Buffer.alloc(12);
  ispe.writeUInt32BE(w, 4); // after 4 bytes of version/flags
  ispe.writeUInt32BE(h, 8);
  const ipco = box('ipco', box('ispe', ispe));
  const meta = Buffer.concat([Buffer.alloc(4), box('iprp', ipco)]); // full box: 4 bytes first
  const ftyp = box('ftyp', Buffer.concat([Buffer.from('avif', 'ascii'), Buffer.alloc(4)]));
  return Buffer.concat([ftyp, box('meta', meta)]);
};

const sniff = (buf) => SR.ocrSniffPixels(new Uint8Array(buf));

test('PNG, GIF and BMP headers yield their dimensions', () => {
  assert.deepEqual(sniff(pngHeader(4000, 3000)), { width: 4000, height: 3000 });
  assert.deepEqual(sniff(gifHeader(640, 480)), { width: 640, height: 480 });
  assert.deepEqual(sniff(bmpHeader(1920, 1080)), { width: 1920, height: 1080 });
  // Top-down BMP: negative height is a row order, not a negative size.
  assert.deepEqual(sniff(bmpHeader(100, -50)), { width: 100, height: 50 });
});

test('JPEG SOF variants yield their dimensions', () => {
  assert.deepEqual(sniff(jpegHeader(4000, 3000)), { width: 4000, height: 3000 });
  // Progressive (SOF2): same payload layout, different marker.
  const prog = sniff(Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    Buffer.from([0xff, 0xc2, 0x00, 0x0b, 0x08, 0x0e, 0x10, 0x28, 0x00, 0x03, 0x01, 0x22, 0x00]),
  ]));
  assert.deepEqual(prog, { width: 10240, height: 3600 });
});

test('a JPEG with EXIF rotation plans against the display axes', () => {
  // Orientations 5-8 rotate 90°: a landscape sensor frame displays as
  // portrait. Planning on the stored axes would hand the decoder a target
  // that does not match the oriented bitmap.
  assert.deepEqual(sniff(jpegHeader(4000, 3000, { orientation: 6 })), { width: 3000, height: 4000 });
  assert.deepEqual(sniff(jpegHeader(4000, 3000, { orientation: 1 })), { width: 4000, height: 3000 });
});

test('every WebP variant yields its dimensions', () => {
  assert.deepEqual(sniff(webpVp8(1280, 720)), { width: 1280, height: 720 });
  assert.deepEqual(sniff(webpVp8l(800, 600)), { width: 800, height: 600 });
  assert.deepEqual(sniff(webpVp8x(1920, 1080)), { width: 1920, height: 1080 });
});

test('an AVIF header yields the ispe dimensions', () => {
  assert.deepEqual(sniff(avifHeader(1920, 1080)), { width: 1920, height: 1080 });
});

test('garbage, truncation and zero sizes have no plan', () => {
  assert.equal(sniff(Buffer.from('not an image at all, just bytes')), null);
  assert.equal(sniff(pngHeader(4000, 3000).subarray(0, 10)), null, 'truncated PNG');
  assert.equal(sniff(Buffer.alloc(0)), null);
  assert.equal(sniff(pngHeader(0, 100)), null, 'zero width is not an image');
});

test('oversize and unrecognizable headers are refused WITHOUT decoding', async () => {
  const saved = globalThis.createImageBitmap;
  let decoded = 0;
  globalThis.createImageBitmap = async () => {
    decoded += 1;
    return { width: 1, height: 1, close() {} };
  };
  try {
    // 20000 x 20000 = 400 MP: the guard must fire on the header.
    await assert.rejects(
      () => SR.ocrPrepare(new Blob([pngHeader(20000, 20000)], { type: 'image/png' })),
      /pixel budget/
    );
    await assert.rejects(
      () => SR.ocrPrepare(new Blob([Buffer.from('garbage bytes, no known header')], { type: 'image/png' })),
      /header not recognized/
    );
    assert.equal(decoded, 0, 'nothing was decoded before refusal');
  } finally {
    if (saved === undefined) delete globalThis.createImageBitmap;
    else globalThis.createImageBitmap = saved;
  }
});

// A fake decoder + canvas lets ocrPrepare run end-to-end in Node, which
// pins the contract with the browser APIs: the decode is asked for the
// planned size (that is what bounds memory), and a decoder that ignored
// the plan is caught before the image moves on.

function useFakeDecoder(bitmapFactory) {
  const saved = {
    decode: globalThis.createImageBitmap,
    canvas: globalThis.OffscreenCanvas,
  };
  const calls = [];
  globalThis.createImageBitmap = async (blob, opts) => {
    calls.push(opts);
    return bitmapFactory(opts);
  };
  class FakeCanvas {
    constructor(w, h) {
      this.width = w;
      this.height = h;
    }
    getContext() {
      return { fillStyle: '', fillRect() {}, drawImage() {} };
    }
    async convertToBlob() {
      return new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])]);
    }
  }
  globalThis.OffscreenCanvas = FakeCanvas;
  return {
    calls,
    restore() {
      if (saved.decode === undefined) delete globalThis.createImageBitmap;
      else globalThis.createImageBitmap = saved.decode;
      if (saved.canvas === undefined) delete globalThis.OffscreenCanvas;
      else globalThis.OffscreenCanvas = saved.canvas;
    },
  };
}

test('the decode is asked for the planned size, not the raw file', async () => {
  const fake = useFakeDecoder((opts) => ({
    width: opts.resizeWidth,
    height: opts.resizeHeight,
    close() {},
  }));
  try {
    const prepared = await SR.ocrPrepare(new Blob([pngHeader(4000, 3000)], { type: 'image/png' }));
    assert.deepEqual(fake.calls, [{
      resizeWidth: 1600,
      resizeHeight: 1200,
      resizeQuality: 'high',
      imageOrientation: 'from-image',
    }]);
    assert.equal(prepared.width, 1600);
    assert.equal(prepared.height, 1200);
    assert.match(prepared.dataUrl, /^data:image\/jpeg;base64,/);
  } finally {
    fake.restore();
  }
});

test('a small image decodes at its own size', async () => {
  const fake = useFakeDecoder((opts) => ({
    width: opts.resizeWidth,
    height: opts.resizeHeight,
    close() {},
  }));
  try {
    const prepared = await SR.ocrPrepare(new Blob([pngHeader(520, 200)], { type: 'image/png' }));
    assert.deepEqual(fake.calls[0].resizeWidth, 520);
    assert.deepEqual(fake.calls[0].resizeHeight, 200);
    assert.equal(prepared.width, 520);
  } finally {
    fake.restore();
  }
});

test('a decoder that ignored the resize is caught, not transported', async () => {
  const fake = useFakeDecoder(() => {
    const bitmap = { width: 4000, height: 3000, closed: false, close() { this.closed = true; } };
    return bitmap;
  });
  try {
    await assert.rejects(
      () => SR.ocrPrepare(new Blob([pngHeader(4000, 3000)], { type: 'image/png' })),
      /over the plan/
    );
    assert.ok(fake.calls.length === 1, 'the decode was attempted once');
  } finally {
    fake.restore();
  }
});

test('in a non-browser embedding, prepare rejects at call time instead of crashing', async () => {
  // ocr.js guards at call time, not load time: Node has no createImageBitmap,
  // and the rejection (never a throw) is what the caller expects to turn
  // into a visible, counted unscanned image.
  await assert.rejects(
    () => SR.ocrPrepare(new Blob([pngHeader(520, 200)], { type: 'image/png' })),
    /no image decoder/
  );
});
