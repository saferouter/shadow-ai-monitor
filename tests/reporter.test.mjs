import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
require('../src/reporter.js');
const SR = globalThis.SR;

const event = (n) => ({ eventId: `e${n}` });
// v1 acknowledgement: a 200 must carry a JSON object with at least a
// non-negative integer accepted count (see spec/README.md).
const jsonHeaders = { get: (h) => (String(h).toLowerCase() === 'content-type' ? 'application/json; charset=utf-8' : null) };
const ack = (n = 1) => ({
  ok: true,
  status: 200,
  headers: jsonHeaders,
  json: async () => ({ accepted: n, duplicates: 0, invalid: 0, storageFailed: 0, errors: [] }),
});

test('batches and drains on success', async () => {
  const calls = [];
  const r = SR.createReporter({
    endpoint: 'https://gov.example/events',
    token: 't',
    maxBatch: 2,
    fetchImpl: async (url, opts) => {
      calls.push({ url, auth: opts.headers.authorization, body: JSON.parse(opts.body) });
      return ack(2);
    },
  });
  r.enqueue(event(1));
  r.enqueue(event(2));
  r.enqueue(event(3));
  assert.equal(r.size(), 3);
  await r.flush();
  assert.equal(r.size(), 1);
  await r.flush();
  assert.equal(r.size(), 0);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].auth, 'Bearer t');
  assert.equal(calls[0].body.events.length, 2);
});

test('failures keep the queue for retry; nothing is dropped', async () => {
  let calls = 0;
  const r = SR.createReporter({
    endpoint: 'https://gov.example/events',
    baseDelayMs: 0, // tests flush back-to-back; production backs off
    fetchImpl: async () => { calls += 1; throw new Error('down'); },
  });
  r.enqueue(event(1));
  r.enqueue(event(2));
  await r.flush();
  await r.flush();
  await r.flush();
  assert.equal(r.size(), 2, 'failed deliveries stay queued');
  assert.equal(calls, 3);
});

test('a permanent 4xx drops the batch instead of wedging the queue', async () => {
  const statuses = [413, 413, 200];
  let calls = 0;
  const r = SR.createReporter({
    endpoint: 'https://gov.example/events',
    maxBatch: 2,
    fetchImpl: async () => {
      const status = statuses[Math.min(calls++, 2)];
      return status < 400 ? ack(1) : { ok: false, status };
    },
  });
  for (let i = 1; i <= 5; i++) r.enqueue(event(i));
  const first = await r.flush();
  assert.equal(first.dropped, 2, 'the rejected batch is dead-lettered');
  assert.equal(r.size(), 3, 'the queue advances past it');
  assert.equal(r.droppedTotal(), 2);
  const second = await r.flush();
  assert.equal(second.dropped, 2);
  const third = await r.flush();
  assert.equal(third.sent, 1, 'newer events still get through');
  assert.equal(r.size(), 0);
  assert.equal(r.droppedTotal(), 4);
});

test('retryable failures back off instead of hammering', async () => {
  let calls = 0;
  const r = SR.createReporter({
    endpoint: 'https://gov.example/events',
    fetchImpl: async () => { calls += 1; return { ok: false, status: 503 }; },
  });
  r.enqueue(event(1));
  await r.flush();
  assert.equal(r.size(), 1, 'kept for retry');
  const second = await r.flush();
  assert.equal(second.deferred, true, 'backing off: no request made');
  assert.equal(calls, 1, 'the backoff deferred the second flush');
  const forced = await r.flush({ force: true });
  assert.equal(forced.deferred, undefined, 'a forced flush cuts through the backoff');
  assert.equal(calls, 2);
});

test('Retry-After is honoured', async () => {
  let calls = 0;
  const r = SR.createReporter({
    endpoint: 'https://gov.example/events',
    baseDelayMs: 0,
    fetchImpl: async () => {
      calls += 1;
      return { ok: false, status: 429, headers: { get: (h) => (h === 'retry-after' ? '120' : null) } };
    },
  });
  r.enqueue(event(1));
  await r.flush();
  const second = await r.flush();
  assert.equal(second.deferred, true, 'deferred for the server-requested 120s');
  assert.equal(calls, 1);
  await r.flush({ force: true });
  assert.equal(calls, 2, 'forced flush still goes out');
});

test('Retry-After as an HTTP-date is honoured too', async () => {
  let calls = 0;
  const r = SR.createReporter({
    endpoint: 'https://gov.example/events',
    baseDelayMs: 0,
    fetchImpl: async () => {
      calls += 1;
      const inTwoHours = new Date(Date.now() + 2 * 60 * 60 * 1000).toUTCString();
      return { ok: false, status: 429, headers: { get: (h) => (h === 'retry-after' ? inTwoHours : null) } };
    },
  });
  r.enqueue(event(1));
  await r.flush();
  const second = await r.flush();
  // With baseDelayMs 0, deferral here can only come from the parsed date
  // (2 h, clamped to the 1 h cap) — an unparsed Retry-After would have
  // contributed 0 and the flush would have gone out.
  assert.equal(second.deferred, true, 'deferred for the server-requested date');
  assert.equal(calls, 1);
});

test('429 never dead-letters: the batch is kept and paused at the retry budget', async () => {
  // The collector's rate limit is fleet-wide (one shared ingest token):
  // a post-outage backlog drain can 429 every device at once.
  // Dead-lettering on 429 would destroy exactly the events the outage
  // made valuable, so the batch is kept, retried after Retry-After, and
  // paused with the queue intact at the attempt budget instead.
  let mode = 'rate-limited';
  let calls = 0;
  const r = SR.createReporter({
    endpoint: 'https://gov.example/events',
    maxAttempts: 3,
    baseDelayMs: 0,
    fetchImpl: async () => {
      calls += 1;
      if (mode === 'rate-limited') {
        return { ok: false, status: 429, headers: { get: (h) => (h === 'retry-after' ? '120' : null) } };
      }
      return ack(1);
    },
  });
  r.enqueue(event(1));
  await r.flush(); // attempt 1: Retry-After schedules the next try
  await r.flush({ force: true }); // attempt 2
  const third = await r.flush({ force: true }); // attempt 3: budget exhausted
  assert.equal(third.paused, 'server', 'the rate limit pauses reporting; it does not judge events');
  assert.equal(r.size(), 1, 'the batch is kept, not dead-lettered');
  assert.equal(r.droppedTotal(), 0, '429 never destroys compliance telemetry');
  assert.ok(calls >= 3);

  // Scheduled flushes wait out the pause hour; a success clears it.
  const waiting = await r.flush();
  assert.equal(waiting.paused, 'server');
  assert.equal(r.size(), 1);
  mode = 'ok';
  const delivered = await r.flush({ force: true });
  assert.equal(delivered.sent, 1, 'the retained batch is delivered once the limit lifts');
  assert.equal(r.paused(), null);
  assert.equal(r.size(), 0);
});

