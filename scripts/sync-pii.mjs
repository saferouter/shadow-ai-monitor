#!/usr/bin/env node
// Vendor the canonical JS implementation from indian-pii-recognizers.
// The committed copy is what ships; this keeps it easy to refresh.
//   node scripts/sync-pii.mjs [path-to-indian-pii.js]
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const source = process.argv[2] ||
  path.resolve(root, '..', 'indian-pii-recognizers', 'js', 'indian-pii.js');
const dest = path.join(root, 'src', 'pii-classes.js');

if (!fs.existsSync(source)) {
  console.error(`source not found: ${source}`);
  process.exit(1);
}
fs.copyFileSync(source, dest);
console.log(`synced ${source} -> ${dest}`);
