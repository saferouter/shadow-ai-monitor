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
      if (ctx) {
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
      setTimeout(() => { toastBox.style.display = 'none'; }, 8000);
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
  // submission — and lands in the same governance stream for review.
  function reportException(ctx, link) {
    try {
      chrome.runtime.sendMessage({
        type: 'sam:event',
        event: SR.buildEvent({
          site: host,
          app: app.name,
          type: 'exception-request',
          action: ctx.action,
          classes: ctx.classes,
          bytes: ctx.bytes,
        }),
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
      chrome.runtime.sendMessage({
        type: 'sam:event',
        event: SR.buildEvent(Object.assign(
          { site: host, app: app.name, type, action, classes, bytes },
          extra || {}
        )),
      });
    } catch (e) { /* extension context invalidated: drop silently */ }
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
  function handleText(type, text, prevent) {
    const { counts, total, strongTotal } = SR.countMatches(text);
    if (!total) return;
    const classes = Object.keys(counts);
    const bytes = new TextEncoder().encode(text).length;
    const action = SR.effectiveAction(policy, host, classes);
    if (action === 'block') prevent();
    if (action !== 'allow' && action !== 'audit') {
      toast(messageFor(action, total, classes), action, {
        action: outcome(action),
        classes,
        bytes,
      });
    }
    report(type, outcome(action), counts, bytes, { strongIdentifiers: strongTotal });
  }

  // ---- paste of text or files -------------------------------------------
  document.addEventListener('paste', (e) => {
    // A pasted file (a screenshot or PDF copied from the desktop) is an
    // upload, not text: same rules as a drop — the synchronous decision can
    // prevent it, the scan then enriches the report.
    let clipFiles = [];
    try { clipFiles = Array.from((e.clipboardData && e.clipboardData.files) || []); } catch (err) { clipFiles = []; }
    if (clipFiles.length) {
      let bytes = 0;
      for (const f of clipFiles) bytes += f.size || 0;
      const action = SR.uploadDecision(policy, host);
      if (action === 'block') {
        e.preventDefault();
        e.stopPropagation();
      }
      handleUpload('paste', clipFiles, bytes, { decided: action });
      return;
    }
    let text = '';
    try { text = (e.clipboardData && e.clipboardData.getData('text/plain')) || ''; } catch (err) { return; }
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
  // can still be stopped after the scan: the file is not sent until the
  // form submits, so per-class blocks clear the input.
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
        const classes = Object.keys(scan.classes);
        let action = decided;
        if (scan.total && input) {
          action = SR.uploadScanDecision(policy, host, classes);
          if (action === 'block') {
            try { input.value = ''; } catch (err) { /* detached input */ }
          }
          if (action !== decided && action !== 'allow' && action !== 'audit') {
            toast(messageFor(action, scan.total, classes), action, {
              action: outcome(action),
              classes,
              bytes,
            });
          }
        }
        report(type, outcome(action), scan.classes, bytes, {
          scannedBytes: scan.scannedBytes,
          strongIdentifiers: scan.strongTotal || 0,
        });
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
