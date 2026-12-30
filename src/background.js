/*
 * Shadow AI Monitor — service worker.
 *
 * Owns configuration, the device id, policy refresh and the reporter.
 * Classic worker: imports the shared modules with importScripts. The
 * recognizer package and the detection adapter come first: the install
 * hook writes a fresh install's default detection configuration from the
 * same model the settings UI uses (SR.defaultDetectionConfig), so the
 * worker, the onboarding promise and the scanner can never disagree.
 *
 * Policy sources: defaults, the user's local overrides, managed policy
 * (enterprise) and a remote policy document. Once an administrative
 * source exists it is the authority for actions and the strictest value
 * wins — nothing above it can loosen what it set (see SR.composePolicy).
 * The remote document may shape policy but never the reporting
 * destination (governance keys are stripped before merging).
 */
importScripts('pii-recognizers.js', 'detection.js', 'secrets.js', 'policy.js', 'events.js', 'reporter.js');

const SR = self.SR;
const FLUSH_ALARM = 'sam-flush';
const POLICY_ALARM = 'sam-policy';
// Self-hosted deployments update through the browser's update manifest; a
// daily nudge makes a running browser ask for the new version instead of
// waiting for a restart (docs/DEPLOYMENT.md §7).
const UPDATE_ALARM = 'sam-update-check';
// A daily liveness ping, not an event: an empty batch with an optional
// `heartbeat` envelope field. Every v1 collector already accepts an empty
// events array as a no-op and ignores unknown envelope fields, so a backend
// that does not know the field stores nothing and still acknowledges.
const HEARTBEAT_ALARM = 'sam-heartbeat';
const HEARTBEAT_TIMEOUT_MS = 15000;
// An event batch delivered within this window already proved liveness (and
// refreshed the collector's last-seen); the ping is then skipped.
const HEARTBEAT_SKIP_AFTER_MS = 25 * 60 * 60 * 1000;
// Events stranded by a reporting-destination change. They belong to the
// previous organization's collector and are never sent anywhere until a
// person explicitly discards them (see the popup).
const QUARANTINE_KEY = 'eventQueue:quarantined';
const QUARANTINE_CAP = 500; // same bound as the live queue

// A cached remote policy composes only within this window (1c-8). Past
// it, the document no longer speaks for the administrator and the
// composed policy falls back to local + managed — the same rule the
// stack agent applies to its last-good cache.
const REMOTE_POLICY_TTL_MS = 24 * 60 * 60 * 1000;
// The OCR engine lives in an offscreen document (src/offscreen.html), not in
// a worker spawned from a content script — a content-script worker inherits
// the host page's CSP and dies on strict sites, and the MV3 service worker
// cannot create workers at all. This worker only routes jobs to the host.
const OFFSCREEN_URL = 'src/offscreen.html';
// The offscreen document holds a loaded WebAssembly engine; once no job has
// run for a while it is closed to release that memory. Each job re-creates
// this one-shot alarm, so it fires only after the last job went quiet.
const OCR_IDLE_ALARM = 'sam-ocr-idle';
// The policy document is fetched as TEXT and parsed only under this cap:
// `res.json()` on a hostile/misconfigured endpoint reads the whole body
// into memory first. Real policy documents are small; 256 KiB bounds a
// malicious one without excluding any sane document.
const MAX_REMOTE_POLICY_BYTES = 256 * 1024;

let policy = SR.defaultPolicy();
let rawLocal = {}; // options-page overrides (policyOverrides)
let rawManaged = null; // enterprise policy, if any
// The remote policy cache is {doc, at}: the fetch time is part of the
// cached state, because a cached document composes only within
// REMOTE_POLICY_TTL_MS — a stale document is the administrator's
// posture only as long as it is plausibly current (1c-8; the stack
// agent's LAST_GOOD_TTL_MS is the reference design). null = none.
let remotePolicy = null;
// What the popup shows about the remote policy: { state: 'none' |
// 'current' | 'stale', at?, ageMs?, error? }. Never the document
// itself; the popup already renders the composed policy.
let remotePolicyState = { state: 'none' };
let remotePolicyError = ''; // last refresh error, cleared on success/URL change
// Last fetch attempt per policy URL: { url, at }. A change to a different
// policy URL must not be throttled by an attempt against the previous URL
// (the old document is already dropped, so waiting refreshMinutes would
// leave policy looser in the meantime).
let lastPolicyAttempt = { url: '', at: 0 };
let policyRefreshSeq = 0; // discards stale overlapping refresh responses
let policyAbort = null;
const POLICY_FETCH_TIMEOUT_MS = 30000;
let deviceId = null;
// --- device enrollment (docs/ENROLLMENT.md) --------------------------------
// An enrollment token can only mint a device credential; it is never used as
// an ingest bearer. The credential is bound to the event destination and to
// the enrollment token that minted it: a destination change or a token
// rotation re-enrolls, while a revoked device stays revoked under the same
// token. deviceCredential = { credential, destination, enrollmentFingerprint,
// obtainedAt, expiresAt }; enrollmentHealth = { state, error, at,
// fingerprint, destination } with state none | pending | enrolled | failed |
// refused. The credential never enters publicPolicy() or a content script.
const ENROLL_TIMEOUT_MS = 15000;
const ENROLL_MAX_BODY = 16 * 1024;
const ENROLL_RETRY_MS = 10 * 60 * 1000;
let deviceCredential = null;
let enrollmentHealth = { state: 'none', error: '', at: '', fingerprint: '', destination: '' };
let enrollmentAttempt = null;

function isEndpointUrl(url) {
  return SR.isEndpointUrl(url);
}

// Only endpoint URLs are ever used (HTTPS, or http on a loopback host for
// local development); anything else is treated as unset so local-only
// behaviour (always warn) applies.
function sanitize(p) {
  if (p.governance.endpoint && !isEndpointUrl(p.governance.endpoint)) p.governance.endpoint = '';
  if (p.governance.policyUrl && !isEndpointUrl(p.governance.policyUrl)) p.governance.policyUrl = '';
  if (p.governance.enrollmentUrl && !isEndpointUrl(p.governance.enrollmentUrl)) p.governance.enrollmentUrl = '';
  return p;
}

// --- device enrollment helpers --------------------------------------------

function normalizeCredential(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.credential !== 'string' || !raw.credential) return null;
  if (typeof raw.destination !== 'string' || !raw.destination) return null;
  return {
    credential: raw.credential,
    destination: raw.destination,
    enrollmentFingerprint: typeof raw.enrollmentFingerprint === 'string' ? raw.enrollmentFingerprint : '',
    obtainedAt: typeof raw.obtainedAt === 'string' ? raw.obtainedAt : '',
    expiresAt: typeof raw.expiresAt === 'string' ? raw.expiresAt : '',
  };
}

function credentialExpired(c) {
  if (!c || !c.expiresAt) return false;
  const at = Date.parse(c.expiresAt);
  return Number.isFinite(at) && at <= Date.now();
}

// --- secrets at rest -------------------------------------------------------
//
// storage.local is readable from content scripts by default, so the two
// secret-bearing records — the device credential and the user-entered
// governance tokens — are sealed with a WebCrypto key held in the
// extension origin's IndexedDB (an origin content scripts cannot reach).
// plaintext storage is only the graceful-degradation path (no WebCrypto /
// IndexedDB: the tests' bare harnesses), never the Chrome behaviour.
//
// "Tokens never leave the worker" in the message sense: publicPolicy()
// strips them from everything a content script receives; at rest they are
// ciphertext. A compromised renderer is a different layer (see
// src/secrets.js).

let policySecrets = null; // unsealed { token, enrollmentToken, policyToken, policyToken? }

// The local overrides as composePolicy sees them: the stored overrides
// carry no tokens (they are sealed in policySecrets), so the unsealed
// values are merged back in here — managed policy still wins over them
// through the ordinary precedence.
function localOverrides() {
  return Object.assign({}, rawLocal, {
    governance: Object.assign({}, (rawLocal && rawLocal.governance) || {}, policySecrets || {}),
  });
}

