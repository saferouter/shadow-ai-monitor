/* Shadow AI Monitor — popup. */
(function () {
  'use strict';
  chrome.storage.local.get('policyOverrides', ({ policyOverrides }) => {
    const p = window.SR.mergePolicy(window.SR.defaultPolicy(), policyOverrides || {});
    const governed = window.SR.isGoverned(p);
    const mode = document.getElementById('mode');
    mode.textContent = governed ? 'governed' : 'local';
    mode.className = 'mode ' + (governed ? 'governed' : 'local');
    document.getElementById('summary').textContent = governed
      ? `Reporting to ${p.governance.endpoint}. Default action: ${p.defaultAction}.`
      : `No governance system configured: warnings stay on this device. Default action: ${p.defaultAction}.`;
  });
  document.getElementById('open').addEventListener('click', () => chrome.runtime.openOptionsPage());
})();
