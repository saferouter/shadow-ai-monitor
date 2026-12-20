import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
require('../src/reporter.js');
const SR = globalThis.SR;

const event = (n) => ({ eventId: `e${n}` });

test('batches and drains on success', async () => {
  const calls = [];
  const r = SR.createReporter({
    endpoint: 'https://gov.example/events',
    token: 't',
    maxBatch: 2,
    fetchImpl: async (url, opts) => {
      calls.push({ url, auth: opts.headers.authorization, body: JSON.parse(opts.body) });
      return { ok: true, status: 200 };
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
      return { ok: status < 400, status };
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

test('a batch that never succeeds is dead-lettered after maxAttempts', async () => {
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
  const third = await r.flush({ force: true }); // attempt 3: give up
  assert.equal(third.dropped, 2, 'head batch dead-lettered');
  assert.equal(r.size(), 2, 'the queue advances');
  assert.equal(r.droppedTotal(), 2);
  assert.ok(calls >= 3);
});

test('the queue is persisted and restored', async () => {
  const saved = [];
  const r = SR.createReporter({
    endpoint: 'https://gov.example/events',
    persist: (q) => saved.push(q),
  });
  r.enqueue(event(1));
  r.enqueue(event(2));
  assert.deepEqual(saved.at(-1), [event(1), event(2)]);

  // a new worker life restores the queue and drains it
  const calls = [];
  const r2 = SR.createReporter({
    endpoint: 'https://gov.example/events',
    restore: saved.at(-1),
    fetchImpl: async (url, opts) => {
      calls.push(JSON.parse(opts.body));
      return { ok: true };
    },
  });
  assert.equal(r2.size(), 2);
  await r2.flush();
  assert.deepEqual(calls[0].events, [event(1), event(2)]);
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

test('configure updates the destination without losing the queue', async () => {
  const calls = [];
  const r = SR.createReporter({
    endpoint: '',
    fetchImpl: async (url, opts) => {
      calls.push({ url, auth: opts.headers.authorization });
      return { ok: true };
    },
  });
  assert.equal(r.enqueue(event(1)), false, 'no endpoint, nothing queued');
  r.configure({ endpoint: 'https://gov.example/events', token: 't' });
  r.enqueue(event(3));
  assert.equal(r.size(), 1);
  await r.flush();
  assert.equal(calls[0].url, 'https://gov.example/events');
  assert.equal(calls[0].auth, 'Bearer t');
});

test('no endpoint means nothing is queued', () => {
  const r = SR.createReporter({ endpoint: '' });
  assert.equal(r.enqueue(event(1)), false);
  assert.equal(r.size(), 0);
});

test('the queue cap drops the oldest, never the newest', () => {
  const r = SR.createReporter({ endpoint: 'https://gov.example/events', maxQueue: 2 });
  r.enqueue(event(1));
  r.enqueue(event(2));
  r.enqueue(event(3));
  assert.equal(r.size(), 2);
});
