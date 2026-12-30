// Options-page tests for the optional host-permission lifecycle.
//
// The options page is a classic script wired to the DOM and chrome.* APIs,
// so it runs in a vm sandbox with a minimal element tree and async chrome
// stubs. The permission mock records call order and can defer resolution,
// which lets these tests assert that chrome.permissions.request() is called
// synchronously inside the Save/Grant click before any storage read, secret
// operation or other await.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const read = (f) => fs.readFileSync(path.join(root, 'src', f), 'utf8');
const manifestJson = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
const requiredMatches = manifestJson.content_scripts[0].matches;
const tick = () => new Promise((r) => setImmediate(r));
const flush = async (n = 8) => { for (let i = 0; i < n; i++) await tick(); };

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function makeElement(id = '') {
  const listeners = {};
  const el = {
    id,
    textContent: '',
    value: '',
    checked: false,
    disabled: false,
    style: {},
    dataset: {},
    className: '',
    attrs: {},
    children: [],
    listeners,
    classList: { add() {}, remove() {}, toggle() {} },
    addEventListener(type, fn) { (listeners[type] || (listeners[type] = [])).push(fn); },
    append(...nodes) { this.children.push(...nodes); },
    appendChild(node) { this.children.push(node); return node; },
    setAttribute(k, v) { this.attrs[k] = v; },
  };
  return el;
}

function makeOptions(opts = {}) {
  const state = {
    local: { ...(opts.local || {}) },
    managed: { ...(opts.managed || {}) },
    grantedSet: new Set(opts.grantedOrigins || []),
    order: [],
    permissionRequests: [],
    removeCalls: [],
    removedOrigins: [],
    nextPermission: opts.nextPermission || (() => Promise.resolve(false)),
    removeMode: opts.removeMode || 'ok',
    removeError: opts.removeError || '',
    failPolicySave: false,
    failPolicySaveError: 'storage write failed',
    storageChanged: [],
    timers: [],
  };
  const elements = new Map();
  const el = (id) => {
    if (!elements.has(id)) elements.set(id, makeElement(id));
    return elements.get(id);
  };
  const document = {
    getElementById: el,
    createElement: () => makeElement(),
    querySelector: () => null,
  };

  const chrome = {
    storage: {
      local: {
        get: async (keys) => {
          state.order.push('storage.local.get');
          await tick();
          const out = {};
          for (const k of [].concat(keys)) out[k] = state.local[k];
          return out;
        },
        set: async (obj) => {
          state.order.push('storage.local.set');
          await tick();
          if (state.failPolicySave &&
              ('policyOverrides' in obj || 'policySecrets' in obj)) {
            throw new Error(state.failPolicySaveError);
          }
          Object.assign(state.local, obj);
        },
        remove: async (keys) => {
          state.order.push('storage.local.remove');
          await tick();
          for (const k of [].concat(keys)) delete state.local[k];
        },
      },
      managed: {
        get: async () => {
          state.order.push('storage.managed.get');
          if (opts.initialGate) await opts.initialGate;
          await tick();
          return state.managed;
        },
      },
      onChanged: {
        addListener: (fn) => state.storageChanged.push(fn),
      },
    },
    runtime: {
      getManifest: () => manifestJson,
    },
    permissions: {
      request: (arg) => {
        state.order.push('permissions.request');
        state.permissionRequests.push([...arg.origins]);
        const result = state.nextPermission([...arg.origins]);
        return Promise.resolve(result).then((granted) => {
          if (granted === true) {
            for (const o of arg.origins || []) state.grantedSet.add(o);
          }
          return granted;
        });
      },
      getAll: async () => {
        state.order.push('permissions.getAll');
        await tick();
        return { permissions: [], origins: [...state.grantedSet] };
      },
      remove: async ({ origins }) => {
        state.order.push('permissions.remove');
        state.removeCalls.push([...origins]);
        await tick();
        if (state.removeMode === 'throw') throw new Error(state.removeError || 'remove failed');
        if (state.removeMode === 'false') return false;
        for (const o of origins) {
          state.removedOrigins.push(o);
          state.grantedSet.delete(o);
        }
        return true;
      },
    },
  };

  const sandbox = {
    console,
    Date,
    URL,
    TextEncoder,
    TextDecoder,
    structuredClone,
    crypto: crypto.webcrypto,
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    atob: (s) => Buffer.from(s, 'base64').toString('binary'),
    setTimeout: (fn, ms) => { state.timers.push({ fn, ms }); return state.timers.length; },
    clearTimeout: () => {},
    document,
    chrome,
  };
  const ctx = vm.createContext(sandbox);
  vm.runInContext('var window = globalThis;', ctx);
  for (const f of ['pii-recognizers.js', 'detection.js', 'policy.js', 'secrets.js']) {
    vm.runInContext(read(f), ctx);
  }
  // Keep secret sealing asynchronous and deterministic without IndexedDB.
  sandbox.SR.openValue = async (sealed) => {
    state.order.push('secrets.open');
    await tick();
    if (opts.openValue) return opts.openValue(sealed);
    return sealed && sealed.v === 1 ? (sealed.secrets || {}) : (sealed || null);
  };
  sandbox.SR.sealValue = async (secrets) => {
    state.order.push('secrets.seal');
    await tick();
    return { v: 1, secrets };
  };
  vm.runInContext(read('options.js'), ctx);

  async function ready() {
    for (let i = 0; i < 200 && !sandbox.__samOptionsLoaded; i++) await tick();
    assert.equal(sandbox.__samOptionsLoaded, true, 'options page load completed');
    await flush(4);
  }
  function click(id) {
    const target = el(id);
    const out = [];
    for (const fn of target.listeners.click || []) out.push(fn({ type: 'click', target }));
    return out;
  }
  async function emitStorageChange(changes, area) {
    for (const fn of state.storageChanged) await fn(changes, area);
    await flush(4);
  }
  return { state, el, click, ready, emitStorageChange, sandbox };
}

