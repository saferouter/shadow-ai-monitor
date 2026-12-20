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

test('one @ in a long run is not quadratic (vendored engine)', () => {
  // See the library repo for the full story: the email rule used to make
  // a single '@' in a long word run quadratic (~74s for 300k chars).
  const text = 'a'.repeat(200000) + '@' + 'a'.repeat(100000) + ' end rajesh@example.com';
  const t = Date.now();
  const found = SR.countMatches(text);
  const ms = Date.now() - t;
  assert.equal(found.counts.email, 1);
  assert.ok(ms < 5000, `scan took ${ms}ms — quadratic behaviour is back`);
});
