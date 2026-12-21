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
  // Until a policy is known the composed policy is unknown. The background
  // caches its last composed policy in storage so a page load normally has
  // it before any user action; that read is async, so the rare submission
  // that still beats both the cache read and the policy reply is stopped
  // (fail closed for managed `block` — P3-4), reported as BLOCKED (not
  // warned/allowed, since the site never received it), and the user is
  // told to try again. It is never silently lost with no explanation.
  let policyReady = false;
  const pendingSubmissions = [];
  let visitReported = false;

  // Long pastes are scanned up to this many characters so a hostile page
  // or an accidental multi-megabyte copy cannot pin the renderer in
  // regex normalization and UTF-8 encoding (P3-5). The cap is in
  // characters; the encoded size is bounded by ~4x this.
  const MAX_PASTE_CHARS = 1024 * 1024;

  function applyPolicy(next) {
    policy = SR.mergePolicy(SR.defaultPolicy(), next);
  }

  function startingMessage(total, names) {
    const what = total
      ? `${total} identifier${total === 1 ? '' : 's'} (${names.join(', ')}) detected`
      : 'this submission';
    return `Shadow AI Monitor was still starting and stopped ${what} before policy could be checked. Please try again in a moment.`;
  }

  function drainPending() {
    const queued = pendingSubmissions.splice(0);
    for (const item of queued) {
      try {
        // Every queued item was already cancelled at capture time. Report it
        // as blocked (the truth) with a visible retry explanation; never
        // claim warned/allowed for something the page did not receive.
        if (item.kind === 'paste') {
          handlePasteData(item.files, item.text, () => {}, { forcedBlock: true });
        } else if (item.kind === 'drop') {
          handleDropData(item.files, item.text, () => {}, { forcedBlock: true });
        } else if (item.kind === 'change') {
          handleUpload('upload', item.files, item.bytes, {
            decided: 'block', input: item.input, forcedBlock: true,
          });
        }
      } catch (e) { /* never break the page */ }
    }
  }

  // Hydrate from the worker's cached policy so the first user action after a
  // page load does not have to wait for the runtime round-trip. The fresh
  // policy reply still supersedes it.
  function hydratePolicy() {
    try {
      if (!chrome.storage || !chrome.storage.local || typeof chrome.storage.local.get !== 'function') return;
      chrome.storage.local.get('policyCache', (stored) => {
        if (chrome.runtime.lastError) return;
        if (policyReady) return;
        const cached = stored && stored.policyCache && stored.policyCache.policy;
        if (!cached || typeof cached !== 'object') return;
        applyPolicy(cached);
        policyReady = true;
        drainPending();
      });
    } catch (e) { /* storage unavailable: the policy reply still arrives */ }
  }

  function refreshPolicy() {
    try {
      chrome.runtime.sendMessage({ type: 'sam:policy-request' }, (resp) => {
        if (chrome.runtime.lastError) {
          if (!policyReady) { policyReady = true; drainPending(); }
          return;
        }
        if (!resp || !resp.policy) {
          if (!policyReady) { policyReady = true; drainPending(); }
          return;
        }
        applyPolicy(resp.policy);
        if (!policyReady) {
          policyReady = true;
          drainPending();
        }
        if (!visitReported && policy.reportVisits) {
          visitReported = true;
          report('visit', 'allowed', {}, 0);
        }
      });
    } catch (e) {
      /* extension context invalidated (e.g. after an update) */
      if (!policyReady) { policyReady = true; drainPending(); }
    }
  }

  // The toast lives in a closed shadow root: the page cannot restyle,
  // read or remove the message node (only the empty host element).
  let toastHost = null;
  let toastBox = null;
  let toastTimer = null;
  let lastToastAt = 0;

  function createToastHost() {
    toastHost = document.createElement('div');
    toastHost.id = 'sam-toast';
    // Defensive inline properties: the page does not own the host's
    // visibility either. Inline !important outranks page stylesheets.
    try {
      const st = toastHost.style;
      if (st && typeof st.setProperty === 'function') {
        st.setProperty('display', 'block', 'important');
        st.setProperty('visibility', 'visible', 'important');
        st.setProperty('opacity', '1', 'important');
        st.setProperty('position', 'fixed', 'important');
        st.setProperty('z-index', '2147483647', 'important');
      }
    } catch (e) { /* style API unavailable */ }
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

  function showToast(message, kind, ctx) {
    try {
      // A page removing the host node leaves our cached reference detached;
      // check connectivity and rebuild instead of mutating an invisible
      // node (P3-3). Keep the throttle timestamp in a closure so page
      // scripts cannot reset it through dataset.
      if (toastHost && toastHost.isConnected === false) {
        toastHost = null;
        toastBox = null;
      }
      const now = Date.now();
      // Throttle repeats, but a block must always be shown.
      if (kind !== 'block' && toastHost && now - lastToastAt < 8000) return;
      if (!toastHost) createToastHost();
      lastToastAt = now;
      const msg = document.createElement('div');
      msg.textContent = message;
      toastBox.replaceChildren(msg);
      toastBox.style.borderColor = kind === 'block' ? '#ef4444' : '#f59e0b';
      toastBox.style.display = 'block';
      if (ctx && ctx.eventId && ctx.contestable !== false && SR.isGoverned(policy)) {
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

  function stopEvent(e) {
    try { if (e && typeof e.preventDefault === 'function') e.preventDefault(); } catch (err) { /* ignore */ }
    try {
      if (e && typeof e.stopImmediatePropagation === 'function') e.stopImmediatePropagation();
      else if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
    } catch (err) { /* ignore */ }
  }

  // ---- text submissions (paste, dragged text) ---------------------------
  // One path for both: scan, act, report, and offer the escape hatch.
  // Blocking is content-conditional: text without a recognized identifier
  // never triggers an action (P3-1). `prevent` stops the submission when
  // policy blocks.
  // The toast context carries the COUNTS OBJECT — the contest event is
  // built from it, and an array of class names would serialize as a JSON
  // array with a NaN total (rejected by the collector; 2026-12-20 review
  // §1-ter-1). The display/action helpers still take the names array.
  function handleText(type, text, prevent, opts) {
    if (!text) return;
    const forcedBlock = Boolean(opts && opts.forcedBlock);
    const scanned = text.length > MAX_PASTE_CHARS ? text.slice(0, MAX_PASTE_CHARS) : text;
    const { counts, total, strongCounts, strongTotal } = SR.countMatches(scanned);
    if (!total && !forcedBlock) return;
    const names = Object.keys(counts);
    const bytes = new TextEncoder().encode(scanned).length;
    const action = forcedBlock ? 'block' : SR.effectiveAction(policy, host, names);
    if (action === 'block') prevent();
    const event = report(type, outcome(action), counts, bytes, {
      strongIdentifiers: strongTotal,
      strongClasses: strongCounts,
    });
    if (forcedBlock) {
      toast(startingMessage(total, names), 'block', {
        action: 'blocked',
        classes: counts,
        bytes,
        eventId: event && event.eventId,
        contestable: false,
      });
    } else if (action !== 'allow' && action !== 'audit') {
      toast(messageFor(action, total, names), action, {
        action: outcome(action),
        classes: counts,
        bytes,
        eventId: event && event.eventId,
      });
    }
  }

  function handlePasteData(clipFiles, text, prevent, opts) {
    // A pasted file (a screenshot or PDF copied from the desktop) is an
    // upload, not text: same rules as a drop — the synchronous decision can
    // prevent it, the scan then enriches the report. It is REPORTED as an
    // upload too: scannedBytes/unscannedFiles describe file submissions,
    // which by contract ride upload and drop only (2026-12-20 review,
    // §1-ter-2) — a paste-typed event carrying them was rejected wholesale.
    if (clipFiles.length) {
      const forcedBlock = Boolean(opts && opts.forcedBlock);
      let bytes = 0;
      for (const f of clipFiles) bytes += f.size || 0;
      const action = forcedBlock ? 'block' : SR.uploadDecision(policy, host);
      if (action === 'block') prevent();
      handleUpload('upload', clipFiles, bytes, { decided: action, forcedBlock });
      // A clipboard can carry text alongside the file — a cells-and-image
      // copy from a spreadsheet is the classic case. The text is a
      // submission too and must be scanned, so fall through instead of
      // returning. (Two events reach the stream for such a paste: the
      // upload and the text; `bytes` distinguishes them.)
    }
    if (!text) return;
    handleText('paste', text, prevent, opts);
  }

  // ---- paste of text and/or files ---------------------------------------
  // Capture listeners live on `window` at document_start so the page's own
  // document/window listeners do not run first, and blocking stops the
  // remaining listeners on the node as well (P2-8). Synthetic events from
  // page scripts are ignored: telemetry reflects real user actions (P1-11).
  function onPaste(e) {
    if (!e || e.isTrusted !== true) return;
    let clipFiles = [];
    let text = '';
    try { clipFiles = Array.from((e.clipboardData && e.clipboardData.files) || []); } catch (err) { clipFiles = []; }
    try { text = (e.clipboardData && e.clipboardData.getData('text/plain')) || ''; } catch (err) { text = ''; }
    if (!clipFiles.length && !text) return;
    if (!policyReady) {
      stopEvent(e);
      pendingSubmissions.push({ kind: 'paste', files: clipFiles, text });
      return;
    }
    handlePasteData(clipFiles, text, () => stopEvent(e));
  }

  // ---- uploads (file drop, file input) ----------------------------------
  //
  // `uploadAction: block` is upload-wide: the decision is made before the
  // content is known, because a drop cannot be withdrawn once handled and a
  // site may upload the moment a file is selected. The on-device content
  // scan (SR.scanFiles, capped at SR.SCAN_LIMIT bytes) then enriches the
  // report and can escalate per-class rules for file inputs. Pasted text is
  // different: it is classified synchronously, so `block` applies when an
  // identifier is detected (P3-1, documented in docs/POLICY.md).
  //
  // Report BEFORE toasting, and toast once with the final action, classes
  // and event id: the escape hatch needs the stored event's id, and every
  // upload path (input, drop, pasted file) must offer it (P2-1).
  function handleUpload(type, files, bytes, opts) {
    const forcedBlock = Boolean(opts.forcedBlock);
    const decided = forcedBlock
      ? 'block'
      : (opts.decided != null ? opts.decided : SR.uploadDecision(policy, host));
    const input = opts.input || null;
    if (input && decided === 'block') {
      try { input.value = ''; } catch (err) { /* detached input */ }
    }
    const finish = (action, classes, total, extra) => {
      const event = report(type, outcome(action), classes, bytes, extra);
      if (action !== 'allow' && action !== 'audit') {
        const names = Object.keys(classes || {});
        toast(forcedBlock ? startingMessage(total, names) : messageFor(action, total, names), action, {
          action: outcome(action),
          classes: classes || {},
          bytes,
          eventId: event && event.eventId,
          contestable: !forcedBlock,
        });
      }
      return event;
    };
    if (!policy.uploadScan || typeof SR.scanFiles !== 'function') {
      // Scanning disabled or deferred: size-only report and toast.
      finish(decided, {}, 0, {});
      return;
    }
    SR.scanFiles(files).then(
      (scan) => {
        const names = Object.keys(scan.classes || {});
        let action = decided;
        if (scan.total && input) {
          action = forcedBlock ? 'block' : SR.uploadScanDecision(policy, host, names);
          if (action === 'block') {
            try { input.value = ''; } catch (err) { /* detached input */ }
          }
        }
        finish(action, scan.classes || {}, scan.total || 0, {
          scannedBytes: scan.scannedBytes,
          unscannedFiles: scan.unscannedFiles || 0,
          strongIdentifiers: scan.strongTotal || 0,
          strongClasses: scan.strongCounts || {},
        });
      },
      () => finish(decided, {}, 0, {}) // scan failed: size-only report
    );
  }

  // ---- drops: files or dragged text -------------------------------------
  function handleDropData(files, text, prevent, opts) {
    if (files.length) {
      const forcedBlock = Boolean(opts && opts.forcedBlock);
      let bytes = 0;
      for (const f of files) bytes += f.size || 0;
      // The drop cannot be withdrawn once handled, so blocking stays
      // synchronous and size-based; the content scan only enriches the
      // report.
      const action = forcedBlock ? 'block' : SR.uploadDecision(policy, host);
      if (action === 'block') prevent();
      handleUpload('drop', files, bytes, { decided: action, forcedBlock });
      return;
    }
    if (!text) return;
    handleText('drop', text, prevent, opts);
  }

  function onDrop(e) {
    if (!e || e.isTrusted !== true) return;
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
    if (!files.length && !text) return;
    if (!policyReady) {
      stopEvent(e);
      pendingSubmissions.push({ kind: 'drop', files, text });
      return;
    }
    handleDropData(files, text, () => stopEvent(e));
  }

  // ---- file input -------------------------------------------------------
  function onFileInputChange(e) {
    if (!e || e.isTrusted !== true) return;
    const input = e.target;
    if (!input || input.tagName !== 'INPUT' || input.type !== 'file') return;
    const files = Array.from(input.files || []);
    if (!files.length) return;
    let bytes = 0;
    for (const f of files) bytes += f.size || 0;
    if (!policyReady) {
      stopEvent(e);
      try { input.value = ''; } catch (err) { /* detached input */ }
      pendingSubmissions.push({ kind: 'change', files, bytes, input });
      return;
    }
    const action = SR.uploadDecision(policy, host);
    if (action === 'block') stopEvent(e);
    handleUpload('upload', files, bytes, { decided: action, input });
  }

  // Inputs inside a shadow root do not bubble their `change` event out to
  // the document (change is not composed). Discover shadow hosts as they
  // appear (open or closed via chrome.dom, where available), observe each
  // root for content added later, and listen on each root directly (P2-9).
  // Three sets: the change listener is attached once per root; the root
  // mutation observer is attached and can be disconnected/re-attached when a
  // host leaves and re-enters the page; active roots are the sweep scopes.
  const shadowListened = new WeakSet();
  const shadowObserved = new WeakSet();
  const shadowTracked = new WeakSet();
  const shadowObservers = new WeakMap();
  const shadowRoots = []; // active entries: { root, host }

  function shadowRootOf(el) {
    let root = null;
    try {
      if (chrome.dom && typeof chrome.dom.openOrClosedShadowRoot === 'function') {
        root = chrome.dom.openOrClosedShadowRoot(el);
      }
    } catch (e) { root = null; }
    if (!root) {
      try { root = el.shadowRoot || null; } catch (e) { root = null; }
    }
    return root;
  }

  function handleMutations(records) {
    for (const r of records) {
      for (const n of Array.from(r.addedNodes || [])) inspectNode(n);
    }
  }

  function hookShadowRoot(root, host) {
    if (!root) return;
    let inspectChildren = false;
    if (!shadowListened.has(root)) {
      shadowListened.add(root);
      inspectChildren = true;
      try { root.addEventListener('change', onFileInputChange, true); } catch (e) { /* ignore */ }
    }
    if (!shadowObserved.has(root)) {
      shadowObserved.add(root);
      inspectChildren = true;
      try {
        if (typeof MutationObserver === 'function') {
          const observer = new MutationObserver(handleMutations);
          observer.observe(root, { childList: true, subtree: true });
          shadowObservers.set(root, observer);
        }
      } catch (e) { /* observer unavailable */ }
    }
    if (!shadowTracked.has(root)) {
      shadowTracked.add(root);
      shadowRoots.push({ root, host: host || null });
    }
    if (inspectChildren) {
      try {
        for (const child of Array.from(root.children || [])) inspectNode(child);
      } catch (e) { /* ignore */ }
    }
  }

  function inspectNode(node) {
    if (!node || node.nodeType !== 1) return;
    const stack = [node];
    while (stack.length) {
      const el = stack.pop();
      const root = shadowRootOf(el);
      if (root) hookShadowRoot(root, el);
      try {
        for (const child of Array.from(el.children || [])) stack.push(child);
      } catch (e) { /* ignore */ }
    }
  }

  // Drop roots whose host left the page so long-lived tabs do not retain
  // removed components (and keep sweeping their scopes). The listener stays
  // attached in case the host is re-attached; the observer is re-created on
  // the next sweep then.
  function pruneShadowRoots() {
    for (let i = shadowRoots.length - 1; i >= 0; i--) {
      const entry = shadowRoots[i];
      if (!entry.host || entry.host.isConnected === false) {
        shadowRoots.splice(i, 1);
        shadowTracked.delete(entry.root);
        const observer = shadowObservers.get(entry.root);
        if (observer && typeof observer.disconnect === 'function') {
          try { observer.disconnect(); } catch (e) { /* ignore */ }
        }
        shadowObservers.delete(entry.root);
        shadowObserved.delete(entry.root);
      }
    }
  }

  // A shadow root attached to an element AFTER that element was inserted
  // produces no mutation record on the document, so MutationObserver alone
  // misses it. Clicks are the fast path: composedPath() lists every element
  // the event crossed, hosts included, so reaching for the upload control
  // hooks its root before a file can be picked — no shorter sweep needed.
  // The periodic re-check (in the document and inside roots already hooked)
  // stays the backstop for roots never clicked. Inputs never attached to
  // the document cannot be discovered by any content script and remain a
  // documented limit.
  function hookShadowRootsFromEvent(e) {
    try {
      if (!e || typeof e.composedPath !== 'function') return;
      for (const n of e.composedPath()) {
        if (n && n.nodeType === 1) {
          const root = shadowRootOf(n);
          if (root) hookShadowRoot(root, n);
        }
      }
    } catch (err) { /* never break the page */ }
  }

  const SHADOW_SWEEP_MS = 10000;
  function sweepShadowRoots() {
    try {
      pruneShadowRoots();
      const scopes = [document];
      for (const entry of shadowRoots) scopes.push(entry.root);
      for (const scope of scopes) {
        if (!scope || typeof scope.querySelectorAll !== 'function') continue;
        let els;
        try { els = Array.from(scope.querySelectorAll('*')); } catch (e) { continue; }
        for (const el of els) {
          const root = shadowRootOf(el);
          if (root) hookShadowRoot(root, el);
        }
      }
    } catch (e) { /* never break the page */ }
  }

  function sweepShadowRootsIdle() {
    if (typeof requestIdleCallback === 'function') {
      try {
        requestIdleCallback(() => sweepShadowRoots(), { timeout: 2000 });
        return;
      } catch (e) { /* fall through to a direct sweep */ }
    }
    sweepShadowRoots();
  }

  window.addEventListener('paste', onPaste, true);
  window.addEventListener('drop', onDrop, true);
  window.addEventListener('change', onFileInputChange, true);
  // Discovery only (no reporting/prevention), so no isTrusted gate: hooking
  // a root a synthetic click crossed is harmless and keeps closed-root
  // discovery working wherever the user actually clicks.
  window.addEventListener('click', hookShadowRootsFromEvent, true);

  try {
    if (typeof MutationObserver === 'function' && document.documentElement) {
      const observer = new MutationObserver(handleMutations);
      observer.observe(document.documentElement, { childList: true, subtree: true });
      inspectNode(document.documentElement);
    }
  } catch (e) { /* observer unavailable in some embedded frames */ }

  hydratePolicy();
  refreshPolicy();
  setInterval(refreshPolicy, 5 * 60 * 1000);
  setInterval(sweepShadowRootsIdle, SHADOW_SWEEP_MS);
})();
