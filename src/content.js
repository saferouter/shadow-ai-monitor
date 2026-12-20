/*
 * Shadow AI Monitor — content script (isolated world).
 *
 * Runs only on registry sites. Watches SUBMISSIONS (paste, file drop, file
 * input), never mere visits. Counts identifiers on-device, applies policy,
 * optionally prevents the submission, and reports metadata to the service
 * worker. It never reads or stores the submitted content.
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
    chrome.runtime.sendMessage({ type: 'sam:policy-request' }, (resp) => {
      if (!resp || !resp.policy) return;
      policy = SR.mergePolicy(SR.defaultPolicy(), resp.policy);
      if (!visitReported && policy.reportVisits) {
        visitReported = true;
        report('visit', 'allowed', {}, 0);
      }
    });
  }
  refreshPolicy();
  setInterval(refreshPolicy, 5 * 60 * 1000);

  function toast(message, kind) {
    try {
      let el = document.getElementById('sam-toast');
      const now = Date.now();
      // Throttle repeats, but a block must always be shown.
      if (kind !== 'block' && el && now - Number(el.dataset.at || 0) < 8000) return;
      if (!el) {
        el = document.createElement('div');
        el.id = 'sam-toast';
        el.style.cssText =
          'position:fixed;left:16px;bottom:16px;z-index:2147483647;max-width:360px;' +
          'background:#111827;color:#e5e7eb;border:1px solid ' + (kind === 'block' ? '#ef4444' : '#f59e0b') + ';' +
          'border-radius:10px;padding:12px 14px;font:13px/1.45 system-ui,sans-serif;' +
          'box-shadow:0 8px 24px rgba(0,0,0,.35);';
        (document.body || document.documentElement).appendChild(el);
      }
      el.dataset.at = String(now);
      el.textContent = message;
      el.style.display = 'block';
      setTimeout(() => { el.style.display = 'none'; }, 8000);
    } catch (e) { /* page protections: never break the page */ }
  }

  function report(type, action, classes, bytes) {
    chrome.runtime.sendMessage({
      type: 'sam:event',
      event: SR.buildEvent({
        site: host,
        app: app.name,
        type,
        action,
        classes,
        bytes,
      }),
    });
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

  // ---- paste of text ----------------------------------------------------
  document.addEventListener('paste', (e) => {
    let text = '';
    try { text = (e.clipboardData && e.clipboardData.getData('text/plain')) || ''; } catch (err) { return; }
    if (!text) return;
    const { counts, total } = SR.countMatches(text);
    if (!total) return;
    const classes = Object.keys(counts);
    const action = SR.effectiveAction(policy, host, classes);
    if (action === 'block') {
      e.preventDefault();
      e.stopPropagation();
    }
    if (action !== 'allow' && action !== 'audit') toast(messageFor(action, total, classes), action);
    report('paste', outcome(action), counts, new TextEncoder().encode(text).length);
  }, true);

  // ---- file drop --------------------------------------------------------
  document.addEventListener('drop', (e) => {
    let files = 0;
    let bytes = 0;
    try {
      const list = (e.dataTransfer && e.dataTransfer.files) || [];
      files = list.length;
      for (const f of list) bytes += f.size || 0;
    } catch (err) { return; }
    if (!files) return;
    const action = SR.uploadDecision(policy, host);
    if (action === 'block') {
      e.preventDefault();
      e.stopPropagation();
    }
    if (action !== 'allow' && action !== 'audit') toast(messageFor(action, 0, []), action);
    report('drop', outcome(action), {}, bytes);
  }, true);

  // ---- file input -------------------------------------------------------
  document.addEventListener('change', (e) => {
    const input = e.target;
    if (!input || input.tagName !== 'INPUT' || input.type !== 'file') return;
    const files = input.files || [];
    if (!files.length) return;
    let bytes = 0;
    for (const f of files) bytes += f.size || 0;
    const action = SR.uploadDecision(policy, host);
    if (action === 'block') {
      try { input.value = ''; } catch (err) {}
      e.stopPropagation();
    }
    if (action !== 'allow' && action !== 'audit') toast(messageFor(action, 0, []), action);
    report('upload', outcome(action), {}, bytes);
  }, true);
})();
