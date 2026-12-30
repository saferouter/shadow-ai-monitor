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
  // The site this submission belongs to. Normal frames carry it in their
  // own origin; editors embedded in `about:blank` / `srcdoc` frames are
  // injected because of the *creator* origin (match_origin_as_fallback),
  // which Chromium exposes through location.ancestorOrigins — attribute the
  // frame to the registered ancestor the injection was authorized for,
  // never to a blank origin.
  function registeredHost() {
    const inRegistry = (h) => h && (SR.REGISTRY || []).some(
      (a) => h === a.domain || h.endsWith('.' + a.domain)
    );
    if (location.hostname && inRegistry(location.hostname)) return location.hostname;
    let origins;
    try { origins = location.ancestorOrigins; } catch (e) { origins = null; }
    if (origins) {
      // Chromium orders ancestorOrigins from the DIRECT PARENT outwards
      // (verified: a chatgpt.com page embedding an evil.example frame
      // embedding a srcdoc editor reports ['https://evil.example',
      // 'https://chatgpt.com'] from inside the editor). The injection was
      // authorized by the creator origin — the parent — so that is the
      // first candidate.
      for (let i = 0; i < origins.length; i++) {
        try {
          const h = new URL(String(origins[i])).hostname;
          if (inRegistry(h)) return h;
        } catch (err) { /* not an origin: skip */ }
      }
    }
    return '';
  }
  const host = registeredHost();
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

  // One overall scan budget per upload (2026-12-21 recheck, item 1). The
  // scan reads files one at a time and an image's OCR can run for up to
  // SR.OCR_TIMEOUT_MS each, so waiting for every file held the event (and
  // the warning) hostage. Whatever the scan has counted by this deadline
  // is reported; the files it never reached are counted as unscanned. A
  // page that leaves earlier reports the same way at once (pagehide).
  // Overridable so tests can exercise the deadline.
  const UPLOAD_SCAN_BUDGET_MS = 10000;

  // Uploads whose scan has not been reported yet. A `pagehide` settles
  // each one with what is known, so closing the tab cannot take the event
  // with it.
  const pendingUploads = new Set();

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

  // Toast bookkeeping for upload updates: the toast shown for a submission
  // is identified by an opaque token, so the escape hatch can be attached
  // to THAT toast once the event is reported (the link needs the stored
  // event's id), without resurrecting a toast the hide timer already
  // retired or speaking for another submission's toast.
  let toastVisible = false;
  let shownToastToken = null;

  function showToast(message, kind, ctx, opts) {
    const token = (opts && opts.token) || null;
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
      if (opts && opts.update) {
        // An update completes the toast this frame already showed for the
        // same submission. A frame whose toast was gated away (another
        // frame warned for this tab) has nothing to update and stays
        // silent, and — unless forced — a toast still on screen from
        // ANOTHER submission is never hijacked (a forced update is an
        // escalation or a late-found block: those always show). A toast
        // the 8-second hide timer already retired
        // comes back only as this submission's own completion — the counts
        // and the escape hatch a decision toast cannot carry while the
        // scan is still running (2026-12-22 recheck: a scan longer than
        // the hide timer meant the false-positive link never appeared) —
        // and only when its decision toast really went on screen
        // (opts.resurrect). A bare re-warn is still never resurrected:
        // that was the late-warning bug this update path exists to avoid.
        // An escalation (warn → block) is new information and always
        // shows.
        if (!(opts && opts.force)) {
          const ours = token != null && shownToastToken === token;
          if (!(toastVisible && ours) && !(opts.resurrect && !toastVisible)) return false;
        }
      } else if (kind !== 'block' && toastHost && now - lastToastAt < 8000) {
        // Throttle repeats, but a block must always be shown.
        return false;
      }
      if (!toastHost) createToastHost();
      lastToastAt = now;
      shownToastToken = token;
      toastVisible = true;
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
      toastTimer = setTimeout(() => { toastBox.style.display = 'none'; toastVisible = false; }, 8000);
      return true;
    } catch (e) { return false; /* page protections: never break the page */ }
  }

  // The script runs in all frames: mirrored editors and embedded chats can
  // let two frames observe one submission and toast twice. Warn toasts ask
  // the worker to gate one-per-tab; blocks always show. If the worker is
  // unreachable the toast still shows — warning the user beats silence.
  // Updates skip the gate: they enrich a toast this frame already showed
  // for the same submission, and showToast's token check decides whether
  // this frame is the one that showed it.
  //
  // An upload's decision toast passes two more hooks. `opts.live`, read
  // just before delivery, lets a scan that FINISHED while the gate round
  // trip was in flight hand the complete toast (final counts, contest
  // link) to the pending callback — the decision must never wait for the
  // scan, and the scan must not outrun the gate into a linkless toast.
  // `opts.onShown(shown)` reports whether a toast actually went on
  // screen, so the caller knows whether to update it later or to hand off
  // again; a toast the throttle or the gate suppressed reports false, and
  // nothing is resurrected for it.
  function toast(message, kind, ctx, opts) {
    if (kind === 'block' || (opts && opts.update)) {
      const shown = showToast(message, kind, ctx, opts);
      if (opts && opts.onShown) opts.onShown(shown);
      return;
    }
    const deliver = () => {
      if (opts && opts.live) {
        const latest = opts.live();
        if (latest) { message = latest.message; kind = latest.kind; ctx = latest.ctx; }
      }
      const shown = showToast(message, kind, ctx, opts);
      if (opts && opts.onShown) opts.onShown(shown);
    };
    try {
      chrome.runtime.sendMessage({ type: 'sam:toast-gate' }, (resp) => {
        if (chrome.runtime.lastError) {
          deliver(); // unreachable worker: warning the user beats silence
          return;
        }
        if (resp && resp.gated) {
          if (opts && opts.onShown) opts.onShown(false); // another frame warned
          return;
        }
        deliver();
      });
    } catch (e) {
      const shown = showToast(message, kind, ctx, opts);
      if (opts && opts.onShown) opts.onShown(shown);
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

  // A block-level rule matched after the submission was already handed to
  // the site (a per-identifier decision can only fire after the scan).
  // The record is honest — warned — and so is the wording: clearing the
  // input cannot take back File objects the page already holds.
  function bestEffortMessage(total, names) {
    const what = total
      ? `${total} identifier${total === 1 ? '' : 's'} (${names.join(', ')}) detected`
      : 'sensitive information';
    return `Shadow AI Monitor: ${what} detected after the submission was sent. The selected files were cleared from the page where possible, but the site may still hold them. Per-identifier blocking is best-effort; "Block the upload" is the action that stops before any content is read.`;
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
    // Long pastes are scanned for their first 1 MiB (P3-5: the renderer
    // must not be pinned by a hostile paste). The cap must not become a
    // bypass: identifiers padded beyond the window are invisible to the
    // scan, so an oversize submission is never silently allowed or audited
    // — it is at least a warn (recorded and shown), and when the policy
    // blocks any identifier class an uninspectable paste fails closed to
    // block. The toast says the text was only partly checked. The bytes
    // figure still describes the whole submission.
    const oversize = text.length > MAX_PASTE_CHARS;
    const scanned = oversize ? text.slice(0, MAX_PASTE_CHARS) : text;
    const { counts, total, strongCounts, strongTotal } = SR.scanPII(scanned);
    if (!total && !forcedBlock && !oversize) return;
    const names = Object.keys(counts);
    // The bytes figure describes the whole submission, not the scanned
    // window (a collector comparing bytes against counts must not be told
    // the text ended at the scan cap).
    const bytes = new TextEncoder().encode(text).length;
    let action = forcedBlock ? 'block' : SR.effectiveAction(policy, host, names);
    if (oversize && action !== 'block') {
      // An unread tail cannot be inspected. Under a policy that blocks any
      // identifier class, fail closed (block); otherwise it is at least a
      // warn so an oversize paste never slips through as allow/audit.
      const blockedClasses = Object.keys((policy && policy.perClass) || {})
        .filter((cls) => policy.perClass[cls] === 'block');
      const blocksUnseen = SR.actionFor(policy, host, blockedClasses) === 'block';
      action = SR.strictestAction(action, blocksUnseen ? 'block' : 'warn');
    }
    if (action === 'block') prevent();
    const event = report(type, outcome(action), counts, bytes, {
      strongIdentifiers: strongTotal,
      strongClasses: strongCounts,
    });
    const partialNote = oversize
      ? ' Only the first 1 MiB of the submission was checked on-device.'
      : '';
    if (forcedBlock) {
      toast(startingMessage(total, names) + partialNote, 'block', {
        action: 'blocked',
        classes: counts,
        bytes,
        eventId: event && event.eventId,
        contestable: false,
      });
    } else if (action !== 'allow' && action !== 'audit') {
      toast(messageFor(action, total, names) + partialNote, action, {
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
      // Fail closed only when the submission could need enforcement (P3-4).
      // Scanning needs no policy, and blocking is content-conditional
      // (P3-1): a paste with no detected identifier — and not oversize — is
      // never acted on under any policy, so cancelling it would stop the
      // user's submission and inflate the block record for nothing. Files
      // (an upload-wide decision) and anything the scan flags still fail
      // closed. The scan must also run under the user's real detection
      // scope, not the upgrade default: until the detection configuration
      // has loaded, an off-default identifier (an SSN under a US-only
      // scope) would look harmless here and slip through — so the early
      // path waits for both the policy and the detection settings.
      const prescan = clipFiles.length || !SR.detectionReady()
        ? null
        : SR.scanPII(text);
      if (!(prescan && prescan.total === 0 && text.length <= MAX_PASTE_CHARS)) {
        stopEvent(e);
        pendingSubmissions.push({ kind: 'paste', files: clipFiles, text });
        return;
      }
      handleText('paste', text, () => {}, {});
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
    // Identifies the submission across every event it produces (at most
    // two: the settled report and a late-block addendum). Minted once,
    // here, where the submission begins; collectors correlate by
    // (deviceId, submissionId), not by event ordering.
    const submissionId = SR.newId();
    if (input && decided === 'block') {
      try { input.value = ''; } catch (err) { /* detached input */ }
    }

    // The site-level decision goes out BEFORE any content is read (2026-12-21
    // recheck, item 1): the scan reads files one at a time, an image's OCR
    // can run for up to SR.OCR_TIMEOUT_MS each, and waiting for it left a
    // blocked upload unacknowledged while a warn could appear long after
    // the site already had the file. The decision toast is still one warn
    // among others in the tab — it goes through the worker's one-per-tab
    // gate and the 8-second throttle, because a warn already on screen from
    // moments ago IS the timely warning, and replacing it would take its
    // contest link away. What may not happen is the old delay: the pending
    // state below shows the decision as soon as the gate answers, and if
    // the scan finished first (a text CSV takes milliseconds) the complete
    // toast — final counts and the escape hatch — is handed to that same
    // callback instead of being lost to the race.
    const token = {};
    let toastShown = false;
    let finalToast = null; // { message, kind, ctx } once settle has run
    if (decided === 'block' || decided === 'warn') {
      toast(
        forcedBlock ? startingMessage(0, []) : messageFor(decided, 0, []),
        decided,
        null,
        { token, live: () => finalToast, onShown: (shown) => { if (shown) toastShown = true; } }
      );
    }

    // One overall scan budget per upload: whatever the scan has counted by
    // the deadline is reported and the files it never reached are counted
    // unscanned; a page that leaves earlier settles the same way at once
    // (pagehide). `mode` — 'scan' resolves normally (escalation still
    // possible); 'budget' and 'pagehide' report the decided action with
    // what is known and never re-toast.
    let reported = false;
    let reportedAction = null;
    let snapshotAtReport = null;
    let lateHandled = false;
    let timer = null;
    let snapshot = null;
    // Whether this submission was actually stopped at the event: a block
    // decided synchronously (upload-wide) or a cold-start capture stop.
    // Per-class escalation after the scan CANNOT un-send what the page
    // already received — clearing the input takes back the file objects
    // the page handed over at best — so such a submission is reported as
    // warned (best-effort enforcement), never as blocked.
    const stopped = decided === 'block' || forcedBlock;
    function settle(mode) {
      if (reported) return;
      reported = true;
      pendingUploads.delete(entry);
      if (timer) { clearTimeout(timer); timer = null; }
      // What the scan has counted so far. null when nothing ran: scanning
      // is off, or the scan promise rejected wholesale.
      const snap = snapshot;
      snapshotAtReport = snap;
      const classes = (snap && snap.classes) || {};
      const names = Object.keys(classes);
      const total = (snap && snap.total) || 0;
      let action = decided;
      if (total && input && !forcedBlock) {
        // Found matches are enforced whatever settled this report: a
        // block-level class already in the snapshot decides the action
        // here too — gating escalation on a clean full-scan resolution was
        // how a CSV beside a slow image escaped its block rule when the
        // budget fired first. (Drops and pasted files have no input to
        // clear and cannot be withdrawn, so their action stays the
        // size-only decision and the scan only enriches the report.)
        action = SR.uploadScanDecision(policy, host, names);
        if (action === 'block') {
          try { input.value = ''; } catch (err) { /* detached input */ }
        }
      }
      // The enforcement record must not claim more than happened: a block
      // reached after the site already received the submission is
      // best-effort (the input was cleared, the File objects may still be
      // held) and is recorded as warned.
      reportedAction = action;
      const effectiveOutcome = action === 'block' && !stopped ? 'warned' : outcome(action);
      const event = report(type, effectiveOutcome, classes, bytes, Object.assign(
        snap
          ? {
              scannedBytes: snap.scannedBytes || 0,
              // Files the scan never reached (still pending at the deadline,
              // or the page left) count as unscanned: leaving early shrinks
              // coverage visibly, never silently.
              unscannedFiles: (snap.unscannedFiles || 0) + (snap.pendingFiles || 0),
              strongIdentifiers: snap.strongTotal || 0,
              strongClasses: snap.strongCounts || {},
            }
          : {},
        { submissionId }
      ));
      if (action !== 'allow' && action !== 'audit') {
        const bestEffort = action === 'block' && !stopped;
        const message = forcedBlock
          ? startingMessage(total, names)
          : bestEffort
            ? bestEffortMessage(total, names)
            : messageFor(action, total, names);
        const kind = bestEffort ? 'warn' : action;
        const ctx = {
          action: effectiveOutcome,
          classes,
          bytes,
          eventId: event && event.eventId,
          contestable: !forcedBlock,
        };
        if (toastShown) {
          // An update completes the toast shown for this submission: it
          // carries the final counts and the escape hatch. An escalation
          // to block is new information and always shows; a same-action
          // refresh only touches a toast still on screen — unless this
          // submission's own decision toast has since retired and the
          // screen is clear, in which case the completion (the only toast
          // that carries the false-positive link) is shown once
          // (showToast's `resurrect`).
          toast(message, kind, ctx, {
            token,
            update: true,
            force: action !== decided,
            resurrect: toastShown,
          });
        } else {
          // The decision toast never went on screen: either the gate round
          // trip is still in flight (the callback will read `finalToast`
          // and show the complete toast), or it was gated/throttled away —
          // a warn for this tab is already visible or just was, and the
          // event still carries the counts. Nothing is resurrected.
          finalToast = { message, kind, ctx };
        }
      }
      return event;
    }
    // The report went out on the budget with what was known; the scan
    // keeps running past it. A block-level match found after that is still
    // enforced where it can be — the input is cleared — and recorded, as a
    // second and final event for this submission carrying only what the
    // scan found after the report: delta per-class counts (a collector
    // summing per-class counts across events must not double-count what
    // the first event already carried), delta scanned bytes, and no new
    // unscanned files (the first event already claimed those). It is
    // recorded as warned — the submission was not stopped, and clearing
    // the input cannot un-send it. Once: further matches ride on the same
    // enforcement, not on more events.
    function escalateLate(snap) {
      if (!reported || lateHandled || !input || forcedBlock) return;
      const classes = (snap && snap.classes) || {};
      if (!(snap && snap.total) ||
          SR.uploadScanDecision(policy, host, Object.keys(classes)) !== 'block') return;
      if (reportedAction === 'block') return;
      lateHandled = true;
      try { input.value = ''; } catch (err) { /* detached input */ }
      const before = (snapshotAtReport && snapshotAtReport.classes) || {};
      const beforeStrong = (snapshotAtReport && snapshotAtReport.strongCounts) || {};
      const delta = {};
      let deltaTotal = 0;
      for (const [klass, n] of Object.entries(classes)) {
        const added = Number(n) - Number(before[klass] || 0);
        if (added > 0) { delta[klass] = added; deltaTotal += added; }
      }
      const deltaStrong = {};
      let deltaStrongTotal = 0;
      for (const [klass, n] of Object.entries(snap.strongCounts || {})) {
        const added = Number(n) - Number(beforeStrong[klass] || 0);
        if (added > 0) { deltaStrong[klass] = added; deltaStrongTotal += added; }
      }
      const event = report(type, 'warned', delta, bytes, {
        // Reported as warned, not blocked: like the settled report, this
        // escalation ran after the site already received the submission —
        // clearing the input is best-effort, never an un-send.
        // Delta here too: the bytes scanned after the report. The first
        // event already carried the bytes read by then — sending the
        // absolute total would have a collector that sums events across
        // one submission count the same bytes twice.
        scannedBytes: Math.max(
          0,
          (snap.scannedBytes || 0) - ((snapshotAtReport && snapshotAtReport.scannedBytes) || 0)
        ),
        // Nothing can become newly unscanned after the report: every file
        // the scan had not reached by then was already claimed by the
        // first event (pending files are counted conservatively as
        // unscanned), and a file's outcome never changes back. The
        // absolute total would double-count those same files.
        unscannedFiles: 0,
        strongIdentifiers: deltaStrongTotal,
        strongClasses: deltaStrong,
        submissionId,
      });
      if (event) {
        toast(
          bestEffortMessage(deltaTotal, Object.keys(delta)),
          'warn',
          { action: 'warned', classes: delta, bytes, eventId: event.eventId, contestable: true },
          { token, update: true, force: true }
        );
      }
    }
    const entry = { settle };

    if (!policy.uploadScan || typeof SR.scanFiles !== 'function') {
      // Scanning disabled or deferred: size-only report and toast.
      settle('scan');
      return;
    }
    pendingUploads.add(entry);
    const budgetMs = Math.max(1, Number(SR.UPLOAD_SCAN_BUDGET_MS) || UPLOAD_SCAN_BUDGET_MS);
    try {
      timer = setTimeout(() => { timer = null; settle('budget'); }, budgetMs);
    } catch (e) { /* timers unavailable: pagehide still settles the entry */ }
    SR.scanFiles(files, {
      onProgress: (snap) => {
        snapshot = snap;
        // Found matches are enforced the moment the scan surfaces them: a
        // block-level class cannot queue behind a slow file still being
        // read, when the site may submit the moment a file is chosen.
        if (input && !forcedBlock && snap.total &&
            SR.uploadScanDecision(policy, host, Object.keys(snap.classes)) === 'block') {
          try { input.value = ''; } catch (err) { /* detached input */ }
        }
        escalateLate(snap);
      },
    }).then(
      (scan) => {
        snapshot = scan; // the final aggregate: nothing is pending any more
        settle('scan');
        escalateLate(scan);
      },
      () => settle('scan') // scan failed: size-only report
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
      // Same fail-closed rule as pastes: a file-less drop whose scan finds
      // nothing (and that is not oversize) needs no enforcement decision
      // under any policy and flows without being cancelled — once the
      // detection settings have loaded (see the paste path).
      const prescan = files.length || !SR.detectionReady()
        ? null
        : SR.scanPII(text);
      if (!(prescan && prescan.total === 0 && text.length <= MAX_PASTE_CHARS)) {
        stopEvent(e);
        pendingSubmissions.push({ kind: 'drop', files, text });
        return;
      }
      handleText('drop', text, () => {}, {});
      return;
    }
    handleDropData(files, text, () => stopEvent(e));
  }

  // ---- file input -------------------------------------------------------
  // The browser fires `input` and then `change` for one file selection; a
  // site that reads files in an `input` handler would otherwise receive
  // them before any block decision. Both events are intercepted with the
  // same handler and deduplicated by the selected File objects: the first
  // event (`input`) is acted on and the trailing `change` carrying the
  // same files meets the same decision — stopped when the input was
  // stopped — while a browser (or scripted flow) that fires `change`
  // alone, or a new selection with fresh File objects, is still handled.
  const inputHandled = new WeakMap(); // input -> { files, decided } acted on via `input`

  function onFileInputChange(e) {
    if (!e || e.isTrusted !== true) return;
    const input = e.target;
    if (!input || input.tagName !== 'INPUT' || input.type !== 'file') return;
    const files = Array.from(input.files || []);
    if (!files.length) return;
    if (e.type === 'input') {
      // The paired `change` for this selection will carry the same File
      // objects; remember the selection so it can be given the same fate.
      inputHandled.set(input, { files, decided: null });
    } else {
      const prior = inputHandled.get(input);
      inputHandled.delete(input);
      if (prior && prior.files.length === files.length &&
          prior.files.every((f, i) => f === files[i])) {
        // The same selection, already handled via `input`. The browser
        // still dispatches this `change` to the page's own listeners, so
        // it must meet the same decision: stop it exactly when the input
        // event was stopped.
        if (prior.decided === 'block') stopEvent(e);
        return;
      }
    }
    let bytes = 0;
    for (const f of files) bytes += f.size || 0;
    if (!policyReady) {
      // Fail closed: the selection is stopped and cleared, and the marker
      // records the forced block so the trailing change is stopped too.
      const marker = inputHandled.get(input);
      if (marker) marker.decided = 'block';
      stopEvent(e);
      try { input.value = ''; } catch (err) { /* detached input */ }
      pendingSubmissions.push({ kind: 'change', files, bytes, input });
      return;
    }
    const action = SR.uploadDecision(policy, host);
    {
      const marker = inputHandled.get(input);
      if (marker) marker.decided = action;
    }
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
      try { root.addEventListener('input', onFileInputChange, true); } catch (e) { /* ignore */ }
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
  // `input` fires before `change` for a file selection; intercepting both
  // (deduplicated by the selected File objects) means a site that reads
  // files in an `input` handler cannot receive them ahead of the block
  // decision either.
  window.addEventListener('input', onFileInputChange, true);
  // A page that leaves while an upload's scan is still running still
  // reports that upload (2026-12-21 recheck, item 1): the site-level
  // decision and whatever the scan has counted so far, with the files it
  // never reached counted unscanned. Text submissions are judged
  // synchronously and were never at risk. capture phase, so the report is
  // not lost to a page stopping its own propagation.
  window.addEventListener('pagehide', () => {
    for (const entry of Array.from(pendingUploads)) {
      try { entry.settle('pagehide'); } catch (e) { /* never break unload */ }
    }
  }, true);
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
