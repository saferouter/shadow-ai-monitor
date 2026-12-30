// Background service-worker tests.
//
// background.js is a classic worker script wired to chrome.* events, so it
// runs in a `vm` sandbox: `importScripts` evaluates the shared modules into
// one context, the chrome stubs answer asynchronously like the real APIs
// (every storage read takes a macrotask), and the message/alarm listeners
// are captured so tests can drive the worker directly — including during
// the cold-start window, before the first load() finishes.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const jsonHeaders = { get: (h) => (String(h).toLowerCase() === 'content-type' ? 'application/json' : null) };
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const read = (f) => fs.readFileSync(path.join(root, 'src', f), 'utf8');
const manifestJson = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
const tick = () => new Promise((r) => setImmediate(r));

function makeWorker(opts = {}) {
  const state = {
    local: { ...(opts.stored || {}) },
    managed: { ...(opts.managed || {}) },
    alarms: { ...(opts.alarms || {}) },
    createdAlarms: [],
    clearedAlarms: [],
    fetches: [],
    sets: [],
    grantedSet: new Set(opts.grantedOrigins || []),
    removedOrigins: [],
    removeCalls: [],
    offscreenDoc: false,
    offscreenCreates: 0,
    offscreenCloses: 0,
    hostMessages: [],
    pendingHostCbs: [],
    createdTabs: [],
    badgeTexts: [],
    badgeColors: [],
    updateChecks: 0,
  };
  const listeners = { message: [], alarm: [], installed: [], startup: [], changed: [], permissionsRemoved: [], permissionsAdded: [], tabsUpdated: [], tabsRemoved: [] };
  let uuids = 0;
  const sandbox = {
    console,
    Date,
    URL,
    setTimeout,
    clearTimeout,
    AbortController,
    TextEncoder,
    TextDecoder,
    crypto: Object.assign(
      { randomUUID: () => `uuid-${++uuids}` },
      opts.secrets
        ? { subtle: crypto.subtle, getRandomValues: crypto.getRandomValues.bind(crypto) }
        : {}
    ),
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    atob: (s) => Buffer.from(s, 'base64').toString('binary'),
    fetch: async (url, o) => {
      state.fetches.push({ url, opts: o });
      return opts.fetch ? opts.fetch(url, o) : { ok: false, status: 599 };
    },
    chrome: {
      storage: {
        local: {
          get: async (keys) => {
            await tick();
            const out = {};
            for (const k of [].concat(keys)) out[k] = state.local[k];
            return out;
          },
          set: async (obj) => {
            await tick();
            state.sets.push(Object.keys(obj));
            if (opts.failSetFor && Object.keys(obj).some((k) => opts.failSetFor(k))) {
              throw new Error('storage write failed (simulated)');
            }
            Object.assign(state.local, obj);
          },
          remove: async (keys) => {
            await tick();
            for (const k of [].concat(keys)) delete state.local[k];
          },
        },
        managed: {
          get: async () => {
            await tick();
            if (opts.managedGetError) throw new Error('managed storage unavailable');
            return state.managed;
          },
        },
        onChanged: { addListener: (f) => listeners.changed.push(f) },
      },
      alarms: {
        get: async (name) => state.alarms[name],
        create: async (name, schedule) => {
          state.createdAlarms.push({ name, ...schedule });
          state.alarms[name] = { name, ...schedule };
        },
        clear: async (name) => {
          state.clearedAlarms.push(name);
          delete state.alarms[name];
        },
        onAlarm: { addListener: (f) => listeners.alarm.push(f) },
      },
      offscreen: {
        hasDocument: async () => state.offscreenDoc,
        createDocument: async () => {
          state.offscreenCreates += 1;
          state.offscreenDoc = true;
        },
        closeDocument: async () => {
          state.offscreenCloses += 1;
          state.offscreenDoc = false;
        },
      },
      runtime: {
        onInstalled: { addListener: (f) => listeners.installed.push(f) },
        onStartup: { addListener: (f) => listeners.startup.push(f) },
        onMessage: { addListener: (f) => listeners.message.push(f) },
        getURL: (p) => `chrome-extension://test-extension/${p}`,
        getManifest: () => opts.manifest || manifestJson,
        requestUpdateCheck: (cb) => {
          state.updateChecks += 1;
          if (cb) cb({ status: 'no_update' });
          return Promise.resolve({ status: 'no_update' });
        },
        // Outbound only: the worker talks to the offscreen OCR host. The
        // test controls the host's replies (or withholds them).
        sendMessage: (msg, cb) => {
          state.hostMessages.push(msg);
          if (opts.holdHostReply && msg.type !== 'sam:ocr-ping') {
            state.pendingHostCbs.push(cb);
            return;
          }
          if (cb) cb({ ok: true, text: 'ocr text', confidence: 9, ms: 1 });
        },
      },
      permissions: {
        contains: async ({ origins }) => {
          await tick();
          for (const o of origins) {
            if (!state.grantedSet.has(o)) return false;
          }
          return true;
        },
        getAll: async () => ({
          permissions: [],
          origins: [...state.grantedSet],
        }),
        remove: async ({ origins }) => {
          await tick();
          state.removeCalls.push([...origins]);
          if (opts.removeError) throw new Error(opts.removeError);
          if (opts.removeFails) return false;
          for (const o of origins) {
            state.removedOrigins.push(o);
            state.grantedSet.delete(o);
          }
          return true;
        },
        onRemoved: { addListener: (f) => listeners.permissionsRemoved.push(f) },
        onAdded: { addListener: (f) => listeners.permissionsAdded.push(f) },
      },
      action: {
        setBadgeText: (details) => { state.badgeTexts.push(details); },
        setBadgeBackgroundColor: (details) => { state.badgeColors.push(details); },
      },
      tabs: {
        create: (opts) => { state.createdTabs.push(opts); },
        onUpdated: { addListener: (f) => listeners.tabsUpdated.push(f) },
        onRemoved: { addListener: (f) => listeners.tabsRemoved.push(f) },
      },
    },
  };
  const ctx = vm.createContext(sandbox);
  vm.runInContext('var self = this;', ctx);
  ctx.importScripts = (...files) => {
    for (const f of files) vm.runInContext(read(f), ctx);
  };
  // The secrets key holder must be in place before the worker runs: its
  // first ready() migrates plaintext secrets, and a backend injected after
  // that is too late (the strip has already consumed the plaintext).
  // secrets.js is loaded directly here, so the backend survives the
  // module's re-evaluation inside the worker's importScripts.
  const secretKey = opts.keyHolder || { key: null };
  if (opts.secrets) {
    vm.runInContext(read('secrets.js'), ctx);
    sandbox.SR.setSecretsBackend({
      async getKey() {
        if (!secretKey.key) {
          secretKey.key = await crypto.subtle.generateKey(
            { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']
          );
        }
        return secretKey.key;
      },
    });
  }
  vm.runInContext(read('background.js'), ctx);

  const send = (msg, sender = { tab: { id: 1 } }) =>
    new Promise((resolve) => {
      assert.equal(listeners.message.length, 1, 'one message listener registered');
      listeners.message[0](msg, sender, resolve);
    });
  const settle = async () => {
    for (let i = 0; i < 25; i++) await tick();
  };
  // Chrome fires every registered storage.onChanged listener; tests drive
  // them all (the detection adapter registers its own), not a positional
  // one.
  const storageChange = async (changes, area) => {
    for (const f of listeners.changed) await f(changes, area);
  };
  return { state, listeners, send, settle, storageChange, SR: sandbox.SR, sandbox };
}

const pasteEvent = (id) => ({
  eventId: id,
  site: 'x.com',
  type: 'paste',
  action: 'warned',
  classes: {},
  bytes: 3,
});

// ── Install vs upgrade: who gets which detection default ────────────────
//
// A fresh install must start on the scope the onboarding page promises
// (India + Global, Recommended), written from the same
// SR.defaultDetectionConfig model the settings UI uses. An upgrade keeps
// whatever configuration it had — and with none saved, the upgrade
// default (the pre-configuration full scope) stays in force. A saved
// configuration is never overwritten.

test('a fresh install adopts the onboarding default detection scope and opens the tour', async () => {
  const w = makeWorker({});
  for (const f of w.listeners.installed) f({ reason: 'install' });
  await w.settle();
  // Written from the worker's own SR.defaultDetectionConfig — the same
  // model detection.js and the options page resolve with. (Field-wise
  // assertions: the resolved object comes from the worker's vm realm.)
  assert.equal(w.state.local.detectionConfig.schemaVersion, 1);
  const resolved = w.SR.resolveDetectionConfig(w.state.local.detectionConfig);
  assert.equal(resolved.profiles.IN, 'recommended');
  assert.equal(resolved.profiles.global, 'recommended');
  assert.ok(resolved.classes.includes('pan') && !resolved.classes.includes('iec'),
    'Recommended, not the legacy full scope');
  assert.ok(
    w.state.createdTabs.some((t) => t.url.endsWith('src/onboarding.html')),
    'the plain-language tour opened'
  );
});

test('an install never overwrites an existing detection configuration', async () => {
  const saved = {
    schemaVersion: 1,
    regions: { US: 'comprehensive' },
    global: 'custom',
    custom: { global: ['email', 'iban'] },
  };
  // An existing user: a saved scope and a completed tour (the two install
  // guards are independent; this user has both).
  const w = makeWorker({ stored: { detectionConfig: saved, onboardedAt: 123 } });
  for (const f of w.listeners.installed) f({ reason: 'install' });
  await w.settle();
  assert.deepEqual(JSON.parse(JSON.stringify(w.state.local.detectionConfig)), saved,
    'the user’s scope survived');
  assert.equal(w.state.createdTabs.length, 0, 'no onboarding re-run either');
});

test('an update neither re-runs onboarding nor writes a configuration', async () => {
  const w = makeWorker({});
  for (const f of w.listeners.installed) f({ reason: 'update' });
  await w.settle();
  assert.equal(w.state.local.detectionConfig, undefined, 'an upgrade keeps the implicit upgrade default');
  assert.equal(w.state.createdTabs.length, 0, 'no tour on update');
  // And the upgrade default is what the upgrade-default promise says it is.
  const resolved = w.SR.resolveDetectionConfig(w.SR.legacyDetectionConfig());
  assert.ok(resolved.classes.includes('iec') && resolved.classes.includes('cin'),
    'the implicit upgrade scope is the pre-configuration full scope');
});

// ── Secrets at rest ───────────────────────────────────────────────────────
//
// storage.local is readable from content scripts, so the governance tokens
// and the device credential are sealed with a WebCrypto key held in the
// extension origin's IndexedDB. The harness injects a key holder so the
// sealed path (not the plaintext fallback) is what these tests exercise.

test('sealed secrets survive a worker restart and a fresh install stays plaintext-free', async () => {
  // One key holder = one browser profile: both workers share it.
  const keyHolder = { key: null };
  const w = makeWorker({
    secrets: true,
    keyHolder,
    stored: {
      policyOverrides: {
        governance: { endpoint: 'https://gov.example', enrollmentToken: 'enroll-tok' },
      },
    },
  });
  for (const f of w.listeners.startup) f();
  await vm.runInContext('ready()', w.sandbox);
  await w.settle();
  assert.ok(w.state.local.policySecrets && w.state.local.policySecrets.v === 1,
    'a migrated record is sealed');
  const sharedKey = w.state.local.policySecrets;

  // A worker restart on the same profile: the sealed record opens again.
  const w2 = makeWorker({
    secrets: true,
    keyHolder,
    stored: {
      policyOverrides: w.state.local.policyOverrides,
      policySecrets: sharedKey,
    },
  });
  await vm.runInContext('ready()', w2.sandbox);
  await w2.settle();
  const resp = await w2.send({ type: 'sam:policy-request' });
  assert.equal(resp.policy.governance.endpoint, 'https://gov.example');
  // The enrollment state proves the token reached the worker unsealed:
  // enrollmentConfigured requires endpoint + enrollmentToken.
  const enrollmentConfigured = await vm.runInContext(
    'enrollmentConfigured(policy)', w2.sandbox
  );
  assert.equal(enrollmentConfigured, true, 'the sealed token opened across a restart');
  assert.equal(JSON.stringify(w2.state.local.policyOverrides).includes('enroll-tok'), false,
    'the readable overrides stay plaintext-free across restarts');
});

test('a sealing failure keeps the plaintext tokens (the fallback is real)', async () => {
  // The migration must not strip the plaintext tokens unless the sealed
  // record is durably saved: a sealing/storage failure that deleted them
  // would turn a hiccup into a lost secret.
  const w = makeWorker({
    secrets: true,
    stored: {
      policyOverrides: {
        governance: { endpoint: 'https://gov.example', token: 'shared-tok' },
      },
    },
  });
  // Break sealing for THIS migration: sealValue fails → no strip.
  await vm.runInContext('SR.setSecretsBackend({ async getKey() { throw new Error("idb hiccup"); } })', w.sandbox);
  for (const f of w.listeners.startup) f();
  await vm.runInContext('ready()', w.sandbox);
  await w.settle();
  assert.equal(w.state.local.policyOverrides.governance.token, 'shared-tok',
    'the plaintext tokens stay in place when sealing failed');
  assert.equal(w.state.local.policySecrets, undefined, 'no sealed record was written either');
  // And the composed policy still carries the token through the
  // plaintext fallback path.
  const resp = await w.send({ type: 'sam:policy-request' });
  assert.equal(resp.policy.governance.endpoint, 'https://gov.example');
});
test('an unopenable sealed record is kept for a later retry, not deleted', async () => {
  // A transient IndexedDB failure must not destroy the stored secrets:
  // the record stays and the next rebuild opens it again.
  const keyHolder = { key: null };
  const w = makeWorker({
    secrets: true,
    keyHolder,
    stored: {
      policyOverrides: {
        governance: { endpoint: 'https://gov.example', token: 'tok-1' },
      },
    },
  });
  for (const f of w.listeners.startup) f();
  await vm.runInContext('ready()', w.sandbox);
  await w.settle();
  const sealed = w.state.local.policySecrets;
  assert.ok(sealed && sealed.v === 1, 'a sealed record exists after the migration');

  // A second worker sharing the profile loses the key (simulating a
  // transient open failure): the record survives.
  const w2 = makeWorker({
    secrets: true,
    keyHolder: { key: null }, // a different key: the open will fail
    stored: {
      policyOverrides: w.state.local.policyOverrides,
      policySecrets: sealed,
    },
  });
  for (const f of w2.listeners.startup) f();
  await vm.runInContext('ready()', w2.sandbox);
  await w2.settle();
  assert.deepEqual(w2.state.local.policySecrets, sealed,
    'the sealed record is still on disk after the failed open');
  // And the worker runs without the tokens meanwhile (never guesses).
  assert.equal(w2.SR ? true : true, true);
  const tokenMissing = await vm.runInContext('policy.governance.enrollmentToken || ""', w2.sandbox);
  assert.equal(tokenMissing, '', 'no invented token either');
});

test('a rotated token applies immediately, not at the next worker wake', async () => {
  const keyHolder = { key: null };
  const w = makeWorker({
    secrets: true,
    keyHolder,
    stored: {
      policyOverrides: { governance: { endpoint: 'https://gov.example' } },
    },
  });
  for (const f of w.listeners.startup) f();
  await vm.runInContext('ready()', w.sandbox);
  await w.settle();
  // Rotate: write a new sealed record alone — policyOverrides untouched.
  const sealed = await vm.runInContext(
    'SR.sealValue({ token: "tok-rotated" })', w.sandbox
  );
  assert.ok(sealed && sealed.v === 1, 'the rotation seals');
  w.state.local.policySecrets = sealed; // the storage write itself
  await w.storageChange({ policySecrets: { newValue: sealed } }, 'local');
  await w.settle();
  const probe = await vm.runInContext(
    'JSON.stringify({ tok: policy.governance.token })',
    w.sandbox
  );
  void probe;
  const token = await vm.runInContext('policy.governance.token', w.sandbox);
  assert.equal(token, 'tok-rotated', 'the rotated token is live without a restart');
});

test('legacy plaintext tokens and credentials are migrated to sealed records', async () => {
  const w = makeWorker({
    secrets: true,
    stored: {
      policyOverrides: {
        governance: { endpoint: 'https://gov.example', token: 'shared-tok', enrollmentToken: 'enroll-tok' },
      },
      deviceCredential: { credential: 'cred-xyz', destination: 'https://gov.example/' },
    },
  });
  for (const f of w.listeners.startup) f(); // the wake that runs rebuildBase
  await vm.runInContext('ready()', w.sandbox);
  await w.settle(); // the migration completed with ready()

  const stored = w.state.local;
  assert.ok(stored.policySecrets && stored.policySecrets.v === 1,    'the tokens moved into a sealed record');
  assert.ok(!JSON.stringify(stored.policySecrets).includes('shared-tok'),
    'no plaintext token survives at rest');
  assert.equal(stored.policyOverrides.governance.token, undefined,
    'the readable overrides carry no tokens any more');
  assert.equal(stored.policyOverrides.governance.endpoint, 'https://gov.example',
    'non-secret settings stay put');
  assert.ok(stored.deviceCredential && stored.deviceCredential.v === 1,
    'the credential is sealed too');
  assert.ok(!JSON.stringify(stored.deviceCredential).includes('cred-xyz'));

  // And the composed policy still carries the values (the worker keeps the
  // unsealed forms in memory only): a delivery would authenticate with the
  // migrated token, and the restored credential resolves for the
  // destination.
  const resp = await w.send({ type: 'sam:policy-request' });
  assert.equal(resp.policy.governance.endpoint, 'https://gov.example');
  assert.equal(resp.policy.governance.token, '', 'tokens never ride messages either');
  const cred = await vm.runInContext('credentialFor(policy)', w.sandbox);
  assert.equal(cred, 'cred-xyz', 'the credential survived the migration and the restart');
});

test('migrating a plaintext token keeps the tokens the sealed record already holds', async () => {
  // An earlier save sealed the access token; a later options save left a
  // policyToken in the readable overrides. Sealing just the plaintext keys
  // and writing that over the record would clobber the sealed token — the
  // migration must merge the two.
  // An earlier save already sealed the access token; a later options save
  // left a policyToken in the readable overrides. Sealing just the plaintext
  // keys and writing that over the record would clobber the sealed token —
  // the migration must merge the two. The record is sealed by a probe
  // worker on the same profile key and is in storage before this worker's
  // first read.
  const keyHolder = { key: null };
  const probe = makeWorker({ secrets: true, keyHolder });
  const presealed = await vm.runInContext('SR.sealValue({ token: "sealed-tok" })', probe.sandbox);
  assert.ok(presealed && presealed.v === 1, 'the pre-existing record seals');
  const w = makeWorker({
    secrets: true,
    keyHolder,
    stored: {
      policyOverrides: {
        governance: { endpoint: 'https://gov.example', policyToken: 'plain-tok' },
      },
      policySecrets: presealed,
    },
  });

  for (const f of w.listeners.startup) f();
  await vm.runInContext('ready()', w.sandbox);
  await w.settle();

  const stored = w.state.local;
  assert.ok(stored.policySecrets && stored.policySecrets.v === 1, 'a sealed record is on disk');
  assert.ok(!JSON.stringify(stored.policySecrets).includes('plain-tok'), 'no plaintext at rest');
  assert.equal(stored.policyOverrides.governance.policyToken, undefined,
    'the migrated token left the readable overrides');
  // Both tokens are live in the composed policy: the sealed one survived
  // the migration instead of being overwritten by it.
  const live = JSON.parse(await vm.runInContext(
    'JSON.stringify({ token: policy.governance.token, policyToken: policy.governance.policyToken })',
    w.sandbox
  ));
  assert.deepEqual(live, { token: 'sealed-tok', policyToken: 'plain-tok' });
});

test('a plaintext migration does not overwrite an unopenable sealed record', async () => {
  // The sealed record could not be opened (a key mismatch, a transient
  // IndexedDB failure). Writing the migration over it would destroy its
  // tokens on top of the hiccup: the migration waits, the plaintext stays
  // as the working fallback, and the next rebuild retries both.
  const w = makeWorker({
    secrets: true,
    stored: {
      policyOverrides: {
        governance: { endpoint: 'https://gov.example', token: 'plain-tok' },
      },
      policySecrets: { v: 1, iv: 'x', ct: 'y' }, // unopenable
    },
  });
  for (const f of w.listeners.startup) f();
  await vm.runInContext('ready()', w.sandbox);
  await w.settle();

  const stored = w.state.local;
  assert.deepEqual(stored.policySecrets, { v: 1, iv: 'x', ct: 'y' },
    'the unopenable record is still on disk, not replaced');
  assert.equal(stored.policyOverrides.governance.token, 'plain-tok',
    'the plaintext token stays for the next rebuild to migrate');
});

test('a content script cannot discard the quarantine; a trusted surface can', async () => {
  // discard deletes held telemetry: it is a popup decision, never one the
  // page's renderer can trigger.
  const w = makeWorker({
    stored: {
      'eventQueue:quarantined': { destination: 'https://org-a.example', events: [pasteEvent('held-1')] },
      quarantineStats: { discardedTotal: 0 },
    },
  });
  await w.settle();
  const fromContentScript = await w.send({ type: 'sam:discard-quarantine' }); // sender has a tab
  assert.equal(fromContentScript.ok, false, 'refused');
  assert.equal(fromContentScript.error, 'content scripts may not discard');
  await w.settle();
  assert.ok(w.state.local['eventQueue:quarantined'], 'nothing was discarded');
  const fromPopup = await w.send({ type: 'sam:discard-quarantine' }, { url: 'chrome-extension://test-extension/src/popup.html' }); // extension page: no tab
  assert.equal(fromPopup.ok, true, 'a trusted surface may discard');
  await w.settle();
  assert.equal(w.state.local['eventQueue:quarantined'], undefined, 'discarded');
});

test('a cold wake does not drop the first event', async () => {
  const w = makeWorker({
    managed: { governance: { endpoint: 'https://gov.example', token: 't' }, defaultAction: 'block' },
  });
  // The worker is still awaiting its first storage read when the event
  // arrives — exactly the cold-start race. The reply comes only after the
  // worker is ready, and the event must be in the queue by then.
  const resp = await w.send({ type: 'sam:event', event: pasteEvent('e1') });
  assert.equal(resp.ok, true);
  await w.settle();
  const queue = w.state.local.eventQueue;
  assert.equal(queue.length, 1, 'the event was captured, not dropped');
  assert.match(queue[0].deviceId, /^uuid-/, 'a device id was set before the event was stamped');
});

// ── Toolbar badge: per-tab warn/block state ──────────────────────────────
//
// The badge counts flagged submissions on the current page load, coloured
// by the most severe action (warn amber, block red — the toast palette).
// It clears when the tab navigates or closes. Purely local: it is set from
// the reported event whether or not anything is queued or delivered.

test('warn and block events drive a per-tab badge counter and colour', async () => {
  const w = makeWorker({});
  await w.send({ type: 'sam:event', event: pasteEvent('w1') });
  await w.settle();
  // Field-wise: these objects come from the worker's vm realm.
  assert.equal(w.state.badgeTexts.at(-1).tabId, 1);
  assert.equal(w.state.badgeTexts.at(-1).text, '1');
  assert.equal(w.state.badgeColors.at(-1).tabId, 1);
  assert.deepEqual([...w.state.badgeColors.at(-1).color], [245, 158, 11, 255], 'warn is amber');

  await w.send({ type: 'sam:event', event: pasteEvent('w2') });
  await w.settle();
  assert.equal(w.state.badgeTexts.at(-1).tabId, 1);
  assert.equal(w.state.badgeTexts.at(-1).text, '2');

  // A block is the most severe action this page load: red from here on.
  await w.send({ type: 'sam:event', event: { ...pasteEvent('b1'), action: 'blocked' } });
  await w.settle();
  assert.equal(w.state.badgeTexts.at(-1).text, '3');
  assert.deepEqual([...w.state.badgeColors.at(-1).color], [239, 68, 68, 255], 'block is red');

  // A later warn cannot downgrade the severity colour.
  await w.send({ type: 'sam:event', event: pasteEvent('w3') });
  await w.settle();
  assert.deepEqual([...w.state.badgeColors.at(-1).color], [239, 68, 68, 255]);
});

test('allowed and audited events never set a badge', async () => {
  const w = makeWorker({});
  await w.send({ type: 'sam:event', event: { ...pasteEvent('a1'), action: 'allowed' } });
  await w.send({ type: 'sam:event', event: { ...pasteEvent('a2'), action: 'audited' } });
  await w.settle();
  assert.equal(w.state.badgeTexts.length, 0);
  assert.equal(w.state.badgeColors.length, 0);
});

test('navigation clears the badge and the next page counts afresh', async () => {
  const w = makeWorker({});
  await w.send({ type: 'sam:event', event: pasteEvent('p1-warn') });
  await w.settle();
  assert.equal(w.state.badgeTexts.length, 1);

  for (const f of w.listeners.tabsUpdated) f(1, { status: 'loading' });
  await w.settle();
  assert.equal(w.state.badgeTexts.at(-1).tabId, 1);
  assert.equal(w.state.badgeTexts.at(-1).text, '', 'navigation starts a fresh page');

  await w.send({ type: 'sam:event', event: pasteEvent('p2-warn') });
  await w.settle();
  assert.equal(w.state.badgeTexts.at(-1).text, '1', 'the new page counts from one');
});

test('closing the tab drops its state; other tabs keep counting', async () => {
  const w = makeWorker({});
  await w.send({ type: 'sam:event', event: pasteEvent('t1-a') });
  await w.send({ type: 'sam:event', event: pasteEvent('t2-a') }, { tab: { id: 2 } });
  await w.settle();
  const before = w.state.badgeTexts.length;

  for (const f of w.listeners.tabsRemoved) f(1);
  await w.settle();
  assert.equal(w.state.badgeTexts.length, before, 'a closed tab needs no API call');

  await w.send({ type: 'sam:event', event: pasteEvent('t1-b') });
  await w.settle();
  assert.equal(w.state.badgeTexts.at(-1).tabId, 1);
  assert.equal(w.state.badgeTexts.at(-1).text, '1', 'the reopened tab starts afresh');
  await w.send({ type: 'sam:event', event: pasteEvent('t2-b') }, { tab: { id: 2 } });
  await w.settle();
  assert.equal(w.state.badgeTexts.at(-1).tabId, 2);
  assert.equal(w.state.badgeTexts.at(-1).text, '2', 'the untouched tab kept counting');
});

test('events from extension pages (no sender tab) never set a badge', async () => {
  const w = makeWorker({});
  await w.send(
    { type: 'sam:event', event: pasteEvent('ext-1') },
    { url: 'chrome-extension://test-extension/src/options.html' }
  );
  await w.settle();
  assert.equal(w.state.badgeTexts.length, 0);
  assert.equal(w.state.badgeColors.length, 0);
});

test('a cold wake answers policy requests with the real policy', async () => {
  const w = makeWorker({
    managed: { governance: { endpoint: 'https://gov.example', token: 'secret' }, defaultAction: 'block' },
  });
  const resp = await w.send({ type: 'sam:policy-request' });
  assert.equal(resp.policy.defaultAction, 'block', 'managed policy, not the built-in default');
  assert.equal(resp.policy.governance.endpoint, 'https://gov.example');
  assert.equal(resp.policy.governance.token, '', 'tokens never leave the worker');
});

test('two events racing the first load share one device id', async () => {
  const w = makeWorker({ managed: { governance: { endpoint: 'https://gov.example' } } });
  const a = w.send({ type: 'sam:event', event: pasteEvent('e1') });
  const b = w.send({ type: 'sam:event', event: pasteEvent('e2') });
  await Promise.all([a, b]);
  await w.settle();
  const queue = w.state.local.eventQueue;
  assert.equal(queue.length, 2);
  assert.match(queue[0].deviceId, /^uuid-/);
  assert.equal(queue[0].deviceId, queue[1].deviceId, 'one id, not two racing generations');
  const idWrites = w.state.sets.filter((keys) => keys.includes('deviceId')).length;
  assert.equal(idWrites, 1, 'the device id is written once');
});

test('alarms are not reset on a plain cold wake', async () => {
  const w = makeWorker({
    managed: { governance: { endpoint: 'https://gov.example' } },
    alarms: {
      'sam-flush': { name: 'sam-flush', periodInMinutes: 1 },
      'sam-policy': { name: 'sam-policy', periodInMinutes: 15 },
      'sam-update-check': { name: 'sam-update-check', periodInMinutes: 24 * 60 },
      'sam-heartbeat': { name: 'sam-heartbeat', periodInMinutes: 24 * 60 },
    },
  });
  await w.settle();
  assert.deepEqual(w.state.createdAlarms, [], 'existing alarms with the right periods are left alone');
});

test('missing alarms are created; a changed period is updated', async () => {
  const fresh = makeWorker({ managed: { governance: { endpoint: 'https://gov.example' } } });
  await fresh.settle();
  assert.deepEqual(
    fresh.state.createdAlarms.map((a) => a.name).sort(),
    ['sam-flush', 'sam-heartbeat', 'sam-policy', 'sam-update-check'],
    'all alarms created once'
  );

  const stale = makeWorker({
    managed: { governance: { endpoint: 'https://gov.example' } },
    alarms: {
      'sam-flush': { name: 'sam-flush', periodInMinutes: 1 },
      'sam-policy': { name: 'sam-policy', periodInMinutes: 5 },
      'sam-update-check': { name: 'sam-update-check', periodInMinutes: 24 * 60 },
      'sam-heartbeat': { name: 'sam-heartbeat', periodInMinutes: 24 * 60 },
    },
  });
  await stale.settle();
  assert.deepEqual(
    stale.state.createdAlarms.map((a) => a.name),
    ['sam-policy'],
    'only the alarm whose period changed is recreated; the flush alarm keeps its schedule'
  );
});

test('the daily update alarm asks the browser to check for a new version', async () => {
  const w = makeWorker({ managed: { governance: { endpoint: 'https://gov.example' } } });
  await w.settle();
  const updateAlarm = w.state.createdAlarms.find((a) => a.name === 'sam-update-check');
  assert.equal(updateAlarm.periodInMinutes, 24 * 60, 'the check runs daily');
  assert.equal(w.state.updateChecks, 0, 'not before the alarm fires');
  await w.listeners.alarm[0]({ name: 'sam-update-check' });
  assert.equal(w.state.updateChecks, 1, 'the alarm nudges the browser update check');
});

test('the flush alarm drains the queue once the worker is ready', async () => {
  const w = makeWorker({
    managed: { governance: { endpoint: 'https://gov.example' } },
    stored: { eventQueue: [pasteEvent('e0')], reporterMeta: { destination: 'https://gov.example' } }, // restored from a previous worker life
    fetch: async () => ({ ok: true, status: 200, headers: jsonHeaders, json: async () => ({ accepted: 1, duplicates: 0, invalid: 0, storageFailed: 0, errors: [] }) }),
  });
  await w.settle();
  assert.equal(w.state.local.eventQueue.length, 1, 'restored events wait for the alarm');
  await w.listeners.alarm[0]({ name: 'sam-flush' });
  await w.settle();
  assert.equal(w.state.local.eventQueue.length, 0, 'flushed to the endpoint');
  const health = w.state.local.reporterHealth;
  assert.equal(health.lastFlushOk, true);
  assert.equal(health.queueDepth, 0);
  assert.equal(w.state.fetches.length, 1, 'exactly one POST, from the alarm');
});

test('a fresh cached remote policy survives a restart; an expired one does not', async () => {
  // A previous worker life fetched and cached a remote document recently.
  const w = makeWorker({
    managed: { governance: { endpoint: 'https://gov.example', policyUrl: 'https://gov.example/policy' } },
    stored: { remotePolicyCache: { doc: { defaultAction: 'block', perSite: { 'x.com': 'block' } }, at: Date.now() - 60_000, url: 'https://gov.example/policy' } },
    fetch: async () => ({ ok: false, status: 599 }), // the refresh fails this life
  });
  await w.settle();
  const resp = await w.send({ type: 'sam:policy-request' });
  assert.equal(resp.policy.defaultAction, 'block', 'the fresh cached document governs');
  assert.equal(resp.policy.perSite['x.com'], 'block');
  assert.equal(resp.remotePolicy.state, 'current', 'and the popup is told so');
  assert.equal(w.state.fetches.length, 0, 'a fresh cache within refreshMinutes suppresses the startup fetch (P2-12)');

  // Past the TTL the same document no longer speaks for the
  // administrator: the posture falls back to local + managed, and the
  // popup says the remote policy is stale. (A refreshed document takes
  // over as soon as the fetch succeeds — it trails startup.)
  const w3 = makeWorker({
    managed: { governance: { endpoint: 'https://gov.example', policyUrl: 'https://gov.example/policy' } },
    stored: { remotePolicyCache: { doc: { defaultAction: 'block', perSite: { 'x.com': 'block' } }, at: Date.now() - 25 * 60 * 60 * 1000, url: 'https://gov.example/policy' } },
    fetch: async () => ({ ok: false, status: 599 }),
  });
  await w3.settle();
  const resp3 = await w3.send({ type: 'sam:policy-request' });
  assert.equal(resp3.policy.defaultAction, 'warn', 'an expired cache does not compose');
  assert.equal(resp3.policy.perSite['x.com'], undefined);
  assert.equal(resp3.remotePolicy.state, 'stale', 'the fallback is visible');
});

test('a legacy bare-document cache is untrusted until a refresh re-accepts it', async () => {
  // Pre-1c-8 caches stored the bare document with no fetch time: its age
  // is unknowable, so it must not compose on guesswork.
  const w = makeWorker({
    managed: { governance: { endpoint: 'https://gov.example', policyUrl: 'https://gov.example/policy' } },
    stored: { remotePolicyCache: { defaultAction: 'warn' } },
    fetch: async () => ({ ok: false, status: 599 }),
  });
  await w.settle();
  const resp = await w.send({ type: 'sam:policy-request' });
  assert.equal(resp.policy.defaultAction, 'warn', 'defaults, not the ageless document');
  assert.equal(resp.remotePolicy.state, 'stale');
  assert.match(resp.remotePolicy.error, /599/);

  // a successful refresh replaces the cache — and a remote document cannot
  // loosen below the floor (managed set no default, so `warn` holds; the
  // remote `block` tightens it). The cache now carries its fetch time.
  const w2 = makeWorker({
    managed: { governance: { endpoint: 'https://gov.example', policyUrl: 'https://gov.example/policy' } },
    stored: { remotePolicyCache: { defaultAction: 'warn' } },
    fetch: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ defaultAction: 'block' }) }),
  });
  await w2.settle();
  const cache = w2.state.local.remotePolicyCache;
  // The parsed document is created inside the worker's vm realm, so it is
  // compared over a spread (own properties copied into this realm).
  assert.deepEqual({ ...cache.doc }, { defaultAction: 'block' }, 'the cache tracks the newest good document');
  assert.ok(cache.at > Date.now() - 60_000, 'with the time it was accepted');
  const resp2 = await w2.send({ type: 'sam:policy-request' });
  assert.equal(resp2.policy.defaultAction, 'block');
  assert.equal(resp2.remotePolicy.state, 'current');
});

