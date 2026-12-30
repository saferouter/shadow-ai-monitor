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
        return state.nextPermission([...arg.origins]);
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
