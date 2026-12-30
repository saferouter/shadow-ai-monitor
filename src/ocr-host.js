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
  const PDF_MAX_PAGES = 5;   // hard ceiling: pages one job may OCR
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
        // The operator list tells content from stationery on two axes,
        // because neither alone is safe: pdf.js paints every image into
        // the unit square under the current transform, so an op's drawn
        // area is the transform's determinant in user-space units (a
        // fraction of the page for a logo, the whole page for a scan), and
        // the op's arguments carry the bitmap's own pixel size — a cropped
        // ID or a pasted photo can be drawn small yet hold a real
        // document's worth of pixels. A draw is DECORATION only when it is
        // small on both axes; anything larger on either, or anything the
        // op list cannot measure, is content: the page goes through OCR.
        // When the operator list cannot be read at all — an unexpected
        // renderer, an op-list failure, an image op without measurable
        // arguments — the page is treated as image-bearing: OCR costs a
        // render, passing unread costs the finding.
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
        // Decoration floors. A draw under BOTH is stationery: less than a
        // hundredth of the page drawn AND a bitmap smaller than about
        // 181×181 pixels — an icon, a logo, a rule. A meaningful image
        // misses the floors in practice one way or the other: a pasted ID
        // photo is drawn small but carries hundreds of thousands of source
        // pixels; a blown-up banner is drawn large whatever its bitmap.
        const PDF_DECOR_MAX_AREA = 0.01;
        const PDF_DECOR_MAX_PIXELS = 32768;
        // The bitmap's own pixel count for one image op, or null when the
        // op's arguments do not name it (fail toward content). Shapes per
        // pdf.js's evaluator: image XObjects and their repeat/JPEG
        // variants carry [id, width, height]; inline images and image
        // masks carry the bitmap object — alone or, for the group
        // variants, as an array of them.
        const imageOpPixels = (a) => {
          if (a.length >= 3
            && Number.isFinite(a[1]) && a[1] >= 0
            && Number.isFinite(a[2]) && a[2] >= 0) {
            return a[1] * a[2];
          }
          const first = a[0];
          if (first && typeof first === 'object') {
            const members = Array.isArray(first) ? first : [first];
            let best = null;
            for (const m of members) {
              if (m && Number.isFinite(m.width) && m.width >= 0
                && Number.isFinite(m.height) && m.height >= 0) {
                const px = m.width * m.height;
                if (best == null || px > best) best = px;
              }
            }
            return best;
          }
          return null;
        };
        const mul2d = (m, t) => [
          m[0] * t[0] + m[1] * t[2], m[0] * t[1] + m[1] * t[3],
          m[2] * t[0] + m[3] * t[2], m[2] * t[1] + m[3] * t[3],
          m[4] * t[0] + m[5] * t[2] + t[4], m[4] * t[1] + m[5] * t[3] + t[5],
        ];
        // The unit square an image op paints, under a CTM, covers the
        // axis-aligned box these four corners span (a rotated or mirrored
        // draw may exceed its true area there — an overestimate, which for
        // the content/stationery decision errs the safe way).
        const squareBounds = (m) => {
          const xs = [m[4], m[0] + m[4], m[2] + m[4], m[0] + m[2] + m[4]];
          const ys = [m[5], m[1] + m[5], m[3] + m[5], m[1] + m[3] + m[5]];
          return [
            Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys),
          ];
        };
        // The page's raster, measured from its operator list:
        //   null                       — the raster cannot be measured at all
        //                                (unreadable or malformed op list, an
        //                                image op without arguments, page
        //                                bounds unknown while raster is
        //                                drawn, a save/restore stack gone
        //                                absurd): fail toward content, never
        //                                guess stationery;
        //   { draws: 0 }               — no raster on the page;
        //   { draws, fraction, decor } — draws image ops, the page area their
        //                                visible extents cover (a coarse
        //                                union on a 32×32 grid over the
        //                                effective page rect, so overlapping
        //                                draws never stack, null when the
        //                                page bounds are unknown), and
        //                                whether EVERY draw is small enough
        //                                on both axes to be stationery.
        //
        // Geometry discipline: the page rect is pdf.js's `view` — the
        // crop box the renderer actually displays (rotation does not change
        // its area, so /Rotate pages measure identically). Each draw's
        // visible area is its bounds CLIPPED to that rect, so an image
        // mostly outside the page is judged by the sliver a viewer would
        // show, and the coverage never counts area the page does not have.
        // Every intermediate value is finite-checked: a malformed or
        // exploded transform can produce NaN/Infinity, and a NaN compares
        // false against every floor — which would silently class a broken
        // matrix as stationery. Non-finite geometry therefore fails toward
        // content, as does a repeat op (paintImageXObjectRepeat and its
        // mask twin tile an unbounded extent the op list does not name).
        const PDF_MAX_Q_DEPTH = 512;
        const PDF_COVERAGE_GRID = 32;
        const pageRaster = async (page, n) => {
          const OPS = globalThis.pdfjsLib && globalThis.pdfjsLib.OPS;
          const ids = imageOpIds();
          if (!ids || !OPS) return null;
          if (typeof page.getOperatorList !== 'function') return null;
          try {
            const ops = await pdfStep(page.getOperatorList(), deadline, 'ops ' + n);
            // A malformed op list is not an empty one: without a real
            // fnArray nothing here is measurable.
            if (!ops || !Array.isArray(ops.fnArray)) return null;
            const fns = ops.fnArray;
            const argsList = Array.isArray(ops.argsArray) ? ops.argsArray : [];
            const view = Array.isArray(page.view) && page.view.length >= 4
              && page.view.every(Number.isFinite) ? page.view : null;
            let pageArea = 0;
            let viewMinX = 0;
            let viewMinY = 0;
            let spanX = 0;
            let spanY = 0;
            if (view) {
              viewMinX = Math.min(view[0], view[2]);
              viewMinY = Math.min(view[1], view[3]);
              spanX = Math.abs(view[2] - view[0]);
              spanY = Math.abs(view[3] - view[1]);
              pageArea = spanX * spanY;
              if (!Number.isFinite(pageArea) || pageArea <= 0) pageArea = 0;
            }
            const cells = pageArea > 0 ? new Uint8Array(PDF_COVERAGE_GRID * PDF_COVERAGE_GRID) : null;
            let ctm = [1, 0, 0, 1, 0, 0];
            const stack = [];
            let draws = 0;
            let allDecor = true;
            for (let i = 0; i < fns.length; i++) {
              const fn = fns[i];
              const a = (Array.isArray(argsList) && argsList[i]) || [];
              if (fn === OPS.save) {
                stack.push(ctm);
                if (stack.length > PDF_MAX_Q_DEPTH) return null; // malformed nesting
              } else if (fn === OPS.restore) ctm = stack.pop() || ctm;
              else if (fn === OPS.transform && a.length >= 6) ctm = mul2d(ctm, a);
              else if (ids.has(fn)) {
                // An image op with no arguments carries nothing measurable
                // — treat the page as image-bearing rather than guess.
                if (!a.length) return null;
                draws += 1;
                const pixels = imageOpPixels(a);
                const repeat = fn === OPS.paintImageXObjectRepeat
                  || fn === OPS.paintImageMaskXObjectRepeat;
                let visibleArea = 0;
                let finite = false;
                let bounds = null;
                if (ctm.every(Number.isFinite)) {
                  bounds = squareBounds(ctm);
                  if (bounds.every(Number.isFinite)) finite = true;
                }
                if (finite) {
                  const cx0 = Math.max(bounds[0], viewMinX);
                  const cy0 = Math.max(bounds[1], viewMinY);
                  const cx1 = Math.min(bounds[2], viewMinX + spanX);
                  const cy1 = Math.min(bounds[3], viewMinY + spanY);
                  if (cx1 > cx0 && cy1 > cy0) {
                    visibleArea = (cx1 - cx0) * (cy1 - cy0);
                    if (!Number.isFinite(visibleArea) || visibleArea < 0) visibleArea = 0;
                  }
                  if (cells && visibleArea > 0) {
                    const gx0 = Math.max(0, Math.min(PDF_COVERAGE_GRID - 1, Math.floor(((cx0 - viewMinX) / spanX) * PDF_COVERAGE_GRID)));
                    const gx1 = Math.max(0, Math.min(PDF_COVERAGE_GRID - 1, Math.floor(((cx1 - viewMinX) / spanX) * PDF_COVERAGE_GRID)));
                    const gy0 = Math.max(0, Math.min(PDF_COVERAGE_GRID - 1, Math.floor(((cy0 - viewMinY) / spanY) * PDF_COVERAGE_GRID)));
                    const gy1 = Math.max(0, Math.min(PDF_COVERAGE_GRID - 1, Math.floor(((cy1 - viewMinY) / spanY) * PDF_COVERAGE_GRID)));
                    for (let gy = gy0; gy <= gy1; gy++) {
                      const row = gy * PDF_COVERAGE_GRID;
                      for (let gx = gx0; gx <= gx1; gx++) cells[row + gx] = 1;
                    }
                  }
                }
                // A draw is stationery only when measurable and small on
                // both axes; one content-sized draw makes the page's
                // raster meaningful, and anything unmeasurable — bitmap
                // size, geometry, the page rect itself — fails toward
                // content.
                if (!finite || repeat
                  || pixels == null || pixels >= PDF_DECOR_MAX_PIXELS
                  || pageArea <= 0
                  || visibleArea / pageArea >= PDF_DECOR_MAX_AREA) {
                  allDecor = false;
                }
              }
            }
            let fraction = null;
            if (cells) {
              let marked = 0;
              for (let i = 0; i < cells.length; i++) marked += cells[i];
              fraction = marked / cells.length;
            }
            if (draws === 0) return { draws: 0, fraction: 0, decor: false };
            if (pageArea <= 0) return null; // raster drawn, page bounds unknown: unmeasurable
            return { draws, fraction, decor: allDecor };
          } catch (e) {
            if (e && e.deadline) throw e;
            return null; // unreadable op list: fail toward OCR
          }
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
        // consecutive pages with no identifiers, and spend at most
        // PDF_MAX_PAGES pages of OCR on one document. The budget counts
        // pages the engine actually reads — not the document position — so
        // a typed report forty pages long still has its page-ninety scan
        // inspected (one render, one recognize), while a stack of scans
        // cannot buy more than five pages of engine time. Each page's text
        // is streamed to the client the moment it is read — the final
        // reply carries only coverage counts, so a job cut short by the
        // deadline (or a client that gave up) leaves exactly the pages it
        // actually read in the client's hands: nothing read is lost to a
        // timeout.
        let pagesScanned = 0;
        let cleanRun = 0;
        let ocrBudget = PDF_MAX_PAGES;
        let rasterInspected = 0;   // pages read through the engine (their raster inspected)
        let rasterUninspected = 0; // typed pages known to bear content raster, not looked at
        let rasterDecorated = 0;   // decoration draws skipped by classification
        let rasterFraction = 0;    // largest classified page coverage (diagnostic, 0..1)
        for (let n = 1; n <= total; n++) {
          const page = await pdfStep(doc.getPage(n), deadline, 'page ' + n);
          let pageContent = null;
          let fromTextLayer = false;
          let typedText = null;
          let classifiedContent = false; // a text-layer page whose raster is content
          if (mixed) {
            pageContent = await textLayer(page, n);
            fromTextLayer = Boolean(pageContent);
            // Classify the page's raster before trusting its text layer:
            // content raster (anything not provably stationery) sends the
            // page through OCR even though extraction read its typing.
            // The typed text rides along in the render, so the page marker
            // carries it — the client deduplicates it against the OCR text
            // by identifier identity. Decoration leaves the text layer
            // standing; the skipped draws are counted so the skip is
            // never silent.
            if (fromTextLayer) {
              const raster = await pageRaster(page, n);
              if (raster == null || (raster.draws > 0 && !raster.decor)) classifiedContent = true;
              else if (raster.draws > 0) rasterDecorated += raster.draws;
              if (raster && typeof raster.fraction === 'number' && Number.isFinite(raster.fraction)) {
                rasterFraction = Math.max(rasterFraction, raster.fraction);
              }
            }
          }
          if (!fromTextLayer || classifiedContent) {
            if (ocrBudget <= 0) {
              // The page needs the engine and the budget is spent. Stop
              // here and let the classify walk below decide what the rest
              // of the document can honestly be vouched for — a meaningful
              // raster on a typed page stops the walk and is counted as
              // detected-but-uninspected, so nothing uninspected slips
              // through as read.
              break;
            }
            typedText = fromTextLayer ? pageContent : null;
            fromTextLayer = false; // the page is read through the render
            pageContent = await ocrPage(page, n);
            ocrBudget -= 1;
            rasterInspected += 1;
          }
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
        // extraction when they carry typed text and no content raster — a
        // six-page letter with a logo on every page must not read as
        // partly unread because OCR stopped at page two. Classify the
        // rest cheaply (operator lists only: no render, no OCR) and count
        // the decorated pages as read. The first page that truly holds a
        // content raster — or the first classifier failure, a
        // deadline among them — ends the walk: that page is content we
        // detected and did not inspect, everything past it stays
        // uncounted, which can only over-report unread, never hide.
        // Coverage honesty for mixed documents: the pages the stopping
        // rule never reached were still read by the content script's
        // extraction when they carry typed text and no content raster — a
        // six-page letter with a logo on every page must not read as
        // partly unread because OCR stopped at page two. Classify the rest
        // cheaply (text layer and operator list: no render, no OCR) and
        // count a page as read only when a text layer vouches for it —
        // extraction read the same text — and its raster is decoration or
        // absent. Anything else ends the walk: a page with content raster
        // is content we detected and did not inspect (counted as such), a
        // page without a text layer may hold curve-drawn text no
        // extraction ever saw, and a page past the break stays uncounted —
        // which can only over-report unread, never hide.
        if (mixed && pagesScanned < total) {
          for (let n = pagesScanned + 1; n <= total; n++) {
            let raster = null;
            let classified = false;
            let typed = null;
            try {
              const page = await pdfStep(doc.getPage(n), deadline, 'page ' + n);
              typed = await textLayer(page, n);
              raster = await pageRaster(page, n);
              classified = true;
            } catch (e) {
              break; // the page or its op list is unreachable: uncounted
            }
            if (!classified || typed == null
              || raster == null || (raster.draws > 0 && !raster.decor)) {
              if (classified && typed != null
                && (raster == null || (raster.draws > 0 && !raster.decor))) {
                rasterUninspected += 1;
              }
              break;
            }
            if (raster.draws > 0) rasterDecorated += raster.draws;
            if (typeof raster.fraction === 'number' && Number.isFinite(raster.fraction)) {
              rasterFraction = Math.max(rasterFraction, raster.fraction);
            }
            pagesScanned = n;
          }
        }
        return {
          ok: true,
          pagesScanned,
          totalPages: total,
          rasterInspected,
          rasterUninspected,
          rasterDecorated,
          rasterFraction,
          ms: Date.now() - started,
        };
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
