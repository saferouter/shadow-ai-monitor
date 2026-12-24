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

// The expanded recognizer set (vendored from indian-pii-recognizers) is not
// just a bigger CLASSES array: each class is claimed through the same
// priority scan, so these prove the new classes actually reach countMatches
// and produce the counts the event envelope and perClass policy consume.
test('the vendored recognizer carries the expanded Indian identifier set', () => {
  for (const className of [
    'iec', 'abha_address', 'landline', 'passport', 'voter_id',
    'driving_licence', 'cin', 'llpin', 'tan', 'din', 'dob', 'address',
    'pincode', 'name', 'utr',
  ]) {
    assert.ok(SR.CLASSES.includes(className), `${className} missing from SR.CLASSES`);
  }
  const cases = [
    ['iec', 'IEC 0505001234'],
    ['abha_address', 'ABHA address priya@abdm'],
    ['landline', 'Landline 022-12345678'],
    ['passport', 'Passport No: A1234567'],
    ['voter_id', 'Voter ID ABC1234567'],
    ['driving_licence', 'Driving licence MH1420110012345'],
    ['cin', 'CIN U74999DL2015PTC123456'],
    ['llpin', 'LLPIN AAB-1234'],
    ['tan', 'TAN ABCD12345E'],
    ['din', 'DIN 01234567'],
    ['dob', 'Date of birth 15/08/1990'],
    ['address', 'Address: 12 MG Road, Pune'],
    ['pincode', 'PIN 411001'],
    ['name', 'Name: Rahul Sharma'],
    ['utr', 'UTR RATN00001234567890'],
  ];
  for (const [className, text] of cases) {
    const found = SR.countMatches(text);
    assert.ok(found.counts[className] >= 1, `${className} not detected in ${JSON.stringify(text)}`);
  }
});

test('structural classes are weak in isolation and strong with context', () => {
  // Passport (like Voter ID, CIN, LLPIN, TAN) has no public check digit, so
  // the shape alone is a weak count and only nearby context vouches it.
  const bare = SR.countMatches('A1234567');
  assert.equal(bare.counts.passport, 1);
  assert.equal(bare.strongCounts.passport || 0, 0);
  const contextual = SR.countMatches('Passport No: A1234567');
  assert.equal(contextual.strongCounts.passport, 1);
});

test('context-required classes stay silent without a keyword', () => {
  // A bare 6-digit number, date, capitalised phrase and 8-digit run are not
  // PII tokens without the class's context: countMatches emits nothing.
  for (const text of ['411001', '15/08/1990', 'Rahul Sharma', '01234567']) {
    assert.equal(SR.countMatches(text).total, 0, `${JSON.stringify(text)} must not match`);
  }
});

test('explicit non-PII labels disqualify shape-only candidates', () => {
  // An order id, timestamp or SKU that fits the bank/mobile/IFSC shape is
  // not a submission's PII, and a checksum-failing Aadhaar/card shape under
  // its own label is not reinterpreted as a bank account.
  for (const text of [
    'Order ID 123456789012',
    '"ts": 1700000000000',
    'SKU item0000001',
    'tracking reference 9876543210',
    'aadhaar 2345 6789 0123',
    'card 1234 5678 9012 3456',
  ]) {
    assert.equal(SR.countMatches(text).total, 0, `${JSON.stringify(text)} must not match`);
  }
});

test('public regex getters cannot leak scanner state', () => {
  // A consumer mutating lastIndex on SR.REGEX or SR.RECOGNIZERS[*].regex must
  // not change detection: each access returns a fresh global RegExp clone.
  const a = SR.REGEX.pan;
  const b = SR.REGEX.pan;
  assert.notEqual(a, b);
  a.lastIndex = 7;
  assert.equal(SR.REGEX.pan.lastIndex, 0);
  assert.equal(SR.countMatches('PAN ABCDE1234F').counts.pan, 1);
});