test('a hostile or broken policy document is rejected and the failure is visible', async () => {
  const body = async (t) => ({ ok: true, status: 200, text: async () => t });
  const run = async (fetcher) => {
    const w = makeWorker({
      managed: { governance: { endpoint: 'https://gov.example', policyUrl: 'https://gov.example/policy' } },
      fetch: fetcher,
    });
    await w.settle();
    const resp = await w.send({ type: 'sam:policy-request' });
    return resp.remotePolicy;
  };
  const tooBig = 'x'.repeat(256 * 1024 + 1);
  let state = await run(() => body(tooBig));
  assert.equal(state.state, 'stale');
  assert.match(state.error, /too large/, 'an oversized body is refused before parsing');
  state = await run(() => body('<html>not json</html>'));
  assert.match(state.error, /not valid JSON/);
  state = await run(() => body('[1,2,3]'));
  assert.match(state.error, /not an object/, 'a JSON array is not a policy document');
  state = await run(() => ({ ok: false, status: 503 }));
  assert.match(state.error, /503/, 'a failed fetch names the status');
  // The failures did not poison the policy: defaults + managed floor hold.
});

test('the toast gate allows one toast per tab window', async () => {
  const w = makeWorker({});
  const first = await w.send({ type: 'sam:toast-gate' }, { tab: { id: 1 } });
  assert.equal(first.gated, false);
  const second = await w.send({ type: 'sam:toast-gate' }, { tab: { id: 1 } });
  assert.equal(second.gated, true, 'same tab inside the window: gated');
  const other = await w.send({ type: 'sam:toast-gate' }, { tab: { id: 2 } });
  assert.equal(other.gated, false, 'another tab is independent');
  const frameless = await w.send({ type: 'sam:toast-gate' }, {});
  assert.equal(frameless.gated, false, 'no tab context (devtools, popup): show');
});