const SECRET_TOKEN_KEYS = ['token', 'enrollmentToken', 'policyToken'];

// Restore the credential from storage: a sealed record is opened, a legacy
// plaintext record is migrated to a sealed one, and anything unreadable is
// treated as absent (a restart then re-enrolls).
async function restoreCredential(stored) {
  const opened = await SR.openValue(stored);
  const cred = normalizeCredential(opened);
  if (stored && stored.v === 1 && !cred) {
    // Sealed but unopenable — a key mismatch or a transient IndexedDB
    // failure. The record STAYS on disk so a later rebuild can retry the
    // open; the worker simply runs without a credential meanwhile (events
    // hold, enrollment state says why) rather than destroying the secret
    // because of a hiccup.
  } else if (cred && (!stored || stored.v !== 1)) {
    // Legacy plaintext: seal it now. A sealing failure leaves the
    // plaintext in place — the plaintext fallback is real, never a
    // delete.
    const sealed = await SR.sealValue(cred);
    if (sealed) {
      await chrome.storage.local.set({ deviceCredential: sealed }).catch(() => {});
    }
  }
  return cred;
}

// Migrate legacy plaintext governance tokens out of policyOverrides into
// the sealed policySecrets record, and (re)open whatever is stored. Runs
// on every rebuild; it only writes when a migration actually happened.
async function restorePolicySecrets(stored) {
  const raw = stored.policySecrets;
  if (raw && typeof raw === 'object' && raw.v === 1) {
    policySecrets = await SR.openValue(raw);
    if (!policySecrets) {
      // Unopenable — a key mismatch or a transient IndexedDB failure. The
      // record STAYS on disk so a later rebuild can retry the open; the
      // worker runs without the tokens meanwhile. Deleting them here would
      // turn a storage hiccup into a lost secret.
      policySecrets = null;
    }
  } else {
    policySecrets = null;
  }
  const overrides = stored.policyOverrides;
  const gov = overrides && typeof overrides === 'object' && overrides.governance;
  const legacy = gov && SECRET_TOKEN_KEYS.filter((k) => typeof gov[k] === 'string' && gov[k]);
  if (legacy && legacy.length) {
    // A pre-sealing install (or an old options save): move the tokens into
    // the sealed record and strip them from the readable overrides. The
    // strip happens only AFTER the sealed record is durably saved — when
    // sealing fails, the plaintext stays (the stated plaintext fallback),
    // and the next rebuild retries the migration.
    // The legacy keys MERGE into the sealed record that already opened:
    // sealing only the plaintext keys and writing that would clobber the
    // tokens the sealed record already holds. And when a sealed record
    // exists but could not be opened, the migration waits — writing over
    // an unopenable record would destroy its tokens on top of a storage
    // hiccup, while the plaintext fallback keeps the overrides' tokens
    // working until the next rebuild can open the record and retry.
    if (raw && typeof raw === 'object' && raw.v === 1 && policySecrets === null) {
      return;
    }
    const merged = Object.assign(
      {},
      policySecrets || {},
      Object.fromEntries(legacy.map((k) => [k, gov[k]]))
    );
    const sealed = await SR.sealValue(merged);
    if (sealed) {
      const stripped = JSON.parse(JSON.stringify(overrides));
      for (const k of legacy) delete stripped.governance[k];
      await chrome.storage.local
        .set({ policyOverrides: stripped, policySecrets: sealed })
        .catch(() => {
          // The write failed: keep the plaintext overrides as they were,
          // and retry the whole migration on the next rebuild.
          policySecrets = null;
        });
      if (policySecrets !== null) {
        policySecrets = merged;
        rawLocal = stripped;
      }
    }
  }
}

// The credential is only for the destination it was minted for: a moved
// endpoint is a different organization until it enrolls again.
function credentialFor(p) {
  if (!deviceCredential) return '';
  if (deviceCredential.destination !== SR.destinationOf(p.governance.endpoint)) return '';
  if (credentialExpired(deviceCredential)) return '';
  return deviceCredential.credential;
}

function enrollmentUrlFor(p) {
  if (p.governance.enrollmentUrl) return p.governance.enrollmentUrl;
  if (!p.governance.endpoint) return '';
  try { return new URL(p.governance.endpoint).origin + '/enroll'; } catch (e) { return ''; }
}

function enrollmentConfigured(p) {
  return Boolean(p.governance.endpoint && p.governance.enrollmentToken && enrollmentUrlFor(p));
}

// Nothing may be sent before a device credential exists when the enrollment
// token is the only ingest credential. A shared governance.token keeps the
// stream flowing during a migration.
function enrollmentHolds(p) {
  return enrollmentConfigured(p) && !credentialFor(p) && !p.governance.token;
}

async function recordEnrollment(update) {
  enrollmentHealth = Object.assign({}, enrollmentHealth, update, { at: new Date().toISOString() });
  try { await chrome.storage.local.set({ enrollmentHealth }); } catch (e) { /* diagnostics are best-effort */ }
}

async function persistCredential(next) {
  deviceCredential = next;
  try {
    if (next) {
      // Sealed at rest: storage.local is readable from content scripts, so
      // the credential never sits there in plaintext (WebCrypto key in the
      // extension origin's IndexedDB). Sealing failure falls back to
      // plaintext — durability beats the hardening.
      const sealed = await SR.sealValue(next);
      await chrome.storage.local.set({ deviceCredential: sealed || next });
    } else {
      await chrome.storage.local.remove('deviceCredential');
    }
  } catch (e) { /* keep the in-memory credential; a restart re-enrolls */ }
}

// One enrollment attempt at a time. A refusal under a given token+destination
// is final until one of them changes (the revocation-sticks rule); retryable
// failures are throttled and retried by the policy alarm.
function ensureEnrollment() {
  const p = policy;
  if (!enrollmentConfigured(p) || !deviceId) return Promise.resolve();
  const destination = SR.destinationOf(p.governance.endpoint);
  const fingerprint = SR.fingerprintToken(p.governance.enrollmentToken);
  if (deviceCredential && deviceCredential.destination === destination &&
      deviceCredential.enrollmentFingerprint === fingerprint &&
      !credentialExpired(deviceCredential)) return Promise.resolve();
  if (enrollmentHealth.fingerprint === fingerprint && enrollmentHealth.destination === destination) {
    if (enrollmentHealth.state === 'refused') return Promise.resolve();
    if (enrollmentHealth.state === 'failed' &&
        Date.now() - Date.parse(enrollmentHealth.at || 0) < ENROLL_RETRY_MS) return Promise.resolve();
  }
  if (enrollmentAttempt) return enrollmentAttempt;
  enrollmentAttempt = enrollDevice({
    url: enrollmentUrlFor(p), fingerprint, destination,
  }).finally(() => { enrollmentAttempt = null; });
  return enrollmentAttempt;
}