test('a payload rejection still drops, but auth failures pause instead', async () => {
  let status = 400;
  const r = SR.createReporter({
    endpoint: 'https://gov.example/events',
    maxBatch: 2,
    baseDelayMs: 0,
    fetchImpl: async () => (status < 400 ? ack(1) : { ok: false, status }),
  });
  for (let i = 1; i <= 2; i++) r.enqueue(event(i));
  const dropped = await r.flush();
  assert.equal(dropped.dropped, 2, '400 judges the payload: dropped');
  assert.equal(r.paused(), null);

  status = 401;
  r.enqueue(event(3));
  const paused = await r.flush();
  assert.equal(paused.paused, 'auth', '401 judges the configuration');
  assert.equal(r.size(), 1, 'the batch is kept, not destroyed');
  assert.match(paused.error, /check the bearer token/);

  // Scheduled flushes wait out the pause hour; a forced flush retries now.
  const waiting = await r.flush();
  assert.equal(waiting.paused, 'auth');
  assert.equal(r.size(), 1);
  status = 200;
  await r.flush({ force: true });
  assert.equal(r.size(), 0, 'recovery delivers the retained batch');
  assert.equal(r.paused(), null, 'a success clears the pause');
});

test('403 pauses with the auth message; 404 pauses with the config message', async () => {
  let status = 403;
  const r = SR.createReporter({
    endpoint: 'https://gov.example/events',
    baseDelayMs: 0,
    fetchImpl: async () => ({ ok: false, status }),
  });
  r.enqueue(event(1));
  const auth = await r.flush();
  assert.equal(auth.paused, 'auth');
  assert.match(auth.error, /authentication rejected/);

  status = 404;
  r.enqueue(event(2));
  const config = await r.flush({ force: true });
  assert.equal(config.paused, 'config', '404 means the endpoint moved, not that events are bad');
  assert.match(config.error, /check the endpoint configuration/);
  assert.equal(r.size(), 2, 'both batches are still queued');
});

test('a token reconfiguration resumes a paused reporter', async () => {
  let status = 401;
  const calls = [];
  const r = SR.createReporter({
    endpoint: 'https://gov.example/events',
    token: 'expired',
    baseDelayMs: 0,
    fetchImpl: async (url, opts) => {
      calls.push(opts.headers.authorization);
      return status === 401 ? { ok: false, status } : ack(1);
    },
  });
  r.enqueue(event(1));
  await r.flush();
  assert.equal(r.paused(), 'auth');
  assert.equal(r.size(), 1, 'the batch survived the auth failure');

  await r.configure({ token: 'fresh' }); // rotation resolves the pause
  status = 200;
  const result = await r.flush({ force: true });
  assert.equal(result.sent, 1, 'the retained batch is delivered under the new token');
  assert.equal(calls.at(-1), 'Bearer fresh');
  assert.equal(r.paused(), null);
});

test('a batch that never succeeds is paused at maxAttempts, not dead-lettered', async () => {
  // 5xx is a transient server failure (a full disk, a locked database):
  // the events are fine, the endpoint is not. Dead-lettering on 5xx
  // would destroy compliance telemetry during an outage, so the budget
  // pauses with the queue intact instead.
  let calls = 0;
  const r = SR.createReporter({
    endpoint: 'https://gov.example/events',
    maxBatch: 2,
    maxAttempts: 3,
    baseDelayMs: 0,
    fetchImpl: async () => { calls += 1; return { ok: false, status: 503 }; },
  });
  for (let i = 1; i <= 4; i++) r.enqueue(event(i));
  await r.flush(); // attempt 1
  await r.flush({ force: true }); // attempt 2
  const third = await r.flush({ force: true }); // attempt 3: budget exhausted
  assert.equal(third.paused, 'server', 'the server failure pauses reporting');
  assert.equal(r.size(), 4, 'the whole queue is kept');
  assert.equal(r.droppedTotal(), 0, 'nothing is dead-lettered on 5xx');
  assert.ok(calls >= 3);
});

test('the queue is persisted and restored', async () => {
  const saved = [];
  const r = SR.createReporter({
    endpoint: 'https://gov.example/events',
    persist: (q) => saved.push(q),
  });
  await r.enqueue(event(1));
  await r.enqueue(event(2)); // both writes settled: the second carries both events
  assert.deepEqual(saved.at(-1), [event(1), event(2)]);

  // a new worker life restores the queue and drains it
  const calls = [];
  const r2 = SR.createReporter({
    endpoint: 'https://gov.example/events',
    restore: saved.at(-1),
    fetchImpl: async (url, opts) => {
      calls.push(JSON.parse(opts.body));
      return ack(1);
    },
  });
  assert.equal(r2.size(), 2);
  await r2.flush();
  assert.deepEqual(calls[0].events, [event(1), event(2)]);
});

test('retry state is persisted with the queue and honoured after a restart', async () => {
  const saved = [];
  const r = SR.createReporter({
    endpoint: 'https://gov.example/events',
    persist: (q, meta) => saved.push({ q, meta }),
    fetchImpl: async () => ({ ok: false, status: 503 }),
  });
  r.enqueue(event(1));
  await r.flush();
  const meta = saved.at(-1).meta;
  assert.ok(meta.nextAttemptAt > Date.now() - 1000, 'backoff deadline persisted');
  assert.equal(meta.headAttempts, 1);

  // the restarted worker must not hammer the endpoint: the restored
  // backoff defers the next flush
  let calls = 0;
  const r2 = SR.createReporter({
    endpoint: 'https://gov.example/events',
    fetchImpl: async () => { calls += 1; return ack(1); },
  });
  r2.mergeStored({ eventQueue: saved.at(-1).q, reporterMeta: meta });
  const result = await r2.flush();
  assert.equal(result.deferred, true, 'restored backoff is honoured');
  assert.equal(calls, 0);
  // ...and a forced flush still goes out
  const forced = await r2.flush({ force: true });
  assert.equal(forced.deferred, undefined);
  assert.equal(calls, 1);
});

test('the dropped counter survives a restart', async () => {
  const saved = [];
  const r = SR.createReporter({
    endpoint: 'https://gov.example/events',
    maxBatch: 2,
    persist: (q, meta) => saved.push({ q, meta }),
    fetchImpl: async () => ({ ok: false, status: 413 }),
  });
  for (let i = 1; i <= 2; i++) r.enqueue(event(i));
  await r.flush();
  assert.equal(r.droppedTotal(), 2);

  const r2 = SR.createReporter({ endpoint: 'https://gov.example/events' });
  r2.mergeStored({ eventQueue: [], reporterMeta: saved.at(-1).meta });
  assert.equal(r2.droppedTotal(), 2, 'dead-lettered events are not forgotten');
});

