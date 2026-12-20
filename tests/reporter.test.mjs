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

test('failures keep the queue, then drop after max attempts', async () => {
  let calls = 0;
  const r = SR.createReporter({
    endpoint: 'https://gov.example/events',
    maxBatch: 1,
    maxAttempts: 2,
    fetchImpl: async () => { calls += 1; throw new Error('down'); },
  });
  r.enqueue(event(1));
  await r.flush();
  assert.equal(r.size(), 1);
  await r.flush();
  assert.equal(r.size(), 0);
  assert.equal(calls, 2);
});

test('no endpoint means nothing is queued', () => {
  const r = SR.createReporter({ endpoint: '' });
  assert.equal(r.enqueue(event(1)), false);
  assert.equal(r.size(), 0);
});