// fetch() bounded by a timeout: the rejection names the limit, and the
// request is aborted when the runtime supports it.
async function fetchBounded(url, init, ms) {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  let timer;
  try {
    const timeout = new Promise((resolve, reject) => {
      timer = setTimeout(() => {
        if (controller) controller.abort();
        reject(new Error(`request timed out after ${ms}ms`));
      }, ms);
    });
    return await Promise.race([
      fetch(url, Object.assign({}, init, controller ? { signal: controller.signal } : {})),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function enrollDevice({ url, fingerprint, destination }) {
  const token = policy.governance.enrollmentToken;
  await recordEnrollment({ state: 'pending', error: '', fingerprint, destination });
  try {
    const res = await fetchBounded(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ schemaVersion: 1, platform: 'browser', deviceId, agentVersion: SR.VERSION }),
      redirect: 'error',
    }, ENROLL_TIMEOUT_MS);
    if (!res.ok) {
      // 401/403 is the device (or token) being refused: retrying the same
      // token would defeat revocation. 404/400 judge the configuration.
      // 408/429/5xx are transient and retried later.
      const retryable = res.status === 408 || res.status === 429 || res.status >= 500;
      await recordEnrollment({
        state: retryable ? 'failed' : 'refused',
        error: `enrollment endpoint answered ${res.status}`,
        fingerprint, destination,
      });
      return;
    }
    const text = await readBodyLimited(res, ENROLL_MAX_BODY);
    let doc;
    try { doc = JSON.parse(text); } catch (e) { throw new Error('enrollment response is not valid JSON'); }
    if (!doc || typeof doc !== 'object' || typeof doc.credential !== 'string' || !doc.credential) {
      throw new Error('enrollment response carries no credential');
    }
    await persistCredential({
      credential: doc.credential,
      destination,
      enrollmentFingerprint: fingerprint,
      obtainedAt: new Date().toISOString(),
      expiresAt: typeof doc.expiresAt === 'string' ? doc.expiresAt : '',
    });
    await recordEnrollment({ state: 'enrolled', error: '', fingerprint, destination });
    // Reconfigure with the credential as the event bearer (a token rotation
    // on the same destination, so the queue keeps flowing).
    await rebuild();
  } catch (e) {
    await recordEnrollment({ state: 'failed', error: String((e && e.message) || e), fingerprint, destination });
  }
}

// A credential belongs to one destination and one token generation. Drop it
// when the endpoint moves; the reporter quarantines the old queue in the same
// rebuild, so no event and no credential crosses tenants.
async function pruneEnrollment() {
  const destination = SR.destinationOf(policy.governance.endpoint);
  if (deviceCredential && deviceCredential.destination !== destination) {
    await persistCredential(null);
  }
  if (enrollmentHealth.destination && enrollmentHealth.destination !== destination) {
    await recordEnrollment({ state: 'none', error: '', fingerprint: '', destination: '' });
  }
}

// --- heartbeat ------------------------------------------------------------
// A liveness ping, not an event: a zero-event batch carrying an optional
// `heartbeat` envelope field. Every v1 collector already treats an empty
// events array as a valid no-op and drops unknown envelope fields, so a
// backend that has never heard of the field stores nothing and answers the
// normal acknowledgement. Nothing here can be rejected, and no content is
// involved: device id, agent version, timestamp.

async function recordHeartbeat(result) {
  try {
    await chrome.storage.local.set({
      heartbeatHealth: Object.assign({ at: new Date().toISOString() }, result),
    });
  } catch (e) { /* diagnostics are best-effort */ }
}

async function sendHeartbeat() {
  if (!policy.governance.endpoint) return; // local-only: nothing to ping
  if (enrollmentHolds(policy)) return; // no credential yet: the ping would be unauthenticated
  if (reporter.paused() === 'quarantine') return; // events belong to another destination right now
  // A recently delivered event batch already proved liveness (and refreshed
  // the collector's last-seen); do not stack an empty POST on top of it.
  try {
    const { reporterHealth } = await chrome.storage.local.get('reporterHealth');
    if (reporterHealth && reporterHealth.lastFlushOk && reporterHealth.lastFlushAt &&
        Date.now() - Date.parse(reporterHealth.lastFlushAt) < HEARTBEAT_SKIP_AFTER_MS) {
      return;
    }
  } catch (e) { /* send it: a redundant ping is cheaper than none */ }
  const token = credentialFor(policy) || policy.governance.token;
  try {
    const res = await fetchBounded(policy.governance.endpoint, {
      method: 'POST',
      redirect: 'error',
      headers: Object.assign(
        { 'content-type': 'application/json' },
        token ? { authorization: `Bearer ${token}` } : {}
      ),
      body: JSON.stringify({
        schemaVersion: 1,
        events: [],
        heartbeat: { deviceId, agentVersion: SR.VERSION, ts: new Date().toISOString() },
      }),
    }, HEARTBEAT_TIMEOUT_MS);
    await recordHeartbeat(res.ok
      ? { ok: true, status: res.status }
      : { ok: false, status: res.status, error: `endpoint answered ${res.status}` });
  } catch (e) {
    await recordHeartbeat({ ok: false, error: String((e && e.message) || e) });
  }
}

// Created at top level so the object exists before load() finishes; it is
// configured (endpoint/token) by rebuild(). Handlers await `ready` before
// using it, so no event is dropped on a cold wake. The queue AND the retry
// state are persisted: a suspended worker must not forget its backoff or
// its dropped count.
const reporter = SR.createReporter({
  // The rejection must reach the reporter: save() settles it into a
  // { durable: false, error } status, so the durability failure is
  // surfaced instead of silently swallowed (1c-4).
  persist: (queue, meta) =>
    chrome.storage.local.set({ eventQueue: queue, reporterMeta: meta }),
});

// The policy handed to content scripts and cached for the next page load:
// tokens never leave the worker *by message* — publicPolicy() strips them —
// and at rest they are sealed ciphertext (see src/secrets.js): storage.local
// is readable from content scripts, so a plaintext token never sits there.
// The cache lets a content script act on the last known policy during its
// policy-request round-trip instead of having to stop the user's first
// submission (the previous cold-start queue replayed inputs without
// replaying them to the page).
function publicPolicy() {
  return Object.assign({}, policy, {
    governance: Object.assign({}, policy.governance, { token: '', policyToken: '', enrollmentToken: '' }),
  });
}

// Alarms persist across worker restarts. Creating them unconditionally
// would reset the schedule on every wake — and the worker wakes on every
// event — which can postpone flushing indefinitely on an active tab. An
// alarm is created only when missing, or recreated when its period
// actually changed.
async function ensureAlarms() {
  try {
    if (!(await chrome.alarms.get(FLUSH_ALARM))) {
      await chrome.alarms.create(FLUSH_ALARM, { periodInMinutes: 1, delayInMinutes: 1 });
    }
    const minutes = Math.max(1, Number(policy.governance.refreshMinutes) || 15);
    const existing = await chrome.alarms.get(POLICY_ALARM);
    if (!existing || existing.periodInMinutes !== minutes) {
      await chrome.alarms.create(POLICY_ALARM, { periodInMinutes: minutes, delayInMinutes: minutes });
    }
    if (!(await chrome.alarms.get(UPDATE_ALARM))) {
      await chrome.alarms.create(UPDATE_ALARM, { periodInMinutes: 24 * 60, delayInMinutes: 60 });
    }
    if (!(await chrome.alarms.get(HEARTBEAT_ALARM))) {
      await chrome.alarms.create(HEARTBEAT_ALARM, { periodInMinutes: 24 * 60, delayInMinutes: 5 });
    }
  } catch (e) { /* alarms are best-effort */ }
}

// Rebuild the effective policy from the raw sources instead of merging
// onto the live one, so rules an administrator deletes actually go away.
// When the reporting destination changes, the reporter quarantines the
// events queued for the old one; they are parked in storage until a
// person discards them from the popup — never auto-sent, never
// auto-deleted. An existing quarantine is kept and extended (two
// destination changes between popup visits); the oldest quarantine's
// destination is the one shown.
// The quarantine writer handed to the reporter: extend the stored
// quarantine (never auto-sent, never auto-deleted; an existing quarantine
// is kept and extended, the oldest's destination is the one shown).
// configure() awaits this BEFORE clearing its live queue — a rejection
// leaves the events in the queue (reporting paused) instead of losing
// them, and the failure reaches the popup (2026-12-20 review, P1-2).
// Quarantine storage is read-modify-write across two keys; serialize every
// mutation (parking and discarding) so a discard between a parking read and
// its write cannot lose parked events or double-count (P2-6).
let quarantineTail = Promise.resolve();
function withQuarantineLock(fn) {
  const run = quarantineTail.then(fn, fn);
  quarantineTail = run.then(() => {}, () => {});
  return run;
}

function parkQuarantine({ destination, events }) {
  return withQuarantineLock(async () => {
    const stored = await chrome.storage.local.get([QUARANTINE_KEY, 'quarantineStats']);
    const prior = stored[QUARANTINE_KEY] || {
      destination,
      events: [],
      quarantinedAt: new Date().toISOString(),
    };
    // Idempotent parking: if a crash lands between the quarantine write
    // and clearing the live queue, a restart parks the same events again.
    // Deduplicate by eventId so the quarantine holds each event once
    // (P3-14: duplicates, not loss).
    const existing = Array.isArray(prior.events) ? prior.events : [];
    const seen = new Set(existing.map((e) => e && e.eventId).filter(Boolean));
    const fresh = [];
    for (const e of events) {
      const id = e && e.eventId;
      if (id) {
        if (seen.has(id)) continue;
        seen.add(id);
      }
      fresh.push(e);
    }
    const combined = existing.concat(fresh);
    const overflowed = Math.max(0, combined.length - QUARANTINE_CAP);
    prior.events = combined.slice(-QUARANTINE_CAP); // cap oldest-first, like the live queue
    const update = { [QUARANTINE_KEY]: prior };
    if (overflowed > 0) {
      // The oldest stranded events past the cap are gone. Every other loss
      // path is recorded — the human discard counts into discardedTotal
      // (popup row) and the live queue counts droppedOverflow (1c-4) — so
      // an overflow may not be the silent one: count it the same way, and
      // the popup row reads it straight out of quarantineStats.
      const stats = stored.quarantineStats || { discardedTotal: 0 };
      stats.overflowTotal = (stats.overflowTotal || 0) + overflowed;
      stats.lastOverflowAt = new Date().toISOString();
      update.quarantineStats = stats;
    }
    await chrome.storage.local.set(update);
  });
}

function freshRemoteDoc(policyUrl) {
  // The cached document composes only while it is fresh (1c-8) AND belongs
  // to the currently configured policy URL (P1-8): removing or changing
  // the URL must stop a stale document from governing immediately.
  if (!remotePolicy || !policyUrl) return null;
  if (remotePolicy.url !== policyUrl) return null;
  if (Date.now() - remotePolicy.at >= REMOTE_POLICY_TTL_MS) return null;
  return remotePolicy.doc;
}

async function rebuild() {
  // Compute the base governance first so the remote cache can be matched
  // against the URL that would be configured without it (governance is
  // never taken from a remote document).
  const base = sanitize(SR.composePolicy({ local: localOverrides(), managed: rawManaged, remote: null }));
  const remoteDoc = freshRemoteDoc(base.governance.policyUrl);
  policy = sanitize(SR.composePolicy({ local: localOverrides(), managed: rawManaged, remote: remoteDoc }));
  await pruneEnrollment();
  const { quarantined, quarantineError } = await reporter.configure({
    endpoint: policy.governance.endpoint,
    // The device credential, once minted, is the event bearer; a shared
    // token remains the fallback during enrollment or migration. The
    // enrollment token itself is never sent here.
    token: credentialFor(policy) || policy.governance.token,
    quarantine: parkQuarantine,
  });
  if (quarantineError) {
    // Visible immediately, not on the next flush attempt: the popup's
    // pipeline-health row reads this record and says why delivery stopped.
    await recordFlush({
      deferred: true,
      paused: 'quarantine',
      error: `quarantine write failed: ${quarantineError}`,
    });
  } else if (reporter.paused() !== 'quarantine') {
    // A parked quarantine — or a destination that matches the queue again
    // so nothing needs parking — resolves a previous failure's pause.
    // Rewrite only the pause/error fields: no synthetic "flush ok" timestamp
    // is claimed for a flush that did not happen.
    try {
      const stored = await chrome.storage.local.get(['reporterHealth']);
      const health = stored.reporterHealth;
      if (health && health.paused === 'quarantine') {
        await chrome.storage.local.set({
          reporterHealth: { ...health, paused: '', lastError: '' },
        });
      }
    } catch (e) { /* diagnostics are best-effort */ }
  }
  // Cache the composed policy for content scripts (no tokens). Best-effort:
  // a storage failure leaves the previous cache in place, not a broken worker.
  chrome.storage.local.set({
    policyCache: { policy: publicPolicy(), savedAt: Date.now() },
  }).catch(() => {});
  // The remote-policy state describes the policy just composed; it is
  // only meaningful once policy (incl. its policyUrl) is up to date.
  remotePolicyState = describeRemoteState(remotePolicyError);
  await reconcileOptionalOrigins();
  ensureAlarms();
  recordDeliveryMode();
  ensureEnrollment().catch(() => {});
}

// The optional host permissions the current policy has a reason to hold:
// exactly the configured governance origins (event delivery, remote
// policy, explicit enrollment URL). AI-site content script access is a
// separate manifest grant, not part of this set.
function configuredOriginPatterns() {
  const patterns = new Set();
  for (const u of [
    policy.governance.endpoint,
    policy.governance.policyUrl,
    policy.governance.enrollmentUrl,
  ]) {
    if (u && isEndpointUrl(u)) {
      try { patterns.add(new URL(u).origin + '/*'); } catch (e) { /* sanitize() validated this */ }
    }
  }
  return [...patterns];
}

async function recordPermissionHealth(result) {
  const record = Object.assign({ at: new Date().toISOString() }, result);
  try {
    await chrome.storage.local.set({ permissionHealth: record });
  } catch (e) { /* diagnostics are best-effort */ }
  return record;
}

// A permission granted for an old destination (or before reporting was
// disabled) must not linger once the effective policy no longer names that
// origin. Options save/reset already revokes stale origins; this covers
// managed-policy changes, endpoint moves and deletions that happen without
// the options form (granting still requires a user gesture and happens in
// the options page). Only optional origins are removed: Chrome's getAll()
// also lists the required content-script site matches, which must never be
// passed to permissions.remove().
let lastReconciledKeepKey = null;

async function reconcileOptionalOrigins() {
  if (!chrome.permissions || !chrome.permissions.getAll || !chrome.permissions.remove) {
    return { ok: true, skipped: true, removed: [] };
  }
  const keep = configuredOriginPatterns();
  const keepKey = keep.slice().sort().join('\n');
  const destinationsChanged = lastReconciledKeepKey !== null && lastReconciledKeepKey !== keepKey;
  lastReconciledKeepKey = keepKey;
  let manifest;
  try {
    manifest = chrome.runtime && chrome.runtime.getManifest
      ? chrome.runtime.getManifest()
      : null;
    if (!manifest) throw new Error('extension manifest unavailable');
  } catch (e) {
    const error = `could not read extension permissions metadata: ${String((e && e.message) || e)}`;
    await recordPermissionHealth({ ok: false, error, failed: [] });
    return { ok: false, error };
  }
  let stale;
  try {
    const all = await chrome.permissions.getAll();
    stale = SR.removableOriginPatterns((all && all.origins) || [], keep, manifest);
  } catch (e) {
    const error = `could not list permissions: ${String((e && e.message) || e)}`;
    await recordPermissionHealth({ ok: false, error, failed: [] });
    return { ok: false, error };
  }
  // During the grant-to-save window an origin can be optional but not yet
  // named by the policy (Save writes the policy only after opening and
  // sealing the secrets). Leave a just-granted origin alone for a short
  // grace period on unchanged-policy rebuilds; a destination change (e.g.
  // a managed policy move) must still clean up immediately. The options
  // page also revokes a failed Save's grant explicitly, and a later
  // rebuild removes a deferred origin if the grant is never persisted.
  let deferred = false;
  if (recentPermissionGrants.size && !destinationsChanged) {
    const now = Date.now();
    stale = stale.filter((origin) => {
      const at = recentPermissionGrants.get(origin);
      if (at === undefined) return true;
      if (now - at < PERMISSION_GRANT_GRACE_MS) { deferred = true; return false; }
      recentPermissionGrants.delete(origin);
      return true;
    });
  }
  if (!stale.length) {
    await recordPermissionHealth({ ok: true, removed: [], failed: [] });
    return { ok: true, removed: [], deferred };
  }
  let removed;
  try {
    removed = await chrome.permissions.remove({ origins: stale });
  } catch (e) {
    const error = `could not remove stale site access: ${String((e && e.message) || e)}`;
    await recordPermissionHealth({ ok: false, error, failed: stale });
    return { ok: false, error, failed: stale };
  }
  if (removed !== true) {
    // A concurrent cleanup (e.g. options save) may have already removed
    // them; verify before reporting a failure.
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

// Delivery mode records whether the extension holds optional host
// permissions for the configured destinations. With them, cross-origin
// fetches bypass CORS entirely — any collector works. Without them the
// worker falls back to ordinary CORS (the reference collector sends
// permissive headers, so delivery usually still works). The popup shows
// the mode, so a delivery problem is never a mystery.
async function recordDeliveryMode() {
  const origins = configuredOriginPatterns();
  let mode = 'none';
  if (origins.length) {
    mode = 'limited';
    try {
      if (await chrome.permissions.contains({ origins })) mode = 'full';
    } catch (e) { /* permissions API unavailable: CORS fallback applies */ }
  }
  try {
    await chrome.storage.local.set({
      deliveryMode: { mode, origins, checkedAt: new Date().toISOString() },
    });
  } catch (e) { /* diagnostics are best-effort */ }
}

// A revocation (chrome://extensions) must downgrade the visible state,
// and a fresh grant must upgrade it — both re-record the delivery mode,
// which the popup reads from storage.
// A permission just granted from the options page is not in the persisted
// policy yet while the Save handler opens/seals the secrets and writes it.
// Remember recent grants so an unrelated rebuild (alarm, remote refresh,
// cold wake from the permission-added event) cannot revoke the grant in
// that window; the options page still revokes it explicitly if Save fails.
const recentPermissionGrants = new Map();
const PERMISSION_GRANT_GRACE_MS = 60 * 1000;
function notePermissionGrants(perms) {
  const now = Date.now();
  for (const origin of (perms && Array.isArray(perms.origins) && perms.origins) || []) {
    if (typeof origin === 'string' && origin) recentPermissionGrants.set(origin, now);
  }
  for (const [origin, at] of recentPermissionGrants) {
    if (now - at >= PERMISSION_GRANT_GRACE_MS) recentPermissionGrants.delete(origin);
  }
}

if (chrome.permissions && chrome.permissions.onRemoved) {
  chrome.permissions.onRemoved.addListener(() => {
    ready().then(() => recordDeliveryMode(), () => {});
  });
}
if (chrome.permissions && chrome.permissions.onAdded) {
  chrome.permissions.onAdded.addListener((perms) => {
    notePermissionGrants(perms);
    ready().then(() => recordDeliveryMode(), () => {});
  });
}

function managedPresent() {
  return Boolean(rawManaged && Object.keys(rawManaged).length);
}

async function readManaged() {
  try {
    const managed = await chrome.storage.managed.get(null);
    return managed && Object.keys(managed).length ? managed : null;
  } catch (e) {
    // A read failure is not "no administrator": fail closed. Keep the last
    // known managed policy in this worker life; on a cold start with none
    // known, impose the warn floor so local overrides cannot loosen policy
    // while the administrative source is unavailable (P3-6).
    if (rawManaged) return rawManaged;
    return { defaultAction: 'warn', uploadAction: 'warn', uploadScan: true };
  }
}

let storedMerged = false; // cold-start restore happens once per worker life

async function rebuildBase() {
  const stored = await chrome.storage.local.get([
    'policyOverrides',
    'policySecrets',
    'deviceId',
    'deviceCredential',
    'enrollmentHealth',
    'eventQueue',
    'reporterMeta',
    'remotePolicyCache',
    'lastPolicyAttempt',
    'lastPolicyAttemptAt',
  ]);
  if (!deviceId) {
    deviceId = stored.deviceId || crypto.randomUUID();
    if (stored.deviceId !== deviceId) await chrome.storage.local.set({ deviceId });
  } else if (stored.deviceId && stored.deviceId !== deviceId) {
    deviceId = stored.deviceId;
  }
  deviceCredential = await restoreCredential(stored.deviceCredential);
  const eh = stored.enrollmentHealth;
  if (eh && typeof eh === 'object') {
    enrollmentHealth = {
      state: typeof eh.state === 'string' ? eh.state : 'none',
      error: typeof eh.error === 'string' ? eh.error : '',
      at: typeof eh.at === 'string' ? eh.at : '',
      fingerprint: typeof eh.fingerprint === 'string' ? eh.fingerprint : '',
      destination: typeof eh.destination === 'string' ? eh.destination : '',
    };
  }
  const attempt = stored.lastPolicyAttempt;
  if (attempt && typeof attempt === 'object' && typeof attempt.url === 'string' && Number.isFinite(attempt.at)) {
    lastPolicyAttempt = { url: attempt.url, at: attempt.at };
  } else if (Number.isFinite(stored.lastPolicyAttemptAt)) {
    // Pre-per-URL builds persisted only the timestamp; it cannot name a URL.
    lastPolicyAttempt = { url: '', at: stored.lastPolicyAttemptAt };
  }
  // Re-merging storage into a live reporter on every policy change can
  // roll back fresher in-memory retry state or resurrect a just-sent batch
  // from a stale storage snapshot (P2-5). Merge once, before the first
  // configure(); later rebuilds only recompose policy.
  if (!storedMerged) {
    reporter.mergeStored(stored);
    storedMerged = true;
  }
  rawLocal = stored.policyOverrides || {};
  await restorePolicySecrets(stored);
  // The last good remote policy survives worker suspension: without this,
  // every restart composed policy from local overrides alone until the
  // fetch came back, and the first policy replies of a worker life could
  // be looser than the administrator's document. The cache carries its
  // fetch time ({doc, at}); a pre-TTL cache (the bare document) has an
  // unknown age and is treated as expired — the refresh that trails
  // startup re-accepts it with a real timestamp.
  const cached = stored.remotePolicyCache;
  if (cached && typeof cached === 'object' && !Array.isArray(cached)) {
    remotePolicy = cached.doc && typeof cached.doc === 'object' && !Array.isArray(cached.doc)
      ? { doc: cached.doc, at: Number(cached.at) || 0, url: typeof cached.url === 'string' ? cached.url : '' }
      : { doc: cached, at: 0, url: '' };
  }
  rawManaged = await readManaged();
  await rebuild();
}

// What the popup should believe about the remote policy, given the
// in-memory cache and (when a refresh just failed) the error. 'none' =
// no policy URL configured — the remote document is not part of this
// deployment; 'current' = a fresh document is in effect; 'stale' = the
// deployment expects a remote document but none is in effect (expired
// cache, failed refresh) and the posture fell back to local + managed.
function describeRemoteState(error) {
  const url = policy.governance.policyUrl;
  if (!url || !isEndpointUrl(url)) return { state: 'none' };
  const at = remotePolicy ? remotePolicy.at : null;
  const fresh = Boolean(remotePolicy && remotePolicy.url === url &&
    Date.now() - remotePolicy.at < REMOTE_POLICY_TTL_MS);
  const state = { state: fresh ? 'current' : 'stale' };
  if (at && fresh) state.at = at;
  if (fresh) state.ageMs = Date.now() - at;
  if (error) state.error = error;
  return state;
}

// Read a response body with an incremental byte budget. res.text()/res.json()
// buffer a hostile body whole before any size check, so the cap would not
// actually bound memory (P1-9).
async function readBodyLimited(res, cap) {
  const declared = res.headers && typeof res.headers.get === 'function'
    ? Number(res.headers.get('content-length'))
    : NaN;
  if (Number.isFinite(declared) && declared > cap) {
    throw new Error(`policy document too large (${declared} bytes; cap ${cap})`);
  }
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let total = 0;
    let text = '';
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = value instanceof Uint8Array ? value : new TextEncoder().encode(String(value));
        total += chunk.byteLength;
        if (total > cap) {
          try { await reader.cancel(); } catch (e) { /* stream already closing */ }
          throw new Error(`policy document too large (>${cap} bytes; cap ${cap})`);
        }
        text += decoder.decode(chunk, { stream: true });
      }
      text += decoder.decode();
      return text;
    } finally {
      try { reader.releaseLock(); } catch (e) { /* ignore */ }
    }
  }
  // Mocks/older runtimes without a readable stream: read then check bytes.
  const text = await res.text();
  const bytes = new TextEncoder().encode(text).byteLength;
  if (bytes > cap) throw new Error(`policy document too large (${bytes} bytes; cap ${cap})`);
  return text;
}