function resetOrder(state) {
  state.order.length = 0;
  state.permissionRequests.length = 0;
  state.removeCalls.length = 0;
  state.removedOrigins.length = 0;
}

test('save calls permissions.request synchronously before storage or secret access', async () => {
  const h = makeOptions({ nextPermission: () => Promise.resolve(false) });
  await h.ready();
  h.el('endpoint').value = 'https://collector.example/events';
  h.el('token').value = 'token-123';
  resetOrder(h.state);

  const pending = h.click('save')[0];
  assert.equal(h.state.order[0], 'permissions.request',
    'chrome.permissions.request runs synchronously inside the click');
  assert.deepEqual(h.state.permissionRequests, [['https://collector.example/*']]);
  assert.equal(h.state.order.length, 1, 'the handler suspends at the permission result');
  assert.equal(h.state.local.policyOverrides, undefined,
    'settings are not persisted before the permission result');

  await pending;
  await flush();
  assert.equal(h.state.local.policyOverrides.governance.endpoint, 'https://collector.example/events');
  assert.equal(h.state.local.policySecrets.secrets.token, 'token-123');
  assert.match(h.el('status').textContent, /^Saved in limited mode/);
});

test('save denial still persists settings and never claims full mode', async () => {
  const h = makeOptions({ nextPermission: () => Promise.resolve(false) });
  await h.ready();
  h.el('endpoint').value = 'https://collector.example/events';
  h.el('token').value = 'token-123';
  resetOrder(h.state);
  await h.click('save')[0];
  await flush();
  assert.equal(h.state.local.policyOverrides.governance.endpoint, 'https://collector.example/events');
  assert.equal(h.state.local.policySecrets.secrets.token, 'token-123');
  assert.ok(!h.el('status').textContent.startsWith('Saved with site access'),
    'denial must not be reported as full mode');
  assert.match(h.el('status').textContent, /limited mode/);
});

test('save distinguishes a permissions API error from user denial and still saves', async () => {
  const h = makeOptions({
    nextPermission: () => Promise.reject(new Error('request must be called during a user gesture')),
  });
  await h.ready();
  h.el('endpoint').value = 'https://collector.example/events';
  resetOrder(h.state);
  await h.click('save')[0];
  await flush();
  assert.equal(h.state.local.policyOverrides.governance.endpoint, 'https://collector.example/events');
  const text = h.el('status').textContent;
  assert.match(text, /^Saved, but site access could not be requested/);
  assert.match(text, /request must be called during a user gesture/);
  assert.doesNotMatch(text, /^Saved in limited mode/);
  assert.doesNotMatch(text, /^Saved with site access/);
  assert.equal(h.el('status').style.color, '#ef4444');
});