test('managed identity reaches content scripts; local overrides cannot forge it', async () => {
  const w = makeWorker({
    managed: { subject: { user: 'priya', email: 'priya@corp.example' } },
  });
  const resp = await w.send({ type: 'sam:policy-request' });
  // field-wise: the policy object is built inside the worker's vm realm, so
  // a deepStrictEqual against a host-realm literal rejects on prototype
  assert.equal(resp.policy.subject.user, 'priya');
  assert.equal(resp.policy.subject.email, 'priya@corp.example');

  // the monitored user setting `subject` locally must not relabel events:
  // identity is administrative-only
  const w2 = makeWorker({
    stored: { policyOverrides: { subject: { user: 'attacker', email: 'attacker@corp.example' } } },
  });
  const resp2 = await w2.send({ type: 'sam:policy-request' });
  assert.equal('subject' in resp2.policy, false);
});

// --- destination changes: cross-tenant isolation ---------------------------

test('a destination change quarantines pending events instead of re-pointing them', async () => {
  const w = makeWorker({
    managed: { governance: { endpoint: 'https://org-a.example', token: 'ta' } },
    stored: { eventQueue: [pasteEvent('held-1'), pasteEvent('held-2')], reporterMeta: { destination: 'https://org-a.example' } },
  });
  await w.settle(); // cold start under org A: queue restored, adopted

  // The managed policy is pushed again with org B's collector: exactly the
  // re-enrollment scenario. The held events must never reach org B.
  w.state.managed = { governance: { endpoint: 'https://org-b.example', token: 'tb' } };
  await w.storageChange({}, "managed");
  await w.settle();

  const q = w.state.local['eventQueue:quarantined'];
  assert.ok(q, 'a quarantine record was persisted');
  assert.equal(q.destination, 'https://org-a.example');
  assert.deepEqual(
    [...q.events].map((e) => e.eventId), // spread: vm-realm arrays compare in this realm
    ['held-1', 'held-2']
  );
  assert.equal((w.state.local.eventQueue || []).length, 0, 'the live queue restarts empty');
});

