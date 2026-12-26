// The example collectors are code too. The Cloudflare Worker must answer the
// v1 acknowledgement the agent requires (anything else makes it hold the
// batch), and the n8n template must stay valid JSON with a complete ack.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import worker from '../examples/collectors/cloudflare-worker/worker.js';
import { createLocalCollector } from '../examples/collectors/local/server.mjs';

const env = (over = {}) => ({ COLLECTOR_TOKEN: 'secret', ...over });
const post = (body, headers = {}, path = '/events') => new Request(`https://worker.example${path}`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: 'Bearer secret', ...headers },
  body: typeof body === 'string' ? body : JSON.stringify(body),
});
const envelope = (events) => ({ schemaVersion: 1, events });
const event = (over = {}) => ({
  eventId: crypto.randomUUID(), ts: new Date().toISOString(), site: 'chatgpt.com',
  app: 'ChatGPT', type: 'paste', action: 'warned', classes: { pan: 1 },
  totalIdentifiers: 1, bytes: 10, deviceId: 'd1', agentVersion: '0.6.1', ...over,
});
const ack = async (res, status = 200) => {
  assert.equal(res.status, status);
  assert.match(res.headers.get('content-type'), /^application\/json/);
  const body = await res.json();
  for (const k of ['accepted', 'duplicates', 'invalid', 'storageFailed']) {
    assert.equal(typeof body[k], 'number', `ack carries ${k}`);
  }
  assert.ok(Array.isArray(body.errors), 'ack carries errors');
  return body;
};
const kv = () => {
  const m = new Map();
  return { get: async (k) => m.get(k), put: async (k, v) => { m.set(k, v); }, size: () => m.size };
};

test('the worker answers preflight, health, methods and paths', async () => {
  const pre = await worker.fetch(new Request('https://worker.example/events', { method: 'OPTIONS' }), env(), {});
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get('access-control-allow-origin'), '*');
  assert.match(pre.headers.get('access-control-allow-methods'), /POST/);
  assert.match(pre.headers.get('access-control-allow-headers'), /authorization/);

  assert.equal((await worker.fetch(new Request('https://worker.example/health'), env(), {})).status, 200);
  assert.equal((await worker.fetch(new Request('https://worker.example/events'), env(), {})).status, 405);
  assert.equal((await worker.fetch(post(envelope([]), {}, '/nope'), env(), {})).status, 404);
});

test('the worker requires the configured bearer and valid JSON', async () => {
  assert.equal((await worker.fetch(post(envelope([]), { authorization: 'Bearer wrong' }), env(), {})).status, 401);
  assert.equal((await worker.fetch(post('{nope', {}, '/events'), env(), {})).status, 400);
  assert.equal((await worker.fetch(post({ schemaVersion: 2, events: [] }), env(), {})).status, 400);
});

test('with no storage configured the worker says storageFailed, never a false accepted', async () => {
  const { accepted, storageFailed, errors } = await ack(await worker.fetch(post(envelope([event()])), env(), {}));
  assert.equal(accepted, 0, 'nothing was kept, so nothing is accepted');
  assert.equal(storageFailed, 1, 'the agent holds and retries the batch');
  assert.match(errors[0].error, /no storage configured/);
});

test('the worker forwards to the sink and acks accepted; dedupe is best effort', async (t) => {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    return new Response('ok', { status: 200 });
  };
  t.after(() => { globalThis.fetch = original; });

  const kvStore = kv();
  const cfg = env({ LOG_INGEST_URL: 'https://logs.example/ingest', LOG_INGEST_TOKEN: 'log-token', DEDUPE_KV: kvStore });
  const ev = event();
  const first = await ack(await worker.fetch(post(envelope([ev])), cfg, {}));
  assert.equal(first.accepted, 1);
  assert.equal(calls[0].url, 'https://logs.example/ingest');
  assert.equal(calls[0].init.headers.authorization, 'Bearer log-token');
  assert.equal(kvStore.size(), 1, 'marked deduped only after the sink kept it');

  const second = await ack(await worker.fetch(post(envelope([ev])), cfg, {}));
  assert.equal(second.accepted, 0);
  assert.equal(second.duplicates, 1);
});

test('a zero-event heartbeat batch is a clean no-op even with no storage', async () => {
  const body = { schemaVersion: 1, events: [], heartbeat: { deviceId: 'd1', agentVersion: '0.6.1', ts: new Date().toISOString() } };
  const res = await worker.fetch(post(body), env(), {});
  const { accepted, storageFailed, invalid } = await ack(res);
  assert.deepEqual({ accepted, storageFailed, invalid }, { accepted: 0, storageFailed: 0, invalid: 0 });
});

test('a malformed event is counted invalid and the rest still ack', async (t) => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response('ok', { status: 200 });
  t.after(() => { globalThis.fetch = original; });
  const cfg = env({ LOG_INGEST_URL: 'https://logs.example/ingest' });
  const { accepted, invalid } = await ack(await worker.fetch(post(envelope([{ nope: true }, event()])), cfg, {}));
  assert.equal(invalid, 1);
  assert.equal(accepted, 1);
});

