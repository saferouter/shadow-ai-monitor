/* Shadow AI Monitor — options page. */
(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const status = $('status');
  const grantBtn = $('grant');
  // The Grant click needs preloaded destinations to stay inside the user
  // gesture; keep it disabled until the initial discovery has completed.
  grantBtn.disabled = true;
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
        if (!window.SR.isEndpointUrl(u)) continue;
        const origin = new URL(u).origin;
        if (origin.startsWith('https:') || origin.startsWith('http:')) out.add(origin + '/*');
      } catch (e) { /* validation already rejected malformed URLs */ }
    }
    return [...out];
  }

  function validateEndpoint(value, field) {
    if (!value) return '';
    if (!window.SR.isEndpointUrl(value)) {
      throw new Error(`${field} must be https:// (plain http is accepted only on localhost for development)`);
    }
    return value;
  }

  function permissionError(e) {
    return String((e && e.message) || e || 'permission request failed');
  }

  // Open the stored governance secrets. An absent record is an empty
  // object; a sealed record that cannot be opened is a distinct failure —
  // treating it as "no secrets" would make the next Save overwrite the
  // stored tokens (including fields the form does not edit, such as
  // policyToken) with blanks.
  async function openStoredSecrets(raw) {
    const sealed = Boolean(raw && typeof raw === 'object' && raw.v === 1);
    let opened = null;
    let threw = false;
    try {
      opened = await window.SR.openValue(raw);
    } catch (e) {
      threw = true;
    }
    if (threw || (sealed && (!opened || typeof opened !== 'object' || Array.isArray(opened)))) {
      return { ok: false, secrets: {} };
    }
    return {
      ok: true,
      secrets: opened && typeof opened === 'object' && !Array.isArray(opened) ? opened : {},
    };
  }

  async function recordPermissionHealth(result) {
    const record = Object.assign({ at: new Date().toISOString() }, result);
    try {
      await chrome.storage.local.set({ permissionHealth: record });
    } catch (e) { /* diagnostics are best-effort */ }
    return record;
  }

  // Remove optional origins that are not in keepOrigins. getAll() also
  // includes the manifest's required content-script site matches — those
  // are filtered out and must never be passed to permissions.remove().
  async function revokeStaleAccess(keepOrigins) {
    if (!chrome.permissions || !chrome.permissions.getAll || !chrome.permissions.remove) {
      return { ok: true, skipped: true, removed: [] };
    }
    let manifest;
    try {
      manifest = chrome.runtime && chrome.runtime.getManifest
        ? chrome.runtime.getManifest()
        : null;
      if (!manifest) throw new Error('extension manifest unavailable');
    } catch (e) {
      const error = `could not read extension permissions metadata: ${permissionError(e)}`;
      await recordPermissionHealth({ ok: false, error, failed: [] });
      return { ok: false, error };
    }
    let stale;
    try {
      const all = await chrome.permissions.getAll();
      stale = window.SR.removableOriginPatterns(
        (all && all.origins) || [], keepOrigins, manifest
      );
    } catch (e) {
      const error = `could not list permissions: ${permissionError(e)}`;
      await recordPermissionHealth({ ok: false, error, failed: [] });
      return { ok: false, error };
    }
    if (!stale.length) {
      await recordPermissionHealth({ ok: true, removed: [], failed: [] });
      return { ok: true, removed: [] };
    }
    let removed;
    try {
      removed = await chrome.permissions.remove({ origins: stale });
    } catch (e) {
      const error = `could not remove stale site access: ${permissionError(e)}`;
      await recordPermissionHealth({ ok: false, error, failed: stale });
      return { ok: false, error, failed: stale };
    }
    if (removed !== true) {
      // A concurrent cleanup (background reconciliation) may have already
      // removed them; only report failure if they are still present.
      let remaining = stale;
      try {
        const after = await chrome.permissions.getAll();
        const present = new Set((after && after.origins) || []);
        remaining = stale.filter((o) => present.has(o));
      } catch (e) { /* keep the attempted origins as failed */ }
      if (remaining.length) {
        const error = `Chrome did not remove stale site access: ${remaining.join(', ')}`;
        await recordPermissionHealth({ ok: false, error, failed: remaining });
        return { ok: false, error, failed: remaining };
      }
    }
    await recordPermissionHealth({ ok: true, removed: stale, failed: [] });
    return { ok: true, removed: stale };
  }

  // Call chrome.permissions.request() synchronously. Chrome only displays
  // the prompt when the request is made inside the click's user gesture, so
  // click handlers call this before any awaited operation. Resolves to a
  // status object so an API failure is distinguishable from a user denial.
  function requestOrigins(origins) {
    const list = [...new Set(origins || [])];
    if (!list.length) return Promise.resolve({ status: 'none' });
    if (!chrome.permissions || !chrome.permissions.request) {
      return Promise.resolve({ status: 'error', error: 'permissions API unavailable' });
    }
    let request;
    try {
      request = chrome.permissions.request({ origins: list });
    } catch (e) {
      return Promise.resolve({ status: 'error', error: permissionError(e) });
    }
    return Promise.resolve(request).then(
      (granted) => ({ status: granted === true ? 'granted' : 'denied' }),
      (e) => ({ status: 'error', error: permissionError(e) })
    );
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
    const managedSource = managed && Object.keys(managed).length ? managed : null;
    const p = window.SR.composePolicy({
      local: policyOverrides || {},
      managed: managedSource,
      remote: null,
    });
    const gov = (p && p.governance) || {};
    return [gov.endpoint, gov.enrollmentUrl, gov.policyUrl];
  }

  // The grant button needs its origins synchronously inside the click
  // handler (to preserve the user gesture). Preload them from effective
  // (managed-authoritative) policy on page load and on storage changes.
  let grantOrigins = [];
  let grantTargetsReady = false;
  let grantRefreshSeq = 0;
  async function refreshGrantTargets() {
    const seq = ++grantRefreshSeq;
    const origins = originsFor(await configuredEndpoints());
    if (seq === grantRefreshSeq) {
      grantOrigins = origins;
      grantTargetsReady = true;
      grantBtn.disabled = false;
    }
    return origins;
  }

  // After a granted permission whose settings could not be persisted, remove
  // optional origins the saved policy does not reference. Computing `keep`
  // from persisted state keeps an origin that was already configured before
  // this failed save (and required content-script origins are never touched).
  async function reconcileFailedSave() {
    let keep;
    try {
      keep = originsFor(await configuredEndpoints());
    } catch (e) {
      return {
        ok: false,
        error: `could not determine saved destinations: ${permissionError(e)}`,
      };
    }
    return revokeStaleAccess(keep);
  }

  // ── What to detect ─────────────────────────────────────────────────────
  //
  // The catalogue comes from the recognizer registry (no second PII
  // catalogue here). Local UI state mirrors the stored configuration; the
  // stored object itself is only rewritten by an explicit save, and a save
  // touches nothing else — policy and governance live in their own key.
  const catalogue = window.SR.detectionCatalogue();
  const PROFILE_LABELS = {
    recommended: 'Recommended',
    comprehensive: 'Comprehensive',
    custom: 'Custom',
  };
  const PROFILE_HINTS = {
    recommended: 'A sensible, high-confidence set of commonly encountered identifiers.',
    comprehensive: 'Every identifier this scope supports — broader, but more false positives.',
    custom: 'Pick individual identifiers.',
  };
  // scopeId -> { selected, profile, custom:Set } ; initialised from storage.
  const scopeState = new Map();
  let scopeWasUnconfigured = false;

  function defaultCustomFor(scopeId) {
    // A fresh Custom profile starts from the Recommended set — sensible,
    // and one the user can then trim. Stored custom selections always win.
    return new Set(window.SR.recommendedFor(scopeId));
  }

  function readStoredConfig(cfg) {
    scopeState.clear();
    scopeWasUnconfigured = !cfg;
    const source = cfg || window.SR.legacyDetectionConfig();
    for (const scope of catalogue) {
      const profile = scope.id === 'global' ? source.global : (source.regions || {})[scope.id];
      const selected = profile !== undefined && profile !== null && profile !== '';
      scopeState.set(scope.id, {
        selected,
        profile: selected && window.SR.DETECTION_PROFILES.includes(profile) ? profile : 'recommended',
        custom: new Set(
          selected && profile === 'custom' && Array.isArray((source.custom || {})[scope.id])
            ? source.custom[scope.id]
            : defaultCustomFor(scope.id)
        ),
      });
    }
  }

  function configFromState() {
    const out = { schemaVersion: 1, regions: {}, custom: {} };
    for (const [scopeId, st] of scopeState) {
      if (!st.selected) continue; // unselected scopes are simply absent
      if (scopeId === 'global') out.global = st.profile;
      else out.regions[scopeId] = st.profile;
      if (st.profile === 'custom') out.custom[scopeId] = [...st.custom].sort();
    }
    return out;
  }

  function countFor(scopeId) {
    const st = scopeState.get(scopeId);
    if (!st || !st.selected) return 0;
    if (st.profile === 'comprehensive') {
      const scope = catalogue.find((s) => s.id === scopeId);
      return scope ? scope.count : 0;
    }
    if (st.profile === 'recommended') return window.SR.recommendedFor(scopeId).length;
    return st.custom.size;
  }

  function scopeDescription(resolved) {
    const parts = resolved.regions.map((r) => window.SR.REGION_LABELS[r] || r);
    if (resolved.profiles.global) parts.push('Global');
    return parts.length ? parts.join(' + ') : 'no regions or global classes selected';
  }

  function effectiveSummary() {
    const resolved = window.SR.resolveDetectionConfig(configFromState());
    return `${resolved.classes.length} identifier classes across ${scopeDescription(resolved)}`;
  }

  function renderScope(scope) {
    const st = scopeState.get(scope.id);
    const box = document.createElement('div');
    box.className = 'region' + (st.profile === 'custom' ? ' custom' : '');

    const head = document.createElement('div');
    head.className = 'head';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = st.selected;
    cb.id = `region-${scope.id}`;
    cb.addEventListener('change', () => {
      st.selected = cb.checked;
      sel.disabled = !st.selected;
      box.classList.toggle('custom', st.selected && st.profile === 'custom');
      updateCounts();
    });
    const name = document.createElement('label');
    name.className = 'name';
    name.htmlFor = cb.id;
    name.textContent = scope.label;
    const sel = document.createElement('select');
    sel.id = `profile-${scope.id}`;
    for (const p of window.SR.DETECTION_PROFILES) {
      const opt = document.createElement('option');
      opt.value = p;
      opt.textContent = PROFILE_LABELS[p];
      sel.appendChild(opt);
    }
    sel.value = st.profile;
    sel.disabled = !st.selected;
    sel.addEventListener('change', () => {
      st.profile = sel.value;
      box.classList.toggle('custom', st.profile === 'custom');
      updateCounts();
    });
    const count = document.createElement('span');
    count.className = 'count';
    count.dataset.scope = scope.id;
    head.append(cb, name, sel, count);
    box.appendChild(head);

    const hint = document.createElement('div');
    hint.className = 'hint';
    hint.textContent = PROFILE_HINTS[st.profile];
    hint.dataset.scope = scope.id;
    sel.addEventListener('change', () => { hint.textContent = PROFILE_HINTS[sel.value]; });
    box.appendChild(hint);

    const classes = document.createElement('div');
    classes.className = 'classes';
    classes.id = `classes-${scope.id}`;
    for (const cat of scope.categories) {
      const catEl = document.createElement('div');
      catEl.className = 'cat';
      catEl.textContent = cat.label;
      classes.appendChild(catEl);
      for (const cls of cat.classes) {
        const row = document.createElement('label');
        row.className = 'cls';
        const check = document.createElement('input');
        check.type = 'checkbox';
        check.setAttribute('data-id', cls.id);
        check.checked = st.custom.has(cls.id);
        check.addEventListener('change', () => {
          if (check.checked) st.custom.add(cls.id); else st.custom.delete(cls.id);
          updateCounts();
        });
        const text = document.createElement('span');
        const t = document.createElement('span');
        t.className = 't';
        t.textContent = cls.title;
        const code = document.createElement('code');
        code.textContent = cls.monitorId;
        code.style.cssText = 'color:#7c8aa3;font-size:0.78rem;margin-left:6px';
        t.appendChild(code);
        const d = document.createElement('span');
        d.className = 'd';
        d.textContent = ` — ${cls.description}`;
        if (cls.contextRequired) {
          const badge = document.createElement('span');
          badge.className = 'badge';
          badge.textContent = 'needs nearby context';
          d.appendChild(badge);
        }
        if (cls.checksumValidated) {
          const badge = document.createElement('span');
          badge.className = 'badge';
          badge.textContent = 'check digit';
          d.appendChild(badge);
        }
        text.append(t, d);
        row.append(check, text);
        classes.appendChild(row);
      }
    }
    box.appendChild(classes);
    return box;
  }

  function updateCounts() {
    for (const scope of catalogue) {
      const el = document.querySelector(`.count[data-scope="${scope.id}"]`);
      if (el) el.textContent = `${countFor(scope.id)} of ${scope.count}`;
    }
  }

  function buildDetectionUI() {
    const host = $('regions');
    host.textContent = '';
    for (const scope of catalogue) {
      const el = renderScope(scope);
      if (scopeState.get(scope.id).profile === 'custom' && scopeState.get(scope.id).selected) {
        el.classList.add('custom');
      }
      host.appendChild(el);
    }
    updateCounts();
  }

  async function loadDetection() {
    const { detectionConfig } = await chrome.storage.local.get('detectionConfig');
    // Same normalization the scanner applies, so what the settings page
    // shows is what is enforced.
    readStoredConfig(window.SR.normalizeDetectionConfig(detectionConfig));
    buildDetectionUI();
  }

  async function saveDetection() {
    try {
      const cfg = configFromState();
      const resolved = window.SR.resolveDetectionConfig(cfg);
      await chrome.storage.local.set({ detectionConfig: cfg });
      const n = resolved.classes.length;
      window.SR.applyDetectionConfig(cfg, 'stored');
      const el = $('detectionStatus');
      el.style.color = '';
      const extra = resolved.ignored.length
        ? ` (${resolved.ignored.length} unrecognised selection${resolved.ignored.length === 1 ? '' : 's'} dropped)`
        : '';
      el.textContent = `Saved — scanning ${n} identifier class${n === 1 ? '' : 'es'} across ${scopeDescription(resolved)}${extra}.`;
      setTimeout(() => { el.textContent = ''; }, 6000);
    } catch (e) {
      const el = $('detectionStatus');
      el.textContent = String(e.message || e);
      el.style.color = '#ef4444';
    }
  }

  async function resetDetection() {
    await chrome.storage.local.remove('detectionConfig');
    await loadDetection();
    const el = $('detectionStatus');
    el.style.color = '';
    el.textContent = 'Reset — the original full scope (India + Global) is in effect.';
    setTimeout(() => { el.textContent = ''; }, 6000);
  }

  $('saveDetection').addEventListener('click', saveDetection);
  $('resetDetection').addEventListener('click', resetDetection);

  // ── Policy and governance ──────────────────────────────────────────────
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
    // The governance tokens are sealed at rest (content scripts can read
    // storage.local); the overrides carry none, so the fields are filled
    // from the opened secret record when there is one.
    let secrets = {};
    try {
      const { policySecrets } = await chrome.storage.local.get('policySecrets');
      const opened = await openStoredSecrets(policySecrets);
      if (opened.ok) {
        secrets = opened.secrets;
      } else {
        status.textContent = 'Stored credentials could not be opened. Reset to clear them before saving.';
        status.style.color = '#ef4444';
      }
    } catch (e) { /* no sealed record */ }
    const gov = Object.assign({}, secrets, (policyOverrides && policyOverrides.governance) || {});
    const p = window.SR.mergePolicy(window.SR.defaultPolicy(), policyOverrides || {});
    $('endpoint').value = p.governance.endpoint;
    $('token').value = typeof gov.token === 'string' ? gov.token : '';
    $('enrollmentToken').value = typeof gov.enrollmentToken === 'string' ? gov.enrollmentToken : '';
    $('enrollmentUrl').value = p.governance.enrollmentUrl || (typeof gov.enrollmentUrl === 'string' ? gov.enrollmentUrl : '');
    $('policyUrl').value = p.governance.policyUrl;
    $('defaultAction').value = p.defaultAction;
    $('uploadAction').value = p.uploadAction;
    $('uploadScan').checked = p.uploadScan !== false;
    $('perSite').value = Object.keys(p.perSite).length ? JSON.stringify(p.perSite, null, 2) : '';
    $('perClass').value = Object.keys(p.perClass).length ? JSON.stringify(p.perClass, null, 2) : '';
    await refreshGrantTargets();
    window.__samOptionsLoaded = true;
  }

  // Keep the Grant button's origins current without reading storage inside
  // the click (the request must stay in the original user gesture). Managed
  // policy is authoritative through configuredEndpoints().
  if (chrome.storage && chrome.storage.onChanged) {
    chrome.storage.onChanged.addListener((changes, area) => {
      const relevant = area === 'managed' ||
        (area === 'local' && changes && (changes.policyOverrides || changes.policySecrets));
      if (relevant) refreshGrantTargets().catch(() => {});
    });
  }

  $('save').addEventListener('click', async () => {
    let permission = { status: 'none' };
    let saved = false;
    try {
      // Validate and compute the request synchronously: chrome.permissions
      // .request() must run in this click's user gesture, before any storage
      // read, WebCrypto open/seal or other await.
      const endpoint = validateEndpoint($('endpoint').value.trim(), 'Event endpoint');
      const enrollmentUrl = validateEndpoint($('enrollmentUrl').value.trim(), 'Enrollment URL');
      const policyUrl = validateEndpoint($('policyUrl').value.trim(), 'Remote policy URL');
      const form = {
        defaultAction: $('defaultAction').value,
        uploadAction: $('uploadAction').value,
        uploadScan: $('uploadScan').checked,
        perSite: parseJson($('perSite').value, 'per-site overrides'),
        perClass: parseJson($('perClass').value, 'per-identifier overrides'),
        governance: {
          endpoint,
          enrollmentUrl,
          policyUrl,
        },
        // Only the fields the form edits ride the sealed record; values the
        // form does not manage (policyToken) are preserved by the merge.
        secrets: {
          token: $('token').value,
          enrollmentToken: $('enrollmentToken').value,
        },
      };
      const origins = originsFor([endpoint, enrollmentUrl, policyUrl]);
      const access = requestOrigins(origins);

      // The permission outcome never blocks saving: a denial or an API
      // failure leaves the configured policy persisted and clarifies that
      // limited mode applies instead of claiming full access.
      permission = await access;
      const existing = await chrome.storage.local.get(['policyOverrides', 'policySecrets']);
      const opened = await openStoredSecrets(existing.policySecrets);
      if (!opened.ok) {
        throw new Error('Stored credentials could not be opened; settings were not saved. Reset to clear them, or try again.');
      }
      // Merge over what is stored (never reset what the form does not
      // manage) and seal the secrets at rest.
      const { overrides, secrets: secretsOut } =
        window.SR.mergeSavedPolicy(existing.policyOverrides, form, opened.secrets);
      const sealed = await window.SR.sealValue(secretsOut);
      if (sealed) {
        await chrome.storage.local.set({ policyOverrides: overrides, policySecrets: sealed });
      } else {
        // Without WebCrypto the legacy plaintext path remains so the
        // values are not lost.
        overrides.governance = Object.assign(overrides.governance || {}, secretsOut);
        await chrome.storage.local.set({ policyOverrides: overrides });
      }
      saved = true;
      // Keep origins come from the persisted effective policy (managed
      // policy can be authoritative), not just the editable form fields.
      const keepOrigins = await refreshGrantTargets();
      const revoked = await revokeStaleAccess(keepOrigins);
      status.style.color = '';
      const hasDestination = Boolean(endpoint || enrollmentUrl || policyUrl);
      if (permission.status === 'granted') {
        status.textContent = 'Saved with site access (full mode). Reload open AI tabs to pick it up.';
      } else if (permission.status === 'denied' && hasDestination) {
        status.textContent = 'Saved in limited mode: delivery relies on the collector sending permissive CORS headers. "Grant site access" below enables full mode.';
      } else if (permission.status === 'error') {
        status.textContent = `Saved, but site access could not be requested (${permission.error}); delivery stays in limited mode (collector CORS).`;
        status.style.color = '#ef4444';
      } else {
        status.textContent = 'Saved. Reload open AI tabs to pick it up.';
      }
      if (revoked && revoked.ok === false) {
        status.textContent += ` Warning: old site access could not be revoked (${revoked.error}).`;
        status.style.color = '#ef4444';
      }
      setTimeout(() => { status.textContent = ''; }, 8000);
    } catch (e) {
      let message = String(e.message || e);
      if (!saved && permission.status === 'granted') {
        const cleanup = await reconcileFailedSave();
        if (cleanup && cleanup.ok === false) {
          message += ` Newly granted site access could not be revoked (${cleanup.error}).`;
        } else if (cleanup && Array.isArray(cleanup.removed) && cleanup.removed.length) {
          message += ' Newly granted site access was revoked because the settings were not saved.';
        }
      }
      status.textContent = message;
      status.style.color = '#ef4444';
    }
  });

  // Works even when the managed lock disables the form: granting site
  // access for the (admin-pushed) destinations is a browser permission,
  // not a policy change. Origins are preloaded so the request stays in the
  // click's user gesture (no configuredEndpoints() await here).
  grantBtn.addEventListener('click', async () => {
    if (!grantTargetsReady) return;
    try {
      const access = requestOrigins(grantOrigins);
      const permission = await access;
      status.style.color = '';
      if (permission.status === 'granted') {
        status.textContent = 'Site access granted (full mode).';
      } else if (permission.status === 'denied') {
        status.textContent = 'Not granted: delivery stays in limited mode (collector CORS).';
      } else if (permission.status === 'error') {
        status.textContent = `Site access request failed: ${permission.error}. Delivery stays in limited mode (collector CORS).`;
        status.style.color = '#ef4444';
      } else {
        status.textContent = 'No destinations configured.';
      }
      setTimeout(() => { status.textContent = ''; }, 8000);
    } catch (e) {
      status.textContent = String(e.message || e);
      status.style.color = '#ef4444';
    }
  });

  $('reset').addEventListener('click', async () => {
    try {
      // Both records: the overrides carry no tokens, so the sealed secret
      // record must go too — otherwise the old tokens reappear in the form
      // and would authenticate the next endpoint the user saves.
      await chrome.storage.local.remove(['policyOverrides', 'policySecrets']);
      const revoked = await revokeStaleAccess([]);
      await load();
      status.style.color = '';
      status.textContent = 'Reset.';
      if (revoked && revoked.ok === false) {
        status.textContent = `Reset, but old site access could not be revoked (${revoked.error}).`;
        status.style.color = '#ef4444';
      }
      setTimeout(() => { status.textContent = ''; }, 8000);
    } catch (e) {
      status.textContent = String(e.message || e);
      status.style.color = '#ef4444';
    }
  });

  loadDetection();
  load();
})();
