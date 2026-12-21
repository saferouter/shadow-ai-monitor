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

  // Overridable so tests can exercise the deadline without waiting 30 s
  // (the same pattern as the upload budget in content.js). Absent in
  // production: the packaged default applies.
  function jobDeadlineMs() {
    return Math.max(1, Number(globalThis.SAM_OCR_JOB_DEADLINE_MS) || JOB_DEADLINE_MS);
  }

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

  // Tear down ONE engine — the instance this job used. The singleton may
  // have been rebuilt for a later job by the time the termination lands:
  // the singleton is nulled only while it still holds this instance, and
  // only this instance is terminated, so a wedged job cannot kill an
  // engine another job is already using or queued to use (2026-12-21
  // recheck, item 2).
  function disposeEngine(instance) {
    if (instance && workerPromise === instance) workerPromise = null;
    if (instance) {
      instance.then(
        (w) => { try { w.terminate(); } catch (e) { /* already gone */ } },
        () => {}
      );
    }
  }

  // One job at a time, in arrival order: all tabs share this one engine,
  // and parallel recognize() calls would only interleave on the same
  // worker. The queue lives HERE (2026-12-21 recheck, item 2) — the
  // content-script client's queue covers a single frame, so without a
  // host-side queue two tabs' jobs raced into the engine together, and a
  // job's wait behind another tab's job counted against its own time
  // limit. Here each job's deadline starts when the job starts.
  const queue = [];
  let draining = false;

  function pump() {
    if (draining) return;
    draining = true;
    const next = () => {
      const job = queue.shift();
      if (!job) { draining = false; return; }
      runJob(job.msg).then(job.resolve, job.reject).then(next, next);
    };
    next();
  }

  async function runJob(msg) {
    const started = Date.now();
    // The deadline is armed when the job starts, not when it was sent:
    // queued waiting is not the engine's fault and must not count against
    // this bound. The timer is cleared once the job settles so a finished
    // job leaves no stray timer behind, and the promise's rejection is
    // marked handled for the case where the job outlives it.
    let deadlineTimer = null;
    const deadline = new Promise((_, reject) => {
      deadlineTimer = setTimeout(
        () => reject(new Error('ocr: engine deadline exceeded')),
        jobDeadlineMs()
      );
    });
    deadline.catch(() => {});
    let enginePromise = null;
    try {
      enginePromise = engine(); // this job's engine, captured before any await
      const worker = await Promise.race([enginePromise, deadline]);
      const { data } = await Promise.race([worker.recognize(msg.dataUrl), deadline]);
      return {
        ok: true,
        text: typeof data.text === 'string' ? data.text : '',
        confidence: typeof data.confidence === 'number' ? data.confidence : null,
        ms: Date.now() - started,
      };
    } catch (e) {
      // Any failure — init abort, recognize error, deadline — ends THIS
      // job's engine: recognize() on a wedged worker never settles, and
      // reuse would queue every later job behind it. Only that instance
      // dies; the next job rebuilds or reuses whatever the singleton
      // holds then.
      disposeEngine(enginePromise);
      throw e;
    } finally {
      clearTimeout(deadlineTimer);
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
      new Promise((resolve, reject) => {
        queue.push({ msg, resolve, reject });
        pump();
      }).then(respond, (e) => respond({ ok: false, error: String((e && e.message) || e) }));
      return true; // response arrives asynchronously
    }
    return false;
  });
})();