test('an unopenable sealed record is never overwritten or stripped by Save', async () => {
  const sealed = { v: 1, secrets: { token: 'old-token', enrollmentToken: 'old-enroll', policyToken: 'old-policy' } };
  const overrides = { governance: { endpoint: 'https://old.example/events' } };
  const h = makeOptions({
    local: { policyOverrides: overrides, policySecrets: sealed },
    openValue: () => null,
  });
  await h.ready();
  assert.match(h.el('status').textContent, /Stored credentials could not be opened/);
  h.el('endpoint').value = 'https://new.example/events';
  h.el('token').value = '';
  resetOrder(h.state);
  await h.click('save')[0];
  await flush();
  assert.equal(h.state.local.policySecrets, sealed,
    'the unopenable sealed record stays exactly as stored');
  assert.deepEqual(h.state.local.policyOverrides, overrides,
    'the readable overrides were not rewritten either');
  assert.match(h.el('status').textContent, /Stored credentials could not be opened; settings were not saved/);
  assert.equal(h.state.local.permissionHealth, undefined, 'no write/rollback needed');
});

test('a failed secret open after a grant rolls back the newly granted origin', async () => {
  const sealed = { v: 1, secrets: { token: 'old-token', policyToken: 'old-policy' } };
  const h = makeOptions({
    local: {
      policyOverrides: { governance: { endpoint: 'https://old.example/events' } },
      policySecrets: sealed,
    },
    grantedOrigins: ['https://old.example/*'],
    nextPermission: () => Promise.resolve(true),
    openValue: () => null,
  });
  await h.ready();
  h.el('endpoint').value = 'https://new.example/events';
  resetOrder(h.state);
  await h.click('save')[0];
  await flush();
  assert.equal(h.state.local.policySecrets, sealed);
  assert.deepEqual(h.state.removedOrigins, ['https://new.example/*']);
  assert.ok(h.state.grantedSet.has('https://old.example/*'));
  assert.match(h.el('status').textContent, /Stored credentials could not be opened/);
});

test('save keeps managed-policy origins when revoking stale access', async () => {
  const h = makeOptions({
    managed: { governance: { endpoint: 'https://managed.example/events' } },
    local: { policyOverrides: { governance: { endpoint: 'https://local.example/events' } } },
    grantedOrigins: ['https://managed.example/*', 'https://stale.example/*'],
    nextPermission: () => Promise.resolve(false),
  });
  await h.ready();
  resetOrder(h.state);
  await h.click('save')[0];
  await flush();
  assert.deepEqual(h.state.removedOrigins, ['https://stale.example/*']);
  assert.ok(h.state.grantedSet.has('https://managed.example/*'),
    'the authoritative managed destination keeps its access');
});

test('a failed save revokes newly granted origins that the saved policy does not keep', async () => {
  const h = makeOptions({
    local: {
      policyOverrides: { governance: { endpoint: 'https://old.example/events' } },
    },
    grantedOrigins: ['https://old.example/*'],
    nextPermission: () => Promise.resolve(true),
  });
  await h.ready();
  h.el('endpoint').value = 'https://new.example/events';
  h.state.failPolicySave = true;
  h.state.failPolicySaveError = 'disk full';
  resetOrder(h.state);
  await h.click('save')[0];
  await flush();
  assert.deepEqual(h.state.removedOrigins, ['https://new.example/*'],
    'the permission granted for the unsaved destination is revoked');
  assert.ok(!h.state.grantedSet.has('https://new.example/*'));
  assert.ok(h.state.grantedSet.has('https://old.example/*'),
    'the already-configured destination keeps its access');
  assert.equal(h.state.local.policyOverrides.governance.endpoint,
    'https://old.example/events', 'the old settings remain in place');
  assert.match(h.el('status').textContent, /disk full/);
  assert.match(h.el('status').textContent, /Newly granted site access was revoked/);
  assert.equal(h.state.local.permissionHealth.ok, true);
});

