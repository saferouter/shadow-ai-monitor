// Upload content scanning: text-like files, PDFs, and the limits that keep
// it bounded. All on-device, via the same engine as pastes.
import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
require('../src/pii-classes.js');
require('../src/policy.js');
require('../src/events.js');
require('../src/files.js');
const SR = globalThis.SR;

const file = (name, parts, type) => new File(parts, name, type ? { type } : undefined);

// A minimal PDF whose single content stream holds `content` (raw bytes).
function pdf(content, opts = {}) {
  const stream = opts.noFilter ? content : zlib.deflateSync(content);
  const header = opts.noFilter
    ? `<< /Length ${stream.length} >>`
    : `<< /Length ${stream.length} /Filter /FlateDecode >>`;
  const bytes = Buffer.concat([
    Buffer.from(`%PDF-1.4\n1 0 obj\n${header}\nstream\n`),
    stream,
    Buffer.from('\nendstream\nendobj\n%%EOF\n'),
  ]);
  return file('doc.pdf', [bytes], 'application/pdf');
}

test('text uploads are scanned like pastes', async () => {
  const csv = file('clients.csv', ['name,id\nPriya,ABCDE1234F\nsupport@example.com\n']);
  const scan = await SR.scanFiles([csv]);
  assert.equal(scan.classes.pan, 1);
  assert.equal(scan.classes.email, 1);
  assert.equal(scan.total, 2);
  assert.equal(scan.scannedBytes, csv.size);
  assert.equal(scan.kinds['clients.csv'], 'text');
});

test('scanning stops at the size cap; the rest stays unscanned', async () => {
  const big = 'a'.repeat(SR.SCAN_LIMIT + 1024) + ' PAN ABCDE1234F';
  const scan = await SR.scanFiles([file('big.txt', [big])]);
  assert.equal(scan.total, 0, 'content past the cap is not scanned');
  assert.equal(scan.scannedBytes, SR.SCAN_LIMIT);
  assert.ok(scan.bytes > SR.SCAN_LIMIT, 'the full size is still reported');
});

test('the cap is shared across the files of one submission', async () => {
  const a = file('a.txt', ['x'.repeat(4 * 1024 * 1024)]);
  const b = file('b.txt', ['y'.repeat(4 * 1024 * 1024) + ' IFSC HDFC0001234']);
  const scan = await SR.scanFiles([a, b]);
  assert.equal(scan.scannedBytes, SR.SCAN_LIMIT, '4 MB + 1 MB of the budget');
  assert.equal(scan.total, 0, 'the second file was only 1 MB deep — no ifsc near its end');
  assert.equal(scan.kinds['b.txt'], 'text');
});

test('binary-looking text files are skipped, not mojibake-scanned', async () => {
  const bytes = Buffer.from(Array.from({ length: 256 }, (_, i) => (i % 2 ? 1 : 65)));
  const scan = await SR.scanFiles([file('blob.txt', [bytes])]);
  assert.equal(scan.total, 0);
  assert.equal(scan.scannedBytes, 0);
  assert.equal(scan.kinds['blob.txt'], 'text');
});

test('images, archives and unknown types stay size-only', async () => {
  const png = file('photo.png', [Buffer.alloc(64, 7)], 'image/png');
  const zip = file('archive.zip', [Buffer.alloc(64, 7)], 'application/zip');
  const scan = await SR.scanFiles([png, zip]);
  assert.equal(scan.total, 0);
  assert.equal(scan.scannedBytes, 0);
  assert.deepEqual(scan.kinds, { 'photo.png': 'unscanned', 'archive.zip': 'unscanned' });
  assert.equal(scan.bytes, 128);
});

test('PDF: compressed content streams are extracted and scanned', async () => {
  const content = Buffer.from('BT /F1 12 Tf 72 720 Td (aadhaar 2345 6789 0124 PAN ABCDE1234F) Tj ET');
  const scan = await SR.scanFiles([pdf(content)]);
  assert.equal(scan.classes.aadhaar, 1);
  assert.equal(scan.classes.pan, 1);
  assert.equal(scan.scannedBytes, scan.bytes);
});