test('a 200 with per-event refusals is counted and named, not silent (§1-ter-3)', async () => {
  const saved = [];
  const r = SR.createReporter({
    endpoint: 'https://gov.example/events',
    persist: (q, meta) => saved.push({ q, meta }),
    // Collector contract on a 200: {accepted, invalid, errors}. Before
    // this parse, the whole batch counted as sent and the refusals left
    // no trace outside the dashboard footer.
    fetchImpl: async () => ({
      ok: true,
      headers: jsonHeaders,
      json: async () => ({
        accepted: 2,
        invalid: 1,
        errors: [{ eventId: 'e-2', error: 'classes: required object of class-name → count' }],
      }),
    }),
  });
  r.enqueue(event(1));
  r.enqueue(event(2));
  r.enqueue(event(3));
  const result = await r.flush();
  assert.equal(result.sent, 2, 'only the accepted events count as sent');
  assert.equal(result.rejected, 1, 'the refusal is reported to the caller');
  assert.equal(result.error, undefined, 'a partial refusal is not a failed flush');
  assert.match(result.rejectedReason, /collector rejected 1 event\(s\)/);
  assert.match(result.rejectedReason, /classes: required object/, 'the refusal reason is surfaced');
  assert.equal(r.rejectedTotal(), 1, 'the counter is cumulative on the reporter');
  assert.equal(r.size(), 0, 'refused events leave the queue: they can never be accepted by resending');
  assert.equal(saved.at(-1).meta.rejected, 1, 'the count is persisted with the queue');
});

test('a 200 without a JSON acknowledgement is held, not counted as delivered (P1-6)', async () => {
  let calls = 0;
  const r = SR.createReporter({
    endpoint: 'https://gov.example/events',
    baseDelayMs: 0,
    fetchImpl: async () => {
      calls += 1;
      return {
        ok: true,
        status: 200,
        headers: jsonHeaders,
        json: async () => { throw new SyntaxError('Unexpected token <'); },
      };
    },
  });
  r.enqueue(event(1));
  const result = await r.flush();
  assert.equal(result.sent, 0, 'an HTML/captive-portal 200 is not delivery');
  assert.match(result.error, /not JSON/i);
  assert.equal(result.rejected || 0, 0);
  assert.equal(r.rejectedTotal(), 0);
  assert.equal(r.size(), 1, 'the batch stays queued for retry');
  await r.flush({ force: true });
  assert.equal(calls, 2, 'the held batch is retried');
});

test('a JSON 200 without the collector acknowledgement shape is held (P1-6)', async () => {
  const r = SR.createReporter({
    endpoint: 'https://gov.example/events',
    baseDelayMs: 0,
    fetchImpl: async () => ({ ok: true, status: 200, headers: jsonHeaders, json: async () => ({ ok: true }) }),
  });
  r.enqueue(event(1));
  const result = await r.flush();
  assert.equal(result.sent, 0);
  assert.match(result.error, /accepted/);
  assert.equal(r.size(), 1);
});

test('the event POST rejects redirects and uses a timeout signal (P1-6/P1-9)', async () => {
  const seen = [];
  const r = SR.createReporter({
    endpoint: 'https://gov.example/events',
    fetchImpl: async (url, opts) => {
      seen.push(opts);
      return ack(1);
    },
  });
  await r.enqueue(event(1));
  await r.flush();
  assert.equal(seen[0].redirect, 'error');
  assert.ok(seen[0].signal, 'an AbortSignal is passed for the timeout');

  let timedOut = 0;
  const stalled = SR.createReporter({
    endpoint: 'https://gov.example/events',
    baseDelayMs: 0,
    fetchTimeoutMs: 15,
    fetchImpl: () => new Promise(() => { timedOut += 1; }),
  });
  await stalled.enqueue(event(1));
  const result = await stalled.flush();
  assert.equal(result.sent, 0);
  assert.match(result.error, /timed out/);
  assert.equal(stalled.size(), 1, 'a stalled request keeps the batch queued');
  assert.equal(timedOut, 1);
});

test('the rejected counter survives a restart', async () => {
  const saved = [];
  const r = SR.createReporter({
    endpoint: 'https://gov.example/events',
    persist: (q, meta) => saved.push({ q, meta }),
    fetchImpl: async () => ({
      ok: true,
      headers: jsonHeaders,
      json: async () => ({ accepted: 0, invalid: 2, errors: [] }),
    }),
  });
  r.enqueue(event(1));
  r.enqueue(event(2));
  await r.flush();

  const r2 = SR.createReporter({ endpoint: 'https://gov.example/events' });
  r2.mergeStored({ eventQueue: [], reporterMeta: saved.at(-1).meta });
  assert.equal(r2.rejectedTotal(), 2, 'refusals are not forgotten across a worker restart');
});

test('a storage failure holds the batch for retry instead of dropping it (follow-up 1)', async () => {
  const saved = [];
  const bodies = [
    // First flush: one event could not be stored (disk full / locked db).
    // Retryable by contract — the response separates it from `invalid`.
    {
      ok: true,
      headers: jsonHeaders,
      json: async () => ({
        accepted: 2, duplicates: 0, invalid: 0, storageFailed: 1,
        errors: [{ eventId: 'e-2', error: 'storage: database is locked', kind: 'storage' }],
      }),
    },
    // Retry: the held batch goes back out; accepted members return as
    // duplicates the collector dedupes by eventId.
    {
      ok: true,
      headers: jsonHeaders,
      json: async () => ({ accepted: 1, duplicates: 2, invalid: 0, storageFailed: 0, errors: [] }),
    },
  ];
  let call = 0;
  const r = SR.createReporter({
    endpoint: 'https://gov.example/events',
    persist: (q, meta) => saved.push({ q, meta }),
    fetchImpl: async () => ({ ...bodies[call++] }),
  });
  r.enqueue(event(1));
  r.enqueue(event(2));
  r.enqueue(event(3));
  const first = await r.flush();
  assert.equal(first.sent, 2, 'the events that stored cleanly count as sent');
  assert.equal(first.rejected, 0, 'a storage failure is not a permanent rejection');
  assert.equal(first.retryQueued, 3, 'the whole batch is held (errors are capped at 20 — matching could silently miss)');
  assert.match(first.error, /storage failure/);
  assert.equal(r.rejectedTotal(), 0, 'nothing was counted as refused');
  assert.equal(r.size(), 3, 'the batch is still queued for retry');
  assert.equal(saved.at(-1).q.length, 3, 'the held batch is persisted');

  const second = await r.flush();
  assert.equal(second.sent, 3, 'the retry reports the batch as delivered');
  assert.equal(second.retryQueued, 0, 'no hold on a healthy response');
  assert.equal(r.size(), 0, 'the queue drains once storage recovers');
});