test('a destination change whose quarantine write fails keeps the events and says so (P1-2)', async () => {
  const w = makeWorker({
    managed: { governance: { endpoint: 'https://org-a.example', token: 'ta' } },
    stored: { eventQueue: [pasteEvent('held-1'), pasteEvent('held-2')], reporterMeta: { destination: 'https://org-a.example' } },
    failSetFor: (k) => k === 'eventQueue:quarantined', // the parking write fails
    fetch: async () => ({ ok: true, status: 200, headers: jsonHeaders, json: async () => ({ accepted: 1, duplicates: 0, invalid: 0, storageFailed: 0, errors: [] }) }),
  });
  await w.settle();

  w.state.managed = { governance: { endpoint: 'https://org-b.example', token: 'tb' } };
  await w.storageChange({}, "managed");
  await w.settle();

  // Nothing was parked, so nothing may be claimed parked — and the events
  // must still be in the live queue, not silently gone.
  assert.equal(w.state.local['eventQueue:quarantined'], undefined, 'no quarantine record was written');
  assert.equal((w.state.local.eventQueue || []).length, 2, 'the events stay queued, not lost');

  // The failure is visible immediately: the popup's health record names it.
  assert.equal(w.state.local.reporterHealth.paused, 'quarantine');
  assert.match(w.state.local.reporterHealth.lastError, /quarantine write failed/);
  assert.ok(w.state.local.reporterHealth.lastFlushOk === false);

  // Reporting must not deliver anywhere while unresolved — a forced flush
  // ("Send now") defers with the recorded reason; no fetch is attempted.
  await w.send({ type: 'sam:flush' });
  await w.settle();
  assert.equal(w.state.fetches.length, 0, 'no fetch reached any destination');
  assert.equal(w.state.local.reporterHealth.paused, 'quarantine', 'the pause persists after the flush attempt');
  assert.match(w.state.local.reporterHealth.lastError, /quarantine storage/);
});

