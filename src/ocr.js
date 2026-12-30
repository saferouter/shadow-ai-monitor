/*
 * Shadow AI Monitor — OCR client (content-script side).
 *
 * Images submitted to a monitored AI service are OCR'd on-device and the
 * extracted text is classified by the same engine as pastes (SR.scanPII).
 * The engine itself never runs here: this side owns image acquisition
 * (pixel budget from the image header, a decode bounded by it, JPEG
 * re-encode) and the transport to an extension-owned offscreen document.
 *
 * Why the offscreen document, not a worker from this context: a worker
 * created from a content script is subject to the HOST PAGE's content
 * security policy, and on strict pages neither a blob: nor a
 * chrome-extension: worker URL survives it. The offscreen document
 * (chrome.offscreen, reason WORKERS) is an extension page — the engine's
 * WebAssembly compiles under the extension's own CSP, identically on every
 * site. This module is also the seam that keeps the engine interchangeable:
 * pii-recognizers, policy and the event envelope never learn which engine ran.
 *
 * Privacy shape: the image is read only to produce text, the text only to
 * count identifier classes; neither is retained past the call, and nothing
 * but counts ever reaches the event stream. The engine's model data ships
 * in the package (vendor/ocr), so running OCR is not a network event.
 */
(function () {
  'use strict';
  const SR = (globalThis.SR = globalThis.SR || {});

  // Pixel budget — the OCR counterpart of SR.SCAN_LIMIT (bytes for text
  // formats; pixels for images; the two never eat each other's budget, so a
  // large screenshot in a submission cannot starve a CSV in the same drop).
  //
  // - OCR_MAX_DIMENSION: recognition quality on document screenshots is
  //   flat well below this on the long side, and transport (base64 over
  //   the message pipe) and engine time both scale with pixels. Never
  //   upscales: a small image is sent at its own size.
  // - OCR_MAX_PIXELS: a budget guard, not a quality choice — and it is
  //   enforced BEFORE decode, from the file's own header. Decoding is
  //   all-or-nothing, so checking the decoded bitmap's dimensions (the
  //   previous shape) was a post-decode guard: a 50-megapixel camera photo
  //   would spike ~200 MB of RGBA in the page's renderer just to be told
  //   "too big". The header states the size in the first bytes (see
  //   ocrSniffPixels), so the budget is decided from a bounded read, and
  //   within the budget the decode itself is handed the target size —
  //   createImageBitmap's resize options scale while decoding (natively,
  //   for JPEG), so the full-size bitmap never exists.
  SR.OCR_MAX_DIMENSION = 1600;
  SR.OCR_MAX_PIXELS = 16 * 1024 * 1024;
  // How much of the file is read to decide the budget: 1 MiB is far more
  // than any header layout below needs (JPEG markers are walked segment by
  // segment, and a pathological number of oversized APPn segments can push
  // the SOF deep), and unlike a decode the read never scales with pixels.
  SR.OCR_SNIFF_BYTES = 1 << 20;
  // One job at a time: the engine worker is a singleton, submissions arrive
  // as sequential scanFiles() awaits anyway, and a second concurrent job
  // would only double peak memory. OCR_TIMEOUT_MS bounds a hung job — the
  // offscreen host enforces its own deadline too, so the engine cannot stay
  // wedged after a client gives up.
  SR.OCR_TIMEOUT_MS = 20000;

  // Downscale plan: longest side to OCR_MAX_DIMENSION, aspect preserved,
  // never upscaled, integer dimensions (drawImage accepts fractional, but
  // the plan is asserted on in tests so keep it exact). null = over the
  // decode guard — refuse rather than decode.
  SR.ocrPlanPixels = function (width, height) {
    const w = Number(width);
    const h = Number(height);
    if (!Number.isFinite(w) || !Number.isFinite(h) || w < 1 || h < 1) return null;
    if (w * h > SR.OCR_MAX_PIXELS) return null;
    const longest = Math.max(w, h);
    if (longest <= SR.OCR_MAX_DIMENSION) return { width: w, height: h };
    const scale = SR.OCR_MAX_DIMENSION / longest;
    return { width: Math.max(1, Math.round(w * scale)), height: Math.max(1, Math.round(h * scale)) };
  };

  // --- image headers --------------------------------------------------------
  // Dimensions read from the file's own header, corrected to display axes
  // (EXIF rotation applied), or null when the header is not one this module
  // parses. This is what makes the pixel budget a PRE-decode decision: a
  // header read is bounded by OCR_SNIFF_BYTES no matter how many pixels
  // follow. The parsed set is what Chromium decodes and cameras produce:
  // JPEG (incl. EXIF), PNG, GIF, WebP, BMP, and AVIF's ISOBMFF box layout.
  // A format Chromium cannot decode (HEIC, say) may still parse here — the
  // decode, not the sniff, is the capability gate; the sniff only decides
  // the budget. A file whose header cannot be read is refused without any
  // decode attempt and reported unscanned — never decoded blind, which is
  // the unbounded spike this section exists to prevent.

  const u16le = (b, o) => b[o] | (b[o + 1] << 8);
  const u16be = (b, o) => (b[o] << 8) | b[o + 1];
  const u24le = (b, o) => b[o] | (b[o + 1] << 8) | (b[o + 2] << 16);
  const u32be = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
  const u32le = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
  const i32le = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) | 0;
  const ascii = (b, o, s) => {
    for (let i = 0; i < s.length; i++) if (b[o + i] !== s.charCodeAt(i)) return false;
    return true;
  };
  const dims = (w, h) => (Number.isInteger(w) && Number.isInteger(h) && w >= 1 && h >= 1 ? { width: w, height: h } : null);

  SR.ocrSniffPixels = function (head) {
    const b = head instanceof Uint8Array ? head : new Uint8Array(head);
    if (b.length < 8) return null; // enough to identify the format; each parser bounds its own layout
    if (b[0] === 0xff && b[1] === 0xd8) return jpegDims(b);
    if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return pngDims(b);
    if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return gifDims(b);
    if (b[0] === 0x42 && b[1] === 0x4d) return bmpDims(b);
    if (b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return webpDims(b);
    // ISOBMFF (AVIF): 'ftyp' is always the first box.
    if (ascii(b, 4, 'ftyp')) return isobmffDims(b);
    return null;
  };

  // PNG: signature, then the mandatory IHDR chunk — width/height big-endian
  // at fixed offsets.
  function pngDims(b) {
    if (b.length < 24 || !ascii(b, 12, 'IHDR')) return null;
    return dims(u32be(b, 16), u32be(b, 20));
  }

  // GIF: 6-byte signature, then the logical screen descriptor — width and
  // height as little-endian u16.
  function gifDims(b) {
    if (b.length < 10) return null;
    return dims(u16le(b, 6), u16le(b, 8));
  }

  // BMP: 'BM', then the DIB header size selects the layout — the 12-byte
  // BITMAPCOREHEADER carries 16-bit fields; every later header carries
  // 32-bit ones. A negative height is the common top-down row order; only
  // the magnitude matters to a budget.
  function bmpDims(b) {
    if (b.length < 26) return null;
    if (u32le(b, 14) === 12) return dims(u16le(b, 18), u16le(b, 20));
    return dims(i32le(b, 18), Math.abs(i32le(b, 22)));
  }

  // WebP: a RIFF file whose third fourcc selects the dimension layout —
  // extended ('VP8X', 24-bit canvas fields), lossy ('VP8 ', 14-bit fields
  // behind the sync code), or lossless ('VP8L', 14-bit fields packed
  // LSB-first behind a signature byte). All store size minus one.
  function webpDims(b) {
    const fourcc = String.fromCharCode(b[12], b[13], b[14], b[15]);
    if (fourcc === 'VP8X') {
      if (b.length < 30) return null;
      return dims(u24le(b, 24) + 1, u24le(b, 27) + 1);
    }
    if (fourcc === 'VP8 ') {
      if (b.length < 30) return null;
      if (b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) return null;
      return dims((u16le(b, 26) & 0x3fff) + 1, (u16le(b, 28) & 0x3fff) + 1);
    }
    if (fourcc === 'VP8L') {
      if (b.length < 25) return null;
      if (b[20] !== 0x2f) return null;
      const u32 = u32le(b, 21);
      return dims((u32 & 0x3fff) + 1, ((u32 >>> 14) & 0x3fff) + 1);
    }
    return null;
  }

  // JPEG: walk marker segments to a start-of-frame. EXIF orientation is
  // picked up on the way through the APP1 segment: orientations 5-8 store
  // the sensor's landscape frame and rotate on display, so the plan must
  // use the DISPLAY axes or the resize target would not match the bitmap
  // the decoder hands back.
  function jpegDims(b) {
    let o = 2;
    let orientation = 0;
    while (o < b.length && b[o] === 0xff) {
      while (o < b.length && b[o] === 0xff) o++; // fill bytes
      if (o >= b.length) return null;
      const marker = b[o++];
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue; // standalone
      if (marker === 0xda || marker === 0xd9) break; // scan data / end: no SOF came
      if (o + 2 > b.length) return null;
      const len = u16be(b, o); // length counts itself
      if (len < 2 || o + len > b.length) return null; // truncated
      const p = o + 2;
      if (marker === 0xe1 && ascii(b, p, 'Exif\0\0')) orientation = exifOrientation(b, p + 6);
      if (
        marker >= 0xc0 && marker <= 0xcf &&
        marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc // not a SOF
      ) {
        if (p + 5 > b.length) return null;
        // SOF payload: precision, then height, then width — height first.
        const h = u16be(b, p + 1);
        const w = u16be(b, p + 3);
        const out = dims(w, h);
        if (!out) return null;
        return orientation >= 5 && orientation <= 8 ? { width: out.height, height: out.width } : out;
      }
      o += len;
    }
    return null;
  }

  // TIFF header inside APP1: byte order, magic, offset to IFD0; entries
  // are 12 bytes and tag 0x0112 (orientation) carries one SHORT inline.
  // Anything that does not parse returns 0 — the caller then plans on the
  // stored axes, and the post-decode verification still bounds the result.
  function exifOrientation(b, t) {
    if (t + 8 > b.length) return 0;
    const le = b[t] === 0x49 && b[t + 1] === 0x49;
    const be = b[t] === 0x4d && b[t + 1] === 0x4d;
    if (!le && !be) return 0;
    const r16 = le ? u16le : u16be;
    const r32 = le ? u32le : u32be;
    if (r16(b, t + 2) !== 0x2a) return 0;
    let o = t + r32(b, t + 4);
    if (o + 2 > b.length) return 0;
    const n = r16(b, o); // IFD0 entry count — single digits in practice
    o += 2;
    if (n < 1 || n > 128) return 0;
    for (let i = 0; i < n; i++, o += 12) {
      if (o + 12 > b.length) return 0;
      if (r16(b, o) === 0x0112) {
        const v = r16(b, o + 8);
        return v >= 1 && v <= 8 ? v : 0;
      }
    }
    return 0;
  }

  // ISOBMFF (AVIF): walk boxes down meta > iprp > ipco to the first 'ispe'
  // (image spatial extents). meta is a full box (version/flags first);
  // iprp and ipco are plain containers. Depth- and length-bounded: a box
  // claiming more than the slice contains ends the walk.
  function isobmffDims(b) {
    const CHILD_OFFSET = { meta: 4, iprp: 0, ipco: 0 };
    function walk(o, end, depth) {
      if (depth <= 0) return null;
      while (o + 8 <= end) {
        const size = u32be(b, o); // 0 = to EOF, 1 = 64-bit: neither expected here
        if (size < 8 || o + size > end) return null;
        const type = String.fromCharCode(b[o + 4], b[o + 5], b[o + 6], b[o + 7]);
        const body = o + 8;
        if (type === 'ispe') {
          if (body + 12 > end) return null;
          return dims(u32be(b, body + 4), u32be(b, body + 8));
        }
        if (type in CHILD_OFFSET) {
          const found = walk(body + CHILD_OFFSET[type], o + size, depth - 1);
          if (found) return found;
        }
        o += size;
      }
      return null;
    }
    return walk(0, b.length, 4);
  }

  // The decode already happened at the planned size (or the file was
  // refused): this draw is 1:1, at the bitmap's own dimensions — which may
  // be the plan's axes transposed when an EXIF orientation the header walk
  // missed was applied by the decoder. Distortion is avoided by drawing
  // what was decoded, not what was planned; the budget was decided before
  // either existed.
  // JPEG has no alpha channel: a screenshot with transparency would
  // otherwise encode its transparent areas as black. Fill white first —
  // a document on white is also the best background for recognition.
  function drawAt(bitmap) {
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, bitmap.width, bitmap.height);
    ctx.drawImage(bitmap, 0, 0, bitmap.width, bitmap.height);
    return canvas;
  }

  function bytesToBase64(bytes) {
    let binary = '';
    const chunk = 0x8000; // stay under the String.fromCharCode.apply arg limit
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
  }

  // Image acquisition: bound the budget from the header, decode at the
  // planned size, verify, white-fill, encode for transport. The order is
  // the point: refusal for oversize happens before any decode, the decode
  // is told the target size (createImageBitmap's resize options — the
  // decoder scales as it decodes, so the full-size bitmap never exists
  // even for a 12-megapixel photo within budget), and the decoded result
  // is verified against the plan so a lying header cannot unbound the
  // pipeline. The chrome.runtime message pipe is JSON-only (structured
  // clone is not offered across contexts), so bytes travel as a data URL —
  // the ~33% base64 overhead is bounded by the pixel budget above, not by
  // the file's original size.
  SR.ocrPrepare = async function (file) {
    if (typeof createImageBitmap !== 'function') throw new Error('ocr: no image decoder');
    const head = new Uint8Array(await file.slice(0, SR.OCR_SNIFF_BYTES).arrayBuffer());
    const dims = SR.ocrSniffPixels(head);
    if (!dims) throw new Error('ocr: image header not recognized');
    const plan = SR.ocrPlanPixels(dims.width, dims.height);
    if (!plan) throw new Error('ocr: image over the pixel budget');
    let bitmap;
    try {
      bitmap = await createImageBitmap(file, {
        resizeWidth: plan.width,
        resizeHeight: plan.height,
        resizeQuality: 'high', // legibility of downscaled text over CPU cost
        imageOrientation: 'from-image', // EXIF-rotated photos OCR as displayed
      });
    } catch (e) {
      throw new Error('ocr: image decode failed');
    }
    try {
      // The decoder must have honored the plan. Lenient on axes (a missed
      // EXIF orientation transposes them at equal pixel count) but strict
      // on magnitude — this backstop is what keeps the guarantee if a
      // header lies or a future decoder ignores the options.
      if (
        bitmap.width * bitmap.height > plan.width * plan.height ||
        Math.max(bitmap.width, bitmap.height) > SR.OCR_MAX_DIMENSION
      ) {
        throw new Error('ocr: decoded image over the plan');
      }
      const blob = await drawAt(bitmap).convertToBlob({ type: 'image/jpeg', quality: 0.9 });
      const bytes = new Uint8Array(await blob.arrayBuffer());
      return {
        dataUrl: 'data:image/jpeg;base64,' + bytesToBase64(bytes),
        width: bitmap.width,
        height: bitmap.height,
      };
    } finally {
      bitmap.close(); // release the decode immediately
    }
  };

  // --- transport -----------------------------------------------------------

  // Single-flight queue at the TRANSPORT layer, because the shared resource
  // is the engine worker, not the file: every caller of the message pipe —
  // including a direct SR.ocrRecognize — queues behind the previous job
  // instead of racing it. A job past a failed predecessor still runs.
  let tail = Promise.resolve();
  function enqueue(fn) {
    const job = tail.then(fn, fn); // the previous job's outcome is not this one's input
    tail = job.then(() => {}, () => {});
    return job;
  }

  function sendMessage(payload, timeoutMs) {
    return new Promise((resolve, reject) => {
      let timer = null;
      const settle = (fn, value) => {
        if (timer) clearTimeout(timer);
        timer = null;
        fn(value);
      };
      try {
        chrome.runtime.sendMessage(payload, (res) => {
          if (chrome.runtime.lastError) {
            settle(reject, new Error('ocr: ' + chrome.runtime.lastError.message));
            return;
          }
          settle(resolve, res);
        });
        timer = setTimeout(() => settle(reject, new Error('ocr: timed out')), timeoutMs);
      } catch (e) {
        settle(reject, new Error('ocr: ' + ((e && e.message) || e)));
      }
    });
  }

  // A host reply that is not ok:true is a FAILED OCR, not an empty one —
  // reject, so the caller reports the image unscanned instead of clean.
  function checkReply(res) {
    if (!res || res.ok !== true) {
      throw new Error('ocr: ' + ((res && res.error) || 'engine unavailable'));
    }
    return res;
  }

  // One prepared image through the service worker to the offscreen host.
  // Resolves { text, confidence, ms }; rejects on any failure — the caller
  // (files.js) turns a rejection into a counted, visible unscanned image,
  // never into a silent "clean" verdict.
  SR.ocrRecognize = function (prepared, opts) {
    const timeoutMs = Math.max(1, Number(opts && opts.timeoutMs) || SR.OCR_TIMEOUT_MS);
    return enqueue(() =>
      sendMessage(
        { type: 'sam:ocr', dataUrl: prepared.dataUrl, width: prepared.width, height: prepared.height },
        timeoutMs
      ).then(checkReply)
    );
  };

  // The entry files.js calls: acquire (decode, budget, downscale, encode)
  // and transport, as one queued job.
  SR.ocrRecognizeImage = function (file) {
    return enqueue(async () => {
      const prepared = await SR.ocrPrepare(file);
      return checkReply(await sendMessage(
        { type: 'sam:ocr', dataUrl: prepared.dataUrl, width: prepared.width, height: prepared.height },
        SR.OCR_TIMEOUT_MS
      ));
    });
  };

  // The message pipe serializes to JSON, so file bytes travel as base64 —
  // the same encoding the image path already uses for bitmaps (dataURLs).
  // String.fromCharCode across megabytes would blow the argument limit,
  // so the buffer is sliced.
  function bytesToBase64(bytes) {
    let bin = '';
    const CHUNK = 0x8000;
    for (let i = 0; i < bytes.length; i += CHUNK) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(bytes.length, i + CHUNK)));
    }
    return btoa(bin);
  }

  // Streamed PDF pages: the offscreen host sends one message per finished
  // page (type sam:ocr-pdf-page, carrying the job id) through the service
  // worker, and the consumer registered here counts it. The listener is
  // module-level and dispatches by job id — other frames (all_frames runs
  // this script everywhere) have no consumer for the job and ignore it.
  let pdfJobSeq = 0;
  const pdfPageConsumers = new Map();
  try {
    chrome.runtime.onMessage.addListener((msg) => {
      if (!msg || msg.type !== 'sam:ocr-pdf-page') return false;
      const consumer = pdfPageConsumers.get(msg.job);
      if (consumer) {
        try { consumer(msg); } catch (e) { /* one consumer's error never breaks the rest */ }
      }
      return false;
    });
  } catch (e) { /* no messaging here: pages stay with the host, the reply still settles */ }

  // A scanned (image-only) PDF crosses to the offscreen host ONCE and is
  // read there page by page under the host's stopping rule
  // (src/ocr-host.js): the content script has neither the renderer nor
  // the engine. Pages stream to opts.onPage(text, page, totalPages) as
  // they are read, so the caller counts what exists even if the job never
  // finishes — the reply, { ok, pagesScanned, totalPages }, only settles
  // coverage bookkeeping. The timeout is a LIVENESS bound, reset by every
  // page that arrives: a job still producing pages keeps running past it,
  // and a rejection carries .pagesRead/.totalPages for whatever streamed
  // in before the failure. A rejection — or a failed reply — is a counted,
  // visible unscanned file, never a silent "clean" verdict.
  SR.ocrRecognizeScannedPdf = function (file, opts) {
    const onPage = opts && typeof opts.onPage === 'function' ? opts.onPage : null;
    const mixed = Boolean(opts && opts.mixed);
    return enqueue(async () => {
      const buf = await file.arrayBuffer();
      const pdf = bytesToBase64(new Uint8Array(buf));
      const job = 'pdf' + (++pdfJobSeq) + '-' + Date.now().toString(36);
      const state = { done: false, timer: null, pagesRead: 0, totalPages: null, resolve: null, reject: null };
      const timeoutErr = () => {
        const err = new Error('ocr: timed out');
        err.pagesRead = state.pagesRead;
        err.totalPages = state.totalPages;
        return err;
      };
      const arm = () => {
        if (state.timer) clearTimeout(state.timer);
        state.timer = setTimeout(() => {
          state.timer = null;
          finish(state.reject, timeoutErr());
        }, SR.OCR_TIMEOUT_MS);
      };
      const finish = (fn, value) => {
        if (state.done) return;
        state.done = true;
        if (state.timer) { clearTimeout(state.timer); state.timer = null; }
        pdfPageConsumers.delete(job);
        if (fn) fn(value);
      };
      if (onPage) {
        pdfPageConsumers.set(job, (m) => {
          const page = Number(m && m.page) || 0;
          if (page > state.pagesRead) state.pagesRead = page;
          const total = Number(m && m.totalPages) || 0;
          if (total > 0) state.totalPages = total;
          arm(); // a page that arrived is proof of life
          try { onPage(typeof m.text === 'string' ? m.text : '', page, total, m.typed ? { typedText: m.typed } : undefined); } catch (e) { /* the caller's own bookkeeping */ }
        });
      }
      arm();
      await new Promise((resolve, reject) => {
        state.resolve = resolve;
        state.reject = reject;
        try {
          chrome.runtime.sendMessage({ type: 'sam:ocr-pdf', pdf, job, mixed }, (res) => {
            if (chrome.runtime.lastError) {
              finish(state.reject, new Error('ocr: ' + chrome.runtime.lastError.message));
              return;
            }
            try {
              finish(state.resolve, checkReply(res));
            } catch (e) {
              finish(state.reject, e);
            }
          });
        } catch (e) {
          finish(state.reject, new Error('ocr: ' + ((e && e.message) || e)));
        }
      });
    });
  };
})();