test('being offline defers without counting an attempt', async () => {
  const realNavigator = globalThis.navigator;
  Object.defineProperty(globalThis, 'navigator', { value: { onLine: false }, configurable: true });
  try {
    let calls = 0;
    const r = SR.createReporter({
      endpoint: 'https://gov.example/events',
      fetchImpl: async () => { calls += 1; return ack(1); },
    });
    r.enqueue(event(1));
    const first = await r.flush();
    assert.equal(first.offline, true, 'offline flush is deferred');
    assert.equal(first.deferred, true);
    assert.equal(calls, 0, 'no request is attempted offline');
    const second = await r.flush();
    assert.equal(second.deferred, true, 'still deferred, still no attempt counted');
    Object.defineProperty(globalThis, 'navigator', { value: { onLine: true }, configurable: true });
    const third = await r.flush();
    assert.equal(third.sent, 1, 'back online: the batch goes out immediately');
    assert.equal(calls, 1);
  } finally {
    if (realNavigator === undefined) delete globalThis.navigator;
    else Object.defineProperty(globalThis, 'navigator', { value: realNavigator, configurable: true });
  }
});

test('mergeStored dedupes against the in-memory queue', () => {
  const r = SR.createReporter({
    endpoint: 'https://gov.example/events',
    persist: () => {},
  });
  r.enqueue(event(1));
  r.enqueue(event(3));
  r.mergeStored([event(1), event(2), event(3)]);
  assert.equal(r.size(), 3, 'duplicate ids are not queued twice');
});

test('the first configuration adopts the destination without quarantining', async () => {
  const calls = [];
  const r = SR.createReporter({
    endpoint: '',
    fetchImpl: async (url, opts) => {
      calls.push({ url, auth: opts.headers.authorization });
      return ack(1);
    },
  });
  assert.equal((await r.enqueue(event(1))).queued, false, 'no endpoint, nothing queued');
  assert.equal((await r.configure({ endpoint: 'https://gov.example/events', token: 't' })).quarantined, null);
  r.enqueue(event(3));
  assert.equal(r.size(), 1);
  await r.flush();
  assert.equal(calls[0].url, 'https://gov.example/events');
  assert.equal(calls[0].auth, 'Bearer t');
});

test('a restored queue is adopted by the first configure, not quarantined', async () => {
  const calls = [];
  const r = SR.createReporter({
    endpoint: '',
    restore: [event(1), event(2)],
    fetchImpl: async (url, opts) => {
      calls.push(JSON.parse(opts.body));
      return ack(1);
    },
  });
  assert.equal((await r.configure({ endpoint: 'https://gov.example/events', token: 't' })).quarantined, null);
  assert.equal(r.size(), 2, 'a worker restart must not strand its own queue');
  await r.flush();
  assert.deepEqual(calls[0].events, [event(1), event(2)]);
});

test('changing the endpoint quarantines the pending queue and starts empty', async () => {
  const calls = [];
  const r = SR.createReporter({
    endpoint: 'https://org-a.example/events',
    token: 'ta',
    fetchImpl: async (url, opts) => {
      calls.push({ url, auth: opts.headers.authorization, body: JSON.parse(opts.body) });
      return { ok: false, status: 503 }; // events pile up undelivered
    },
    baseDelayMs: 0,
  });
  r.enqueue(event(1));
  r.enqueue(event(2));
  await r.flush(); // fails, stays queued

  const quarantine = (await r.configure({ endpoint: 'https://org-b.example/events', token: 'tb' })).quarantined;
  assert.ok(quarantine, 'the pending queue is handed back');
  assert.equal(quarantine.destination, 'https://org-a.example/events');
  assert.deepEqual(quarantine.events, [event(1), event(2)]);
  assert.equal(r.size(), 0, 'the live queue restarts empty');

  r.enqueue(event(9)); // activity after the re-point, destined for B
  await r.flush({ force: true });
  assert.equal(calls[1].url, 'https://org-b.example/events');
  assert.deepEqual(calls[1].body.events, [event(9)], 'only post-change events reach the new destination');
  assert.equal(calls[1].auth, 'Bearer tb');
});

test('re-pointing to the same origin (path change) quarantines (1c-1)', async () => {
  // Supersedes the old "same origin, same collector" rule: two tenants
  // sharing a collector host are two organizations. The path is part of
  // the destination identity.
  const r = SR.createReporter({
    endpoint: 'https://gov.example/events',
    token: 't',
    fetchImpl: async () => ack(1),
  });
  r.enqueue(event(1));
  const q = (await r.configure({ endpoint: 'https://gov.example/ingest' })).quarantined;
  assert.ok(q, 'same origin, different path = different destination');
  assert.equal(r.size(), 0);
});

test('token rotation on the same endpoint keeps the queue', async () => {
  const calls = [];
  const r = SR.createReporter({
    endpoint: 'https://gov.example/events',
    token: 'old',
    fetchImpl: async (url, opts) => {
      calls.push({ auth: opts.headers.authorization, body: JSON.parse(opts.body) });
      return ack(1);
    },
  });
  r.enqueue(event(1));
  assert.equal((await r.configure({ endpoint: 'https://gov.example/events', token: 'new' })).quarantined, null);
  assert.equal(r.size(), 1, 'rotation is not a destination change');
  await r.flush();
  assert.equal(calls[0].auth, 'Bearer new', 'the queued event goes out under the new token');
});

test('reverting to ungoverned quarantines rather than carrying the queue', async () => {
  const r = SR.createReporter({
    endpoint: 'https://gov.example/events',
    token: 't',
    fetchImpl: async () => ({ ok: false, status: 503 }),
    baseDelayMs: 0,
  });
  r.enqueue(event(1));
  const quarantine = (await r.configure({ endpoint: '', token: '' })).quarantined;
  assert.ok(quarantine, 'events held, not silently carried into an unknown future');
  assert.equal(quarantine.events.length, 1);
  assert.equal(r.size(), 0);
});

test('no endpoint means nothing is queued', async () => {
  const r = SR.createReporter({ endpoint: '' });
  assert.deepEqual(await r.enqueue(event(1)), { queued: false, durable: false });
  assert.equal(r.size(), 0);
});