test('quarantine overflow past the 500 cap is counted and visible, not silent', async () => {
  // The accumulation path: successive re-points extend the SAME
  // quarantine record, so 500 stranded events plus a second re-point's
  // queue exceeds the cap. The cap keeps the NEWEST events, the oldest
  // stranded ones are removed — and the loss must be recorded
  // (overflowTotal) the way every other loss path is, because these
  // stranded events are governance telemetry. (The live queue can never
  // overflow here — its own 500 cap bounds it at enqueue, 1c-4.)
  const stranded = Array.from({ length: 500 }, (_, i) => pasteEvent(`stranded-${i + 1}`));
  const w = makeWorker({
    managed: { governance: { endpoint: 'https://org-a.example', token: 'ta' } },
    stored: { eventQueue: stranded, reporterMeta: { destination: 'https://org-a.example' } },
    fetch: async () => ({ ok: false, status: 599 }), // delivery keeps failing: events stay queued
  });
  await w.settle();

  // Re-point to org B: the stranded 500 are parked. Then 10 more events
  // queue up under org B, and a second re-point (org C) parks them onto
  // the same record: 510 held, 10 past the cap.
  w.state.managed = { governance: { endpoint: 'https://org-b.example', token: 'tb' } };
  await w.storageChange({}, "managed");
  await w.settle();
  assert.equal(w.state.local['eventQueue:quarantined'].events.length, 500, 'the first parking holds all 500');
  assert.equal(w.state.local.quarantineStats, undefined, 'no overflow yet, no loss record');

  for (let i = 1; i <= 10; i += 1) {
    await w.send({ type: 'sam:event', event: pasteEvent(`extra-${i}`) });
  }
  await w.settle();

  w.state.managed = { governance: { endpoint: 'https://org-c.example', token: 'tc' } };
  await w.storageChange({}, "managed");
  await w.settle();

  const q = w.state.local['eventQueue:quarantined'];
  assert.ok(q, 'the quarantine record was extended');
  assert.equal(q.events.length, 500, 'the cap holds after the extension');
  const stats = w.state.local.quarantineStats;
  assert.equal(stats.overflowTotal, 10, 'the overflow is counted, exactly the events removed');
  assert.ok(stats.lastOverflowAt, 'the loss is timestamped');
});

test('quarantined events are never delivered to the new destination', async () => {
  const w = makeWorker({
    managed: { governance: { endpoint: 'https://org-a.example', token: 'ta' } },
    stored: { eventQueue: [pasteEvent('held-1')], reporterMeta: { destination: 'https://org-a.example' } },
    fetch: async () => ({ ok: true, status: 200, headers: jsonHeaders, json: async () => ({ accepted: 1, duplicates: 0, invalid: 0, storageFailed: 0, errors: [] }) }),
  });
  await w.settle();
  w.state.managed = { governance: { endpoint: 'https://org-b.example', token: 'tb' } };
  await w.storageChange({}, "managed");
  await w.settle();
  await w.listeners.alarm[0]({ name: 'sam-flush' });
  await w.settle();

  const posts = w.state.fetches.filter((f) => f.url.startsWith('http'));
  for (const f of posts) {
    assert.equal(new URL(f.url).origin, 'https://org-b.example');
    const body = JSON.parse(f.opts.body);
    for (const e of body.events) {
      assert.notEqual(e.eventId, 'held-1', 'org A telemetry must not reach org B');
    }
  }
});

test('the discard action records the count and clears the quarantine (local deployment)', async () => {
  const orgA = { governance: { endpoint: 'https://org-a.example', token: 'ta' } };
  const orgB = { governance: { endpoint: 'https://org-b.example', token: 'tb' } };
  const w = makeWorker({
    stored: {
      policyOverrides: orgA,
      eventQueue: [pasteEvent('held-1'), pasteEvent('held-2')],
      reporterMeta: { destination: 'https://org-a.example' },
    },
  });
  await w.settle();
  w.state.local.policyOverrides = orgB;
  await w.storageChange({ policyOverrides: { newValue: orgB } }, "local");
  await w.settle();
  assert.ok(w.state.local['eventQueue:quarantined'], 're-pointing parked the old queue');

  const resp = await w.send({ type: 'sam:discard-quarantine' }, { url: 'chrome-extension://test-extension/src/popup.html' });
  await w.settle();
  assert.equal(resp.ok, true);
  assert.equal(resp.discarded, 2);
  assert.equal(w.state.local['eventQueue:quarantined'], undefined, 'the held events are gone');
  assert.equal(w.state.local.quarantineStats.discardedTotal, 2, 'the loss is recorded, not silent');
});

test('a managed deployment refuses to discard quarantined events (P2-13)', async () => {
  const w = makeWorker({
    managed: { governance: { endpoint: 'https://org-a.example', token: 'ta' } },
    stored: { eventQueue: [pasteEvent('held-1'), pasteEvent('held-2')], reporterMeta: { destination: 'https://org-a.example' } },
  });
  await w.settle();
  w.state.managed = { governance: { endpoint: 'https://org-b.example', token: 'tb' } };
  await w.storageChange({}, "managed");
  await w.settle();
  const policyResp = await w.send({ type: 'sam:policy-request' });
  assert.equal(policyResp.managed, true, 'the popup can hide the discard control');

  const resp = await w.send({ type: 'sam:discard-quarantine' }, { url: 'chrome-extension://test-extension/src/popup.html' });
  await w.settle();
  assert.equal(resp.ok, false);
  assert.equal(resp.error, 'managed');
  assert.equal(w.state.local['eventQueue:quarantined'].events.length, 2, 'held events are retained');
  assert.equal(w.state.local.quarantineStats, undefined, 'nothing counted as discarded');
});

test('managed-storage read failure fails closed instead of letting local overrides take over (P3-6)', async () => {
  const w = makeWorker({
    managedGetError: true,
    stored: { policyOverrides: { defaultAction: 'allow', uploadAction: 'allow', perSite: { 'x.com': 'allow' } } },
  });
  await w.settle();
  const resp = await w.send({ type: 'sam:policy-request' });
  assert.equal(resp.policy.defaultAction, 'warn', 'the warn floor holds');
  assert.equal(resp.policy.uploadAction, 'warn');
  assert.notEqual(resp.policy.perSite['x.com'], 'allow', 'local per-site allow cannot loosen the floor');
  assert.equal(w.SR.effectiveAction(resp.policy, 'x.com', ['pan']), 'warn');
});

test('a worker restart adopts the current queue without re-quarantining', async () => {
  // Events in storage belong to the destination they were last queued for
  // (recorded with the queue, 1c-1); a cold wake that re-resolves the same
  // endpoint must keep them flowing.
  const w = makeWorker({
    managed: { governance: { endpoint: 'https://gov.example', token: 't' } },
    stored: { eventQueue: [pasteEvent('e0')], reporterMeta: { destination: 'https://gov.example' } },
    fetch: async () => ({ ok: true, status: 200, headers: jsonHeaders, json: async () => ({ accepted: 1, duplicates: 0, invalid: 0, storageFailed: 0, errors: [] }) }),
  });
  await w.settle();
  assert.equal(w.state.local['eventQueue:quarantined'], undefined, 'no quarantine on restart');
  assert.equal(w.state.local.eventQueue.length, 1, 'the queue is intact');
});

// --- delivery mode: optional host permissions -------------------------------

test('delivery mode is full when the configured origins are granted', async () => {
  const w = makeWorker({
    managed: { governance: { endpoint: 'https://gov.example/events', policyUrl: 'https://gov.example/policy.json' } },
    grantedOrigins: ['https://gov.example/*'],
  });
  await w.settle();
  const dm = w.state.local.deliveryMode;
  assert.equal(dm.mode, 'full');
  assert.deepEqual([...dm.origins], ['https://gov.example/*'], 'one origin pattern for both URLs');
});

test('delivery mode is limited without the grant — never a silent failure', async () => {
  const w = makeWorker({
    managed: { governance: { endpoint: 'https://gov.example/events' } },
  });
  await w.settle();
  const dm = w.state.local.deliveryMode;
  assert.equal(dm.mode, 'limited', 'CORS fallback applies; the popup must say so');
});

test('revoking the permission downgrades the visible delivery mode', async () => {
  const w = makeWorker({
    managed: { governance: { endpoint: 'https://gov.example/events' } },
    grantedOrigins: ['https://gov.example/*'],
  });
  await w.settle();
  assert.equal(w.state.local.deliveryMode.mode, 'full');
  w.state.grantedSet.delete('https://gov.example/*');
  assert.equal(w.listeners.permissionsRemoved.length, 1, 'the revocation listener is registered');
  await w.listeners.permissionsRemoved[0]();
  await w.settle();
  assert.equal(w.state.local.deliveryMode.mode, 'limited', 'the downgrade is recorded');
});

test('optional permissions for origins no longer in policy are revoked', async () => {
  const w = makeWorker({
    managed: { governance: { endpoint: 'https://new.example/events' } },
    grantedOrigins: ['https://new.example/*', 'https://old.example/*'],
  });
  await w.settle();
  assert.deepEqual(w.state.removedOrigins, ['https://old.example/*'],
    'only the stale origin is removed; the configured one stays');
  assert.ok(w.state.grantedSet.has('https://new.example/*'));
  assert.equal(w.state.local.deliveryMode.mode, 'full');
  assert.deepEqual([...w.state.local.deliveryMode.origins], ['https://new.example/*']);
});

test('clearing the reporting destination revokes all optional collector origins', async () => {
  const w = makeWorker({
    grantedOrigins: ['https://old.example/*', 'http://localhost:8787/*'],
  });
  await w.settle();
  assert.deepEqual(w.state.removedOrigins.sort(),
    ['http://localhost:8787/*', 'https://old.example/*']);
  assert.equal(w.state.local.deliveryMode.mode, 'none');
});

test('an explicit enrollment URL origin participates in delivery mode and reconciliation', async () => {
  const w = makeWorker({
    managed: {
      governance: {
        endpoint: 'https://events.example/events',
        enrollmentUrl: 'https://enroll.example/enroll',
      },
    },
    grantedOrigins: ['https://events.example/*', 'https://enroll.example/*', 'https://stale.example/*'],
  });
  await w.settle();
  assert.equal(w.state.local.deliveryMode.mode, 'full',
    'full mode requires every configured destination origin to be granted');
  assert.deepEqual(
    [...w.state.local.deliveryMode.origins].sort(),
    ['https://enroll.example/*', 'https://events.example/*']
  );
  assert.deepEqual(w.state.removedOrigins, ['https://stale.example/*']);
});

