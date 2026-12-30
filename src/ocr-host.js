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

  // Scanned (image-only) PDFs are read here, where the renderer lives.
  // Pages are judged by identifier counts — the same recognizer the
  // content script uses, loaded with pii-recognizers.js + detection.js
  // into this document — under the stopping rule (2026-12-22): pages are read in order and the
  // job stops at the first two consecutive pages that hold no
  // identifiers — a clean cover page never ends the scan — and never past
  // five pages of one document, whatever those pages hold. A one-page
  // scanned ID — the common case — is always read whole.
  const PDF_MAX_PAGES = 5;   // hard ceiling: pages one job may read
  const PDF_CLEAN_STOP = 2;  // stop after this many consecutive identifier-free pages
  // Rendered pages carry the same pixel guard images get in the content
  // script (SR.OCR_MAX_PIXELS there; the offscreen document has its own
  // copy, since ocr.js is a content script): the render scale never
  // produces more pixels than this, so a poster-sized page cannot
  // materialize a bitmap the engine would choke on.
  const PDF_PAGE_MAX_PIXELS = 16 * 1024 * 1024;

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
        // Marked so a PDF job can tell the engine's protection apart from
        // the renderer's own failures: the deadline tears the engine down,
        // a page that will not parse or render does not.
        () => reject(Object.assign(new Error('ocr: engine deadline exceeded'), { deadline: true })),
        jobDeadlineMs()
      );
    });
    deadline.catch(() => {});
    let enginePromise = null;
    try {
      enginePromise = engine(); // this job's engine, captured before any await
      if (msg.type === 'sam:ocr-pdf') return await runPdfJob(msg, deadline, enginePromise);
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

  // The message pipe serializes to JSON, so the PDF crosses as base64 —
  // the same encoding the image path uses for bitmaps (dataURLs).
  function base64ToBytes(b64) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }

  // Pages stream to the client as they are read: each page's text is
  // counted by the content script the moment it arrives, so a job that
  // dies mid-document — the client's liveness timeout, the engine
  // deadline — keeps the identifiers of every page actually read instead
  // of losing them with the reply. Best effort: a missing relay must
  // never fail a job (the final reply still carries the coverage counts).
  function emitPage(msg, page, totalPages, text, typed) {
    try {
      chrome.runtime.sendMessage({
        type: 'sam:ocr-pdf-page',
        job: msg && msg.job,
        page,
        totalPages,
        text,
        // A mixed page that was OCRd carries the typed text its render
        // includes; the client already counted it from extraction and
        // subtracts it here (null when the page had no text layer).
        typed: typeof typed === 'string' && typed ? typed : null,
      });
    } catch (e) { /* no relay path: page text stays with the host */ }
  }

  // One pdf.js step. A failure of the RENDERER — a corrupt file, an
  // encrypted one, a page that will not draw — is the file's failure, not
  // the engine's: it is marked and answered as a failed job while the
  // engine stays up for the next one. The deadline is the engine's
  // protection and keeps the job-killing semantics (marked `deadline` by
  // runJob, rethrown here untouched).
  async function pdfStep(promise, deadline, what) {
    try {
      return await Promise.race([promise, deadline]);
    } catch (e) {
      if (e && e.deadline) throw e;
      const err = new Error('pdf: ' + what + ': ' + String((e && e.message) || e));
      err.pdfFailure = true;
      throw err;
    }
  }

  async function runPdfJob(msg, deadline, enginePromise) {
    const started = Date.now();
    // The host document has no chrome.storage (offscreen documents expose
    // only chrome.runtime), so its detection adapter cannot read the user's
    // configuration: it would fall back to the upgrade default and judge
    // pages with the wrong scope. The worker hands this job the effective
    // scope with the message; without one (an old worker, or the test
    // harness applying a configuration directly) whatever the adapter
    // holds stands.
    if (Array.isArray(msg.classes)) {
      try { SR.applyDetectionClasses(msg.classes, 'host-message'); } catch (e) { /* keep the current scope */ }
    }
    // Init failure or a deadline during init ends this job the same way an
    // image job's would (runJob's catch disposes the instance).
    const worker = await Promise.race([enginePromise, deadline]);
    try {
      const pdfjs = globalThis.pdfjsLib;
      if (!pdfjs || typeof pdfjs.getDocument !== 'function') {
        const err = new Error('pdf: renderer unavailable');
        err.pdfFailure = true;
        throw err;
      }
      let bytes;
      try {
        bytes = base64ToBytes(msg.pdf);
      } catch (e) {
        const err = new Error('pdf: undecodable payload');
        err.pdfFailure = true;
        throw err;
      }
      const doc = await pdfStep(
        pdfjs.getDocument({
          data: bytes,
          isEvalSupported: false,
          disableFontFace: true,
          // The wasm image decoders — CCITT fax, JBIG2 and JPEG-2000, the
          // codecs office scanners actually emit — are fetched from the
          // package (see vendor/ocr/VENDOR.md); without this URL those
          // pages render blank and a scanned ID would be reported as fully
          // scanned and clean. pdf.js requires the trailing slash, and
          // chrome.runtime.getURL gives the offscreen document an absolute
          // extension URL it can fetch itself.
          wasmUrl: chrome.runtime.getURL('vendor/ocr/pdf/wasm/'),
        }).promise,
        deadline,
        'open'
      );
      try {
        const total = doc.numPages | 0;
        if (total <= 0) {
          const err = new Error('pdf: no pages');
          err.pdfFailure = true;
          throw err;
        }
        const renderPage = async (page, n) => {
          const base = page.getViewport({ scale: 1 });
          const area = Math.max(1, base.width) * Math.max(1, base.height);
          const scale = Math.min(2, Math.sqrt(PDF_PAGE_MAX_PIXELS / area));
          const viewport = page.getViewport({ scale });
          const canvas = document.createElement('canvas');
          canvas.width = Math.max(1, Math.floor(viewport.width));
          canvas.height = Math.max(1, Math.floor(viewport.height));
          let ctx;
          try {
            ctx = canvas.getContext('2d');
          } catch (e) {
            throw new Error('2d context unavailable');
          }
          // intent 'print' is not about paper: display-intent rendering is
          // scheduled through window.requestAnimationFrame, and an offscreen
          // document never produces frames, so a display-intent render would
          // hang forever here (the render loop's first tick never runs).
          // Print intent drives the same rasterization from microtasks
          // instead — identical pixels for the image-only pages this job
          // reads — and keeps the render bounded without a compositor.
          await pdfStep(page.render({ canvasContext: ctx, viewport, intent: 'print' }).promise, deadline, 'render ' + n);
          return canvas.toDataURL('image/png');
        };
        // A typed page in a mixed PDF can still carry raster content — a
        // scanned ID under a page stamp is the classic case — so a text
        // layer alone must not let a page pass as read. But most raster on
        // typed pages is decoration: a letterhead logo, a signature image.
        // The operator list tells the two apart by drawn size: pdf.js
        // paints every image into the unit square under the current
        // transform, so an op's drawn area is the transform's determinant
        // in user-space units — a fraction of the page for a logo, the
        // whole page for a scan. Only a large image sends the page through
        // OCR; a decorated page's text layer stands for it. When the
        // operator list cannot be read at all — an unexpected renderer, an
        // op-list failure, an image op without measurable arguments — the
        // page is treated as image-bearing: OCR costs a render, passing
        // unread costs the finding.
        const IMAGE_OP_NAMES = [
          'paintImageXObject', 'paintImageXObjectRepeat',
          'paintInlineImageXObject', 'paintInlineImageXObjectGroup',
          'paintImageMaskXObject', 'paintImageMaskXObjectGroup',
          'paintImageMaskXObjectRepeat', 'paintJpegXObject',
        ];
        const imageOpIds = () => {
          const OPS = globalThis.pdfjsLib && globalThis.pdfjsLib.OPS;
          if (!OPS) return null; // no name→id map: treat every page as image-bearing
          const ids = IMAGE_OP_NAMES.map((name) => OPS[name]).filter((id) => typeof id === 'number');
          return new Set(ids);
        };
        // A quarter of the page drawn as raster is scanned content — a
        // cover sheet, a photo, a pasted scan. Below that, decoration.
        const PDF_PAGE_IMAGE_AREA = 0.25;
        const mul2d = (m, t) => [
          m[0] * t[0] + m[1] * t[2], m[0] * t[1] + m[1] * t[3],
          m[2] * t[0] + m[3] * t[2], m[2] * t[1] + m[3] * t[3],
          m[4] * t[0] + m[5] * t[2] + t[4], m[4] * t[1] + m[5] * t[3] + t[5],
        ];
        // Fraction of the page covered by drawn raster, or null when the
        // page's raster cannot be measured (fail toward image-bearing).
        const pageImageArea = async (page, n) => {
          const OPS = globalThis.pdfjsLib && globalThis.pdfjsLib.OPS;
          const ids = imageOpIds();
          if (!ids || !OPS) return null;
          if (typeof page.getOperatorList !== 'function') return null;
          try {
            const ops = await pdfStep(page.getOperatorList(), deadline, 'ops ' + n);
            const fns = (ops && ops.fnArray) || [];
            const argsList = (ops && ops.argsArray) || [];
            let ctm = [1, 0, 0, 1, 0, 0];
            const stack = [];
            let drawn = 0;
            for (let i = 0; i < fns.length; i++) {
              const fn = fns[i];
              const a = argsList[i] || [];
              if (fn === OPS.save) stack.push(ctm);
              else if (fn === OPS.restore) ctm = stack.pop() || ctm;
              else if (fn === OPS.transform && a.length >= 6) ctm = mul2d(ctm, a);
              else if (ids.has(fn)) {
                // An image op with no arguments carries nothing measurable
                // — treat the page as image-bearing rather than guess.
                if (!a.length) return null;
                drawn += Math.abs(ctm[0] * ctm[3] - ctm[1] * ctm[2]);
              }
            }
            const view = Array.isArray(page.view) ? page.view : null;
            const pageArea = view ? Math.abs((view[2] - view[0]) * (view[3] - view[1])) : 0;
            if (!pageArea) return drawn > 0 ? null : 0;
            return drawn / pageArea;
          } catch (e) {
            if (e && e.deadline) throw e;
            return null; // unreadable op list: fail toward OCR
          }
        };
        // True when the page paints raster large enough to be its own
        // content — the thing a text layer cannot stand in for.
        const pageLargeImage = async (page, n) => {
          const fraction = await pageImageArea(page, n);
          return fraction == null || fraction >= PDF_PAGE_IMAGE_AREA;
        };
        // A mixed PDF already had its typed pages read by the content
        // script's stream extractor. Its pages that carry a real text
        // layer are therefore skipped here (an empty page marker still
        // streams so coverage advances), while image-only pages are
        // rendered and OCR'd — no typed-page identifier is counted twice.
        // A typed page that also paints a large image is OCRd too (see
        // above); the page marker then carries the typed text so the
        // client can subtract the part it already counted.
        const textLayer = async (page, n) => {
          if (typeof page.getTextContent !== 'function') return null;
          try {
            const tc = await pdfStep(page.getTextContent(), deadline, 'text ' + n);
            const text = ((tc && tc.items) || [])
              .map((item) => (item && typeof item.str === 'string' ? item.str : ''))
              .join(' ')
              .trim();
            return text || null;
          } catch (e) {
            if (e && e.deadline) throw e;
            return null; // no usable layer: render/OCR the page instead
          }
        };
        const ocrPage = async (page, n) => {
          // NOT pdfStep: a recognize failure or a deadline here is the
          // engine's failure and must reach runJob's teardown.
          const { data } = await Promise.race([worker.recognize(await renderPage(page, n)), deadline]);
          return typeof data.text === 'string' ? data.text : '';
        };
        const hits = (t) => {
          try {
            return !!(SR && typeof SR.scanPII === 'function' && SR.scanPII(t).total > 0);
          } catch (e) { return false; }
        };
        const mixed = Boolean(msg.mixed);
        // The stopping rule: read pages in order, stop at the first two
        // consecutive pages with no identifiers, never past PDF_MAX_PAGES.
        // Each page's text is streamed to the client the moment it is read
        // — the final reply carries only coverage counts, so a job cut
        // short by the deadline (or a client that gave up) leaves exactly
        // the pages it actually read in the client's hands: nothing read
        // is lost to a timeout.
        let pagesScanned = 0;
        let cleanRun = 0;
        const maxPages = Math.min(total, PDF_MAX_PAGES);
        for (let n = 1; n <= maxPages; n++) {
          const page = await pdfStep(doc.getPage(n), deadline, 'page ' + n);
          let pageContent = null;
          let fromTextLayer = false;
          let typedText = null;
          if (mixed) {
            pageContent = await textLayer(page, n);
            fromTextLayer = Boolean(pageContent);
            // A typed page that also paints a large image is OCRd: the
            // text layer covers the typing, but the raster under it is
            // the page's content. The typed text rides along in the
            // render, so the page marker carries it — the client already
            // counted it from extraction and subtracts it here, keeping
            // one page's identifier at one count.
            if (fromTextLayer && (await pageLargeImage(page, n))) {
              fromTextLayer = false;
              typedText = pageContent;
              pageContent = null;
            }
          }
          if (!pageContent) pageContent = await ocrPage(page, n);
          pagesScanned = n;
          // A text-layer page's text was already counted from the
          // extracted content; stream only an empty marker for coverage.
          emitPage(msg, n, total, fromTextLayer ? '' : pageContent, typedText);
          if (fromTextLayer) {
            // Typed pages cost no OCR: do not let them count toward the
            // clean-page stop and hide a scanned page later in the file.
            // An identifier in the typed layer still resets the OCR streak.
            if (hits(pageContent)) cleanRun = 0;
            continue;
          }
          cleanRun = hits(pageContent) ? 0 : cleanRun + 1;
          if (cleanRun >= PDF_CLEAN_STOP) break;
        }
        // Coverage honesty for mixed documents: the pages the stopping
        // rule never reached were still read by the content script's
        // extraction when they carry typed text and no large raster — a
        // six-page letter with a logo on every page must not read as
        // partly unread because OCR stopped at page two. Classify the
        // rest cheaply (operator lists only: no render, no OCR) and count
        // the decorated pages as read. The first page that truly holds a
        // large unread raster — or the first classifier failure, a
        // deadline among them — ends the walk: everything past it stays
        // uncounted, which can only over-report unread, never hide.
        if (mixed && pagesScanned < total) {
          for (let n = pagesScanned + 1; n <= total; n++) {
            let fraction = null;
            try {
              const page = await pdfStep(doc.getPage(n), deadline, 'page ' + n);
              fraction = await pageImageArea(page, n);
            } catch (e) {
              break;
            }
            if (fraction == null || fraction >= PDF_PAGE_IMAGE_AREA) break;
            pagesScanned = n;
          }
        }
        return { ok: true, pagesScanned, totalPages: total, ms: Date.now() - started };
      } finally {
        try { doc.destroy(); } catch (e) { /* already gone */ }
      }
    } catch (e) {
      if (e && e.pdfFailure) return { ok: false, error: String(e.message || e) };
      throw e; // engine failure or deadline: runJob's teardown handles it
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
    if (msg.type === 'sam:ocr-pdf' && typeof msg.pdf === 'string') {
      // The same shared queue: pages and images contend for one engine, so
      // a scanned PDF waits behind an image job (and vice versa) instead of
      // racing it.
      new Promise((resolve, reject) => {
        queue.push({ msg, resolve, reject });
        pump();
      }).then(respond, (e) => respond({ ok: false, error: String((e && e.message) || e) }));
      return true; // response arrives asynchronously
    }
    return false;
  });
})();
