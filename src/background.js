/*
 * Shadow AI Monitor — service worker.
 *
 * Owns configuration, the device id, policy refresh and the reporter.
 * Classic worker: imports the shared modules with importScripts.
 */
importScripts('policy.js', 'events.js', 'reporter.js');

const SR = self.SR;
const ALARM = 'sam-flush';

let policy = SR.defaultPolicy();
let deviceId = null;
let reporter = null;

function rebuildReporter() {
  reporter = SR.createReporter({
    endpoint: policy.governance.endpoint,
    token: policy.governance.token,
  });
}

async function load() {
  const stored = await chrome.storage.local.get(['policyOverrides', 'deviceId']);
  if (!stored.deviceId) {
    deviceId = crypto.randomUUID();
    await chrome.storage.local.set({ deviceId });
  } else {
    deviceId = stored.deviceId;
  }
  policy = SR.mergePolicy(SR.defaultPolicy(), stored.policyOverrides || {});
  rebuildReporter();
  await refreshRemotePolicy();
}

async function refreshRemotePolicy() {
  const url = policy.governance.policyUrl;
  if (!url) return;
  try {
    const res = await fetch(url, {
      headers: policy.governance.token ? { authorization: `Bearer ${policy.governance.token}` } : {},
    });
    if (!res.ok) return;
    const remote = await res.json();
    policy = SR.mergePolicy(policy, remote);
    rebuildReporter();
  } catch (e) { /* keep the last good policy */ }
}

chrome.runtime.onInstalled.addListener(load);
chrome.runtime.onStartup.addListener(load);

chrome.alarms.create(ALARM, { periodInMinutes: 1 });
chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== ALARM) return;
  if (reporter) await reporter.flush();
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