async function refreshRemotePolicy(opts) {
  const force = Boolean(opts && opts.force);
  const url = policy.governance.policyUrl;
  if (!url || !isEndpointUrl(url)) {
    policyRefreshSeq += 1;
    if (policyAbort) { try { policyAbort.abort(); } catch (e) { /* ignore */ } policyAbort = null; }
    remotePolicyError = '';
    remotePolicyState = { state: 'none' };
    lastPolicyAttempt = { url: '', at: 0 };
    return;
  }
  const minutes = Math.max(1, Number(policy.governance.refreshMinutes) || 15);
  const periodMs = minutes * 60000;
  // refreshMinutes must mean something: a fresh matching cache or a recent
  // failed attempt suppresses startup fetches; the policy alarm and URL
  // changes force one (P2-12).
  if (!force) {
    const fresh = remotePolicy && remotePolicy.url === url &&
      Date.now() - remotePolicy.at < periodMs;
    if (fresh) return;
    // Throttle only a recent attempt against THIS URL: a newly configured
    // URL gets its first fetch immediately even when the previous URL was
    // just attempted (the old document was already dropped).
    if (lastPolicyAttempt.url === url && Date.now() - lastPolicyAttempt.at < periodMs) return;
  }
  const seq = ++policyRefreshSeq;
  if (policyAbort) { try { policyAbort.abort(); } catch (e) { /* ignore */ } }
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  policyAbort = controller;
  lastPolicyAttempt = { url, at: Date.now() };
  chrome.storage.local.set({ lastPolicyAttempt }).catch(() => {});
  let timer;
  try {
    // The policy document gets its own token when one is configured; the
    // event token is never sent to a second host.
    const policyToken = policy.governance.policyToken;
    const timeout = new Promise((resolve, reject) => {
      timer = setTimeout(() => {
        if (controller) controller.abort();
        reject(new Error(`policy request timed out after ${POLICY_FETCH_TIMEOUT_MS}ms`));
      }, POLICY_FETCH_TIMEOUT_MS);
    });
    const res = await Promise.race([
      fetch(url, {
        headers: policyToken ? { authorization: `Bearer ${policyToken}` } : {},
        redirect: 'error',
        signal: controller ? controller.signal : undefined,
      }),
      timeout,
    ]);
    if (seq !== policyRefreshSeq) return; // a newer refresh superseded us
    if (!res.ok) throw new Error(`policy endpoint answered ${res.status}`);
    const text = await readBodyLimited(res, MAX_REMOTE_POLICY_BYTES);
    if (seq !== policyRefreshSeq) return;
    let remote;
    try {
      remote = JSON.parse(text);
    } catch (e) {
      throw new Error('policy document is not valid JSON');
    }
    if (!remote || typeof remote !== 'object' || Array.isArray(remote)) {
      throw new Error('policy document is not an object');
    }
    // The remote document may shape policy, never the reporting destination:
    // a hijacked policy URL must not be able to re-point the event stream.
    delete remote.governance;
    remotePolicy = { doc: remote, at: Date.now(), url };
    remotePolicyError = '';
    remotePolicyState = describeRemoteState('');
    // Cache it with its fetch time and source URL: a restarted worker
    // composes from the last good document only for the same URL and
    // within the TTL.
    chrome.storage.local.set({ remotePolicyCache: remotePolicy }).catch(() => {});
    await rebuild();
  } catch (e) {
    if (seq !== policyRefreshSeq) return; // superseded: ignore the old failure
    remotePolicyError = String((e && e.message) || e);
    remotePolicyState = describeRemoteState(remotePolicyError);
    // If no fresh matching document remains in effect, stop composing any
    // expired/old-URL document immediately (P1-8).
    const base = sanitize(SR.composePolicy({ local: localOverrides(), managed: rawManaged, remote: null }));
    if (!freshRemoteDoc(base.governance.policyUrl)) await rebuild();
  } finally {
    clearTimeout(timer);
    if (policyAbort === controller) policyAbort = null;
  }
}