test('the queue cap drops the oldest, never the newest', () => {
  const r = SR.createReporter({ endpoint: 'https://gov.example/events', maxQueue: 2 });
  r.enqueue(event(1));
  r.enqueue(event(2));
  r.enqueue(event(3));
  assert.equal(r.size(), 2);
  assert.equal(r.droppedTotal(), 1, 'the overflow loss is accounted, not silent');
  assert.equal(r.droppedOverflow(), 1);
  assert.equal(r.droppedOverflow(), r.droppedTotal(), 'no dead-letter drops have happened here');
});

test('mergeStored overflow is accounted like live-queue overflow', () => {
  const r = SR.createReporter({
    endpoint: 'https://gov.example/events',
    maxQueue: 2,
    persist: () => {},
  });
  r.mergeStored([event(1), event(2), event(3), event(4)]);
  assert.equal(r.size(), 2);
  assert.equal(r.droppedTotal(), 2, 'two restored events were dropped by the cap');
  assert.equal(r.droppedOverflow(), 2);
});

// --- 1c-1: queue destination identity --------------------------------------
// Events are queued FOR a destination. The identity is origin AND path
// (two tenants of one collector host are two organizations), and the
// destination is persisted with the queue so a restarted worker decides
// by evidence, not by guesswork.

test('destination identity is origin AND path: a tenant re-point quarantines', async () => {
  const r = SR.createReporter({
    endpoint: 'https://col.example/tenant-a/events',
    persist: () => {},
  });
  r.enqueue(event(1));
  const q = (await r.configure({ endpoint: 'https://col.example/tenant-b/events' })).quarantined;
  assert.ok(q, 'same origin, different path = different destination');
  assert.equal(q.events.length, 1);
  assert.equal(r.size(), 0);
  // Same path, different origin is also a different destination.
  const r2 = SR.createReporter({
    endpoint: 'https://col.example/events',
    persist: () => {},
  });
  r2.enqueue(event(2));
  assert.ok((await r2.configure({ endpoint: 'https://other.example/events' })).quarantined);
});

test('query and trailing slash do not change the destination identity', async () => {
  const r = SR.createReporter({
    endpoint: 'https://col.example/events',
    persist: () => {},
  });
  r.enqueue(event(1));
  assert.equal((await r.configure({ endpoint: 'https://col.example/events?region=in' })).quarantined, null);
  assert.equal(r.size(), 1, 'the queue survives a cosmetic endpoint change');
  assert.equal((await r.configure({ endpoint: 'https://col.example/events/' })).quarantined, null);
  assert.equal(r.size(), 1);
});

test('a restart keeps the queue when the destination matches what was recorded', async () => {
  const saved = [];
  const r = SR.createReporter({
    endpoint: 'https://gov.example/events',
    persist: (q, meta) => saved.push({ q, meta }),
  });
  r.enqueue(event(1));
  assert.equal(saved.at(-1).meta.destination, 'https://gov.example/events', 'destination persisted with the queue');

  // New worker life: same recorded destination, so the queue is adopted
  // and actually delivered.
  const calls = [];
  const r2 = SR.createReporter({
    persist: () => {},
    fetchImpl: async (url, opts) => { calls.push({ url, body: JSON.parse(opts.body) }); return ack(1); },
  });
  r2.mergeStored({ eventQueue: saved.at(-1).q, reporterMeta: saved.at(-1).meta });
  const q = (await r2.configure({ endpoint: 'https://gov.example/events' })).quarantined;
  assert.equal(q, null, 'matching identity adopts the restored queue');
  assert.equal(r2.size(), 1);
  await r2.flush();
  assert.equal(calls.length, 1, 'the adopted queue reaches the collector');
});

test('a restart quarantines when the destination changed since the queue was persisted', async () => {
  const saved = [];
  const r = SR.createReporter({
    endpoint: 'https://tenant-a.col.example/events',
    persist: (q, meta) => saved.push({ q, meta }),
  });
  r.enqueue(event(1));
  const r2 = SR.createReporter({ persist: () => {} });
  r2.mergeStored({ eventQueue: saved.at(-1).q, reporterMeta: saved.at(-1).meta });
  const q = (await r2.configure({ endpoint: 'https://tenant-b.col.example/events' })).quarantined;
  assert.ok(q, 'a queue recorded for tenant A is not delivered to tenant B');
  assert.equal(q.destination, 'https://tenant-a.col.example/events');
  assert.equal(r2.size(), 0);
});

test('a restored queue with no recorded destination is quarantined, not delivered', async () => {
  // A pre-identity build persisted this queue: its provenance is
  // unprovable, so it is never delivered on guesswork. The caller's
  // quarantine store (background.js) keeps the events rather than
  // destroying them.
  const r = SR.createReporter({ persist: () => {} });
  r.mergeStored({ eventQueue: [event(1), event(2)], reporterMeta: { headAttempts: 0, dropped: 0 } });
  const q = (await r.configure({ endpoint: 'https://gov.example/events' })).quarantined;
  assert.ok(q, 'unprovable provenance is not delivered');
  assert.equal(q.events.length, 2);
  assert.equal(r.size(), 0);
});

test('a queue recorded with an empty destination is adopted (nothing prior to leak)', async () => {
  // Unreachable via enqueue in production — events need an endpoint —
  // but the rule is explicit: identity '' means no destination existed
  // when these were queued, so the first configure adopts them.
  const r = SR.createReporter({ persist: () => {} });
  r.mergeStored({ eventQueue: [event(1)], reporterMeta: { dropped: 0, destination: '' } });
  assert.equal((await r.configure({ endpoint: 'https://gov.example/events' })).quarantined, null,
    'nothing prior existed to leak from — the queue is adopted');
  assert.equal(r.size(), 1);
});

test('droppedOverflow survives a restart', async () => {
  const saved = [];
  const r = SR.createReporter({
    endpoint: 'https://gov.example/events',
    maxQueue: 1,
    persist: (q, meta) => saved.push({ q, meta }),
  });
  await r.enqueue(event(1));
  await r.enqueue(event(2)); // over the cap: one overflow loss, write settled
  assert.equal(r.droppedOverflow(), 1);
  assert.ok(saved.at(-1).meta.droppedOverflow === 1, 'overflow loss persisted');

  const r2 = SR.createReporter({ persist: () => {} });
  r2.mergeStored({ eventQueue: saved.at(-1).q, reporterMeta: saved.at(-1).meta });
  assert.equal(r2.droppedOverflow(), 1, 'the restart does not reset the loss counter');
  assert.equal(r2.droppedTotal(), 1);
});

