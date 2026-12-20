/*
 * Shadow AI Monitor — content script (isolated world).
 *
 * Runs only on registry sites. Watches SUBMISSIONS (paste, file drop, file
 * input), never mere visits. Counts identifiers on-device, applies policy,
 * optionally prevents the submission, and reports metadata to the service
 * worker. Submission content is read only in memory, to count identifier
 * classes, and discarded — nothing is stored, and only counts are sent.
 */
(function () {
  'use strict';
  if (window.__SHADOW_AI_MONITOR__) return;
  window.__SHADOW_AI_MONITOR__ = true;

  const SR = window.SR;
  const host = location.hostname;
  const app = (SR.REGISTRY || []).find((a) => host === a.domain || host.endsWith('.' + a.domain));
  if (!app) return;

  let policy = SR.defaultPolicy();
  let visitReported = false;

  function refreshPolicy() {
    try {
      chrome.runtime.sendMessage({ type: 'sam:policy-request' }, (resp) => {
        if (!resp || !resp.policy) return;
        policy = SR.mergePolicy(SR.defaultPolicy(), resp.policy);
        if (!visitReported && policy.reportVisits) {
          visitReported = true;
          report('visit', 'allowed', {}, 0);
        }
      });
    } catch (e) { /* extension context invalidated (e.g. after an update) */ }
  }
  refreshPolicy();
  setInterval(refreshPolicy, 5 * 60 * 1000);

  // The toast lives in a closed shadow root: the page cannot restyle,
  // read or remove the message node (only the empty host element).
  let toastHost = null;
  let toastBox = null;
  let toastTimer = null;

  function showToast(message, kind, ctx) {
    try {
      const now = Date.now();
      // Throttle repeats, but a block must always be shown.
      if (kind !== 'block' && toastHost && now - Number(toastHost.dataset.at || 0) < 8000) return;
      if (!toastHost) {
        toastHost = document.createElement('div');
        toastHost.id = 'sam-toast';
        (document.body || document.documentElement).appendChild(toastHost);
        toastBox = document.createElement('div');
        toastBox.setAttribute('role', 'alert');
        toastBox.style.cssText =
          'display:block;position:fixed;left:16px;bottom:16px;z-index:2147483647;max-width:360px;' +
          'background:#111827;color:#e5e7eb;border:1px solid #f59e0b;' +
          'border-radius:10px;padding:12px 14px;font:13px/1.45 system-ui,sans-serif;' +
          'box-shadow:0 8px 24px rgba(0,0,0,.35);';
        toastHost.attachShadow({ mode: 'closed' }).appendChild(toastBox);
      }
      toastHost.dataset.at = String(now);
      const msg = document.createElement('div');
      msg.textContent = message;
      toastBox.replaceChildren(msg);
      toastBox.style.borderColor = kind === 'block' ? '#ef4444' : '#f59e0b';
      toastBox.style.display = 'block';
      if (ctx && ctx.eventId && SR.isGoverned(policy)) {
        // The escape hatch only exists when a governance stream is listening
        // to receive the contest — in local-only mode nothing would be sent —
        // AND when the flagged event actually reported: the collector
        // requires relatedEventId on an exception-request, so a contest
        // without an event to reference would be rejected at the collector
        // while the employee watched it claim success (2026-12-20 review
        // §1-ter follow-up 4 — the rare report()-returned-null path).
        const link = document.createElement('a');
        link.href = '#';
        link.textContent = 'Not sensitive? Report a false positive';
        link.style.cssText =
          'display:inline-block;margin-top:8px;color:#93c5fd;font-size:12px;cursor:pointer;text-decoration:underline';
        link.addEventListener('click', (ev) => {
          ev.preventDefault();
          reportException(ctx, link);
        });
        toastBox.appendChild(link);
      }
      if (toastTimer) clearTimeout(toastTimer);
      toastTimer = setTimeout(() => { toastBox.style.display = 'none'; }, 8000);
    } catch (e) { /* page protections: never break the page */ }
  }

  // The script runs in all frames: mirrored editors and embedded chats can
  // let two frames observe one submission and toast twice. Warn toasts ask
  // the worker to gate one-per-tab; blocks always show. If the worker is
  // unreachable the toast still shows — warning the user beats silence.
  function toast(message, kind, ctx) {
    if (kind === 'block') {
      showToast(message, kind, ctx);
      return;
    }
    try {
      chrome.runtime.sendMessage({ type: 'sam:toast-gate' }, (resp) => {
        if (chrome.runtime.lastError) {
          showToast(message, kind, ctx);
          return;
        }
        if (resp && resp.gated) return;
        showToast(message, kind, ctx);
      });
    } catch (e) {
      showToast(message, kind, ctx);
    }
  }

  // One employee-facing escape hatch: contest a flag. The request is
  // metadata only — the contested action and the class counts, never the
  // submission — and lands in the same governance stream for review, linked
  // to the event it contests.
  function reportException(ctx, link) {
    // Belt and braces: the link is only ever created with an eventId (see
    // showToast), but if that invariant ever regresses this contest would
    // be rejected by the collector — fail visibly-by-absence instead of
    // claiming success.
    if (!ctx || !ctx.eventId) return;
    try {
      chrome.runtime.sendMessage({
        type: 'sam:event',
        event: SR.buildEvent(Object.assign(
          {
            site: host,
            app: app.name,
            type: 'exception-request',
            action: ctx.action,
            classes: ctx.classes,
            bytes: ctx.bytes,
            relatedEventId: ctx.eventId,
          },
          policy.subject ? { subject: policy.subject } : {}
        )),
      });
    } catch (e) { return; /* extension context invalidated */ }
    link.remove();
    const done = document.createElement('div');
    done.textContent = 'Reported for review.';
    done.style.cssText = 'margin-top:8px;color:#34d399;font-size:12px';
    toastBox.appendChild(done);
  }

  function report(type, action, classes, bytes, extra) {
    try {
      const event = SR.buildEvent(Object.assign(
        { site: host, app: app.name, type, action, classes, bytes },
        // The administrator-set identity rides on every event (composePolicy
        // guarantees it can only come from managed/remote policy).
        policy.subject ? { subject: policy.subject } : {},
        extra || {}
      ));
      chrome.runtime.sendMessage({ type: 'sam:event', event });
      return event;
    } catch (e) { return null; /* extension context invalidated: drop silently */ }
  }

  function outcome(action) {
    if (action === 'block') return 'blocked';
    if (action === 'audit') return 'audited';
    if (action === 'warn') return 'warned';
    return 'allowed';
  }

  function messageFor(action, total, names) {
    const what = total
      ? `${total} identifier${total === 1 ? '' : 's'} (${names.join(', ')}) detected`
      : 'a file upload';
    if (action === 'block') return `Shadow AI Monitor: ${what}. This submission is blocked on this site by policy.`;
    if (SR.isGoverned(policy)) return `Shadow AI Monitor: ${what}. This AI service is monitored by your organisation.`;
    return `Shadow AI Monitor: ${what}. You are sending personal information to an AI service — remove it, or use an approved tool.`;
  }

  // ---- text submissions (paste, dragged text) ---------------------------
  // One path for both: scan, act, report, and offer the escape hatch.
  // `prevent` stops the submission when policy blocks.
  // The toast context carries the COUNTS OBJECT — the contest event is
  // built from it, and an array of class names would serialize as a JSON
  // array with a NaN total (rejected by the collector; 2026-12-20 review
  // §1-ter-1). The display/action helpers still take the names array.
  function handleText(type, text, prevent) {
    const { counts, total, strongCounts, strongTotal } = SR.countMatches(text);
    if (!total) return;
    const names = Object.keys(counts);
    const bytes = new TextEncoder().encode(text).length;
    const action = SR.effectiveAction(policy, host, names);
    if (action === 'block') prevent();
    const event = report(type, outcome(action), counts, bytes, {
      strongIdentifiers: strongTotal,
      strongClasses: strongCounts,
    });
    if (action !== 'allow' && action !== 'audit') {
      toast(messageFor(action, total, names), action, {
        action: outcome(action),
        classes: counts,
        bytes,
        eventId: event && event.eventId,
      });
    }
  }

  // ---- paste of text and/or files ---------------------------------------
  document.addEventListener('paste', (e) => {
    let clipFiles = [];
    let text = '';
    try { clipFiles = Array.from((e.clipboardData && e.clipboardData.files) || []); } catch (err) { clipFiles = []; }
    try { text = (e.clipboardData && e.clipboardData.getData('text/plain')) || ''; } catch (err) { text = ''; }
    // A pasted file (a screenshot or PDF copied from the desktop) is an
    // upload, not text: same rules as a drop — the synchronous decision can
    // prevent it, the scan then enriches the report. It is REPORTED as an
    // upload too: scannedBytes/unscannedFiles describe file submissions,
    // which by contract ride upload and drop only (2026-12-20 review,
    // §1-ter-2) — a paste-typed event carrying them was rejected wholesale.
    if (clipFiles.length) {
      let bytes = 0;
      for (const f of clipFiles) bytes += f.size || 0;
      const action = SR.uploadDecision(policy, host);
      if (action === 'block') {
        e.preventDefault();
        e.stopPropagation();
      }
      handleUpload('upload', clipFiles, bytes, { decided: action });
      // A clipboard can carry text alongside the file — a cells-and-image
      // copy from a spreadsheet is the classic case. The text is a
      // submission too and must be scanned, so fall through instead of
      // returning. (Two events reach the stream for such a paste: the
      // upload and the text; `bytes` distinguishes them.)
    }
    if (!text) return;
    handleText('paste', text, () => {
      e.preventDefault();
      e.stopPropagation();
    });
  }, true);

  // ---- uploads (file drop, file input) ----------------------------------
  //
  // A drop cannot be withdrawn once handled, so its block decision stays
  // synchronous and size-based; the on-device content scan (SR.scanFiles,
  // capped at SR.SCAN_LIMIT bytes) then enriches the report. A file input
  // can be stopped after the scan only when the site uploads on form
  // submit: clearing the input reliably stops that flow. Sites that upload
  // the moment a file is selected run their own change handler first — a
  // capture-phase listener cannot guarantee to preempt them — so for those
  // a per-class block is best-effort. The synchronous size-based block
  // (stopPropagation above) holds for every site.
  function handleUpload(type, files, bytes, opts) {
    const decided = opts.decided != null ? opts.decided : SR.uploadDecision(policy, host);
    const input = opts.input || null;
    if (input && decided === 'block') {
      try { input.value = ''; } catch (err) { /* detached input */ }
    }
    if (decided !== 'allow' && decided !== 'audit') toast(messageFor(decided, 0, []), decided);
    if (!policy.uploadScan || typeof SR.scanFiles !== 'function') {
      report(type, outcome(decided), {}, bytes);
      return;
    }
    SR.scanFiles(files).then(
      (scan) => {
        const names = Object.keys(scan.classes);
        let action = decided;
        if (scan.total && input) {
          action = SR.uploadScanDecision(policy, host, names);
          if (action === 'block') {
            try { input.value = ''; } catch (err) { /* detached input */ }
          }
        }
        // Report BEFORE toasting: the escape hatch needs the stored
        // event's id — a contest whose relatedEventId is absent is
        // rejected by the collector (2026-12-20 review, §1-ter-1). The
        // context carries the COUNTS OBJECT, never the names array.
        const event = report(type, outcome(action), scan.classes, bytes, {
          scannedBytes: scan.scannedBytes,
          unscannedFiles: scan.unscannedFiles || 0,
          strongIdentifiers: scan.strongTotal || 0,
          strongClasses: scan.strongCounts || {},
        });
        if (scan.total && input && action !== decided && action !== 'allow' && action !== 'audit') {
          toast(messageFor(action, scan.total, names), action, {
            action: outcome(action),
            classes: scan.classes,
            bytes,
            eventId: event && event.eventId,
          });
        }
      },
      () => report(type, outcome(decided), {}, bytes) // scan failed: size-only report
    );
  }

  // ---- drops: files or dragged text -------------------------------------
  document.addEventListener('drop', (e) => {
    let files = [];
    let text = '';
    try {
      const dt = e.dataTransfer;
      files = Array.from((dt && dt.files) || []);
      if (!files.length && dt) {
        // Dragged text (a selection dropped into the chat box) is a
        // submission too; the data is only readable during the drop event.
        // Unlike the clipboard, a file drag exposes the file's local path
        // as text/plain — scanning that would report a filename as
        // submitted text, so dragged text is only read for file-less drops.
        try { text = dt.getData('text/plain') || ''; } catch (err) { /* protected */ }
      }
    } catch (err) { return; }
    if (files.length) {
      let bytes = 0;
      for (const f of files) bytes += f.size || 0;
      // The drop cannot be withdrawn once handled, so blocking stays
      // synchronous and size-based; the content scan only enriches the
      // report.
      const action = SR.uploadDecision(policy, host);
      if (action === 'block') {
        e.preventDefault();
        e.stopPropagation();
      }
      handleUpload('drop', files, bytes, { decided: action });
      return;
    }
    if (!text) return;
    handleText('drop', text, () => {
      e.preventDefault();
      e.stopPropagation();
    });
  }, true);

  // ---- file input -------------------------------------------------------
  document.addEventListener('change', (e) => {
    const input = e.target;
    if (!input || input.tagName !== 'INPUT' || input.type !== 'file') return;
    const files = Array.from(input.files || []);
    if (!files.length) return;
    let bytes = 0;
    for (const f of files) bytes += f.size || 0;
    const action = SR.uploadDecision(policy, host);
    if (action === 'block') e.stopPropagation();
    handleUpload('upload', files, bytes, { decided: action, input });
  }, true);
})();
