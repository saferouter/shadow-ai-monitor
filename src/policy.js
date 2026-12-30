/*
 * Shadow AI Monitor — policy model.
 *
 * Local policy by default; an optional remote policy can be fetched from a
 * governance system and merged on top. With no governance endpoint the
 * agent is local-only and must still warn: a sensitive submission is never
 * silently allowed.
 */
(function () {
  'use strict';
  const SR = (globalThis.SR = globalThis.SR || {});
  SR.VERSION = '0.8.0';

  SR.ACTIONS = Object.freeze(['allow', 'audit', 'warn', 'block']);
  const RANK = Object.freeze({ allow: 0, audit: 1, warn: 2, block: 3 });

  // Endpoint URLs are HTTPS, with one narrow development exception: plain
  // http is accepted only for a loopback host. Nothing sent there leaves the
  // machine, and requiring a trusted TLS certificate just to try the agent
  // locally is friction with no security value. Every other http origin is
  // refused (treated as unset). Shared by the worker and the options page so
  // the two can never disagree about what is accepted.
  const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
  SR.isEndpointUrl = function (value) {
    try {
      const u = new URL(String(value));
      if (u.protocol === 'https:') return true;
      return u.protocol === 'http:' && LOOPBACK_HOSTS.has(u.hostname);
    } catch (e) {
      return false;
    }
  };

  // Origin patterns the extension cannot revoke at runtime: declared host
  // permissions and content-script matches from the manifest. Chrome's
  // permissions.getAll() returns these alongside optional host grants, so
  // stale-optional cleanup must filter them out before calling remove().
  SR.requiredOriginPatterns = function (manifest) {
    const out = new Set();
    const add = (patterns) => {
      if (!Array.isArray(patterns)) return;
      for (const p of patterns) if (typeof p === 'string' && p) out.add(p);
    };
    if (manifest && typeof manifest === 'object') {
      add(manifest.host_permissions);
      for (const cs of manifest.content_scripts || []) {
        if (cs && typeof cs === 'object') add(cs.matches);
      }
    }
    return [...out];
  };

  // Optional origins present in getAll().origins that are neither required
  // by the manifest nor kept by the current policy. These are the only
  // origins safe to pass to chrome.permissions.remove().
  SR.removableOriginPatterns = function (allOrigins, keepOrigins, manifest) {
    const keep = new Set(Array.isArray(keepOrigins) ? keepOrigins : []);
    const required = new Set(SR.requiredOriginPatterns(manifest));
    const seen = new Set();
    const out = [];
    for (const origin of Array.isArray(allOrigins) ? allOrigins : []) {
      if (typeof origin !== 'string' || !origin || seen.has(origin)) continue;
      seen.add(origin);
      if (!keep.has(origin) && !required.has(origin)) out.push(origin);
    }
    return out;
  };

  SR.defaultPolicy = function () {
    return {
      schemaVersion: 1,
      defaultAction: 'warn', // warn | block | audit | allow
      perSite: {}, // hostname -> action
      perClass: {}, // identifier class -> action
      uploadAction: 'warn', // file drops and file inputs
      uploadScan: true, // read text-like and PDF uploads (≤ SR.SCAN_LIMIT bytes) on-device to classify
      reportVisits: false, // off: submissions only
      governance: {
        endpoint: '', // any HTTPS collector; empty = local-only
        token: '', // bearer token for the event endpoint
        enrollmentToken: '', // exchanged for this device's own credential (docs/ENROLLMENT.md)
        enrollmentUrl: '', // optional; defaults to the endpoint origin + /enroll
        policyToken: '', // optional separate token for the policy URL
        policyUrl: '', // optional remote policy document
        refreshMinutes: 15,
      },
    };
  };

  function action(value, fallback) {
    return SR.ACTIONS.includes(value) ? value : fallback;
  }

  SR.mergePolicy = function (base, incoming) {
    if (!incoming || typeof incoming !== 'object') return base;
    const out = Object.assign({}, base, incoming);
    out.perSite = Object.assign({}, base.perSite || {}, incoming.perSite || {});
    out.perClass = Object.assign({}, base.perClass || {}, incoming.perClass || {});
    out.governance = Object.assign({}, base.governance || {}, incoming.governance || {});
    out.defaultAction = action(out.defaultAction, base.defaultAction);
    out.uploadAction = action(out.uploadAction, base.uploadAction);
    out.uploadScan = out.uploadScan !== false; // default on; explicit false disables
    out.reportVisits = Boolean(out.reportVisits);
    for (const k of Object.keys(out.perSite)) out.perSite[k] = action(out.perSite[k], out.defaultAction);
    for (const k of Object.keys(out.perClass)) out.perClass[k] = action(out.perClass[k], out.defaultAction);
    return out;
  };

  const strictest = (a, b) => (RANK[a] >= RANK[b] ? a : b);
  // Public for the content script: an inspection gap (an oversize paste
  // that is only partly checked) must never be silently allowed — the
  // record is the stricter of the policy decision and a warn.
  SR.strictestAction = strictest;

  // The options form manages a subset of the stored overrides. A save must
  // overlay exactly what the form edits and preserve the rest — a form
  // without `policyToken`, `refreshMinutes` or `reportVisits` must not
  // erase values an administrator tool or an older release stored there.
  // Token fields ride the sealed secret record: the form's values win (a
  // cleared field clears the stored secret), a field the form does not
  // carry (policyToken) survives, and a legacy plaintext value is carried
  // into the sealed record and stripped from the readable overrides.
  SR.mergeSavedPolicy = function (existing, form, secrets) {
    const base = existing && typeof existing === 'object' && !Array.isArray(existing)
      ? existing
      : {};
    const out = Object.assign({}, base);
    out.defaultAction = form.defaultAction;
    out.uploadAction = form.uploadAction;
    out.uploadScan = form.uploadScan;
    out.perSite = form.perSite;
    out.perClass = form.perClass;
    const gov = Object.assign({}, base.governance || {});
    const sealed = Object.assign({}, secrets || {});
    for (const k of ['endpoint', 'enrollmentUrl', 'policyUrl']) {
      if (form.governance && Object.prototype.hasOwnProperty.call(form.governance, k)) {
        gov[k] = form.governance[k] || ''; // an emptied field clears the stored one
      }
    }
    for (const k of ['token', 'enrollmentToken', 'policyToken']) {
      if (form.secrets && Object.prototype.hasOwnProperty.call(form.secrets, k)) {
        if (form.secrets[k]) sealed[k] = form.secrets[k];
        else delete sealed[k];
      } else if (typeof gov[k] === 'string' && gov[k]) {
        sealed[k] = gov[k];
      }
      delete gov[k];
    }
    out.governance = gov;
    return { overrides: out, secrets: sealed };
  };
  const nonEmpty = (o) => Boolean(o) && typeof o === 'object' && Object.keys(o).length > 0;

  // Identity (a monitored person's name/email on the event stream) is
  // administrative-only: managed policy wins over a remote document, and a
  // local override can never set it — the monitored user must not be able
  // to relabel their own events, and local-only mode must not leak an
  // identity at all.
  function subjectFrom(source) {
    const s = source && source.subject;
    if (!s || typeof s !== 'object') return null;
    const user = String(s.user || '').slice(0, 200);
    const email = String(s.email || '').slice(0, 254);
    if (!user && !email) return null;
    return { user, email };
  }

  // Compose the effective policy from its raw sources:
  // `{ local, managed, remote }`.
  //
  // Once an administrative source exists (managed storage or a fetched
  // remote document), it is the authority for actions and **the strictest
  // value wins**: neither the remote document over managed policy, nor a
  // user override over an administrator's floor, can loosen an action. A
  // remote `perSite`/`perClass` entry may tighten a site or class but can
  // never make it looser than managed policy alone would decide.
  //
  // Local governance keys still fill gaps that no administrative source
  // set: small deployments bootstrap the endpoint from the options page.
  // Without any administrative source the behaviour is unchanged:
  // defaults plus local overrides.
  SR.composePolicy = function (sources) {
    const s = sources || {};
    const local = s.local || {};
    const managed = nonEmpty(s.managed) ? s.managed : null;
    const remote = nonEmpty(s.remote) ? s.remote : null;
    let composed;
    if (!managed && !remote) {
      composed = SR.mergePolicy(SR.defaultPolicy(), local);
    } else {
      composed = composeAdmin(local, managed, remote);
    }
    // Identity is resolved after every merge: only administrative sources
    // may set it, and whatever a merge dragged in from `local` is dropped.
    const subject = subjectFrom(managed) || subjectFrom(remote);
    delete composed.subject;
    if (subject) composed.subject = subject;
    return composed;
  };

  function composeAdmin(local, managed, remote) {
    let admin = managed ? SR.mergePolicy(SR.defaultPolicy(), managed) : SR.defaultPolicy();
    if (remote) {
      const over = SR.mergePolicy(admin, remote);
      if (managed) {
        // Managed policy is the floor: the remote document may tighten it
        // but can never loosen it — not the defaults, and not a site or
        // class via an entry managed did not set.
        over.defaultAction = strictest(over.defaultAction, admin.defaultAction);
        over.uploadAction = strictest(over.uploadAction, admin.uploadAction);
        for (const k of Object.keys(over.perSite)) {
          // actionFor covers managed's own per-site exceptions AND its
          // default: a new remote entry can only tighten.
          over.perSite[k] = strictest(over.perSite[k], SR.actionFor(admin, k, []));
        }
        for (const k of Object.keys(over.perClass)) {
          over.perClass[k] = strictest(over.perClass[k], admin.perClass[k] || admin.defaultAction);
        }
        // Non-action fields: managed wins where it set them; remote only
        // fills the gaps.
        for (const key of ['uploadScan', 'reportVisits']) {
          if (Object.prototype.hasOwnProperty.call(managed, key)) over[key] = admin[key];
        }
      }
      admin = over;
    }
    if (nonEmpty(local.governance)) {
      // local fills, admin wins — per key. Empty strings are "unset" here:
      // the defaults carry '' for every governance key and must not crowd
      // out a value the options page bootstrapped.
      const gov = Object.assign({}, local.governance);
      if (managed) {
        // A managed deployment's destinations and credentials are
        // administrative: a locally entered endpoint, token, enrollment
        // pair or policy source must never fill a gap the managed document
        // left. Otherwise a monitored user with storage write access could
        // point an administrator-issued token (or enroll for a credential)
        // at an address of their choosing (P2-11 covers the policy
        // source; this covers the event and enrollment destinations).
        delete gov.policyUrl;
        delete gov.policyToken;
        delete gov.endpoint;
        delete gov.token;
        delete gov.enrollmentToken;
        delete gov.enrollmentUrl;
      }
      for (const k of Object.keys(admin.governance)) {
        const v = admin.governance[k];
        if (v !== '' && v !== undefined && v !== null) gov[k] = v;
      }
      admin = SR.mergePolicy(admin, { governance: gov });
    }
    return admin;
  };

  // Suffix-aware lookup: a rule for `perplexity.ai` also covers
  // `www.perplexity.ai`, down to the second-level domain.
  function siteAction(map, site) {
    let h = String(site || '');
    while (h.split('.').length >= 2) {
      if (Object.prototype.hasOwnProperty.call(map, h)) return map[h];
      h = h.slice(h.indexOf('.') + 1);
    }
    return undefined;
  }

  // Strictest of the site rule, the per-class rules and the default.
  SR.actionFor = function (policy, site, classes) {
    let result = siteAction(policy.perSite, site) || policy.defaultAction;
    for (const c of classes || []) {
      const a = policy.perClass[c];
      if (a && RANK[a] > RANK[result]) result = a;
    }
    return result;
  };

  SR.isGoverned = function (policy) {
    return Boolean(policy && policy.governance && policy.governance.endpoint);
  };

  // Local-only mode cannot silently allow or silently audit: there is no
  // collector to record an audit event, so both degrade to `warn` (FR-9).
  function degradeUnobservable(policy, result) {
    if (!SR.isGoverned(policy) && (result === 'allow' || result === 'audit')) return 'warn';
    return result;
  }

  SR.effectiveAction = function (policy, site, classes) {
    return degradeUnobservable(policy, SR.actionFor(policy, site, classes));
  };

  SR.uploadDecision = function (policy, site) {
    const siteLevel = siteAction(policy.perSite, site) || policy.defaultAction;
    let result = RANK[policy.uploadAction] > RANK[siteLevel] ? policy.uploadAction : siteLevel;
    // Same invariant as text: local-only mode never silently allows/audits.
    return degradeUnobservable(policy, result);
  };

  // Upload decision once contents have been scanned: the stricter of the
  // size-only decision and the per-class rules the scan surfaced.
  SR.uploadScanDecision = function (policy, site, classes) {
    const sizeOnly = SR.uploadDecision(policy, site);
    const perClass = SR.actionFor(policy, site, classes);
    let result = RANK[perClass] > RANK[sizeOnly] ? perClass : sizeOnly;
    return degradeUnobservable(policy, result);
  };
})();