// 1c-4: the persist callback's promise is awaited at the durability-critical
// points. An enqueue is not "done" until the storage layer has settled, and
// a persistence failure is reported, not swallowed.
test('enqueue resolves only after the persist settles (worker-death safe)', async () => {
  const saved = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const r = SR.createReporter({
    endpoint: 'https://gov.example/events',
    persist: (q, meta) => gate.then(() => saved.push({ q, meta })),
  });
  const pending = r.enqueue(event(1));
  // Not settled yet: a worker dying here must find the event in storage…
  // (it cannot — storage has not answered — so the caller is still awaiting.)
  let settled = false;
  pending.then(() => { settled = true; });
  await new Promise((r2) => setTimeout(r2, 0));
  assert.equal(settled, false, 'enqueue waits for the persist promise');
  release();
  const result = await pending;
  assert.deepEqual(result, { queued: true, durable: true });
  assert.equal(saved.length, 1, 'the queue reached storage before enqueue resolved');

  // Simulate the worker death: a new life restores from storage and finds
  // the event — because enqueue did not resolve until it was stored.
  const r2 = SR.createReporter({
    endpoint: 'https://gov.example/events',
    restore: saved.at(-1).q,
  });
  assert.equal(r2.size(), 1, 'the event survived the restart');
});

test('a persistence failure is surfaced, not swallowed', async () => {
  const r = SR.createReporter({
    endpoint: 'https://gov.example/events',
    persist: () => Promise.reject(new Error('storage unavailable')),
  });
  const result = await r.enqueue(event(1));
  assert.equal(result.queued, true, 'the event stays queued in memory');
  assert.equal(result.durable, false, 'the caller is told storage failed');
  assert.match(result.error, /storage unavailable/);
  assert.equal(r.size(), 1, 'the in-memory queue keeps the event for the next save');

  // Same honesty after a successful send whose trailing save failed.
  const r2 = SR.createReporter({
    endpoint: 'https://gov.example/events',
    persist: () => { throw new Error('sync throw from storage'); },
    fetchImpl: async () => ack(1),
  });
  await r2.enqueue(event(1));
  const flushed = await r2.flush();
  assert.equal(flushed.sent, 1);
  assert.equal(flushed.durable, false, 'the post-send save failure is reported');
  // And a dropped batch reports its durability too.
  const r3 = SR.createReporter({
    endpoint: 'https://gov.example/events',
    persist: () => Promise.reject(new Error('gone')),
    fetchImpl: async () => ({ ok: false, status: 400 }),
  });
  await r3.enqueue(event(1));
  const dropped = await r3.flush();
  assert.equal(dropped.dropped, 1);
  assert.equal(dropped.durable, false, 'a dropped batch says whether the drop persisted');
  assert.equal(r3.droppedTotal(), 1);
});

// 2026-12-20 review: persistence correctness.
// P1-1 — writes are serialized through save()'s chain: a persist target
// that does not serialize internally must still see one write at a time,
// and the store must end holding the NEWEST snapshot.
test('an older, slower write cannot land after a newer one', async () => {
  // This persist target does not serialize: each call rewrites the shared
  // fake store whenever its own delay elapses. Without the write chain the
  // older (slower) call would finish last and leave the OLDEST snapshot
  // stored — exactly the loss the serialization exists to prevent.
  const store = [];
  let call = 0;
  const r = SR.createReporter({
    endpoint: 'https://gov.example/events',
    persist: (q) => {
      call += 1;
      const delay = call === 1 ? 30 : 1; // the FIRST write is the slow one
      const mine = q.slice();
      return new Promise((resolve) => {
        setTimeout(() => {
          store.length = 0;
          store.push(...mine);
          resolve();
        }, delay);
      });
    },
  });
  const first = r.enqueue(event(1)); // write 1: slow, snapshot [e1]
  await r.enqueue(event(2)); // write 2: fast, snapshot [e1, e2]
  await first;
  assert.deepEqual(store, [event(1), event(2)], 'the newest snapshot is what the store ends with');
});

// P1-2 — a failed quarantine write must not silently lose the events: the
// live queue keeps them, reporting pauses, and the next configure() retries.
test('a failed quarantine write keeps the queue, pauses reporting, and is retried', async () => {
  const calls = [];
  const r = SR.createReporter({
    endpoint: 'https://org-a.example/events',
    token: 'ta',
    fetchImpl: async (url, opts) => {
      calls.push({ url, auth: opts.headers.authorization });
      return ack(1);
    },
  });
  await r.enqueue(event(1));
  await r.enqueue(event(2));

  let attempts = 0;
  const flakyWriter = async () => {
    attempts += 1;
    if (attempts === 1) throw new Error('storage full');
  };

  const first = await r.configure({
    endpoint: 'https://org-b.example/events',
    token: 'tb',
    quarantine: flakyWriter,
  });
  assert.equal(first.quarantined, null, 'nothing is claimed parked');
  assert.match(first.quarantineError, /storage full/, 'the failure is named, not swallowed');
  assert.equal(r.size(), 2, 'the events stay in the live queue — nothing lost');
  assert.equal(r.paused(), 'quarantine');

  // Not even a forced flush ("Send now") may deliver anywhere while the
  // parking is unresolved: the events belong to the old destination and
  // have no safe store yet.
  const held = await r.flush({ force: true });
  assert.equal(held.sent, 0);
  assert.equal(held.deferred, true);
  assert.equal(held.paused, 'quarantine');
  assert.match(held.error, /quarantine storage/);
  assert.equal(calls.length, 0, 'nothing reached any destination');

  // The next configure() retries the parking; success clears the queue and
  // unblocks reporting — and the parked payload is the old destination's.
  const second = await r.configure({
    endpoint: 'https://org-b.example/events',
    token: 'tb',
    quarantine: async () => {},
  });
  assert.ok(second.quarantined, 'the retry parks the events');
  assert.equal(second.quarantined.destination, 'https://org-a.example/events');
  assert.deepEqual(second.quarantined.events, [event(1), event(2)]);
  assert.equal(r.size(), 0, 'the live queue restarts empty');
  assert.equal(r.paused(), null, 'the pause was only ever the unresolved parking');
});

test('a failed restored-queue quarantine is retried, not adopted', async () => {
  // The restored queue's fate (adopt/quarantine) must survive a failed
  // parking: the rollback restores the pending decision, so the next
  // configure() re-decides by the recorded destination instead of adopting
  // the events for whatever destination arrives.
  const r = SR.createReporter({ persist: () => {} });
  r.mergeStored({
    eventQueue: [event(1)],
    reporterMeta: { destination: 'https://tenant-a.col.example/events' },
  });
  let fail = true;
  const first = await r.configure({
    endpoint: 'https://tenant-b.col.example/events',
    quarantine: async () => {
      if (fail) throw new Error('no storage');
    },
  });
  assert.match(first.quarantineError, /no storage/);
  assert.equal(r.size(), 1, 'the restored queue is kept');
  fail = false;
  const second = await r.configure({
    endpoint: 'https://tenant-b.col.example/events',
    quarantine: async () => {},
  });
  assert.ok(second.quarantined, 'the retry parks the restored queue');
  assert.equal(second.quarantined.destination, 'https://tenant-a.col.example/events');
  assert.equal(r.size(), 0);
});


