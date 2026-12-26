#!/usr/bin/env node
// Detector noise report: for each generated corpus, which identifier class
// matched and how often (weak+strong / strong). Deterministic: the same seed
// always prints the same table.
//
//   npm run noise                 # 3,000 samples per corpus
//   NOISE_SAMPLES=10000 npm run noise
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

// The corpus ships with the recognizer package (the pinned Git dependency);
// it is imported from there so the measurement can never drift from the
// package's own detector-hygiene suite (js/noise.test.mjs).
const corpusPath = path.join(
  path.dirname(fileURLToPath(import.meta.resolve('@saferouter/pii-recognizers'))),
  'noise-corpus.mjs'
);
const { makeCorpora, DEFAULT_SEED } = await import(pathToFileURL(corpusPath).href);

const require = createRequire(import.meta.url);
require('../src/pii-recognizers.js');
require('../src/detection.js');
const SR = globalThis.SR;

const N = Math.max(1, Number(process.env.NOISE_SAMPLES) || 3000);
const corpora = makeCorpora(DEFAULT_SEED);

console.log(`detector noise, seed ${DEFAULT_SEED}, ${N} samples per corpus`);
console.log('(weak+strong% / strong%) -- a match is noise unless the corpus is meant to be PII\n');

for (const [name, gen] of Object.entries(corpora)) {
  const any = {};
  const strong = {};
  for (let i = 0; i < N; i++) {
    const r = SR.scanPII(gen());
    for (const c of Object.keys(r.counts)) any[c] = (any[c] || 0) + 1;
    for (const c of Object.keys(r.strongCounts)) strong[c] = (strong[c] || 0) + 1;
  }
  const cells = Object.keys(any)
    .map((c) => `${c} ${((any[c] / N) * 100).toFixed(1)}%/${((strong[c] || 0) / N * 100).toFixed(1)}%`)
    .join('  ');
  console.log(`${name.padEnd(24)} ${cells || 'no class matched'}`);
}
