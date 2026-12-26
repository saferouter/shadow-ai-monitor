/* Shadow AI Monitor — first-run onboarding.
 *
 * Plain language, one screen: what is watched, what is looked for, what
 * happens on a detection, what stays local, what can leave, and what can
 * never be seen. No jargon; the deep configuration lives in settings.
 */
(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);

  $('version').textContent = `v${(window.SR && window.SR.VERSION) || ''}`;
  $('appCount').textContent = String(
    (window.SR && Array.isArray(window.SR.REGISTRY) && window.SR.REGISTRY.length) || 0
  );

  const openSettings = () => {
    if (chrome.runtime.openOptionsPage) chrome.runtime.openOptionsPage();
    else window.location.href = 'options.html';
  };
  $('openSettings').addEventListener('click', (e) => { e.preventDefault(); openSettings(); });
  $('configure').addEventListener('click', openSettings);

  // Mark the tour as seen so it is never repeated, then close.
  $('start').addEventListener('click', async () => {
    try { await chrome.storage.local.set({ onboardedAt: Date.now() }); } catch (e) { /* non-browser */ }
    if (typeof window !== 'undefined' && window.close) window.close();
  });
})();