// One ready gate: every entry point awaits it. Until the first
// rebuildBase() resolves, the endpoint is unknown, the device id unset
// and the policy is just the default — acting earlier would drop events,
// flush nothing and answer policy requests with the wrong policy. The
// remote policy refresh trails behind and never gates: it is a network
// round-trip, and event capture must not wait for it.
let readyPromise = null;
function ready() {
  if (!readyPromise) {
    readyPromise = rebuildBase().catch((e) => {
      // A failed first load (storage hiccup) must not poison every later
      // call: forget the singleton so the next entry point retries.
      readyPromise = null;
      throw e;
    });
    readyPromise.then(() => refreshRemotePolicy({ force: false }), () => {});
  }
  return readyPromise;
}

// The popup reads this to show pipeline health; the persisted event queue
// is the source of truth for depth, this records the last flush outcome.
async function recordFlush(result) {
  try {
    const durable = result.durable !== false;
    let error = result.error || '';
    if (!error && !durable) {
      error = `queue persistence failed: ${result.persistError || 'storage unavailable'}`;
    }
    await chrome.storage.local.set({
      reporterHealth: {
        lastFlushAt: new Date().toISOString(),
        lastFlushOk: !error,
        paused: result.paused || '',
        lastError: error,
        lastRejected: result.rejected || 0,
        queueDepth: reporter.size(),
        droppedTotal: reporter.droppedTotal(),
        droppedOverflow: reporter.droppedOverflow(),
        rejectedTotal: reporter.rejectedTotal(),
      },
    });
  } catch (e) { /* diagnostics are best-effort */ }
}

