/*
 * Shadow AI Monitor — service worker.
 *
 * Owns configuration, the device id, policy refresh and the reporter.
 * Classic worker: imports the shared modules with importScripts.
 */
importScripts('policy.js', 'events.js', 'reporter.js');

const SR = self.SR;
const FLUSH_ALARM = 'sam-flush';
const POLICY_ALARM = 'sam-policy';

let policy = SR.defaultPolicy();
let deviceId = null;
let reporter = null;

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

function rebuildReporter() {
  reporter = SR.createReporter({
    endpoint: policy.governance.endpoint,
    token: policy.governance.token,
  });
}

function setupAlarms() {
  chrome.alarms.create(FLUSH_ALARM, { periodInMinutes: 1 });
  const minutes = Math.max(1, Number(policy.governance.refreshMinutes) || 15);
  chrome.alarms.create(POLICY_ALARM, { periodInMinutes: minutes });
}

async function load() {
  const stored = await chrome.storage.local.get(['policyOverrides', 'deviceId']);
  if (!stored.deviceId) {
    deviceId = crypto.randomUUID();
    await chrome.storage.local.set({ deviceId });
  } else {
    deviceId = stored.deviceId;
  }
  policy = sanitize(SR.mergePolicy(SR.defaultPolicy(), stored.policyOverrides || {}));
  rebuildReporter();
  setupAlarms();
  await refreshRemotePolicy();
}

async function refreshRemotePolicy() {
  const url = policy.governance.policyUrl;
  if (!url || !isHttps(url)) return;
  try {
    const res = await fetch(url, {
      headers: policy.governance.token ? { authorization: `Bearer ${policy.governance.token}` } : {},
    });
    if (!res.ok) return;
    const remote = await res.json();
    if (!remote || typeof remote !== 'object') return;
    // The remote document may shape policy, never the reporting destination:
    // a hijacked policy URL must not be able to re-point the event stream.
    delete remote.governance;
    policy = sanitize(SR.mergePolicy(policy, remote));
    rebuildReporter();
  } catch (e) { /* keep the last good policy */ }
}

chrome.runtime.onInstalled.addListener(load);
chrome.runtime.onStartup.addListener(load);

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === FLUSH_ALARM && reporter) await reporter.flush();
  if (alarm.name === POLICY_ALARM) await refreshRemotePolicy();
});

// Settings saved in the options page take effect without a worker restart.
chrome.storage.onChanged.addListener(async (changes, area) => {
  if (area !== 'local' || !changes.policyOverrides) return;
  policy = sanitize(SR.mergePolicy(SR.defaultPolicy(), changes.policyOverrides.newValue || {}));
  rebuildReporter();
  setupAlarms();
  await refreshRemotePolicy();
});

chrome.runtime.onMessage.addListener((msg, sender, respond) => {
  if (msg && msg.type === 'sam:policy-request') {
    respond({ policy });
    return false;
  }
  if (msg && msg.type === 'sam:event' && msg.event) {
    const event = Object.assign({}, msg.event, { deviceId });
    if (reporter && reporter.enqueue(event)) reporter.flush();
    respond({ ok: true });
    return false;
  }
  return false;
});

load();
