/* Shadow AI Monitor — popup: mode, summary, and pipeline diagnostics. */
(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);

  function render() {
    // The effective policy comes from the service worker (defaults + local
    // + managed + remote), so the popup reflects what is actually enforced.
    chrome.runtime.sendMessage({ type: 'sam:policy-request' }, (resp) => {
      const p = resp && resp.policy
        ? window.SR.mergePolicy(window.SR.defaultPolicy(), resp.policy)
        : window.SR.defaultPolicy();
      const governed = window.SR.isGoverned(p);
      const mode = $('mode');
      mode.textContent = governed ? 'governed' : 'local';
      mode.className = 'mode ' + (governed ? 'governed' : 'local');
      $('summary').textContent = governed
        ? `Reporting to ${p.governance.endpoint}. Default action: ${p.defaultAction}.`
        : `No governance system configured: warnings stay on this device. Default action: ${p.defaultAction}.`;

      // Diagnostics: the persisted queue is the source of truth for depth
      // (it survives worker restarts); health comes from the last flush.
      chrome.storage.local.get(['eventQueue', 'reporterHealth'], ({ eventQueue, reporterHealth }) => {
        const depth = (eventQueue || []).length;
        if (governed) {
          $('queue').textContent = depth
            ? `${depth} event${depth === 1 ? '' : 's'} waiting`
            : 'empty';
        } else {
          $('queue').textContent = '— (local-only)';
        }
        // Events the collector refused outright (bad auth, too large) are
        // dead-lettered; surface the count so the loss is never silent.
        const droppedTotal = (reporterHealth && reporterHealth.droppedTotal) || 0;
        $('droppedRow').style.display = droppedTotal > 0 ? 'flex' : 'none';
        $('dropped').textContent = String(droppedTotal);
        const flush = $('flush');
        if (reporterHealth && reporterHealth.lastFlushAt) {
          const when = new Date(reporterHealth.lastFlushAt);
          flush.textContent = `${reporterHealth.lastFlushOk ? 'ok' : 'FAILED'} · ${when.toLocaleTimeString()}`;
          flush.className = reporterHealth.lastFlushOk ? 'ok' : 'bad';
          if (!reporterHealth.lastFlushOk && reporterHealth.lastError) flush.title = reporterHealth.lastError;
        } else {
          flush.textContent = governed ? 'not yet' : '—';
          flush.className = '';
        }
        $('version').textContent = `v${window.SR.VERSION}`;
        $('flushBtn').style.display = governed ? 'block' : 'none';
      });
    });
  }

  $('flushBtn').addEventListener('click', () => {
    $('flushBtn').disabled = true;
    chrome.runtime.sendMessage({ type: 'sam:flush' }, () => {
      $('flushBtn').disabled = false;
      render();
    });
  });

  $('open').addEventListener('click', () => chrome.runtime.openOptionsPage());
  render();
})();
