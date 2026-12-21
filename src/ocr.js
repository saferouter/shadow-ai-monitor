/*
 * Shadow AI Monitor — OCR client (content-script side).
 *
 * Images submitted to a monitored AI service are OCR'd on-device and the
 * extracted text is classified by the same engine as pastes (SR.countMatches).
 * The engine itself never runs here: this side owns image acquisition
 * (decode, pixel budget, downscale, JPEG re-encode) and the transport to an
 * extension-owned offscreen document.
 *
 * Why the offscreen document, not a worker from this context: a worker
 * created from a content script is subject to the HOST PAGE's content
 * security policy, and on strict pages neither a blob: nor a
 * chrome-extension: worker URL survives it. The offscreen document
 * (chrome.offscreen, reason WORKERS) is an extension page — the engine's
 * WebAssembly compiles under the extension's own CSP, identically on every
 * site. This module is also the seam that keeps the engine interchangeable:
 * pii-classes, policy and the event envelope never learn which engine ran.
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
  // - OCR_MAX_PIXELS: a decode guard, not a quality choice. Decoding is
  //   all-or-nothing — the full bitmap exists before any downscale — and a
  //   50-megapixel camera photo would spike ~200 MB of RGBA in the page's
  //   renderer to produce a thumbnail. Past the guard the image is refused
  //   and reported as unscanned (skipped.ocrFailed) rather than decoded.
  SR.OCR_MAX_DIMENSION = 1600;
  SR.OCR_MAX_PIXELS = 16 * 1024 * 1024;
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

  // JPEG has no alpha channel: a screenshot with transparency would
  // otherwise encode its transparent areas as black. Fill white first —
  // a document on white is also the best background for recognition.
  function drawScaled(bitmap, plan) {
    const canvas = new OffscreenCanvas(plan.width, plan.height);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, plan.width, plan.height);
    ctx.drawImage(bitmap, 0, 0, plan.width, plan.height);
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

  // Image acquisition: decode, guard, downscale, encode, encode-for-transport.
  // The chrome.runtime message pipe is JSON-only (structured clone is not
  // offered across contexts), so bytes travel as a data URL — the ~33%
  // base64 overhead is bounded by the pixel budget above, not by the file's
  // original size.
  SR.ocrPrepare = async function (file) {
    if (typeof createImageBitmap !== 'function') throw new Error('ocr: no image decoder');
    const bitmap = await createImageBitmap(file); // rejects on HEIC/corrupt input
    try {
      const plan = SR.ocrPlanPixels(bitmap.width, bitmap.height);
      if (!plan) throw new Error('ocr: image over the pixel budget');
      const blob = await drawScaled(bitmap, plan).convertToBlob({ type: 'image/jpeg', quality: 0.9 });
      const bytes = new Uint8Array(await blob.arrayBuffer());
      return {
        dataUrl: 'data:image/jpeg;base64,' + bytesToBase64(bytes),
        width: plan.width,
        height: plan.height,
      };
    } finally {
      bitmap.close(); // release the full-size decode immediately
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
})();