test('blocked-event Slack alerts leave the response path', async (t) => {
  const original = globalThis.fetch;
  const urls = [];
  globalThis.fetch = async (url) => {
    urls.push(String(url));
    return new Response('ok', { status: 200 });
  };
  t.after(() => { globalThis.fetch = original; });

  const waits = [];
  const ctx = { waitUntil: (p) => waits.push(p) };
  const cfg = env({ LOG_INGEST_URL: 'https://logs.example/ingest', SLACK_WEBHOOK_URL: 'https://slack.example/hook' });
  const res = await worker.fetch(
    post(envelope([event({ action: 'blocked' }), event({ type: 'exception-request', action: 'blocked' })])),
    cfg,
    ctx
  );
  await ack(res);
  assert.equal(waits.length, 1, 'the alert is handed to waitUntil, not awaited');
  await waits[0];
  assert.deepEqual(urls.sort(), ['https://logs.example/ingest', 'https://slack.example/hook']);
});

test('the n8n template is valid JSON with a complete acknowledgement', () => {
  const workflow = JSON.parse(readFileSync(new URL('../examples/collectors/n8n-workflow.json', import.meta.url)));
  assert.ok(Array.isArray(workflow.nodes) && workflow.nodes.length > 0);
  const respond = workflow.nodes.find((n) => n.type === 'n8n-nodes-base.respondToWebhook');
  assert.ok(respond, 'a response node answers the agent');
  for (const field of ['accepted', 'duplicates', 'invalid', 'storageFailed', 'errors']) {
    assert.match(respond.parameters.responseBody, new RegExp(field), `ack includes ${field}`);
  }
  // The store runs BEFORE the acknowledgement: an acknowledged batch must
  // have been persisted, not merely received.
  const order = workflow.nodes.map((n) => n.name);
  assert.ok(order.indexOf('Store Batch (demo)') < order.indexOf('Acknowledge Batch'),
    'the store node runs before the response node');
  const webhook = workflow.connections['Webhook Receiver'];
  assert.equal(webhook.main[0][0].node, 'Store Batch (demo)', 'the webhook feeds the store');
});

test('the cloudflare worker refuses to run open unless explicitly allowed', async () => {
  // An unconfigured deployment is a misconfiguration, not an open ingest.
  // Env vars are strings: the opt-in must be a deliberate value, so
  // COLLECTOR_ALLOW_OPEN="false" (or any stray text) still refuses.
  for (const value of [undefined, '', 'false', '0', 'no', 'TRUE ']) {
    const res = await worker.fetch(post(envelope([event()])), env({ COLLECTOR_TOKEN: undefined, COLLECTOR_ALLOW_OPEN: value }));
    assert.equal(res.status, 503, `COLLECTOR_ALLOW_OPEN=${JSON.stringify(value)} must not open the ingest`);
    assert.match((await res.json()).error, /COLLECTOR_TOKEN/);
  }
  // Explicitly enabled: anonymous events are accepted.
  for (const value of ['1', 'true']) {
    const res = await worker.fetch(post(envelope([event()])), env({ COLLECTOR_TOKEN: undefined, COLLECTOR_ALLOW_OPEN: value }));
    assert.equal(res.status, 200, `COLLECTOR_ALLOW_OPEN=${JSON.stringify(value)} opts in`);
  }
});

test('the local collector acks, dedupes and writes NDJSON', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sam-local-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const out = join(dir, 'events.ndjson');
  const logs = [];
  const { server } = createLocalCollector({ token: 'local-t', out, log: (m) => logs.push(m) });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const pre = await fetch(`${base}/events`, { method: 'OPTIONS' });
  assert.equal(pre.status, 204, 'the agent preflights its POST');
  assert.equal(pre.headers.get('access-control-allow-origin'), '*');

  const headers = { 'content-type': 'application/json', authorization: 'Bearer local-t' };
  const ev = event();
  const first = await fetch(`${base}/events`, { method: 'POST', headers, body: JSON.stringify(envelope([ev])) });
  assert.equal(first.status, 200);
  const a1 = await first.json();
  assert.deepEqual(
    [a1.accepted, a1.duplicates, a1.invalid, a1.storageFailed],
    [1, 0, 0, 0],
    'the v1 ack shape'
  );

  const second = await fetch(`${base}/events`, { method: 'POST', headers, body: JSON.stringify(envelope([ev])) });
  assert.equal((await second.json()).duplicates, 1, 'a retried event is deduped');

  const lines = readFileSync(out, 'utf8').trim().split('\n');
  assert.equal(lines.length, 1, 'one stored row for a retried event');
  assert.equal(JSON.parse(lines[0]).eventId, ev.eventId);

  const hb = await fetch(`${base}/events`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ schemaVersion: 1, events: [], heartbeat: { deviceId: 'd1', agentVersion: '0.6.1' } }),
  });
  assert.equal(hb.status, 200);
  assert.equal((await hb.json()).accepted, 0, 'a heartbeat stores nothing');
  assert.ok(logs.some((l) => /heartbeat/.test(l)), 'and is visible in the terminal');

  const wrong = await fetch(`${base}/events`, {
    method: 'POST',
    headers: { ...headers, authorization: 'Bearer nope' },
    body: '{}',
  });
  assert.equal(wrong.status, 401);
});
