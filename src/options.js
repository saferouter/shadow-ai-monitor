/* Shadow AI Monitor — options page. */
(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const status = $('status');

  function parseJson(text, field) {
    if (!text.trim()) return {};
    const value = JSON.parse(text);
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error(`${field} must be a JSON object`);
    }
    return value;
  }

  async function load() {
    // Administrators push policy via chrome.storage.managed; when present it
    // overrides local settings, so lock the UI.
    let managed = null;
    try {
      managed = await chrome.storage.managed.get(null);
    } catch (e) { /* managed storage unavailable */ }
    const isManaged = managed && Object.keys(managed).length > 0;
    if (isManaged) {
      document.getElementById('managedNotice').style.display = 'block';
      for (const id of ['endpoint', 'token', 'policyUrl', 'defaultAction', 'uploadAction', 'uploadScan', 'perSite', 'perClass', 'save', 'reset']) {
        document.getElementById(id).disabled = true;
      }
    }
    const { policyOverrides } = await chrome.storage.local.get('policyOverrides');
    const p = window.SR.mergePolicy(window.SR.defaultPolicy(), policyOverrides || {});
    $('endpoint').value = p.governance.endpoint;
    $('token').value = p.governance.token;
    $('policyUrl').value = p.governance.policyUrl;
    $('defaultAction').value = p.defaultAction;
    $('uploadAction').value = p.uploadAction;
    $('uploadScan').checked = p.uploadScan !== false;
    $('perSite').value = Object.keys(p.perSite).length ? JSON.stringify(p.perSite, null, 2) : '';
    $('perClass').value = Object.keys(p.perClass).length ? JSON.stringify(p.perClass, null, 2) : '';
  }

  $('save').addEventListener('click', async () => {
    try {
      const endpoint = $('endpoint').value.trim();
      const policyUrl = $('policyUrl').value.trim();
      for (const [value, field] of [[endpoint, 'Event endpoint'], [policyUrl, 'Remote policy URL']]) {
        if (value && !/^https:\/\//i.test(value)) throw new Error(`${field} must be an https:// URL`);
      }
      const overrides = {
        defaultAction: $('defaultAction').value,
        uploadAction: $('uploadAction').value,
        uploadScan: $('uploadScan').checked,
        perSite: parseJson($('perSite').value, 'per-site overrides'),
        perClass: parseJson($('perClass').value, 'per-identifier overrides'),
        governance: {
          endpoint,
          token: $('token').value,
          policyUrl,
        },
      };
      await chrome.storage.local.set({ policyOverrides: overrides });
      status.textContent = 'Saved. Reload open AI tabs to pick it up.';
      setTimeout(() => { status.textContent = ''; }, 4000);
    } catch (e) {
      status.textContent = String(e.message || e);
      status.style.color = '#ef4444';
    }
  });

  $('reset').addEventListener('click', async () => {
    await chrome.storage.local.remove('policyOverrides');
    await load();
    status.textContent = 'Reset.';
    setTimeout(() => { status.textContent = ''; }, 3000);
  });

  load();
})();