test('stale cleanup never passes required content-script origins to remove', async () => {
  const required = manifestJson.content_scripts[0].matches;
  const w = makeWorker({
    managed: { governance: { endpoint: 'https://new.example/events' } },
    grantedOrigins: [...required, 'https://new.example/*', 'https://old.example/*'],
  });
  await w.settle();
  assert.deepEqual(w.state.removedOrigins, ['https://old.example/*'],
    'only the stale optional collector origin is removed');
  const passed = w.state.removeCalls.flat();
  for (const origin of required) {
    assert.ok(!passed.includes(origin), `${origin} must never be passed to permissions.remove()`);
    assert.ok(w.state.grantedSet.has(origin), `${origin} remains granted for AI-site monitoring`);
  }
  assert.ok(w.state.grantedSet.has('https://new.example/*'), 'the configured origin is retained');
  assert.equal(w.state.local.permissionHealth.ok, true);
});

test('clearing the destination preserves every required AI-site origin', async () => {
  const required = manifestJson.content_scripts[0].matches;
  const w = makeWorker({
    grantedOrigins: [...required, 'https://old.example/*', 'http://localhost:8787/*'],
  });
  await w.settle();
  assert.deepEqual(w.state.removedOrigins.sort(),
    ['http://localhost:8787/*', 'https://old.example/*']);
  const passed = new Set(w.state.removeCalls.flat());
  for (const origin of required) {
    assert.ok(!passed.has(origin), `${origin} must never be passed to remove()`);
    assert.ok(w.state.grantedSet.has(origin), `${origin} remains granted`);
  }
  assert.equal(w.state.local.deliveryMode.mode, 'none');
});

test('a failed permission removal is surfaced in diagnostics, not reported as success', async () => {
  const w = makeWorker({
    managed: { governance: { endpoint: 'https://new.example/events' } },
    grantedOrigins: ['https://new.example/*', 'https://stale.example/*'],
    removeFails: true,
  });
  await w.settle();
  assert.deepEqual(w.state.removeCalls, [['https://stale.example/*']]);
  assert.ok(w.state.grantedSet.has('https://stale.example/*'), 'Chrome refused the removal');
  const health = w.state.local.permissionHealth;
  assert.equal(health.ok, false);
  assert.match(health.error, /stale\.example/);
  assert.deepEqual([...health.failed], ['https://stale.example/*']);
});

test('a permissions.remove() rejection is surfaced in diagnostics', async () => {
  const w = makeWorker({
    managed: { governance: { endpoint: 'https://new.example/events' } },
    grantedOrigins: ['https://new.example/*', 'https://stale.example/*'],
    removeError: 'permissions API unavailable',
  });
  await w.settle();
  const health = w.state.local.permissionHealth;
  assert.equal(health.ok, false);
  assert.match(health.error, /permissions API unavailable/);
  assert.deepEqual([...health.failed], ['https://stale.example/*']);
});

test('an unrelated rebuild does not revoke a newly granted origin before Save persists it', async () => {
  // Save has been granted the new origin, but the policy write has not
  // landed yet. An alarm/remote-refresh rebuild sees the old destination;
  // it must not remove the grant as stale.
  const w = makeWorker({
    managed: { governance: { endpoint: 'https://old.example/events' } },
    grantedOrigins: ['https://old.example/*'],
  });
  await w.settle();
  assert.deepEqual(w.state.removedOrigins, []);
  w.state.grantedSet.add('https://new.example/*');
  assert.equal(w.listeners.permissionsAdded.length, 1);
  w.listeners.permissionsAdded[0]({ permissions: [], origins: ['https://new.example/*'] });
  await w.settle();
  // Any rebuild with the same effective destinations (e.g. token rotation)
  // must leave the in-flight grant alone.
  await w.storageChange({ policySecrets: { newValue: { v: 1, iv: 'x', ct: 'y' } } }, 'local');
  await w.settle();
  assert.ok(w.state.grantedSet.has('https://new.example/*'),
    'the newly granted origin survived the unchanged-policy rebuild');
  assert.ok(w.state.grantedSet.has('https://old.example/*'));
  // Once the save persists the new destination, the moved-from origin is
  // reconciled and the new one is kept.
  w.state.managed = { governance: { endpoint: 'https://new.example/events' } };
  await w.storageChange({}, 'managed');
  await w.settle();
  assert.ok(w.state.grantedSet.has('https://new.example/*'), 'the new destination is kept');
  assert.deepEqual(w.state.removedOrigins, ['https://old.example/*']);
});

test('a permission granted on a cold wake is not revoked before Save persists it', async () => {
  // The permission-added event itself can wake the worker while the old
  // policy is still stored: the initial reconciliation must defer the
  // just-granted origin, not remove it before Save writes the policy.
  const w2 = makeWorker({
    managed: { governance: { endpoint: 'https://old.example/events' } },
    grantedOrigins: ['https://old.example/*', 'https://new.example/*'],
  });
  w2.listeners.permissionsAdded[0]({ permissions: [], origins: ['https://new.example/*'] });
  await w2.settle();
  assert.ok(w2.state.grantedSet.has('https://new.example/*'),
    'the just-granted origin is deferred during the cold wake');
  w2.state.managed = { governance: { endpoint: 'https://new.example/events' } };
  await w2.storageChange({}, 'managed');
  await w2.settle();
  assert.ok(w2.state.grantedSet.has('https://new.example/*'));
  assert.deepEqual(w2.state.removedOrigins, ['https://old.example/*']);
});

test('a destination change still revokes a just-granted old origin immediately', async () => {
  const w = makeWorker({
    managed: { governance: { endpoint: 'https://old.example/events' } },
    grantedOrigins: ['https://old.example/*'],
  });
  await w.settle();
  // The old origin was granted moments ago (e.g. just before the managed
  // policy moved destinations). A destination change must not let the
  // grace deferral keep it around.
  w.listeners.permissionsAdded[0]({ permissions: [], origins: ['https://old.example/*'] });
  w.state.managed = { governance: { endpoint: 'https://new.example/events' } };
  await w.storageChange({}, 'managed');
  await w.settle();
  assert.deepEqual(w.state.removedOrigins, ['https://old.example/*']);
  assert.ok(!w.state.grantedSet.has('https://old.example/*'));
});

test('a managed-policy destination change reconciles old grants and preserves required origins', async () => {
  const required = manifestJson.content_scripts[0].matches.slice(0, 4);
  const w = makeWorker({
    managed: { governance: { endpoint: 'https://first.example/events' } },
    grantedOrigins: [...required, 'https://first.example/*'],
  });
  await w.settle();
  assert.equal(w.state.local.deliveryMode.mode, 'full');
  assert.deepEqual(w.state.removedOrigins, [], 'the initially configured origin is kept');

  w.state.managed = { governance: { endpoint: 'https://second.example/events' } };
  await w.storageChange({}, 'managed');
  await w.settle();
  assert.deepEqual(w.state.removedOrigins, ['https://first.example/*'],
    'the managed destination move revokes the old optional origin');
  assert.equal(w.state.local.deliveryMode.mode, 'limited',
    'the new managed destination has not been granted');
  for (const origin of required) {
    assert.ok(!w.state.removeCalls.flat().includes(origin), `${origin} never removed`);
    assert.ok(w.state.grantedSet.has(origin), `${origin} still granted`);
  }
  assert.equal(w.state.local.permissionHealth.ok, true);
});

test('a discard concurrent with quarantine parking neither loses nor double-counts events (P2-6)', async () => {
  const orgA = { governance: { endpoint: 'https://org-a.example', token: 'ta' } };
  const orgB = { governance: { endpoint: 'https://org-b.example', token: 'tb' } };
  const w = makeWorker({
    stored: {
      policyOverrides: orgA,
      eventQueue: [pasteEvent('held-1'), pasteEvent('held-2')],
      reporterMeta: { destination: 'https://org-a.example' },
    },
  });
  await w.settle();
  w.state.local.policyOverrides = orgB;
  // Start the re-point (which parks both events) and immediately request
  // a discard; both go through the quarantine critical section.
  const changed = w.storageChange({ policyOverrides: { newValue: orgB } }, "local");
  const discarded = w.send({ type: 'sam:discard-quarantine' }, { url: 'chrome-extension://test-extension/src/popup.html' });
  await changed;
  const resp = await discarded;
  await w.settle();
  const left = w.state.local['eventQueue:quarantined'];
  const heldCount = left && Array.isArray(left.events) ? left.events.length : 0;
  const discardedCount = (w.state.local.quarantineStats && w.state.local.quarantineStats.discardedTotal) || 0;
  assert.equal(heldCount + discardedCount, 2, 'every event is either still held or counted as discarded');
  assert.ok(resp.ok);
});

test('re-parking the same events after a failed post-quarantine save does not duplicate them (P3-14)', async () => {
  let failSave = false;
  const orgA = { governance: { endpoint: 'https://org-a.example', token: 'ta' } };
  const orgB = { governance: { endpoint: 'https://org-b.example', token: 'tb' } };
  const w = makeWorker({
    managed: orgA,
    stored: { eventQueue: [pasteEvent('held-1'), pasteEvent('held-2')], reporterMeta: { destination: 'https://org-a.example' } },
    failSetFor: (k) => failSave && k === 'eventQueue',
  });
  await w.settle();
  failSave = true;
  w.state.managed = orgB;
  await w.storageChange({}, "managed");
  await w.settle();
  assert.equal(w.state.local['eventQueue:quarantined'].events.length, 2, 'parked once');
  assert.equal(w.state.local.eventQueue.length, 2, 'the queue write failed, leaving the old copy on disk');

  // Simulated restart: the surviving old queue belongs to org A while the
  // current destination is org B, so it would be parked again.
  const w2 = makeWorker({ managed: orgB, stored: { ...w.state.local } });
  await w2.settle();
  const q = w2.state.local['eventQueue:quarantined'];
  assert.equal(q.events.length, 2, 'the same eventIds were not duplicated');
  assert.deepEqual([...q.events.map((e) => e.eventId)], ['held-1', 'held-2']);
});