// A flush triggered by a person ("Send now") may cut through the retry
// backoff; scheduled flushes wait it out. A paused result is recorded even
// though it is deferred — the popup must show why delivery is stopped.
async function flushNow(force) {
  // No credential and no shared token yet: sending would only burn an
  // unauthenticated request. The queue is kept and the popup shows the
  // enrollment state.
  if (enrollmentHolds(policy)) return;
  const result = await reporter.flush({ force });
  if (!result.deferred || result.paused) await recordFlush(result);
}

chrome.runtime.onInstalled.addListener((details) => {
  // First run: open the plain-language onboarding once, and start a fresh
  // install on the scope that page promises. An update or a re-enable
  // never re-runs the tour and never touches the configuration: an
  // upgrade keeps whatever detection configuration — or its implicit
  // upgrade default — the user already had.
  if (details && details.reason === 'install') {
    // The tour opens once: the storage flag also makes a duplicate install
    // event harmless. Every browser call is guarded individually — an
    // unopenable tab must not stop the configuration write below.
    try {
      chrome.storage.local.get('onboardedAt').then(({ onboardedAt } = {}) => {
        try {
          if (!onboardedAt && chrome.runtime.getURL && chrome.tabs && chrome.tabs.create) {
            chrome.tabs.create({ url: chrome.runtime.getURL('src/onboarding.html') });
          }
        } catch (e) { /* a tab could not be opened: the popup still explains */ }
      }).catch(() => {});
    } catch (e) { /* storage unavailable */ }
    // Fresh install: adopt the onboarding default (India + Global,
    // Recommended) from the same model the settings UI uses —
    // SR.defaultDetectionConfig, loaded above. Only a missing
    // configuration is written, so an existing user's saved scope (or a
    // deliberately unset one) is never overwritten. Until this write
    // lands, a content script briefly runs the upgrade default, which is
    // broader, never narrower.
    try {
      chrome.storage.local.get('detectionConfig').then(({ detectionConfig } = {}) => {
        if (detectionConfig !== undefined && detectionConfig !== null) return;
        Promise.resolve(SR.defaultDetectionConfig())
          .then((cfg) => chrome.storage.local.set({ detectionConfig: cfg }))
          .catch(() => { /* the upgrade default stays in force */ });
      }).catch(() => {});
    } catch (e) { /* storage unavailable */ }
  }
  ready();
});
chrome.runtime.onStartup.addListener(() => { ready(); });