// 2026-12-21 review: delivery/queue correctness.
test('endpoint change holds enqueues/flushes until quarantine commits (P1-2)', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const calls = [];
  const r = SR.createReporter({
    endpoint: 'https://org-a.example/events',
    token: 'token-a',
    persist: () => {},
    fetchImpl: async (url, opts) => {
      calls.push({ url, auth: opts.headers.authorization, body: JSON.parse(opts.body) });
      return ack(1);
    },
  });
  await r.enqueue(event(1));
  const cfgP = r.configure({
    endpoint: 'https://org-b.example/events',
    token: 'token-b',
    quarantine: async () => { await gate; return true; },
  });
  const flushP = r.flush();
  const enqP = r.enqueue(event(2));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(calls.length, 0, 'no flush reaches either endpoint during the handoff');
  release();
  const cfg = await cfgP;
  await flushP;
  assert.equal(calls.length, 0, 'the old queue was quarantined, never sent to B with token A');
  assert.equal(cfg.quarantined.destination, 'https://org-a.example/events');
  assert.deepEqual(cfg.quarantined.events, [event(1)]);
  assert.deepEqual(await enqP, { queued: true, durable: true });
  assert.equal(r.size(), 1, 'event queued during the handoff belongs to the new destination');
  await r.flush();
  assert.equal(calls[0].url, 'https://org-b.example/events');
  assert.equal(calls[0].auth, 'Bearer token-b');
  assert.deepEqual(calls[0].body.events, [event(2)]);
});

test('enqueue during an in-flight flush does not lose waiting events (P1-3)', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let sent = 0;
  const r = SR.createReporter({
    endpoint: 'https://gov.example/events',
    maxBatch: 3,
    maxQueue: 6,
    persist: () => {},
    fetchImpl: async () => { sent += 1; await gate; return ack(3); },
  });
  for (let i = 1; i <= 5; i++) await r.enqueue(event(i));
  const flushP = r.flush();
  await r.enqueue(event(6));
  release();
  const result = await flushP;
  assert.equal(result.sent, 3);
  assert.equal(sent, 1);
  assert.deepEqual([...Array(r.size()).keys()].map(() => null).length, 3);
  assert.equal(r.size(), 3, 'old4, old5 and new6 all survive');
  await r.flush();
  assert.equal(r.size(), 0);
});

test('overflow during an in-flight flush evicts only waiting events and accounts it (P1-3)', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const delivered = [];
  const r = SR.createReporter({
    endpoint: 'https://gov.example/events',
    maxBatch: 3,
    maxQueue: 5,
    persist: () => {},
    fetchImpl: async (url, opts) => {
      delivered.push(JSON.parse(opts.body).events.map((e) => e.eventId));
      if (delivered.length === 1) await gate;
      return ack(3);
    },
  });
  for (let i = 1; i <= 5; i++) await r.enqueue(event(i));
  const flushP = r.flush();
  await r.enqueue(event(6));
  assert.equal(r.droppedOverflow(), 1, 'one waiting event was evicted by the cap');
  release();
  await flushP;
  assert.deepEqual(delivered[0], ['e1', 'e2', 'e3']);
  assert.equal(r.size(), 2, 'the in-flight batch is not double-removed with waiting events');
  await r.flush();
  assert.deepEqual(delivered[1], ['e5', 'e6'], 'old4 was the accounted overflow; old5 and new6 survive');
});

test('restored backoff survives first configure with a configured token (P1-4)', async () => {
  let calls = 0;
  const r = SR.createReporter({
    persist: () => {},
    fetchImpl: async () => { calls += 1; return ack(1); },
  });
  const future = Date.now() + 3600000;
  r.mergeStored({
    eventQueue: [event(1)],
    reporterMeta: { destination: 'https://gov.example/events', nextAttemptAt: future, headAttempts: 5, paused: '' },
  });
  await r.configure({ endpoint: 'https://gov.example/events', token: 'secret' });
  const deferred = await r.flush();
  assert.equal(deferred.deferred, true, 'first configure must not wipe restored backoff');
  assert.equal(calls, 0);
  await r.flush({ force: true });
  assert.equal(calls, 1);
});

test('401 pause and deadline are persisted and survive a reporter restart (P1-5)', async () => {
  const saved = [];
  const r = SR.createReporter({
    endpoint: 'https://gov.example/events',
    token: 'secret',
    persist: (q, meta) => saved.push({ q, meta }),
    fetchImpl: async () => ({ ok: false, status: 401 }),
  });
  await r.enqueue(event(1));
  const res = await r.flush();
  assert.equal(res.paused, 'auth');
  const meta = saved.at(-1).meta;
  assert.equal(meta.paused, 'auth', 'pause reason persisted');
  assert.ok(meta.nextAttemptAt > Date.now(), 'pause deadline persisted');
  assert.equal(meta.destination, 'https://gov.example/events');

  let calls = 0;
  const r2 = SR.createReporter({
    persist: () => {},
    fetchImpl: async () => { calls += 1; return ack(1); },
  });
  r2.mergeStored({ eventQueue: saved.at(-1).q, reporterMeta: meta });
  await r2.configure({ endpoint: 'https://gov.example/events', token: 'secret' });
  const deferred = await r2.flush();
  assert.equal(deferred.deferred, true);
  assert.equal(deferred.paused, 'auth');
  assert.equal(calls, 0, 'restart does not retry before the persisted pause deadline');
});


// 2026-12-21 recheck: quarantine pause / ack content-type / rotation while asleep.
test('a quarantine pause clears when the endpoint matches the queue again', async () => {
  const calls = [];
  const r = SR.createReporter({
    endpoint: 'https://org-a.example/events',
    token: 'ta',
    persist: () => {},
    fetchImpl: async (url, opts) => {
      calls.push({ url, auth: opts.headers.authorization });
      return ack(1);
    },
  });
  await r.enqueue(event(1));
  let fail = true;
  const first = await r.configure({
    endpoint: 'https://org-b.example/events',
    token: 'tb',
    quarantine: async () => { if (fail) throw new Error('storage full'); },
  });
  assert.match(first.quarantineError, /storage full/);
  assert.equal(r.paused(), 'quarantine');
  assert.equal(r.size(), 1);

  // The destination is moved back to the queue's own endpoint: nothing
  // needs quarantining, so the blocker must not persist forever.
  const back = await r.configure({
    endpoint: 'https://org-a.example/events',
    token: 'ta',
    quarantine: async () => { fail = false; },
  });
  assert.equal(back.quarantined, null);
  assert.equal(back.quarantineError, null);
  assert.equal(r.paused(), null, 'the quarantine pause is cleared');
  const sent = await r.flush({ force: true });
  assert.equal(sent.sent, 1, 'the queue flows again');
  assert.equal(calls[0].url, 'https://org-a.example/events');
});

