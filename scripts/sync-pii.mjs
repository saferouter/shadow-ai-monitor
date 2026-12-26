#!/usr/bin/env node
// Vendor the canonical JS implementation (and the noise corpus it is
// measured with) from pii-recognizers (formerly indian-pii-recognizers).
// The committed copy is what ships; this keeps it easy to refresh.
//   node scripts/sync-pii.mjs [path-to-indian-pii.js]
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const source = process.argv[2] ||
  path.resolve(root, '..', 'pii-recognizers', 'js', 'indian-pii.js');
const dest = path.join(root, 'src', 'pii-classes.js');

if (!fs.existsSync(source)) {
  console.error(`source not found: ${source}`);
  process.exit(1);
}
fs.copyFileSync(source, dest);
console.log(`synced ${source} -> ${dest}`);

// The noise corpus is shared with the library's own detector-hygiene suite.
// Vendoring it keeps the measurement reproducible here without a checkout.
const corpus = path.join(path.dirname(source), 'noise-corpus.mjs');
const corpusDest = path.join(root, 'tests', 'fixtures', 'noise-corpus.mjs');
if (fs.existsSync(corpus)) {
  fs.copyFileSync(corpus, corpusDest);
  console.log(`synced ${corpus} -> ${corpusDest}`);
} else {
  console.log(`note: ${corpus} not found; kept the existing corpus copy`);
}
