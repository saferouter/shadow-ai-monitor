/*
 * Shadow AI Monitor — service worker.
 *
 * Owns configuration, the device id, policy refresh and the reporter.
 * Classic worker: imports the shared modules with importScripts.
 *
 * Policy precedence (loosest to strictest):
 *   defaults < local overrides < managed policy < remote policy document.
 * The remote document may shape detection policy but never the reporting
 * destination (governance keys are stripped before merging).
 */
importScripts('policy.js', 'events.js', 'reporter.js');

const SR = self.SR;
const FLUSH_ALARM = 'sam-flush';
const POLICY_ALARM = 'sam-policy';

let policy = SR.defaultPolicy();
let basePolicy = SR.defaultPolicy(); // defaults + local overrides + managed
let remotePolicy = null;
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

// Created at top level so an event that wakes the worker is never dropped:
// enqueue works before load() finishes and the queue is persisted on every
// change.
const reporter = SR.createReporter({
  endpoint: '',
  token: '',
  persist: (queue) => chrome.storage.local.set({ eventQueue: queue }),
});

function setupAlarms() {
  chrome.alarms.create(FLUSH_ALARM, { periodInMinutes: 1 });
  const minutes = Math.max(1, Number(policy.governance.refreshMinutes) || 15);
  chrome.alarms.create(POLICY_ALARM, { periodInMinutes: minutes });
}

// Rebuild the effective policy from the sources instead of merging onto the
// live one, so rules an administrator deletes actually go away.
function rebuild() {
  policy = sanitize(SR.mergePolicy(basePolicy, remotePolicy || {}));
  reporter.configure({
    endpoint: policy.governance.endpoint,
    token: policy.governance.token,
  });
  setupAlarms();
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
  const stored = await chrome.storage.local.get(['policyOverrides', 'deviceId', 'eventQueue']);
  if (!deviceId) {
    deviceId = stored.deviceId || crypto.randomUUID();
    if (stored.deviceId !== deviceId) await chrome.storage.local.set({ deviceId });
  } else if (stored.deviceId && stored.deviceId !== deviceId) {
    deviceId = stored.deviceId;
  }
  reporter.mergeStored(stored.eventQueue || []);
  const managed = await readManaged();
  basePolicy = SR.mergePolicy(
    SR.mergePolicy(SR.defaultPolicy(), stored.policyOverrides || {}),
    managed || {}
  );
  rebuild();
}

async function load() {
  await rebuildBase();
  await refreshRemotePolicy();
}

async function refreshRemotePolicy() {
  const url = policy.governance.policyUrl;
  if (!url || !isHttps(url)) return;
  try {
    // The policy document gets its own token when one is configured; the
    // event token is never sent to a second host.
    const policyToken = policy.governance.policyToken;
    const res = await fetch(url, {
      headers: policyToken ? { authorization: `Bearer ${policyToken}` } : {},
    });
    if (!res.ok) return;
    const remote = await res.json();
    if (!remote || typeof remote !== 'object') return;
    // The remote document may shape policy, never the reporting destination:
    // a hijacked policy URL must not be able to re-point the event stream.
    delete remote.governance;
    remotePolicy = remote;
    rebuild();
  } catch (e) { /* keep the last good policy */ }
}

// The popup reads this to show pipeline health; the persisted event queue
// is the source of truth for depth, this records the last flush outcome.
async function recordFlush(result) {
  try {
    await chrome.storage.local.set({
      reporterHealth: {
        lastFlushAt: new Date().toISOString(),
        lastFlushOk: !result.error,
        lastError: result.error || '',
        queueDepth: reporter.size(),
      },
    });
  } catch (e) { /* diagnostics are best-effort */ }
}

async function flushNow() {
  await recordFlush(await reporter.flush());
}

chrome.runtime.onInstalled.addListener(load);
chrome.runtime.onStartup.addListener(load);

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === FLUSH_ALARM) await flushNow();
  if (alarm.name === POLICY_ALARM) await refreshRemotePolicy();
});

// Settings saved in the options page (or pushed by an administrator) take
// effect without a worker restart.
chrome.storage.onChanged.addListener(async (changes, area) => {
  if (area === 'local' && changes.policyOverrides) await rebuildBase();
  if (area === 'managed') await rebuildBase();
});

chrome.runtime.onMessage.addListener((msg, sender, respond) => {
  if (msg && msg.type === 'sam:policy-request') {
    // Least privilege: content scripts see whether the deployment is
    // governed (for messaging) but never the tokens.
    const safe = Object.assign({}, policy, {
      governance: Object.assign({}, policy.governance, { token: '', policyToken: '' }),
    });
    respond({ policy: safe });
    return false;
  }
  if (msg && msg.type === 'sam:flush') {
    // Operator-triggered flush from the popup; reply asynchronously.
    flushNow().then(
      () => respond({ ok: true }),
      () => respond({ ok: false })
    );
    return true;
  }
  if (msg && msg.type === 'sam:event' && msg.event) {
    const event = Object.assign({}, msg.event, { deviceId });
    if (reporter.enqueue(event)) reporter.flush();
    respond({ ok: true });
    return false;
  }
  return false;
});

load();