test('PDF: uncompressed content streams and hex strings too', async () => {
  // WinAnsi hex for "PAN ABCDE1234F"
  const hex = Buffer.from('BT <50414E2041424344453132333446> Tj ET');
  const a = await SR.scanFiles([pdf(hex, { noFilter: true })]);
  assert.equal(a.classes.pan, 1, 'hex string in an uncompressed stream');

  // UTF-16BE with BOM: "PAN ABCDE1234F"
  const utf16 = Buffer.from('BT <FEFF00500041004E00200041004200430044004500310032003300340046> Tj ET');
  const b = await SR.scanFiles([pdf(utf16, { noFilter: true })]);
  assert.equal(b.classes.pan, 1, 'UTF-16BE hex string');
});

test('PDF: non-text streams (images) are skipped without breaking the scan', async () => {
  const imageOp = Buffer.from('q 100 0 0 100 10 10 cm /Im1 Do Q');
  const scan = await SR.scanFiles([pdf(imageOp, { noFilter: true })]);
  assert.equal(scan.total, 0);
  assert.equal(scan.kinds['doc.pdf'], 'pdf');
  // A PDF with no extractable text is REPORTED, not silently covered: no
  // scanned bytes and a visible unscanned count (the scannedBytes field
  // used to claim the whole file was read).
  assert.equal(scan.scannedBytes, 0);
  assert.equal(scan.unscannedFiles, 1);
});

test('PDF: a decompression bomb cannot run away', async () => {
  // ~20 KB compressed, 20 MB decompressed — past the per-stream cap.
  const bomb = pdf(Buffer.alloc(20 * 1024 * 1024, 0x41));
  assert.ok(bomb.size < 64 * 1024);
  const scan = await SR.scanFiles([bomb]);
  assert.equal(scan.total, 0, 'the stream is skipped, not inflated');
});

test('PDFs past the cap are size-only, like other unscannable types', async () => {
  const small = pdf(Buffer.from('(PAN ABCDE1234F) Tj'));
  const scan = await SR.scanFiles([small], { limitBytes: 10 });
  assert.equal(scan.total, 0);
  assert.equal(scan.kinds['doc.pdf'], 'pdf');
  assert.equal(scan.scannedBytes, 0);
  assert.equal(scan.unscannedFiles, 1, 'over-cap PDFs are visible, not silent');
  assert.equal(scan.bytes, small.size);
});

test('scanFiles tolerates junk input', async () => {
  assert.deepEqual(await SR.scanFiles([]), {
    classes: {},
    total: 0,
    strongCounts: {},
    strongTotal: 0,
    bytes: 0,
    scannedBytes: 0,
    unscannedFiles: 0,
    kinds: {},
  });
  const empty = file('empty.txt', ['']);
  const scan = await SR.scanFiles([empty]);
  assert.equal(scan.total, 0);
  assert.equal(scan.bytes, 0);
});

test('upload scans carry strong counts alongside the full counts', async () => {
  // one context-vouched account number, one bare number far from any keyword
  const csv = file('mixed.csv', ['account 123456789012 ' + 'x'.repeat(60) + ' 11111111111\n']);
  const scan = await SR.scanFiles([csv]);
  assert.deepEqual(scan.classes, { bank: 2 });
  assert.deepEqual(scan.strongCounts, { bank: 1 });
  assert.equal(scan.strongTotal, 1);
});

test('upload events carry scannedBytes; paste events do not', () => {
  const up = SR.buildEvent({ site: 'x.com', type: 'upload', action: 'warned', classes: { pan: 1 }, bytes: 100, scannedBytes: 50 });
  assert.equal(up.scannedBytes, 50);
  const paste = SR.buildEvent({ site: 'x.com', type: 'paste', action: 'warned', classes: {}, bytes: 10 });
  assert.equal('scannedBytes' in paste, false, 'no scan happened, no field');
});