chrome.alarms.onAlarm.addListener(async (alarm) => {
  try {
    await ready();
  } catch (e) { return; /* the next alarm or message retries the load */ }
  if (alarm.name === FLUSH_ALARM) await flushNow(false);
  if (alarm.name === POLICY_ALARM) {
    await refreshRemotePolicy({ force: true });
    // The alarm is also the retry clock for a throttled enrollment failure.
    ensureEnrollment().catch(() => {});
  }
  if (alarm.name === UPDATE_ALARM) {
    // Absent outside Chromium (or in tests' bare sandbox): the alarm is
    // still the right schedule, the check is just a no-op without it.
    try {
      if (typeof chrome.runtime.requestUpdateCheck === 'function') {
        chrome.runtime.requestUpdateCheck(() => {});
      }
    } catch (e) { /* update checks are best-effort */ }
  }
  if (alarm.name === HEARTBEAT_ALARM) await sendHeartbeat();
  if (alarm.name === OCR_IDLE_ALARM) {
    // A job running right now disarmed this alarm (or tried to); if the
    // clear failed, the document outliving its idle timer for ten more
    // minutes is the cheaper mistake.
    if (ocrJobsRunning > 0) return;
    try {
      if (await chrome.offscreen.hasDocument()) await chrome.offscreen.closeDocument();
    } catch (e) { /* the document is gone or already closing */ }
  }
});

// --- OCR routing ----------------------------------------------------------
// Content script → here → offscreen document. The hop through this worker
// exists because chrome.runtime messaging is JSON-only between a content
// script and extension contexts; the image arrives as a data URL and the
// recognized text returns the same way. Neither is retained here.

let creatingOffscreen = null;

async function ensureOffscreen() {
  if (await chrome.offscreen.hasDocument()) return;
  // Serialize concurrent creators: two simultaneous first jobs must not
  // both call createDocument (the second would throw "already exists").
  if (!creatingOffscreen) {
    creatingOffscreen = chrome.offscreen.createDocument({
      url: OFFSCREEN_URL,
      reasons: ['WORKERS'],
      justification: 'Runs the on-device OCR engine for submitted images.',
    }).finally(() => { creatingOffscreen = null; });
  }
  await creatingOffscreen;
}

// A request/response round trip to the offscreen document. No listener
// answering (host not loaded yet) rejects via chrome.runtime.lastError; a
// listener that took the message but never answers (host wedged) rejects
// via the timeout.
function sendToHost(msg, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('ocr host did not answer')), timeoutMs);
    try {
      chrome.runtime.sendMessage(msg, (res) => {
        clearTimeout(timer);
        if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
        else resolve(res);
      });
    } catch (e) {
      clearTimeout(timer);
      reject(e);
    }
  });
}

// createDocument resolves around load, but "loaded" must mean "the host's
// listener is registered" before the first real job is sent, so the worker
// pings until the host answers or this gives up.
async function pingOffscreen() {
  let lastErr = null;
  for (let i = 0; i < 20; i++) {
    try {
      const res = await sendToHost({ type: 'sam:ocr-ping' }, 1000);
      if (res && res.ok) return;
      lastErr = new Error('ocr host not ready');
    } catch (e) {
      lastErr = e;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw lastErr || new Error('ocr host never became ready');
}

// Jobs currently in flight to the offscreen document. The idle alarm
// tears the document down after ten quiet minutes — but the alarm is
// armed by whichever job finished LAST, and an alarm armed by an earlier
// job can fire MID-JOB, closing the document under a running one
// (2026-12-21 recheck, item 3). So a job start clears the pending alarm,
// and the alarm is re-armed only when the last job finishes.
let ocrJobsRunning = 0;

function clearOcrIdleAlarm() {
  return Promise.resolve()
    .then(() => chrome.alarms.clear(OCR_IDLE_ALARM))
    .catch(() => { /* best-effort */ });
}

function armOcrIdleAlarm() {
  return Promise.resolve()
    .then(() => chrome.alarms.create(OCR_IDLE_ALARM, { delayInMinutes: 10 }))
    .catch(() => { /* best-effort */ });
}

function handleOcr(msg, respond, hostMsg, done) {
  (async () => {
    try {
      ocrJobsRunning += 1;
      await clearOcrIdleAlarm();
      await ensureOffscreen();
      await pingOffscreen();
      // The client enforces its own timeout; this outer bound only stops
      // this worker from holding the channel open for a job that already
      // gave up (the content-side reply to a dead channel is harmless).
      const res = await sendToHost(hostMsg, 60000);
      respond(res);
    } catch (e) {
      respond({ ok: false, error: String((e && e.message) || e) });
    } finally {
      if (done) { try { done(); } catch (e) { /* bookkeeping never breaks the job path */ } }
      ocrJobsRunning -= 1;
      if (ocrJobsRunning <= 0) {
        ocrJobsRunning = 0;
        await armOcrIdleAlarm();
      }
    }
  })();
}

// Settings saved in the options page (or pushed by an administrator) take
// effect without a worker restart. Serialized behind `ready` so a change
// landing during the first load cannot race the device id.
chrome.storage.onChanged.addListener(async (changes, area) => {
  if (area !== 'local' && area !== 'managed') return;
  // policySecrets carries the sealed governance tokens: a rotated token
  // must take effect immediately, not at the next worker wake.
  if (area === 'local' && !changes.policyOverrides && !changes.policySecrets) return; // our own queue/policy writes
  try {
    await ready();
    const beforeUrl = policy.governance.policyUrl || '';
    const beforeToken = policy.governance.policyToken || '';
    await rebuildBase();
    const afterUrl = policy.governance.policyUrl || '';
    const afterToken = policy.governance.policyToken || '';
    if (afterUrl !== beforeUrl || afterToken !== beforeToken) {
      remotePolicyError = '';
      if (!afterUrl) {
        remotePolicy = null;
        lastPolicyAttempt = { url: '', at: 0 };
        await chrome.storage.local.remove('remotePolicyCache').catch(() => {});
        await rebuild();
      } else {
        // The configured policy source changed: fetch immediately rather
        // than waiting for the next alarm (P2-2).
        await refreshRemotePolicy({ force: true });
      }
    }
  } catch (e) { /* the next entry point retries the load */ }
});

// One toast per tab: with all_frames enabled, mirrored editors and
// embedded chats can let two frames observe the same submission. Warn
// toasts pass this gate; blocks always show.
const toastGate = new Map();

// Streamed PDF pages relay to the tab that asked for the job. The map
// holds job id → tab id for in-flight jobs and is cleaned up when the
// job's final reply crosses back (or the ferry fails).
const pdfJobTabs = new Map();

// Toolbar badge: a per-tab, per-page-load counter of flagged submissions,
// coloured by the most severe action seen. The colours are the toast
// palette (warn amber, block red) so the badge and the on-page
// intervention always agree. Purely local UI — read straight off the
// reported event; nothing is stored or sent. The badge clears when the
// tab navigates or closes, so it always describes the page the user is
// looking at.
const BADGE_COLORS = {
  warned: [245, 158, 11, 255],  // #F59E0B — the warn toast border
  blocked: [239, 68, 68, 255],  // #EF4444 — the block toast border
};
const tabBadges = new Map(); // tabId → { count, worst } for the current page load

function updateBadge(tabId, action) {
  if (tabId == null) return;
  if (tabBadges.size > 128) tabBadges.clear(); // same leak bound as toastGate
  const badge = tabBadges.get(tabId) || { count: 0, worst: 'warned' };
  badge.count += 1;
  if (action === 'blocked') badge.worst = 'blocked';
  tabBadges.set(tabId, badge);
  // Chrome badge text caps at 4 characters; 9+ keeps the counter honest
  // past the readable range.
  const text = badge.count > 9 ? '9+' : String(badge.count);
  try {
    if (chrome.action && chrome.action.setBadgeText) {
      chrome.action.setBadgeText({ tabId, text });
      chrome.action.setBadgeBackgroundColor({ tabId, color: BADGE_COLORS[badge.worst] });
    }
  } catch (e) { /* the action API can be unavailable in stripped contexts */ }
}

function clearBadge(tabId) {
  tabBadges.delete(tabId);
  try {
    if (chrome.action && chrome.action.setBadgeText) {
      chrome.action.setBadgeText({ tabId, text: '' });
    }
  } catch (e) { /* ignore */ }
}

if (chrome.tabs && chrome.tabs.onUpdated && chrome.tabs.onRemoved) {
  chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
    // A navigation starts a fresh page: the last page's interventions no
    // longer describe what is on screen.
    if (changeInfo && changeInfo.status === 'loading') clearBadge(tabId);
  });
  chrome.tabs.onRemoved.addListener((tabId) => {
    // Drop the state; no API call — the tab (and its badge) is gone.
    tabBadges.delete(tabId);
  });
}