test('a failed save keeps an origin that was already configured before the grant', async () => {
  const h = makeOptions({
    local: {
      policyOverrides: { governance: { endpoint: 'https://same.example/events' } },
    },
    grantedOrigins: ['https://same.example/*'],
    nextPermission: () => Promise.resolve(true),
  });
  await h.ready();
  h.el('endpoint').value = 'https://same.example/events';
  h.state.failPolicySave = true;
  resetOrder(h.state);
  await h.click('save')[0];
  await flush();
  assert.deepEqual(h.state.removedOrigins, [],
    'an origin the persisted policy still needs is never revoked');
  assert.ok(h.state.grantedSet.has('https://same.example/*'));
  assert.match(h.el('status').textContent, /storage write failed/);
  assert.doesNotMatch(h.el('status').textContent, /was revoked/);
});

test('a rollback failure after a failed save is surfaced instead of claiming cleanup', async () => {
  const h = makeOptions({
    local: {
      policyOverrides: { governance: { endpoint: 'https://old.example/events' } },
    },
    grantedOrigins: ['https://old.example/*'],
    nextPermission: () => Promise.resolve(true),
    removeMode: 'false',
  });
  await h.ready();
  h.el('endpoint').value = 'https://new.example/events';
  h.state.failPolicySave = true;
  h.state.failPolicySaveError = 'quota exceeded';
  resetOrder(h.state);
  await h.click('save')[0];
  await flush();
  assert.ok(h.state.grantedSet.has('https://new.example/*'),
    'Chrome refused the rollback removal');
  assert.match(h.el('status').textContent, /quota exceeded/);
  assert.match(h.el('status').textContent, /Newly granted site access could not be revoked/);
  assert.equal(h.state.local.permissionHealth.ok, false);
});

test('grant preloads managed destinations and requests them synchronously on click', async () => {
  const h = makeOptions({
    managed: { governance: { endpoint: 'https://managed.example/events' } },
    local: {
      policyOverrides: { governance: { endpoint: 'https://local.example/events' } },
    },
    nextPermission: () => Promise.resolve(true),
  });
  await h.ready();
  resetOrder(h.state);
  const pending = h.click('grant')[0];
  assert.equal(h.state.order[0], 'permissions.request',
    'Grant requests inside the click without awaiting configuredEndpoints()');
  assert.deepEqual(h.state.permissionRequests, [['https://managed.example/*']],
    'managed policy destination is authoritative');
  assert.ok(!h.state.order.includes('storage.managed.get'));
  assert.ok(!h.state.order.includes('storage.local.get'));
  await pending;
  await flush();
  assert.match(h.el('status').textContent, /Site access granted/);
});

test('grant stays disabled and ignores clicks until destination discovery completes', async () => {
  const gate = deferred();
  const h = makeOptions({
    managed: { governance: { endpoint: 'https://managed.example/events' } },
    initialGate: gate.promise,
    nextPermission: () => Promise.resolve(false),
  });
  assert.equal(h.el('grant').disabled, true,
    'Grant is disabled while initial destination discovery is pending');
  await h.click('grant')[0];
  await flush(3);
  assert.deepEqual(h.state.permissionRequests, [],
    'an early click cannot request from an empty destination list');
  assert.equal(h.state.order.includes('permissions.request'), false);

  gate.resolve();
  await h.ready();
  assert.equal(h.el('grant').disabled, false,
    'Grant is enabled once destinations have been discovered');
  resetOrder(h.state);
  await h.click('grant')[0];
  await flush();
  assert.deepEqual(h.state.permissionRequests, [['https://managed.example/*']]);
});

test('grant targets refresh from managed-policy changes before the next click', async () => {
  const h = makeOptions({
    managed: { governance: { endpoint: 'https://first.example/events' } },
    nextPermission: () => Promise.resolve(false),
  });
  await h.ready();
  h.state.managed = { governance: { endpoint: 'https://second.example/events' } };
  await h.emitStorageChange({}, 'managed');
  resetOrder(h.state);
  await h.click('grant')[0];
  await flush();
  assert.deepEqual(h.state.permissionRequests, [['https://second.example/*']]);
  assert.equal(h.state.order[0], 'permissions.request');
});

