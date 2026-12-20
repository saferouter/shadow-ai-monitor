import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
require('../src/policy.js');
require('../src/events.js');
const SR = globalThis.SR;

test('events carry counts only, never content', () => {
  const e = SR.buildEvent({
    site: 'chatgpt.com',
    app: 'ChatGPT',
    type: 'paste',
    action: 'warned',
    classes: { pan: 2, email: 1 },
    bytes: 120,
    deviceId: 'd1',
  });
  assert.equal(e.totalIdentifiers, 3);
  assert.deepEqual(e.classes, { pan: 2, email: 1 });
  assert.equal(e.deviceId, 'd1');
  const keys = Object.keys(e);
  for (const forbidden of ['text', 'content', 'prompt', 'file', 'matches']) {
    assert.equal(keys.includes(forbidden), false, forbidden);
  }
});

test('event ids are unique and summaries are readable', () => {
  const a = SR.buildEvent({ site: 'x.com', type: 'paste', action: 'warned', classes: { pan: 1 } });
  const b = SR.buildEvent({ site: 'x.com', type: 'paste', action: 'warned', classes: { pan: 1 } });
  assert.notEqual(a.eventId, b.eventId);
  assert.match(SR.eventSummary(a), /warned · paste · x\.com · 1 identifier \(pan\)/);
});
