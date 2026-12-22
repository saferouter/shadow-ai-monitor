/*
 * Deterministic noise corpus for the detector-hygiene measurement.
 *
 * Not sensitive data and not fixtures of real people: every sample is
 * generated from a seeded PRNG, so the measured rates are reproducible
 * across machines and runs. js/noise.mjs prints the table;
 * js/noise.test.mjs pins the rates that matter.
 *
 * A corpus is "realistic text that is not PII": log lines, dates, SVG path
 * data, invoice numbers. If a class matches these, that match is noise.
 */

// mulberry32: tiny, fast, deterministic. Same seed, same corpus forever.
export function mulberry32(a) {
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const DEFAULT_SEED = 20261222;

export function makeCorpora(seed = DEFAULT_SEED) {
  const rand = mulberry32(seed);
  const int = (n) => Math.floor(rand() * n);
  const digits = (n) => Array.from({ length: n }, () => int(10)).join('');
  const letters = (n) => Array.from({ length: n }, () => String.fromCharCode(65 + int(26))).join('');
  const alnum = (n) =>
    Array.from({ length: n }, () => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'[int(36)]).join('');

  return {
    prose: () => 'The quick brown fox jumps over the lazy dog near the river bank.',

    svg: () =>
      `M${int(1000)}.${int(100)} ${int(1000)}.${int(100)} L` +
      Array.from({ length: 12 }, () => `${int(1000)}.${int(100)} ${int(1000)}.${int(100)}`).join(' L') +
      ' Z',

    logLine: () =>
      `2026-01-02T03:04:05.678Z INFO pid=${10000 + int(90000)} took ${int(999)}ms ` +
      `bytes=${int(1e9)} code=0x${digits(8)}`,

    dateTime: () =>
      `${2020 + int(9)}-${String(1 + int(12)).padStart(2, '0')}-${String(1 + int(28)).padStart(2, '0')} ` +
      `${String(int(24)).padStart(2, '0')}:${String(int(60)).padStart(2, '0')}:${String(int(60)).padStart(2, '0')}`,

    invoiceIds: () =>
      `INV-${2020 + int(9)}-${digits(8)} order #${digits(9 + int(6))} ref ${digits(12)}`,

    money: () => `Rs ${int(99)},${digits(2)},${digits(3)}.${digits(2)} total ${digits(1)},${digits(3)}`,

    ip: () => `${int(224)}.${int(256)}.${int(256)}.${int(256)}:${1000 + int(60000)}`,

    // An arbitrary 16-digit run: the card shape fits every time, Luhn ~1/10.
    digits16: () => digits(16),

    // A 12-digit run that can be Aadhaar-shaped: Verhoeff ~1/10.
    digits12Lead: () => `${2 + int(8)}${digits(11)}`,

    // Bare 10-digit runs: the mobile rule only matches a 6-9 lead.
    digits10Low: () => `${int(6)}${digits(9)}`,
    digits10High: () => `${6 + int(4)}${digits(9)}`,

    // Account-number-ish runs of every length bank accepts.
    digitRuns: () => digits(9 + int(10)),

    // Shape-only classes with no check digit to save them.
    panShape: () => `${letters(5)}${digits(4)}${letters(1)}`,
    ifscShape: () => `${letters(4)}0${alnum(6)}`,
    gstinShape: () =>
      `${digits(2)}${letters(5)}${digits(4)}${letters(1)}${1 + int(9)}${alnum(1)}${alnum(1)}`,

    hexIds: () =>
      'f47ac10b-58cc-4372-a567-0e02b2c3d479 sha256=' +
      Array.from({ length: 64 }, () => '0123456789abcdef'[int(16)]).join(''),

    base64: () => Buffer.from(Array.from({ length: 48 }, () => int(256))).toString('base64'),
  };
}