test('a 200 must declare application/json, not just return JSON bytes', async () => {
  let calls = 0;
  const r = SR.createReporter({
    endpoint: 'https://gov.example/events',
    baseDelayMs: 0,
    fetchImpl: async () => {
      calls += 1;
      return {
        ok: true,
        status: 200,
        headers: { get: (h) => (String(h).toLowerCase() === 'content-type' ? 'text/html' : null) },
        json: async () => ({ accepted: 1, duplicates: 0, invalid: 0, storageFailed: 0, errors: [] }),
      };
    },
  });
  r.enqueue(event(1));
  const result = await r.flush();
  assert.equal(result.sent, 0, 'an HTML content-type is not the collector acknowledgement');
  assert.match(result.error, /content-type/i);
  assert.equal(r.size(), 1, 'the batch stays queued');
  await r.flush({ force: true });
  assert.equal(calls, 2);
});

test('a captive-portal 200 pauses after maxAttempts instead of dropping the queue', async () => {
  let calls = 0;
  let portalOpen = false;
  const r = SR.createReporter({
    endpoint: 'https://gov.example/events',
    maxAttempts: 2,
    baseDelayMs: 0,
    persist: () => {},
    fetchImpl: async () => {
      calls += 1;
      if (portalOpen) return ack(1);
      return {
        ok: true,
        status: 200,
        headers: { get: (h) => (String(h).toLowerCase() === 'content-type' ? 'text/html' : null) },
        json: async () => { throw new SyntaxError('not json'); },
      };
    },
  });
  r.enqueue(event(1));
  await r.flush();
  const second = await r.flush({ force: true });
  assert.equal(second.deferred, true);
  assert.equal(second.paused, 'ack');
  assert.equal(r.size(), 1, 'the event is kept through the portal outage');
  assert.equal(r.droppedTotal(), 0, 'nothing dead-lettered');
  assert.equal(r.paused(), 'ack');
  // A forced flush still tries immediately; recovery clears the pause.
  const forced = await r.flush({ force: true });
  assert.equal(calls, 3);
  assert.equal(forced.paused, 'ack');
  portalOpen = true;
  const recovered = await r.flush({ force: true });
  assert.equal(calls, 4);
  assert.equal(recovered.sent, 1, 'recovery delivers the retained batch');
  assert.equal(r.paused(), null, 'recovery clears the ack pause');
});

test('a token rotation that happened while the worker was asleep clears an auth pause', async () => {
  const saved = [];
  const r = SR.createReporter({
    endpoint: 'https://gov.example/events',
    token: 'old-token',
    persist: (q, meta) => saved.push({ q, meta }),
    fetchImpl: async () => ({ ok: false, status: 401 }),
  });
  await r.enqueue(event(1));
  const res = await r.flush();
  assert.equal(res.paused, 'auth');
  const meta = saved.at(-1).meta;
  assert.ok(meta.tokenFingerprint, 'the token fingerprint is persisted, not the token');
  assert.equal(JSON.stringify(meta).includes('old-token'), false);

  const r2 = SR.createReporter({
    persist: () => {},
    fetchImpl: async () => ({ ok: false, status: 401 }),
  });
  r2.mergeStored({ eventQueue: saved.at(-1).q, reporterMeta: meta });
  await r2.configure({ endpoint: 'https://gov.example/events', token: 'new-token' });
  assert.equal(r2.paused(), null, 'a changed token resumes immediately');
  const next = await r2.flush();
  assert.equal(next.paused, 'auth', 'it can actually retry now (and pauses again if still rejected)');
});


// 2026-12-21 recheck 2: redirecting portals / network failures pause, not drop.
test('network and redirect failures pause with the queue kept instead of dead-lettering', async () => {
  let calls = 0;
  let mode = 'network';
  const r = SR.createReporter({
    endpoint: 'https://gov.example/events',
    maxAttempts: 2,
    baseDelayMs: 0,
    persist: () => {},
    fetchImpl: async () => {
      calls += 1;
      if (mode === 'ok') return ack(1);
      if (mode === 'redirect') throw new TypeError('Failed to fetch: redirect blocked');
      if (mode === '302') return { ok: false, status: 302 };
      throw new TypeError('Failed to fetch');
    },
  });
  await r.enqueue(event(1));
  await r.flush();
  const paused = await r.flush({ force: true });
  assert.equal(paused.paused, 'network');
  assert.match(paused.error, /unreachable or redirecting/);
  assert.equal(r.size(), 1, 'the event is kept through the portal outage');
  assert.equal(r.droppedTotal(), 0, 'nothing dead-lettered');
  assert.equal(r.paused(), 'network');
  assert.equal(calls, 2);

  // A forced retry that keeps failing stays paused, not dropped.
  const forced = await r.flush({ force: true });
  assert.equal(forced.paused, 'network');
  assert.equal(r.size(), 1);
  assert.equal(r.droppedTotal(), 0);

  mode = 'ok';
  const recovered = await r.flush({ force: true });
  assert.equal(recovered.sent, 1, 'recovery delivers the retained batch');
  assert.equal(r.paused(), null);

  // A 3xx response that fetch did not throw on is treated the same way.
  let calls2 = 0;
  const r2 = SR.createReporter({
    endpoint: 'https://gov.example/events',
    maxAttempts: 2,
    baseDelayMs: 0,
    persist: () => {},
    fetchImpl: async () => { calls2 += 1; return { ok: false, status: 302 }; },
  });
  await r2.enqueue(event(2));
  await r2.flush();
  const second = await r2.flush({ force: true });
  assert.equal(second.paused, 'network');
  assert.equal(r2.size(), 1);
  assert.equal(r2.droppedTotal(), 0);
  assert.equal(calls2, 2);

  // The network pause survives a reporter restart.
  const saved = [];
  const r3 = SR.createReporter({
    endpoint: 'https://gov.example/events',
    persist: (q, meta) => saved.push({ q, meta }),
  });
  r3.mergeStored({ eventQueue: [event(3)], reporterMeta: { paused: 'network', destination: 'https://gov.example/events', dropped: 0 } });
  await r3.configure({ endpoint: 'https://gov.example/events', token: '' });
  assert.equal(r3.paused(), 'network');
});