function handle(msg, sender, respond) {
  if (msg && msg.type === 'sam:policy-request') {
    // Least privilege: content scripts see whether the deployment is
    // governed (for messaging) but never the tokens.
    // How the remote half of that policy is doing (1c-8): 'stale' means
    // the deployment expects an administrator document but none is in
    // effect — the posture fell back to local + managed.
    respond({
      policy: publicPolicy(),
      remotePolicy: remotePolicyState,
      managed: managedPresent(),
      // What the popup needs to explain a held queue. Never the credential.
      enrollment: {
        configured: enrollmentConfigured(policy),
        state: enrollmentHealth.state,
        error: enrollmentHealth.error,
      },
    });
    return;
  }
  if (msg && msg.type === 'sam:flush') {
    flushNow(true).then(
      () => respond({ ok: true }),
      () => respond({ ok: false })
    );
    return;
  }
  if (msg && msg.type === 'sam:discard-quarantine') {
    // Only trusted extension surfaces (the popup, the options page — however
    // they are opened) may discard: a content script runs in the page's
    // renderer and must never be able to delete held telemetry. The
    // discriminator is the sender's origin, not the presence of a tab:
    // extension pages can be opened as tabs too. getURL('') is the
    // extension's URL prefix.
    const fromExtensionPage = sender && typeof sender.url === 'string' &&
      sender.url.startsWith(chrome.runtime.getURL(''));
    if (!fromExtensionPage) {
      respond({ ok: false, discarded: 0, error: 'content scripts may not discard' });
      return;
    }
    // A person has reviewed the stranded queue and chosen to discard it.
    // The count is recorded so the loss is never silent — it happened by
    // decision, and the decision is visible. In a managed deployment the
    // popup does not offer this and the worker refuses it too (P2-13):
    // ORG compliance telemetry is not the employee's to delete from the UI.
    if (managedPresent()) {
      respond({ ok: false, discarded: 0, error: 'managed' });
      return;
    }
    (async () => {
      try {
        const n = await withQuarantineLock(async () => {
          const stored = await chrome.storage.local.get([QUARANTINE_KEY, 'quarantineStats']);
          const held = stored[QUARANTINE_KEY];
          const count = held && Array.isArray(held.events) ? held.events.length : 0;
          if (count > 0) {
            const stats = stored.quarantineStats || { discardedTotal: 0 };
            stats.discardedTotal += count;
            stats.lastDiscardedAt = new Date().toISOString();
            await chrome.storage.local.set({ quarantineStats: stats });
            await chrome.storage.local.remove(QUARANTINE_KEY);
          }
          return count;
        });
        respond({ ok: true, discarded: n });
      } catch (e) {
        respond({ ok: false });
      }
    })();
    return;
  }
  if (msg && msg.type === 'sam:event' && msg.event) {
    const event = Object.assign({}, msg.event, { deviceId });
    // The badge is set from the reported action before anything else: it
    // must not depend on the queue, the reporter or an endpoint existing.
    if (event.action === 'warned' || event.action === 'blocked') {
      updateBadge(sender && sender.tab && sender.tab.id, event.action);
    }
    // enqueue resolves only after the queue is durably persisted (1c-4).
    // Flush through flushNow so a failed enqueue-time delivery is recorded
    // in reporterHealth — otherwise the popup shows nothing until the next
    // alarm (up to a minute later) and a delivery outage starts invisible.
    // Local-only mode (no endpoint) is not a persistence failure: nothing
    // is queued by design, and saying so on every submission would just be
    // console noise.
    reporter.enqueue(event).then((enqueued) => {
      if (enqueued.queued) flushNow(false);
      if (enqueued.queued && !enqueued.durable) {
        // Storage failed under us: the popup must not claim an event
        // count the next restart cannot confirm. Logged for the console;
        // the queue keeps the event in memory for the next save.
        console.warn('[sam] event not durably queued:', enqueued.error);
      }
    });
    respond({ ok: true });
    return;
  }
  if (msg && msg.type === 'sam:toast-gate') {
    const tabId = sender && sender.tab && sender.tab.id;
    if (tabId == null) { respond({ gated: false }); return; }
    const now = Date.now();
    if (now - (toastGate.get(tabId) || 0) < 8000) { respond({ gated: true }); return; }
    if (toastGate.size > 64) toastGate.clear();
    toastGate.set(tabId, now);
    respond({ gated: false });
    return;
  }
  if (msg && msg.type === 'sam:ocr' && typeof msg.dataUrl === 'string') {
    handleOcr(msg, respond, { type: 'sam:ocr-run', dataUrl: msg.dataUrl });
    return;
  }
  if (msg && msg.type === 'sam:ocr-pdf' && typeof msg.pdf === 'string') {
    // A scanned PDF crosses to the offscreen document whole (base64) and
    // is rendered and read there page by page under the host's stopping
    // rule; the worker only ferries it and keeps the idle alarm honest.
    // Finished pages stream back through here to the tab that asked (the
    // sam:ocr-pdf-page branch below), so the client counts each page the
    // moment it is read instead of waiting for the whole job.
    const tabId = sender && sender.tab && sender.tab.id;
    if (tabId != null && msg.job != null) pdfJobTabs.set(msg.job, tabId);
    // The offscreen document has no chrome.storage (only chrome.runtime),
    // so its detection adapter would fall back to the upgrade default and
    // judge pages with the wrong scope — a US user's SSN pages would read
    // as clean and stop the job after two pages. The worker holds the live
    // configuration, so it hands the host the effective scope with the job.
    handleOcr(msg, respond, {
      type: 'sam:ocr-pdf', pdf: msg.pdf, job: msg.job,
      mixed: msg.mixed === true, classes: SR.detectionScopeIds(),
    }, () => {
      if (msg.job != null) pdfJobTabs.delete(msg.job);
    });
    return;
  }
  if (msg && msg.type === 'sam:ocr-pdf-page' && msg.job != null) {
    // A streamed page from the offscreen host, on its way to the tab that
    // requested the job. Fire-and-forget: the client settles on the job's
    // real reply; the page only carries text early.
    const tabId = pdfJobTabs.get(msg.job);
    if (tabId != null && typeof chrome.tabs !== 'undefined' && chrome.tabs.sendMessage) {
      chrome.tabs.sendMessage(
        tabId,
        { type: 'sam:ocr-pdf-page', job: msg.job, page: msg.page, totalPages: msg.totalPages, text: msg.text, typed: msg.typed }
      ).catch(() => { /* tab gone: nothing consumes the page */ });
    }
    return;
  }
  respond({});
}

chrome.runtime.onMessage.addListener((msg, sender, respond) => {
  // The OCR host owns these message types. This worker must never answer
  // them: with multiple onMessage listeners the first sendResponse wins,
  // and a ready-gated {} from here would race (and usually outrun) the
  // real result coming back from the offscreen document.
  if (msg && (msg.type === 'sam:ocr-run' || msg.type === 'sam:ocr-ping')) return false;
  ready().then(
    () => {
      try { handle(msg, sender, respond); } catch (e) { respond({}); }
    },
    () => respond({ ok: false })
  );
  return true; // every reply is asynchronous now
});

ready();
