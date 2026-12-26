/*
 * Detector hygiene: the measured false-positive rates of the recognizers
 * the Monitor enables.
 *
 * The corpus is deterministic (a seeded PRNG, shipped by the recognizer
 * package), so these are stable numbers, not flaky statistical bounds.
 * Re-measure with `npm run noise`; if a rule changes on purpose, update
 * the bounds here in the same commit.
 *
 * The corpus lives in @saferouter/pii-recognizers, where this same
 * measurement runs (js/noise.test.mjs); it is imported from the pinned
 * Git dependency so the two never drift.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const require = createRequire(import.meta.url);
require('../src/pii-recognizers.js');
require('../src/detection.js');
const SR = globalThis.SR;

// The package entry point is js/index.js; the corpus sits next to it. The
// pin in package.json freezes that layout.
const corpusPath = path.join(
  path.dirname(fileURLToPath(import.meta.resolve('@saferouter/pii-recognizers'))),
  'noise-corpus.mjs'
);
const { makeCorpora } = await import(pathToFileURL(corpusPath).href);

const corpora = makeCorpora();
const N = 1000; // deterministic; enough for the rates below to be stable

function measure(gen) {
  const any = {};
  const strong = {};
  for (let i = 0; i < N; i++) {
    const r = SR.scanPII(gen());
    for (const c of Object.keys(r.counts)) any[c] = (any[c] || 0) + 1;
    for (const c of Object.keys(r.strongCounts)) strong[c] = (strong[c] || 0) + 1;
  }
  for (const c of Object.keys(any)) any[c] /= N;
  for (const c of Object.keys(strong)) strong[c] /= N;
  return { any, strong };
}

test('clean prose, SVG path data, money and IP addresses match no class', () => {
  for (const name of ['prose', 'svg', 'money', 'ip']) {
    assert.deepEqual(measure(corpora[name]).any, {}, `${name} must stay clean`);
  }
});

test('date-times and log lines are claimed by bank only, and never strongly', () => {
  // The documented over-match: a date-time is one long space/hyphen-grouped
  // digit run, which is exactly the bank shape. The strong split is what
  // keeps it out of the noisy part of a dashboard.
  const dates = measure(corpora.dateTime);
  assert.deepEqual(Object.keys(dates.any), ['bank'], 'the known over-match is bank, nothing else');
  assert.equal(dates.any.bank, 1, 'every date-time is a bank-shaped run');
  assert.equal(dates.strong.bank || 0, 0, 'and none is vouched as a bank account');

  const logs = measure(corpora.logLine);
  assert.deepEqual(Object.keys(logs.any), ['bank']);
  assert.ok(logs.any.bank > 0.85, `log lines are mostly bank-shaped, got ${logs.any.bank}`);
  assert.equal(logs.strong.bank || 0, 0);
});

test('a bare 10-digit run is a mobile only when it leads 6-9', () => {
  assert.equal(measure(corpora.digits10Low).any.mobile || 0, 0, 'a 0-5 lead is never a mobile');
  const high = measure(corpora.digits10High);
  assert.equal(high.any.mobile, 1, 'every 6-9 led run is claimed, phone or not');
  assert.equal(high.strong.mobile || 0, 0, 'a bare number has no phone context');
});

test('check digits are the filter for card, Aadhaar and GSTIN shapes', () => {
  const card = measure(corpora.digits16).any.creditcard;
  assert.ok(card > 0.05 && card < 0.15, `Luhn passes ~1/10 of arbitrary 16-digit runs, got ${card}`);

  const aadhaar = measure(corpora.digits12Lead).any.aadhaar;
  assert.ok(aadhaar > 0.05 && aadhaar < 0.15, `Verhoeff passes ~1/10, got ${aadhaar}`);

  const gstin = measure(corpora.gstinShape).any.gstin;
  assert.ok(gstin > 0.01 && gstin < 0.06, `the mod-36 check passes ~1/36, got ${gstin}`);
});

test('PAN has no check digit: the shape matches all, context vouches a minority', () => {
  const r = measure(corpora.panShape);
  assert.equal(r.any.pan, 1);
  assert.ok((r.strong.pan || 0) < 0.5, `only holder-type codes or context are strong, got ${r.strong.pan}`);
});

test('IFSC strength is shape-based: an uppercase-shaped token is always strong', () => {
  // Documents a limit of the strength rule, not an endorsement: IFSC has no
  // checksum, so an uppercase four-letter prefix is the only signal there is.
  const r = measure(corpora.ifscShape);
  assert.equal(r.any.ifsc, 1);
  assert.equal(r.strong.ifsc, 1);
});

test('the noise corpora do not hide real identifiers', () => {
  // Positive control: a check-digit-valid sample of every validated class,
  // plus the shape-only ones with the context that vouches for them.
  const aadhaar = '23456789012' + SR.verhoeffCheckDigit('23456789012');
  const card = '411111111111111' + SR.luhnCheckDigit('411111111111111');
  const text = [
    'PAN ABCPD1234E', // 4th character P = individual holder type -> strong
    `Aadhaar ${aadhaar}`,
    `card ${card}`,
    'GSTIN 27AAACR5055K1Z7',
    'IFSC HDFC0001234',
    'mail priya@example.com',
    'UPI priya@okhdfcbank',
    'mobile +91 9876543210',
  ].join(', ');
  const r = SR.scanPII(text);
  for (const c of ['pan', 'aadhaar', 'creditcard', 'gstin', 'ifsc', 'email', 'upi', 'mobile91']) {
    assert.ok(r.counts[c] >= 1, `${c} is still detected`);
  }
  assert.ok(r.strongCounts.pan >= 1, 'a holder-type PAN is strong');
});