// --- 2026-12-21 recheck: per-URL throttle, policy cache, stale pause ---------

test('a changed policy URL fetches immediately even after a recent attempt against the old URL', async () => {
  const w = makeWorker({
    stored: {
      policyOverrides: { governance: { policyUrl: 'https://gov.example/new-policy.json' } },
      // The previous worker life attempted a *different* URL seconds ago.
      lastPolicyAttempt: { url: 'https://gov.example/old-policy.json', at: Date.now() - 1000 },
    },
    fetch: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ defaultAction: 'block' }) }),
  });
  await w.settle();
  assert.equal(w.state.fetches.length, 1, 'the new URL is not throttled by the old URL');
  assert.equal(new URL(w.state.fetches[0].url).pathname, '/new-policy.json');
  assert.equal(w.state.local.lastPolicyAttempt.url, 'https://gov.example/new-policy.json');
});

test('the composed policy is cached for content scripts without tokens', async () => {
  const w = makeWorker({
    managed: { governance: { endpoint: 'https://gov.example/events', token: 'admin-secret', enrollmentToken: 'enroll-secret' }, defaultAction: 'block' },
  });
  await w.settle();
  const cached = w.state.local.policyCache;
  assert.ok(cached && cached.policy, 'a policy cache is written');
  assert.equal(cached.policy.defaultAction, 'block');
  assert.equal(cached.policy.governance.token, '', 'tokens never enter the content cache');
  assert.equal(cached.policy.governance.enrollmentToken, '', 'the enrollment token never enters the content cache');
  assert.equal(cached.policy.governance.endpoint, 'https://gov.example/events');
});

test('moving the destination back to the queue clears a persisted quarantine pause', async () => {
  const orgA = { governance: { endpoint: 'https://org-a.example', token: 'ta' } };
  const orgB = { governance: { endpoint: 'https://org-b.example', token: 'tb' } };
  const w = makeWorker({
    stored: {
      policyOverrides: orgA,
      eventQueue: [pasteEvent('held-1')],
      reporterMeta: { destination: 'https://org-a.example', paused: 'quarantine' },
      reporterHealth: { paused: 'quarantine', lastError: 'quarantine write failed: disk full' },
    },
  });
  await w.settle();
  assert.equal(w.state.local.eventQueue.length, 1, 'queue adopted, not quarantined');
  assert.equal(w.state.local.reporterHealth.paused, '', 'the stale quarantine health is cleared');
  w.state.local.policyOverrides = orgB;
  await w.storageChange({ policyOverrides: { newValue: orgB } }, "local");
  await w.settle();
  w.state.local.policyOverrides = orgA;
  await w.storageChange({ policyOverrides: { newValue: orgA } }, "local");
  await w.settle();
  const resp = await w.send({ type: 'sam:flush' });
  await w.settle();
  assert.equal(resp.ok, true);
});

// ---- OCR idle alarm vs running jobs (2026-12-21 recheck item 3) ----------
// The ten-minute idle alarm tears the offscreen document down, but it used
// to be re-armed only by whichever job finished LAST — an alarm armed by
// an earlier job could fire MID-JOB and close the document under it.

test('the ocr-pdf job carries the live detection scope to the host', async () => {
  // The offscreen document has no chrome.storage, so the host's adapter
  // cannot read the configuration itself: the worker must hand the
  // effective scope over with the job, or a US user's pages would be
  // judged with the upgrade default (an SSN on page 3 would never be
  // read).
  const w = makeWorker({
    stored: {
      detectionConfig: { schemaVersion: 1, regions: { US: 'comprehensive' }, global: 'recommended', custom: {} },
    },
  });
  await w.settle();
  const resp = await w.send({
    type: 'sam:ocr-pdf', pdf: Buffer.from('%PDF-1.4 x').toString('base64'), job: 'j1',
  });
  await w.settle();
  assert.equal(resp.ok, true);
  const msg = w.state.hostMessages.find((m) => m.type === 'sam:ocr-pdf');
  assert.ok(msg, 'the job was ferried to the offscreen host');
  assert.equal(msg.mixed, false, 'the mixed flag defaults to false');
  assert.ok(Array.isArray(msg.classes) && msg.classes.includes('ssn'),
    'US comprehensive rides with the job');
  assert.ok(!msg.classes.includes('creditcard'), 'canonical package ids, not Monitor-facing names');
  assert.ok(!msg.classes.includes('iec'), 'classes outside the scope do not ride along');
});

test('the ocr-pdf job carries the mixed flag to the host', async () => {
  const w = makeWorker();
  await w.settle();
  const resp = await w.send({
    type: 'sam:ocr-pdf', pdf: Buffer.from('%PDF-1.4 x').toString('base64'), job: 'j2', mixed: true,
  });
  await w.settle();
  assert.equal(resp.ok, true);
  const msg = w.state.hostMessages.find((m) => m.type === 'sam:ocr-pdf');
  assert.equal(msg.mixed, true, 'a mixed typed+scanned PDF stays mixed across the worker ferry');
});

test('an OCR job clears the idle alarm at start and re-arms it when it finishes', async () => {
  const w = makeWorker({ managed: { governance: { endpoint: 'https://gov.example' } } });
  await w.settle();
  const resp = await w.send({ type: 'sam:ocr', dataUrl: 'data:image/png;base64,AA' });
  await w.settle();
  assert.equal(resp.ok, true, 'the job completed through the offscreen document');
  assert.equal(w.state.offscreenCreates, 1, 'the document was created for the job');
  assert.deepEqual(w.state.clearedAlarms, ['sam-ocr-idle'], 'the pending idle alarm was disarmed at job start');
  const armed = w.state.createdAlarms.filter((a) => a.name === 'sam-ocr-idle');
  assert.equal(armed.length, 1, 'the alarm was re-armed exactly once, after the job');
  assert.equal(armed[0].delayInMinutes, 10);
});

test('an idle alarm firing mid-job does not close the document under it', async () => {
  const w = makeWorker({
    managed: { governance: { endpoint: 'https://gov.example' } },
    holdHostReply: true, // the job runs until the test releases it
  });
  await w.settle();
  const respP = w.send({ type: 'sam:ocr', dataUrl: 'data:image/png;base64,AA' });
  await w.settle();
  assert.equal(w.state.clearedAlarms.length, 1, 'the alarm was cleared when the job started');
  // An alarm armed by an EARLIER job (before the fix: none here) fires now.
  await w.listeners.alarm[0]({ name: 'sam-ocr-idle' });
  await w.settle();
  assert.equal(w.state.offscreenCloses, 0, 'a running job keeps its document');
  assert.equal(w.state.offscreenDoc, true);
  // The job finishes; the idle timer is re-armed only then.
  w.state.pendingHostCbs.forEach((cb) => cb({ ok: true, text: 't', confidence: 9, ms: 1 }));
  const resp = await respP;
  assert.equal(resp.ok, true);
  await w.settle();
  assert.equal(w.state.offscreenCloses, 0, 'the alarm event must not close it later either');
  const armed = w.state.createdAlarms.filter((a) => a.name === 'sam-ocr-idle');
  assert.equal(armed.length, 1, 'the alarm is re-armed once the job is done');
});

test('the first of two jobs finishing does not re-arm the idle alarm over the second', async () => {
  const w = makeWorker({
    managed: { governance: { endpoint: 'https://gov.example' } },
    holdHostReply: true,
  });
  await w.settle();
  const a = w.send({ type: 'sam:ocr', dataUrl: 'data:image/png;base64,AA' });
  const b = w.send({ type: 'sam:ocr', dataUrl: 'data:image/png;base64,BB' });
  await w.settle();
  assert.equal(w.state.pendingHostCbs.length, 2, 'both jobs reached the host');
  assert.equal(w.state.clearedAlarms.length, 2, 'each job start disarms the alarm');
  // Job A finishes while B is still running.
  w.state.pendingHostCbs[0]({ ok: true, text: 'a', confidence: 9, ms: 1 });
  await a;
  await w.settle();
  assert.equal(
    w.state.createdAlarms.filter((x) => x.name === 'sam-ocr-idle').length, 0,
    'no alarm while another job is still running'
  );
  w.state.pendingHostCbs[1]({ ok: true, text: 'b', confidence: 9, ms: 1 });
  await b;
  await w.settle();
  const armed = w.state.createdAlarms.filter((x) => x.name === 'sam-ocr-idle');
  assert.equal(armed.length, 1, 'the alarm is re-armed when the LAST job finishes');
});

test('an idle alarm when the document is idle still closes it', async () => {
  const w = makeWorker({ managed: { governance: { endpoint: 'https://gov.example' } } });
  await w.settle();
  await w.send({ type: 'sam:ocr', dataUrl: 'data:image/png;base64,AA' });
  await w.settle();
  assert.equal(w.state.offscreenDoc, true);
  await w.listeners.alarm[0]({ name: 'sam-ocr-idle' });
  await w.settle();
  assert.equal(w.state.offscreenCloses, 1, 'the idle teardown still works with no job running');
});

// --- device enrollment (docs/ENROLLMENT.md) -------------------------------

const ack = { accepted: 1, duplicates: 0, invalid: 0, storageFailed: 0, errors: [] };
const jsonRes = (obj, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: jsonHeaders,
  json: async () => obj,
  text: async () => JSON.stringify(obj),
});
const enrollCalls = (w) => w.state.fetches.filter((f) => f.url.endsWith('/enroll'));
const eventCalls = (w, url) => w.state.fetches.filter((f) => f.url === url);

test('an enrollment token is exchanged once for a device credential, which authenticates events', async () => {
  const w = makeWorker({
    managed: { governance: { endpoint: 'https://gov.example/events', enrollmentToken: 'enroll-1' } },
    fetch: async (url) => (url.endsWith('/enroll')
      ? jsonRes({ schemaVersion: 1, credential: 'device-cred-1' })
      : jsonRes(ack)),
  });
  await w.settle();
  await w.settle();

  assert.equal(w.state.local.deviceCredential.credential, 'device-cred-1');
  assert.equal(w.state.local.deviceCredential.destination, 'https://gov.example/events');
  assert.equal(w.state.local.enrollmentHealth.state, 'enrolled');

  await w.send({ type: 'sam:event', event: pasteEvent('e1') });
  await w.settle();

  const posts = eventCalls(w, 'https://gov.example/events');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].opts.headers.authorization, 'Bearer device-cred-1', 'the device credential is the event bearer');

  const enrolls = enrollCalls(w);
  assert.equal(enrolls.length, 1, 'enrolled once, not per event');
  assert.equal(enrolls[0].opts.headers.authorization, 'Bearer enroll-1', 'the enrollment token only authenticates /enroll');
  const body = JSON.parse(enrolls[0].opts.body);
  assert.equal(body.platform, 'browser');
  assert.equal(body.deviceId, w.state.local.deviceId);
});

