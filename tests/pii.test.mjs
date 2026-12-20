import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
require('../src/pii-classes.js');
const SR = globalThis.SR;

test('validated classes win over broader ones', () => {
  assert.deepEqual(SR.countMatches('GSTIN 27AAACR5055K1Z7').counts, { gstin: 1 });
  assert.deepEqual(SR.countMatches('mail rajesh@example.com').counts, { email: 1 });
  assert.deepEqual(SR.countMatches('pay rajesh@okhdfcbank').counts, { upi: 1 });
});

test('check digits reject bad shapes', () => {
  // 12 digits fails the card shape, so it falls through to bank
  assert.deepEqual(SR.countMatches('acct 1234 5678 9012').counts, { bank: 1 });
  assert.equal(SR.countMatches('card 4111 1111 1111 1111').counts.creditcard, 1);
});

test('no identifiers means no event', () => {
  assert.equal(SR.countMatches('nothing sensitive here').total, 0);
});
