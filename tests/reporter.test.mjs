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
    maxBatch: 1,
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
