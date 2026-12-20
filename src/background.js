/*
 * Shadow AI Monitor — service worker.
 *
 * Owns configuration, the device id, policy refresh and the reporter.
 * Classic worker: imports the shared modules with importScripts.
 *
 * Policy sources: defaults, the user's local overrides, managed policy
 * (enterprise) and a remote policy document. Once an administrative
 * source exists it is the authority for actions and the strictest value
 * wins — nothing above it can loosen what it set (see SR.composePolicy).
 * The remote document may shape policy but never the reporting
 * destination (governance keys are stripped before merging).
 */
importScripts('policy.js', 'events.js', 'reporter.js');

const SR = self.SR;
const FLUSH_ALARM = 'sam-flush';
const POLICY_ALARM = 'sam-policy';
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
let deviceId = null;

function isHttps(url) {
  try { return new URL(url).protocol === 'https:'; } catch (e) { return false; }
}

// Only HTTPS endpoints are ever used; anything else is treated as unset so
// local-only behaviour (always warn) applies.
function sanitize(p) {
  if (p.governance.endpoint && !isHttps(p.governance.endpoint)) p.governance.endpoint = '';
  if (p.governance.policyUrl && !isHttps(p.governance.policyUrl)) p.governance.policyUrl = '';
  return p;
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
async function parkQuarantine({ destination, events }) {
  const stored = await chrome.storage.local.get([QUARANTINE_KEY, 'quarantineStats']);
  const prior = stored[QUARANTINE_KEY] || {
    destination,
    events: [],
    quarantinedAt: new Date().toISOString(),
  };
  const combined = prior.events.concat(events);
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
}

async function rebuild() {
  // The cached document composes only while it is fresh (1c-8): past the
  // TTL it no longer speaks for the administrator, and the composition
  // falls back to local + managed.
  const remoteDoc = remotePolicy && Date.now() - remotePolicy.at < REMOTE_POLICY_TTL_MS
    ? remotePolicy.doc
    : null;
  policy = sanitize(SR.composePolicy({ local: rawLocal, managed: rawManaged, remote: remoteDoc }));
  const { quarantined, quarantineError } = await reporter.configure({
    endpoint: policy.governance.endpoint,
    token: policy.governance.token,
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
  } else if (quarantined && quarantined.events.length) {
    // A parked quarantine resolves a previous failure's pause: rewrite only
    // the pause/error fields — no synthetic "flush ok" timestamp is claimed
    // for a flush that did not happen.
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
  // The remote-policy state describes the policy just composed; it is
  // only meaningful once policy (incl. its policyUrl) is up to date.
  remotePolicyState = describeRemoteState(remotePolicyState.error);
  ensureAlarms();
  recordDeliveryMode();
}

// Delivery mode records whether the extension holds optional host
// permissions for the configured destinations. With them, cross-origin
// fetches bypass CORS entirely — any collector works. Without them the
// worker falls back to ordinary CORS (the reference collector sends
// permissive headers, so delivery usually still works). The popup shows
// the mode, so a delivery problem is never a mystery.
async function recordDeliveryMode() {
  const patterns = new Set();
  for (const u of [policy.governance.endpoint, policy.governance.policyUrl]) {
    if (u && isHttps(u)) {
      try { patterns.add(new URL(u).origin + '/*'); } catch (e) { /* sanitize() validated this */ }
    }
  }
  const origins = [...patterns];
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
if (chrome.permissions && chrome.permissions.onRemoved) {
  chrome.permissions.onRemoved.addListener(() => {
    ready().then(() => recordDeliveryMode(), () => {});
  });
}
if (chrome.permissions && chrome.permissions.onAdded) {
  chrome.permissions.onAdded.addListener(() => {
    ready().then(() => recordDeliveryMode(), () => {});
  });
}

async function readManaged() {
  try {
    const managed = await chrome.storage.managed.get(null);
    return managed && Object.keys(managed).length ? managed : null;
  } catch (e) {
    return null;
  }
}

async function rebuildBase() {
  const stored = await chrome.storage.local.get([
    'policyOverrides',
    'deviceId',
    'eventQueue',
    'reporterMeta',
    'remotePolicyCache',
  ]);
  if (!deviceId) {
    deviceId = stored.deviceId || crypto.randomUUID();
    if (stored.deviceId !== deviceId) await chrome.storage.local.set({ deviceId });
  } else if (stored.deviceId && stored.deviceId !== deviceId) {
    deviceId = stored.deviceId;
  }
  reporter.mergeStored(stored);
  rawLocal = stored.policyOverrides || {};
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
      ? { doc: cached.doc, at: Number(cached.at) || 0 }
      : { doc: cached, at: 0 };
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
  if (!url || !isHttps(url)) return { state: 'none' };
  const at = remotePolicy ? remotePolicy.at : null;
  const fresh = remotePolicy && Date.now() - remotePolicy.at < REMOTE_POLICY_TTL_MS;
  const state = { state: fresh ? 'current' : 'stale' };
  if (at) state.at = at;
  if (fresh) state.ageMs = Date.now() - at;
  if (error) state.error = error;
  return state;
}

async function refreshRemotePolicy() {
  const url = policy.governance.policyUrl;
  if (!url || !isHttps(url)) {
    remotePolicyState = { state: 'none' };
    return;
  }
  try {
    // The policy document gets its own token when one is configured; the
    // event token is never sent to a second host.
    const policyToken = policy.governance.policyToken;
    const res = await fetch(url, {
      headers: policyToken ? { authorization: `Bearer ${policyToken}` } : {},
    });
    if (!res.ok) throw new Error(`policy endpoint answered ${res.status}`);
    // Read as text under a byte cap, then parse: res.json() would read a
    // hostile body whole before rejecting it.
    const text = await res.text();
    if (text.length > MAX_REMOTE_POLICY_BYTES) {
      throw new Error(`policy document too large (${text.length} bytes; cap ${MAX_REMOTE_POLICY_BYTES})`);
    }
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
    remotePolicy = { doc: remote, at: Date.now() };
    remotePolicyState = describeRemoteState(null);
    // Cache it with its fetch time: a restarted worker composes from the
    // last good document within the TTL, instead of from local policy
    // alone — and never from a document older than the TTL.
    chrome.storage.local.set({ remotePolicyCache: remotePolicy }).catch(() => {});
    await rebuild();
  } catch (e) {
    // Keep the last good policy; say what happened and how stale the
    // posture is, so a falling-back deployment is visible in the popup.
    remotePolicyState = describeRemoteState(String((e && e.message) || e));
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
    readyPromise.then(() => refreshRemotePolicy(), () => {});
  }
  return readyPromise;
}

// The popup reads this to show pipeline health; the persisted event queue
// is the source of truth for depth, this records the last flush outcome.
async function recordFlush(result) {
  try {
    (globalThis.__dbg = globalThis.__dbg || []).push(`recordFlush at=${new Date().toISOString().slice(11, 23)} sent=${result.sent} deferred=${!!result.deferred} err=${result.error || ''}`);
    await chrome.storage.local.set({
      reporterHealth: {
        lastFlushAt: new Date().toISOString(),
        lastFlushOk: !result.error,
        paused: result.paused || '',
        lastError: result.error || '',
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
  const result = await reporter.flush({ force });
  if (!result.deferred || result.paused) await recordFlush(result);
}

chrome.runtime.onInstalled.addListener(() => { ready(); });
chrome.runtime.onStartup.addListener(() => { ready(); });

chrome.alarms.onAlarm.addListener(async (alarm) => {
  try {
    await ready();
  } catch (e) { return; /* the next alarm or message retries the load */ }
  if (alarm.name === FLUSH_ALARM) await flushNow(false);
  if (alarm.name === POLICY_ALARM) await refreshRemotePolicy();
});

// Settings saved in the options page (or pushed by an administrator) take
// effect without a worker restart. Serialized behind `ready` so a change
// landing during the first load cannot race the device id.
chrome.storage.onChanged.addListener(async (changes, area) => {
  if (area !== 'local' && area !== 'managed') return;
  if (area === 'local' && !changes.policyOverrides) return; // our own queue/policy writes
  try {
    await ready();
    await rebuildBase();
  } catch (e) { /* the next entry point retries the load */ }
});

// One toast per tab: with all_frames enabled, mirrored editors and
// embedded chats can let two frames observe the same submission. Warn
// toasts pass this gate; blocks always show.
const toastGate = new Map();

function handle(msg, sender, respond) {
  if (msg && msg.type === 'sam:policy-request') {
    // Least privilege: content scripts see whether the deployment is
    // governed (for messaging) but never the tokens.
    const safe = Object.assign({}, policy, {
      governance: Object.assign({}, policy.governance, { token: '', policyToken: '' }),
    });
    // How the remote half of that policy is doing (1c-8): 'stale' means
    // the deployment expects an administrator document but none is in
    // effect — the posture fell back to local + managed.
    respond({ policy: safe, remotePolicy: remotePolicyState });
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
    // A person has reviewed the stranded queue and chosen to discard it.
    // The count is recorded so the loss is never silent — it happened by
    // decision, and the decision is visible.
    (async () => {
      try {
        const stored = await chrome.storage.local.get([QUARANTINE_KEY, 'quarantineStats']);
        const held = stored[QUARANTINE_KEY];
        const n = held && Array.isArray(held.events) ? held.events.length : 0;
        if (n > 0) {
          const stats = stored.quarantineStats || { discardedTotal: 0 };
          stats.discardedTotal += n;
          stats.lastDiscardedAt = new Date().toISOString();
          await chrome.storage.local.set({
            quarantineStats: stats,
          });
          await chrome.storage.local.remove(QUARANTINE_KEY);
        }
        respond({ ok: true, discarded: n });
      } catch (e) {
        respond({ ok: false });
      }
    })();
    return;
  }
  if (msg && msg.type === 'sam:event' && msg.event) {
    const event = Object.assign({}, msg.event, { deviceId });
    // enqueue resolves only after the queue is durably persisted (1c-4).
    // Flush through flushNow so a failed enqueue-time delivery is recorded
    // in reporterHealth — otherwise the popup shows nothing until the next
    // alarm (up to a minute later) and a delivery outage starts invisible.
    reporter.enqueue(event).then((enqueued) => {
      if (enqueued.queued) flushNow(false);
      if (!enqueued.durable) {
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
  respond({});
}

chrome.runtime.onMessage.addListener((msg, sender, respond) => {
  ready().then(
    () => {
      try { handle(msg, sender, respond); } catch (e) { respond({}); }
    },
    () => respond({ ok: false })
  );
  return true; // every reply is asynchronous now
});

ready();
