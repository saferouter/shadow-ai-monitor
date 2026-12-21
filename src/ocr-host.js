/*
 * Shadow AI Monitor — OCR host (offscreen document).
 *
 * This page exists to own the OCR engine. A worker created from a content
 * script inherits the host page's CSP and dies on strict sites; a worker
 * created from the MV3 service worker cannot exist at all. An extension
 * page (chrome.offscreen, reason WORKERS) is created on demand by the
 * service worker, loads the packaged engine from vendor/ocr, and answers
 * exactly two messages: sam:ocr-ping (readiness handshake) and sam:ocr-run
 * (one image in, recognized text out).
 *
 * The engine is Tesseract.js v7, pinned in vendor/ocr (see VENDOR.md):
 * every asset — main script, worker script, SIMD-LSTM WebAssembly core,
 * English traineddata — loads from the extension package. Running OCR is
 * not a network event, and no copy of the model data is cached anywhere:
 * cacheMethod 'none' keeps IndexedDB out of the picture because the files
 * are already on disk.
 *
 * Recognized text lives only for the round trip of one job. Nothing here
 * stores, logs or forwards image or text content — the response carries
 * text to the caller, and the caller counts classes and discards.
 */
(function () {
  'use strict';

  const VENDOR = 'vendor/ocr/';
  // A job past this deadline means the engine is wedged (the client has its
  // own shorter timeout and has already reported the image unscanned). The
  // deadline covers engine INIT as well as recognition: an engine that dies
  // during startup aborts silently (an Emscripten abort is not a rejected
  // promise), and without this bound every later job would queue behind a
  // createWorker() that never settles.
  const JOB_DEADLINE_MS = 30000;

  let workerPromise = null;

  function engine() {
    if (!workerPromise) {
      const base = chrome.runtime.getURL(VENDOR);
      workerPromise = Tesseract.createWorker('eng', 1, {
        workerPath: base + 'worker.min.js',
        corePath: base + 'tesseract-core-simd-lstm.wasm.js',
        langPath: base + 'lang/',
        // No blob URL: a blob worker cannot importScripts chrome-extension://
        // files, and the direct load is what the extension CSP allows.
        workerBlobURL: false,
        // The model data ships in the package — an IndexedDB copy would be
        // a second store of engine assets with nothing to show for it.
        cacheMethod: 'none',
        logger: () => {},
        errorHandler: () => {},
      });
    }
    return workerPromise;
  }

  // Tear the engine down — whether it is still initializing (terminate as
  // soon as the promise resolves) or already running. The next job rebuilds
  // it from scratch instead of queueing behind a dead worker.
  function disposeEngine() {
    const pending = workerPromise;
    workerPromise = null;
    if (pending) {
      pending.then(
        (w) => { try { w.terminate(); } catch (e) { /* already gone */ } },
        () => {}
      );
    }
  }

  async function runJob(msg) {
    const started = Date.now();
    const deadline = new Promise((_, reject) =>
      setTimeout(() => reject(new Error('ocr: engine deadline exceeded')), JOB_DEADLINE_MS));
    try {
      const worker = await Promise.race([engine(), deadline]);
      const { data } = await Promise.race([worker.recognize(msg.dataUrl), deadline]);
      return {
        ok: true,
        text: typeof data.text === 'string' ? data.text : '',
        confidence: typeof data.confidence === 'number' ? data.confidence : null,
        ms: Date.now() - started,
      };
    } catch (e) {
      // Any failure — init abort, recognize error, deadline — ends the
      // engine's life: recognize() on a wedged worker never settles, and
      // the singleton would otherwise queue every later job behind it.
      disposeEngine();
      throw e;
    }
  }

  chrome.runtime.onMessage.addListener((msg, sender, respond) => {
    // Only the extension itself talks to this page, and only about OCR.
    if (!msg || !sender || sender.id !== chrome.runtime.id) return false;
    if (msg.type === 'sam:ocr-ping') {
      respond({ ok: true });
      return; // answered synchronously
    }
    if (msg.type === 'sam:ocr-run' && typeof msg.dataUrl === 'string') {
      runJob(msg).then(respond, (e) => respond({ ok: false, error: String((e && e.message) || e) }));
      return true; // response arrives asynchronously
    }
    return false;
  });
})();
