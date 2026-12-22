/* Shadow AI Monitor — options page. */
(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const status = $('status');
  // Branding footer: the installed version, straight from the manifest.
  $('appVersion').textContent = `Version ${chrome.runtime.getManifest().version}`;

  function parseJson(text, field) {
    if (!text.trim()) return {};
    const value = JSON.parse(text);
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error(`${field} must be a JSON object`);
    }
    return value;
  }

  // Optional host permissions for exactly the configured origins. With
  // them, the service worker's cross-origin fetches bypass CORS entirely
  // (works against any collector, e.g. behind a corporate proxy). Without
  // them, requests use ordinary CORS — the reference collector sends
  // permissive headers, so delivery usually still works (limited mode,
  // visible in the popup). Nothing is ever granted for other sites.
  function originsFor(urls) {
    const out = new Set();
    for (const u of urls) {
      if (!u) continue;
      try {
        const origin = new URL(u).origin;
        if (origin.startsWith('https:') || origin.startsWith('http:')) out.add(origin + '/*');
      } catch (e) { /* validation already rejected malformed URLs */ }
    }
    return [...out];
  }

  function validateHttps(value, field) {
    if (!value) return '';
    let u;
    try { u = new URL(value); } catch (e) { throw new Error(`${field} must be a valid https:// URL`); }
    if (u.protocol !== 'https:') throw new Error(`${field} must be a valid https:// URL`);
    return value;
  }

  async function revokeStaleAccess(keepOrigins) {
    if (!chrome.permissions || !chrome.permissions.getAll || !chrome.permissions.remove) return;
    try {
      const all = await chrome.permissions.getAll();
      const keep = new Set(keepOrigins);
      const stale = (all.origins || []).filter((o) => !keep.has(o));
      if (stale.length) await chrome.permissions.remove({ origins: stale });
    } catch (e) { /* permissions API unavailable */ }
  }

  async function requestSiteAccess(urls) {
    const origins = originsFor(urls);
    if (!origins.length || !chrome.permissions || !chrome.permissions.request) return null;
    try {
      return await chrome.permissions.request({ origins });
    } catch (e) {
      return false; // prompt declined or unavailable: limited mode
    }
  }

  // The effective policy (managed takes precedence) — also used by the
  // grant button, which must work even when the managed lock disables the
  // settings form: granting site access is not a policy change.
  async function configuredEndpoints() {
    let managed = null;
    try {
      managed = await chrome.storage.managed.get(null);
    } catch (e) { /* managed storage unavailable */ }
    const { policyOverrides } = await chrome.storage.local.get('policyOverrides');
    let p = window.SR.mergePolicy(window.SR.defaultPolicy(), policyOverrides || {});
    if (managed && Object.keys(managed).length) {
      p = window.SR.mergePolicy(p, managed);
    }
    return [p.governance.endpoint, p.governance.enrollmentUrl, p.governance.policyUrl];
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
      for (const id of ['endpoint', 'token', 'enrollmentToken', 'enrollmentUrl', 'policyUrl', 'defaultAction', 'uploadAction', 'uploadScan', 'perSite', 'perClass', 'save', 'reset']) {
        document.getElementById(id).disabled = true;
      }
    }
    const { policyOverrides } = await chrome.storage.local.get('policyOverrides');
    const p = window.SR.mergePolicy(window.SR.defaultPolicy(), policyOverrides || {});
    $('endpoint').value = p.governance.endpoint;
    $('token').value = p.governance.token;
    $('enrollmentToken').value = p.governance.enrollmentToken;
    $('enrollmentUrl').value = p.governance.enrollmentUrl;
    $('policyUrl').value = p.governance.policyUrl;
    $('defaultAction').value = p.defaultAction;
    $('uploadAction').value = p.uploadAction;
    $('uploadScan').checked = p.uploadScan !== false;
    $('perSite').value = Object.keys(p.perSite).length ? JSON.stringify(p.perSite, null, 2) : '';
    $('perClass').value = Object.keys(p.perClass).length ? JSON.stringify(p.perClass, null, 2) : '';
    window.__samOptionsLoaded = true;
  }

  $('save').addEventListener('click', async () => {
    try {
      const endpoint = validateHttps($('endpoint').value.trim(), 'Event endpoint');
      const enrollmentUrl = validateHttps($('enrollmentUrl').value.trim(), 'Enrollment URL');
      const policyUrl = validateHttps($('policyUrl').value.trim(), 'Remote policy URL');
      const overrides = {
        defaultAction: $('defaultAction').value,
        uploadAction: $('uploadAction').value,
        uploadScan: $('uploadScan').checked,
        perSite: parseJson($('perSite').value, 'per-site overrides'),
        perClass: parseJson($('perClass').value, 'per-identifier overrides'),
        governance: {
          endpoint,
          token: $('token').value,
          enrollmentToken: $('enrollmentToken').value,
          enrollmentUrl,
          policyUrl,
        },
      };
      await chrome.storage.local.set({ policyOverrides: overrides });
      const granted = await requestSiteAccess([endpoint, enrollmentUrl, policyUrl]);
      await revokeStaleAccess(originsFor([endpoint, enrollmentUrl, policyUrl]));
      status.style.color = '';
      if (granted === true) {
        status.textContent = 'Saved with site access (full mode). Reload open AI tabs to pick it up.';
      } else if (granted === false && (endpoint || policyUrl)) {
        status.textContent = 'Saved in limited mode: delivery relies on the collector sending permissive CORS headers. "Grant site access" below enables full mode.';
      } else {
        status.textContent = 'Saved. Reload open AI tabs to pick it up.';
      }
      setTimeout(() => { status.textContent = ''; }, 6000);
    } catch (e) {
      status.textContent = String(e.message || e);
      status.style.color = '#ef4444';
    }
  });

  // Works even when the managed lock disables the form: granting site
  // access for the (admin-pushed) destinations is a browser permission,
  // not a policy change.
  $('grant').addEventListener('click', async () => {
    try {
      const granted = await requestSiteAccess(await configuredEndpoints());
      status.style.color = '';
      if (granted === true) {
        status.textContent = 'Site access granted (full mode).';
      } else if (granted === false) {
        status.textContent = 'Not granted: delivery stays in limited mode (collector CORS).';
      } else {
        status.textContent = 'No destinations configured.';
      }
      setTimeout(() => { status.textContent = ''; }, 6000);
    } catch (e) {
      status.textContent = String(e.message || e);
      status.style.color = '#ef4444';
    }
  });

  $('reset').addEventListener('click', async () => {
    await chrome.storage.local.remove('policyOverrides');
    await revokeStaleAccess([]);
    await load();
    status.textContent = 'Reset.';
    setTimeout(() => { status.textContent = ''; }, 3000);
  });

  load();
})();