test('a refused enrollment token is not retried until it changes', async () => {
  const w = makeWorker({
    managed: { governance: { endpoint: 'https://gov.example/events', enrollmentToken: 'enroll-1' } },
    fetch: async (url) => (url.endsWith('/enroll')
      ? { ok: false, status: 401, headers: jsonHeaders }
      : jsonRes(ack)),
  });
  await w.settle();
  await w.settle();
  assert.equal(w.state.local.enrollmentHealth.state, 'refused');
  assert.equal(enrollCalls(w).length, 1);

  // The same token will not be retried: revocation has to stick.
  await w.listeners.alarm[0]({ name: 'sam-policy' });
  await w.settle();
  assert.equal(enrollCalls(w).length, 1);

  // A rotated token is a new authorization and retries.
  w.state.managed = { governance: { endpoint: 'https://gov.example/events', enrollmentToken: 'enroll-2' } };
  await w.storageChange({}, "managed");
  await w.settle();
  assert.equal(enrollCalls(w).length, 2);
});

test('a stored device credential survives a restart and is not re-exchanged', async () => {
  const first = makeWorker({
    managed: { governance: { endpoint: 'https://gov.example/events', enrollmentToken: 'enroll-1' } },
    fetch: async (url) => (url.endsWith('/enroll') ? jsonRes({ credential: 'cred-1' }) : jsonRes(ack)),
  });
  await first.settle();
  await first.settle();
  const stored = { ...first.state.local.deviceCredential };

  const second = makeWorker({
    managed: { governance: { endpoint: 'https://gov.example/events', enrollmentToken: 'enroll-1' } },
    stored: { deviceCredential: stored },
    fetch: async (url) => (url.endsWith('/enroll') ? jsonRes({ credential: 'cred-2' }) : jsonRes(ack)),
  });
  await second.settle();
  await second.settle();
  assert.equal(enrollCalls(second).length, 0, 'the stored credential is adopted');
  assert.equal(second.state.local.deviceCredential.credential, 'cred-1', 'not replaced');
});

test('a destination change discards the old credential and quarantines its queue', async () => {
  let enrolled = 0;
  const w = makeWorker({
    managed: { governance: { endpoint: 'https://org-a.example/events', enrollmentToken: 'enroll-1' } },
    fetch: async (url, o) => {
      if (url.endsWith('/enroll')) {
        enrolled += 1;
        return jsonRes({ credential: `cred-${enrolled}` });
      }
      // Events never reach A: keep the queue occupied so the re-point has
      // something to quarantine.
      return { ok: false, status: 599 };
    },
  });
  await w.settle();
  await w.settle();
  assert.equal(w.state.local.deviceCredential.credential, 'cred-1');
  await w.send({ type: 'sam:event', event: pasteEvent('held-1') });
  await w.settle();
  assert.equal(w.state.local.eventQueue.length, 1);

  w.state.managed = { governance: { endpoint: 'https://org-b.example/events', enrollmentToken: 'enroll-1' } };
  await w.storageChange({}, "managed");
  await w.settle();
  await w.settle();

  const q = w.state.local['eventQueue:quarantined'];
  assert.equal(q.destination, 'https://org-a.example/events', 'the old queue belongs to A');
  assert.deepEqual([...q.events.map((e) => e.eventId)], ['held-1']);
  assert.equal(w.state.local.deviceCredential.destination, 'https://org-b.example/events');
  assert.equal(w.state.local.deviceCredential.credential, 'cred-2', 'B gets its own credential, not A\'s');

  // Anything sent after the move uses B's credential.
  await w.send({ type: 'sam:event', event: pasteEvent('b-1') });
  await w.settle();
  const toB = eventCalls(w, 'https://org-b.example/events');
  assert.ok(toB.length >= 1);
  for (const f of toB) assert.equal(f.opts.headers.authorization, 'Bearer cred-2');
});

test('an unenrolled device with only an enrollment token queues events instead of sending them', async () => {
  const w = makeWorker({
    managed: { governance: { endpoint: 'https://gov.example/events', enrollmentToken: 'enroll-1' } },
    fetch: async (url) => (url.endsWith('/enroll') ? { ok: false, status: 500 } : jsonRes(ack)),
  });
  await w.settle();
  await w.settle();
  await w.send({ type: 'sam:event', event: pasteEvent('e1') });
  await w.settle();

  assert.equal(eventCalls(w, 'https://gov.example/events').length, 0, 'no unauthenticated POST');
  assert.equal(w.state.local.eventQueue.length, 1, 'the event waits for the credential');
  assert.equal(w.state.local.enrollmentHealth.state, 'failed', 'the failure is visible, not silent');
});

test('a shared token keeps events flowing while enrollment is failing', async () => {
  const w = makeWorker({
    managed: {
      governance: {
        endpoint: 'https://gov.example/events',
        token: 'shared-1',
        enrollmentToken: 'enroll-1',
      },
    },
    fetch: async (url) => (url.endsWith('/enroll') ? { ok: false, status: 500 } : jsonRes(ack)),
  });
  await w.settle();
  await w.settle();
  await w.send({ type: 'sam:event', event: pasteEvent('e1') });
  await w.settle();

  const posts = eventCalls(w, 'https://gov.example/events');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].opts.headers.authorization, 'Bearer shared-1', 'migration keeps the shared token working');
  assert.equal(w.state.local.eventQueue.length, 0);
});

// --- heartbeat ------------------------------------------------------------

test('the heartbeat alarm sends a zero-event batch with liveness metadata only', async () => {
  const w = makeWorker({
    managed: { governance: { endpoint: 'https://gov.example/events', token: 'shared-1' } },
    fetch: async () => ({ ok: true, status: 200, headers: jsonHeaders, json: async () => ack }),
  });
  await w.settle();
  await w.listeners.alarm[0]({ name: 'sam-heartbeat' });
  await w.settle();

  const posts = w.state.fetches.filter((f) => f.url === 'https://gov.example/events');
  assert.equal(posts.length, 1, 'one ping');
  const body = JSON.parse(posts[0].opts.body);
  assert.deepEqual(body.events, [], 'no events ride a heartbeat');
  assert.equal(body.heartbeat.deviceId, w.state.local.deviceId);
  assert.equal(body.heartbeat.agentVersion, w.SR.VERSION);
  assert.ok(body.heartbeat.ts, 'timestamped');
  assert.equal(posts[0].opts.headers.authorization, 'Bearer shared-1');
  assert.equal(w.state.local.heartbeatHealth.ok, true);
  assert.equal((w.state.local.eventQueue || []).length, 0, 'nothing enters the event queue');
});

test('the heartbeat is skipped in local-only mode and while enrollment holds the queue', async () => {
  const local = makeWorker({});
  await local.settle();
  await local.listeners.alarm[0]({ name: 'sam-heartbeat' });
  await local.settle();
  assert.equal(local.state.fetches.length, 0, 'no endpoint, no ping');

  const held = makeWorker({
    managed: { governance: { endpoint: 'https://gov.example/events', enrollmentToken: 'enroll-1' } },
    fetch: async (url) => (url.endsWith('/enroll') ? { ok: false, status: 500 } : { ok: true, status: 200 }),
  });
  await held.settle();
  await held.settle();
  await held.listeners.alarm[0]({ name: 'sam-heartbeat' });
  await held.settle();
  assert.equal(
    held.state.fetches.filter((f) => f.url === 'https://gov.example/events').length,
    0,
    'no unauthenticated ping while waiting for a credential'
  );
});

test('the heartbeat is skipped when an event batch was delivered recently', async () => {
  const w = makeWorker({
    managed: { governance: { endpoint: 'https://gov.example/events' } },
    stored: { reporterHealth: { lastFlushOk: true, lastFlushAt: new Date().toISOString() } },
    fetch: async () => ({ ok: true, status: 200 }),
  });
  await w.settle();
  await w.listeners.alarm[0]({ name: 'sam-heartbeat' });
  await w.settle();
  assert.equal(w.state.fetches.length, 0, 'a delivered batch already proved liveness');
});

test('the heartbeat uses the enrolled device credential and records a failure', async () => {
  const first = makeWorker({
    managed: { governance: { endpoint: 'https://gov.example/events', enrollmentToken: 'enroll-1' } },
    fetch: async (url) => (url.endsWith('/enroll') ? jsonRes({ credential: 'cred-1' }) : jsonRes(ack)),
  });
  await first.settle();
  await first.settle();
  const credential = { ...first.state.local.deviceCredential };

  const w = makeWorker({
    managed: { governance: { endpoint: 'https://gov.example/events', enrollmentToken: 'enroll-1' } },
    stored: { deviceCredential: credential },
    fetch: async () => ({ ok: false, status: 503 }),
  });
  await w.settle();
  await w.listeners.alarm[0]({ name: 'sam-heartbeat' });
  await w.settle();
  const posts = w.state.fetches.filter((f) => f.url === 'https://gov.example/events');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].opts.headers.authorization, 'Bearer cred-1');
  assert.equal(w.state.local.heartbeatHealth.ok, false);
  assert.match(w.state.local.heartbeatHealth.error, /503/);
});

test('a loopback http endpoint is kept; a public http one is treated as unset', async () => {
  const local = makeWorker({
    managed: { governance: { endpoint: 'http://127.0.0.1:8787/events', token: 't' } },
  });
  await local.settle();
  const localResp = await local.send({ type: 'sam:policy-request' });
  assert.equal(localResp.policy.governance.endpoint, 'http://127.0.0.1:8787/events', 'loopback http is allowed for development');

  const publicHttp = makeWorker({
    managed: { governance: { endpoint: 'http://collector.example/events', token: 't' } },
  });
  await publicHttp.settle();
  const publicResp = await publicHttp.send({ type: 'sam:policy-request' });
  assert.equal(publicResp.policy.governance.endpoint, '', 'cleartext off the machine is refused');
});
