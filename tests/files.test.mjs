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

// A minimal zip container: raw-deflate entries by default, `store` for
// stored ones. Built here rather than downloaded so the reader is tested
// against exactly what the spec says, with no fixture files.
function zip(entries) {
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name);
    const data = e.store ? e.data : zlib.deflateRawSync(e.data);
    const stored = e.store ? e.data.length : data.length;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(e.store ? 0 : 8, 8);
    local.writeUInt32LE(0, 14); // crc — the reader does not check it
    local.writeUInt32LE(stored, 18);
    local.writeUInt32LE(e.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    chunks.push(local, name, data);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(20, 4);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(e.store ? 0 : 8, 10);
    cen.writeUInt32LE(0, 16);
    cen.writeUInt32LE(stored, 20);
    cen.writeUInt32LE(e.data.length, 24);
    cen.writeUInt16LE(name.length, 28);
    cen.writeUInt32LE(offset, 42);
    central.push(cen, name);
    offset += 30 + name.length + stored;
  }
  const cd = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, cd, eocd]);
}

const DOCX_TYPE = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const PPTX_TYPE = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';

function office(name, parts, type) {
  return file(name, [zip(parts)], type);
}

const docx = (documentXml, opts = {}) => office(`doc.${opts.ext || 'docx'}`, [
  { name: '[Content_Types].xml', data: Buffer.from('<?xml version="1.0"?><Types/>') },
  { name: 'word/document.xml', data: Buffer.from(documentXml), store: opts.store },
], DOCX_TYPE);

const xlsx = (sharedStringsXml, sheetXml, opts = {}) => office('book.xlsx', [
  { name: 'xl/workbook.xml', data: Buffer.from('<?xml?><workbook/>') },
  { name: 'xl/sharedStrings.xml', data: Buffer.from(sharedStringsXml || '<?xml?><sst/>'), store: opts.store },
  { name: 'xl/worksheets/sheet1.xml', data: Buffer.from(sheetXml || '<?xml?><worksheet/>') },
], XLSX_TYPE);

const pptx = (slideXml) => office('deck.pptx', [
  { name: 'ppt/presentation.xml', data: Buffer.from('<?xml?><presentation/>') },
  { name: 'ppt/slides/slide1.xml', data: Buffer.from(slideXml) },
], PPTX_TYPE);

test('office documents are scanned: docx text parts', async () => {
  const scan = await SR.scanFiles([docx(
    '<w:body><w:p><w:r><w:t>PAN ABCDE1234F</w:t></w:r>' +
    '<w:r><w:t>account 123456789012</w:t></w:r></w:p></w:body>'
  )]);
  assert.equal(scan.classes.pan, 1);
  assert.equal(scan.classes.bank, 1);
  assert.equal(scan.kinds['doc.docx'], 'docx');
  assert.ok(scan.scannedBytes > 0);
  assert.equal(scan.unscannedFiles, 0);
});

test('xlsx: shared strings and sheet values', async () => {
  const scan = await SR.scanFiles([xlsx(
    '<sst><si><t>call 9876543210</t></si></sst>',
    '<worksheet><row><v>123456789012</v></row></worksheet>'
  )]);
  assert.equal(scan.classes.mobile, 1);
  assert.equal(scan.classes.bank, 1);
});

test('pptx: slide text', async () => {
  const scan = await SR.scanFiles([pptx('<p:sp><a:t>pay rajesh@okhdfcbank</a:t></p:sp>')]);
  assert.equal(scan.classes.upi, 1);
});

test('stored (uncompressed) parts are read too', async () => {
  const scan = await SR.scanFiles([docx('<w:p><w:t>account 123456789012</w:t></w:p>', { store: true })]);
  assert.equal(scan.classes.bank, 1);
});

test('adjacent cells never fuse into a number that was never there', async () => {
  // Three cells that concatenate into a PAN; spaced out (as the reader
  // joins them) no PAN shape exists, because PANs are never written with
  // spaces. Fusing text nodes would report a PAN the document never held.
  const scan = await SR.scanFiles([docx('<w:p><w:t>ABCDE</w:t><w:t>1234</w:t><w:t>F</w:t></w:p>')]);
  assert.equal(scan.total, 0, 'space-joined, not concatenated');
});

test('xml entities are decoded before scanning', async () => {
  const scan = await SR.scanFiles([docx('<w:p><w:t>&#65;BCDE1234F</w:t></w:p>')]);
  assert.equal(scan.classes.pan, 1, '&#65; -> A');
});

test('macro-enabled variants are the same container', async () => {
  const scan = await SR.scanFiles([docx('<w:p><w:t>account 123456789012</w:t></w:p>', { ext: 'docm' })]);
  assert.equal(scan.classes.bank, 1);
  assert.equal(scan.kinds['doc.docm'], 'docx');
});

test('a docx that is not a zip is reported unscanned', async () => {
  const junk = file('doc.docx', [Buffer.from('this is not a zip file at all........')], DOCX_TYPE);
  const scan = await SR.scanFiles([junk]);
  assert.equal(scan.total, 0);
  assert.equal(scan.scannedBytes, 0);
  assert.equal(scan.unscannedFiles, 1);
  assert.equal(scan.kinds['doc.docx'], 'docx');
});

test('legacy binary office formats stay size-only', async () => {
  const legacy = file('old.doc', [Buffer.from('binary .doc contents')]);
  const scan = await SR.scanFiles([legacy]);
  assert.equal(scan.scannedBytes, 0);
  assert.equal(scan.unscannedFiles, 0, 'never promised as scannable, so not counted as a miss');
  assert.equal(scan.kinds['old.doc'], 'unscanned');
});

test('office files past the cap are size-only', async () => {
  const big = docx('<w:p><w:t>account 123456789012</w:t></w:p>');
  const scan = await SR.scanFiles([big], { limitBytes: 10 });
  assert.equal(scan.total, 0);
  assert.equal(scan.unscannedFiles, 1);
});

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