test('grant distinguishes denial from API errors', async () => {
  const h = makeOptions({ nextPermission: () => Promise.resolve(false) });
  await h.ready();
  h.el('endpoint').value = 'https://collector.example/events';
  await h.click('save')[0];
  await flush();
  resetOrder(h.state);
  await h.click('grant')[0];
  await flush();
  assert.match(h.el('status').textContent, /^Not granted: delivery stays in limited mode/);

  h.state.nextPermission = () => Promise.reject(new Error('permission API exploded'));
  resetOrder(h.state);
  await h.click('grant')[0];
  await flush();
  assert.match(h.el('status').textContent, /^Site access request failed: permission API exploded/);
  assert.equal(h.el('status').style.color, '#ef4444');
});

test('save revokes only stale optional origins, preserving required AI-site origins and current origins', async () => {
  const h = makeOptions({
    grantedOrigins: [
      ...requiredMatches,
      'https://collector.example/*',
      'https://stale.example/*',
    ],
    nextPermission: () => Promise.resolve(false),
  });
  await h.ready();
  h.el('endpoint').value = 'https://collector.example/events';
  resetOrder(h.state);
  await h.click('save')[0];
  await flush();
  assert.deepEqual(h.state.removedOrigins, ['https://stale.example/*']);
  const passed = h.state.removeCalls.flat();
  for (const origin of requiredMatches) {
    assert.ok(!passed.includes(origin), `${origin} must never be passed to remove()`);
    assert.ok(h.state.grantedSet.has(origin), `${origin} remains granted`);
  }
  assert.ok(h.state.grantedSet.has('https://collector.example/*'), 'current origin retained');
  assert.equal(h.state.local.permissionHealth.ok, true);
});

test('save surfaces a failed stale-origin removal in diagnostics and status', async () => {
  const h = makeOptions({
    grantedOrigins: ['https://collector.example/*', 'https://stale.example/*'],
    removeMode: 'false',
    nextPermission: () => Promise.resolve(false),
  });
  await h.ready();
  h.el('endpoint').value = 'https://collector.example/events';
  resetOrder(h.state);
  await h.click('save')[0];
  await flush();
  assert.ok(h.state.grantedSet.has('https://stale.example/*'), 'Chrome refused removal');
  const health = h.state.local.permissionHealth;
  assert.equal(health.ok, false);
  assert.match(health.error, /Chrome did not remove stale site access/);
  assert.deepEqual([...health.failed], ['https://stale.example/*']);
  assert.match(h.el('status').textContent, /Warning: old site access could not be revoked/);
  assert.equal(h.el('status').style.color, '#ef4444');
});

test('reset revokes optional origins without touching required content-script origins', async () => {
  const h = makeOptions({
    grantedOrigins: [...requiredMatches, 'https://collector.example/*', 'http://localhost:8787/*'],
    nextPermission: () => Promise.resolve(false),
  });
  await h.ready();
  resetOrder(h.state);
  await h.click('reset')[0];
  await flush();
  assert.deepEqual(h.state.removedOrigins.sort(),
    ['http://localhost:8787/*', 'https://collector.example/*']);
  const passed = h.state.removeCalls.flat();
  for (const origin of requiredMatches) {
    assert.ok(!passed.includes(origin), `${origin} must never be passed to remove()`);
    assert.ok(h.state.grantedSet.has(origin), `${origin} remains granted`);
  }
  assert.equal(h.el('status').textContent, 'Reset.');
});

test('reset surfaces failed revocation instead of claiming clean success', async () => {
  const h = makeOptions({
    grantedOrigins: ['https://collector.example/*'],
    removeMode: 'throw',
    removeError: 'remove exploded',
  });
  await h.ready();
  resetOrder(h.state);
  await h.click('reset')[0];
  await flush();
  assert.match(h.el('status').textContent, /^Reset, but old site access could not be revoked/);
  assert.match(h.el('status').textContent, /remove exploded/);
  assert.equal(h.state.local.permissionHealth.ok, false);
});
