#!/usr/bin/env node
// Detector noise report: for each generated corpus, which identifier class
// matched and how often (weak+strong / strong). Deterministic: the same seed
// always prints the same table, which is what the comments in
// src/pii-classes.js quote.
//
//   npm run noise                 # 3,000 samples per corpus
//   NOISE_SAMPLES=10000 npm run noise
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { makeCorpora, DEFAULT_SEED } from '../tests/fixtures/noise-corpus.mjs';

const require = createRequire(import.meta.url);
require('../src/pii-classes.js');
const SR = globalThis.SR;

const N = Math.max(1, Number(process.env.NOISE_SAMPLES) || 3000);
const corpora = makeCorpora(DEFAULT_SEED);

console.log(`detector noise, seed ${DEFAULT_SEED}, ${N} samples per corpus`);
console.log('(weak+strong% / strong%) -- a match is noise unless the corpus is meant to be PII\n');

for (const [name, gen] of Object.entries(corpora)) {
  const any = {};
  const strong = {};
  for (let i = 0; i < N; i++) {
    const r = SR.countMatches(gen());
    for (const c of Object.keys(r.counts)) any[c] = (any[c] || 0) + 1;
    for (const c of Object.keys(r.strongCounts)) strong[c] = (strong[c] || 0) + 1;
  }
  const cells = Object.keys(any)
    .map((c) => `${c} ${((any[c] / N) * 100).toFixed(1)}%/${((strong[c] || 0) / N * 100).toFixed(1)}%`)
    .join('  ');
  console.log(`${name.padEnd(24)} ${cells || 'no class matched'}`);
}
