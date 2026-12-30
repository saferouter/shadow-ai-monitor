// Upload content scanning: text-like files, PDFs, and the limits that keep
// it bounded. All on-device, via the same engine as pastes.
import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
require('../src/pii-recognizers.js');
require('../src/detection.js');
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
    local.writeUInt16LE(e.flag || 0, 6);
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
    cen.writeUInt16LE(e.flag || 0, 8);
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

// The same container in ZIP64 form: the classic EOCD's count and offset
// are sentinels (0xFFFF / 0xFFFFFFFF) and the real values live in a ZIP64
// EOCD record addressed by the locator that sits just before the classic
// EOCD. Layout per the APPNOTE: central directory, ZIP64 EOCD record,
// ZIP64 EOCD locator, classic EOCD.
function zip64(entries) {
  const inner = zip(entries); // ends with the classic EOCD
  const body = inner.subarray(0, inner.length - 22);
  // The classic EOCD carries cd length (12) and offset (16) — small enough
  // here to be true values; only the count/offset sentinels in the fields
  // the reader consults first are faked.
  const cdLen = inner.readUInt32LE(inner.length - 22 + 12);
  const cdOff = inner.readUInt32LE(inner.length - 22 + 16);
  const z64 = Buffer.alloc(56);
  z64.writeUInt32LE(0x06064b50, 0);
  z64.writeBigUint64LE(44n, 4); // size of the record that follows the fixed part
  z64.writeBigUint64LE(BigInt(entries.length), 32); // total entries
  z64.writeBigUint64LE(BigInt(cdLen), 40);
  z64.writeBigUint64LE(BigInt(cdOff), 48);
  const locator = Buffer.alloc(20);
  locator.writeUInt32LE(0x07064b50, 0);
  locator.writeBigUint64LE(BigInt(inner.length - 22), 8); // offset of the z64 record
  locator.writeUInt32LE(1, 16); // total disks
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0xffff, 10); // sentinel: see ZIP64
  eocd.writeUInt32LE(0xffffffff, 16); // sentinel: see ZIP64
  return Buffer.concat([body, z64, locator, eocd]);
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
    '<w:body><w:p><w:r><w:t>PAN ABCDE1234F </w:t></w:r>' +
    '<w:r><w:t>account 123456789012</w:t></w:r></w:p></w:body>'
  )]);
  assert.equal(scan.classes.pan, 1);
  assert.equal(scan.classes.bank, 1);
  assert.equal(scan.kinds['doc.docx'], 'docx');
  assert.ok(scan.scannedBytes > 0);
  assert.equal(scan.unscannedFiles, 0);
});

test('a PDF with a typed page and an image-only page is reported as partly read', async () => {
  // The classic mixed document: a typed cover page (text operators) and a
  // scanned ID (an image XObject, no text). Text extraction reads page 1
  // and can never read page 2 — the file must not pose as fully scanned.
  const textPage = 'q BT /F1 12 Tf (PAN ABCDE1234F) Tj ET Q';
  const imagePage = 'q 550 0 0 210 0 0 cm /Im0 Do Q';
  const bytes = Buffer.concat([
    Buffer.from('%PDF-1.4\n'),
    Buffer.from('1 0 obj\n<< /Length 40 >> /Filter /FlateDecode\nstream\n'),
    zlib.deflateSync(textPage),
    Buffer.from('\nendstream\nendobj\n'),
    Buffer.from('2 0 obj\n<< /Length 40 >> /Filter /FlateDecode\nstream\n'),
    zlib.deflateSync(imagePage),
    Buffer.from('\nendstream\nendobj\n%%EOF\n'),
  ]);
  const scan = await SR.scanFiles([file('mixed.pdf', [bytes], 'application/pdf')]);
  assert.equal(scan.classes.pan, 1, 'the typed page was read');
  assert.equal(scan.unscannedFiles, 1, 'the file counts as not fully scanned');
  assert.ok(scan.skipped.pdfImageStreams >= 1, 'the image-only page is named');
});

test('an image XObject preceding a text page does not hide the text stream', async () => {
  // Regression: the non-content dictionary check used a fixed 800-byte
  // look-back, so a small image object immediately before a text content
  // stream made the text stream look like image data and skipped it.
  const bytes = Buffer.concat([
    Buffer.from('%PDF-1.4\n'),
    Buffer.from('1 0 obj\n<< /Type /XObject /Subtype /Image /Filter /FlateDecode /Width 1 /Height 1 /Length 8 >>\nstream\n'),
    zlib.deflateSync(Buffer.from([0, 0, 0])),
    Buffer.from('\nendstream\nendobj\n'),
    Buffer.from('2 0 obj\n<< /Length 40 >> /Filter /FlateDecode\nstream\n'),
    zlib.deflateSync('q BT /F1 12 Tf (PAN ABCDE1234F) Tj ET Q'),
    Buffer.from('\nendstream\nendobj\n%%EOF\n'),
  ]);
  const scan = await SR.scanFiles([file('doc.pdf', [bytes], 'application/pdf')]);
  assert.equal(scan.classes.pan, 1, 'the text stream after the image object was read');
  assert.equal(scan.unscannedFiles, 0, 'the embedded image is not unread page content');
  assert.ok(!scan.skipped.pdfStreamsUnread && !scan.skipped.pdfImageStreams);
});

test('a fully textual PDF is not marked partly read', async () => {
  const scan = await SR.scanFiles([pdf('BT /F1 12 Tf (PAN ABCDE1234F) Tj ET')]);
  assert.equal(scan.classes.pan, 1);
  assert.equal(scan.unscannedFiles, 0, 'no image streams, no unread streams: full coverage');
  assert.ok(!scan.skipped.pdfImageStreams);
});

test('a fully textual PDF with embedded rasters is not marked partly read', async () => {
  // A typed page plus its logo: the JPEG raster and a metadata stream
  // never inflate and hold no text operator, but they are not page
  // content — they say nothing about page coverage.
  const bytes = Buffer.concat([
    Buffer.from('%PDF-1.4\n'),
    Buffer.from('1 0 obj\n<< /Length 40 >> /Filter /FlateDecode\nstream\n'),
    zlib.deflateSync('q BT /F1 12 Tf (PAN ABCDE1234F) Tj ET Q'),
    Buffer.from('\nendstream\nendobj\n'),
    Buffer.from('2 0 obj\n<< /Type /XObject /Subtype /Image /Filter /DCTDecode /Length 20 >>\nstream\n'),
    Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]), // JPEG-ish, will not inflate
    Buffer.from('\nendstream\nendobj\n'),
    Buffer.from('3 0 obj\n<< /Type /Metadata /Subtype /XML /Length 12 >>\nstream\n'),
    Buffer.from('<x>meta</x>'),
    Buffer.from('\nendstream\nendobj\n%%EOF\n'),
  ]);
  const scan = await SR.scanFiles([file('doc.pdf', [bytes], 'application/pdf')]);
  assert.equal(scan.classes.pan, 1, 'the typed page was read');
  assert.equal(scan.unscannedFiles, 0, 'a raster and metadata are not unread page content');
  assert.ok(!scan.skipped.pdfStreamsUnread && !scan.skipped.pdfImageStreams);
});

test('an office part over the stream cap does not vanish from a scanned document', async () => {
  // A shared-strings table inflating past the per-stream cap is skipped;
  // with another part yielding text the file used to count as fully
  // scanned. The skipped part must surface.
  const big = `<sst>${'<si><t>aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa</t></si>'.repeat(140000)}</sst>`;
  assert.ok(big.length > 8 * 1024 * 1024, 'the part really inflates past the cap');
  const scan = await SR.scanFiles([xlsx(
    big,
    '<worksheet><row><c><v>PAN ABCDE1234F</v></c></row></worksheet>'
  )]);
  assert.ok(scan.skipped.officePartsUnread >= 1, 'the over-cap part is recorded');
  assert.equal(scan.unscannedFiles, 1, 'the file counts as not fully scanned');
});

test('xlsx: shared strings and sheet values', async () => {
  const scan = await SR.scanFiles([xlsx(
    '<sst><si><t>call 9876543210</t></si></sst>',
    '<worksheet><row><c t="s"><v>0</v></c><c><v>123456789012</v></c></row></worksheet>'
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

test('Word runs split a word: concatenated, not space-joined (P1-7)', async () => {
  // Formatting/proofing splits a PAN across runs; joining runs with a
  // space would miss it. Runs inside one paragraph are direct text.
  const scan = await SR.scanFiles([docx(
    '<w:p><w:r><w:t>ABCDE</w:t></w:r><w:r><w:t>1234</w:t></w:r><w:r><w:t>F</w:t></w:r></w:p>'
  )]);
  assert.equal(scan.classes.pan, 1, 'split-run PAN is detected');
  // Distinct paragraphs are separate units: no fusion across them.
  const paras = await SR.scanFiles([docx('<w:p><w:t>ABCDE</w:t></w:p><w:p><w:t>1234F</w:t></w:p>')]);
  assert.equal(paras.classes.pan, undefined, 'paragraphs do not fuse');
});

test('XLSX cells do not fuse, and shared-string indices are not text (P1-7)', async () => {
  const fused = await SR.scanFiles([xlsx(
    '<sst/>',
    '<worksheet><row><c><v>12345</v></c><c><v>67890</v></c></row></worksheet>'
  )]);
  assert.equal(fused.total, 0, 'adjacent numeric cells are sentinel-separated, not space-joined');

  // A sheet of ten ordinary words stored as shared strings: t="s" cells
  // hold indices 0..9, which must not be extracted as "0 1 2 3 4 5 6 7 8 9"
  // (that used to match the space-tolerant bank pattern).
  const strings = Array.from({ length: 10 }, (_, i) => `<si><t>word${i}</t></si>`).join('');
  const cells = Array.from({ length: 10 }, (_, i) => `<c t="s"><v>${i}</v></c>`).join('');
  const words = await SR.scanFiles([xlsx(
    `<sst>${strings}</sst>`,
    `<worksheet><row>${cells}</row></worksheet>`
  )]);
  assert.equal(words.total, 0, 'shared-string indices never reach the detectors');
  assert.equal(words.classes.bank, undefined);
});

test('XLSX shared strings resolve indices to actual text, and inline strings are read', async () => {
  const scan = await SR.scanFiles([xlsx(
    '<sst><si><t>PAN </t><r><t>ABCDE1234F</t></r></si></sst>',
    '<worksheet><row><c t="s"><v>0</v></c><c t="inlineStr"><is><t>mail x@y.com</t></is></c></row></worksheet>'
  )]);
  assert.equal(scan.classes.pan, 1);
  assert.equal(scan.classes.email, 1);
});

test('XLSX: a self-closing empty cell before a text cell does not swallow it', async () => {
  // Empty styled cells (<c r="A1" s="1"/>) are common in Excel exports. The
  // open-cell regex used to match that self-closing tag as an open cell and
  // run on to the next </c>, taking the following text cell's attributes and
  // never scanning its shared string.
  const scan = await SR.scanFiles([xlsx(
    '<sst><si><t>PAN ABCDE1234F</t></si><si><t>mail x@y.com</t></si></sst>',
    '<worksheet><row><c r="A1" s="1"/><c r="B1" t="s"><v>0</v></c>' +
    '<c r="C1" s="2"/><c r="D1" t="s"><v>1</v></c></row></worksheet>'
  )]);
  assert.equal(scan.classes.pan, 1, 'shared text after an empty styled cell is scanned');
  assert.equal(scan.classes.email, 1, 'and so is the next one');
  // Self-closing with no space before the slash, and with a space.
  const inline = await SR.scanFiles([xlsx(
    '<sst/>',
    '<worksheet><row><c r="A1" s="1" /><c t="inlineStr"><is><t>mail z@y.com</t></is></c></row></worksheet>'
  )]);
  assert.equal(inline.classes.email, 1, 'inline string after an empty cell is scanned too');
});

test('Word: named entities decode and out-of-range references do not abort the scan (P3-11)', async () => {
  const scan = await SR.scanFiles([docx('<w:p><w:t>PAN ABCDE1234F &amp; &#x110000; &#xD800;</w:t></w:p>')]);
  assert.equal(scan.classes.pan, 1, 'valid part still scanned');
  assert.equal(scan.unscannedFiles, 0);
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

// --- scanned (image-only) PDFs through the OCR client --------------------
//
// When the OCR client is present (it is NOT in this file by default — the
// tests below inject a stub and remove it again), a PDF with no
// extractable text goes to the offscreen host, which renders and reads
// pages under its stopping rule (stop at two consecutive identifier-free
// pages, never past five) and streams each page back as it is read: the
// stubs below mirror that contract.

test('PDF: a one-page scanned ID is read whole through the OCR client', async (t) => {
  t.after(() => { delete SR.ocrRecognizeScannedPdf; });
  const imageOp = Buffer.from('q 100 0 0 100 10 10 cm /Im1 Do Q');
  const f = pdf(imageOp, { noFilter: true });
  // The real client's contract: pages stream through onPage, the reply
  // carries only the coverage counts.
  SR.ocrRecognizeScannedPdf = async (file, opts) => {
    opts.onPage('PAN ABCDE1234F', 1, 1);
    return { ok: true, pagesScanned: 1, totalPages: 1 };
  };
  const scan = await SR.scanFiles([f]);
  assert.equal(scan.unscannedFiles, 0, 'every page was read: no unscanned count');
  assert.equal(scan.scannedBytes, f.size);
  assert.equal(scan.total, 1, 'the PAN on the rendered page was counted');
  assert.equal(scan.strongTotal, 1);
});

test('PDF: a mixed typed+scanned document sends its scanned pages through OCR', async (t) => {
  t.after(() => { delete SR.ocrRecognizeScannedPdf; });
  const textPage = 'q BT /F1 12 Tf (PAN ABCDE1234F) Tj ET Q';
  const imagePage = 'q 550 0 0 210 0 0 cm /Im0 Do Q';
  const bytes = Buffer.concat([
    Buffer.from('%PDF-1.4\n'),
    Buffer.from('1 0 obj\n<< /Length 40 >> /Filter /FlateDecode\nstream\n'),
    zlib.deflateSync(textPage),
    Buffer.from('\nendstream\nendobj\n'),
    Buffer.from('2 0 obj\n<< /Length 40 >> /Filter /FlateDecode\nstream\n'),
    zlib.deflateSync(imagePage),
    Buffer.from('\nendstream\nendobj\n%%EOF\n'),
  ]);
  const mixed = file('mixed.pdf', [bytes], 'application/pdf');
  let sawMixed = false;
  SR.ocrRecognizeScannedPdf = async (f, opts) => {
    sawMixed = opts.mixed === true;
    // The text-layer page streams an empty coverage marker (its text was
    // already counted from extraction); the image page streams OCR text.
    opts.onPage('', 1, 2);
    opts.onPage('PAN BCDEF2345G', 2, 2);
    return { ok: true, pagesScanned: 2, totalPages: 2 };
  };
  const scan = await SR.scanFiles([mixed]);
  assert.equal(sawMixed, true, 'the OCR job is told this is a mixed document');
  assert.equal(scan.classes.pan, 2, 'typed page and scanned page are both counted once');
  assert.equal(scan.unscannedFiles, 0, 'both pages were covered');
  assert.equal(scan.scannedBytes, mixed.size);
  assert.deepEqual(scan.skipped, {});
});

test('PDF: a mixed document publishes its extracted counts before the first OCR page', async (t) => {
  t.after(() => { delete SR.ocrRecognizeScannedPdf; });
  const textPage = 'q BT /F1 12 Tf (PAN ABCDE1234F) Tj ET Q';
  const imagePage = 'q 550 0 0 210 0 0 cm /Im0 Do Q';
  const bytes = Buffer.concat([
    Buffer.from('%PDF-1.4\n'),
    Buffer.from('1 0 obj\n<< /Length 40 >> /Filter /FlateDecode\nstream\n'),
    zlib.deflateSync(textPage),
    Buffer.from('\nendstream\nendobj\n'),
    Buffer.from('2 0 obj\n<< /Length 40 >> /Filter /FlateDecode\nstream\n'),
    zlib.deflateSync(imagePage),
    Buffer.from('\nendstream\nendobj\n%%EOF\n'),
  ]);
  const mixed = file('mixed.pdf', [bytes], 'application/pdf');
  const partials = [];
  let extractedSeenBeforeAnyPage = false;
  SR.ocrRecognizeScannedPdf = async (f, opts) => {
    // Whatever the OCR finds, the typed page's identifier must already be
    // in a published partial by the time the job's first page streams —
    // the block rules do not wait on OCR startup.
    extractedSeenBeforeAnyPage = partials.some(
      (s) => (s.classes.pan || 0) > 0 && !(s.classes.bank || 0)
    );
    opts.onPage('account 123456789012', 2, 2);
    return { ok: true, pagesScanned: 2, totalPages: 2 };
  };
  const scan = await SR.scanFiles([mixed], { onProgress: (s) => partials.push(s) });
  assert.equal(extractedSeenBeforeAnyPage, true,
    'the extracted counts were published before the first OCR page');
  assert.ok(partials.length >= 3, 'the partials stream: empty, typed, typed+page');
  assert.equal(scan.classes.pan, 1);
  assert.equal(scan.classes.bank, 1);
});

test('PDF: a stamp and its image in one content stream still trigger OCR', async (t) => {
  // The scanner's cover page: typed text and the image draw share ONE
  // content stream. Extraction reads the text and — without this — counts
  // no image-only stream, so the file passed as fully read and the image
  // was never looked at. The raster draw must start the mixed OCR job.
  t.after(() => { delete SR.ocrRecognizeScannedPdf; });
  const combined = 'q BT /F1 12 Tf (PAN ABCDE1234F) Tj ET Q q 550 0 0 210 0 0 cm /Im0 Do Q';
  const bytes = Buffer.concat([
    Buffer.from('%PDF-1.4\n'),
    Buffer.from(`1 0 obj\n<< /Length ${combined.length} >>\nstream\n`),
    Buffer.from(combined),
    Buffer.from('\nendstream\nendobj\n'),
    Buffer.from('2 0 obj\n<< /Type /XObject /Subtype /Image /Width 8 /Height 8 /Length 8 >>\nstream\n'),
    Buffer.from([0, 0, 0, 0, 0, 0, 0, 0]),
    Buffer.from('\nendstream\nendobj\n%%EOF\n'),
  ]);
  const mixed = file('stamp.pdf', [bytes], 'application/pdf');
  let sawMixed = null;
  SR.ocrRecognizeScannedPdf = async (f, opts) => {
    sawMixed = opts.mixed;
    opts.onPage('PAN BCDEF2345G', 1, 1);
    return { ok: true, pagesScanned: 1, totalPages: 1 };
  };
  const scan = await SR.scanFiles([mixed]);
  assert.equal(sawMixed, true, 'the OCR job runs even though every stream has text');
  assert.equal(scan.classes.pan, 2, 'typed page and scanned page are both counted once');
  assert.equal(scan.unscannedFiles, 0, 'the raster page was covered');
  assert.equal(scan.scannedBytes, mixed.size);
  assert.deepEqual(scan.skipped, {});
});

test('PDF: a same-stream image with no OCR client is reported partly read', async (t) => {
  // Without the OCR client the raster stays unread: the file must not
  // pose as fully scanned — the image stream is named in skipped.
  const combined = 'q BT /F1 12 Tf (PAN ABCDE1234F) Tj ET Q q 550 0 0 210 0 0 cm /Im0 Do Q';
  const bytes = Buffer.concat([
    Buffer.from('%PDF-1.4\n'),
    Buffer.from(`1 0 obj\n<< /Length ${combined.length} >>\nstream\n`),
    Buffer.from(combined),
    Buffer.from('\nendstream\nendobj\n%%EOF\n'),
  ]);
  const mixed = file('stamp.pdf', [bytes], 'application/pdf');
  const scan = await SR.scanFiles([mixed]);
  assert.equal(scan.classes.pan, 1, 'the typed text was read');
  assert.equal(scan.unscannedFiles, 1, 'the raster draw keeps the file from passing as fully read');
  assert.ok(scan.skipped.pdfImageStreams >= 1, 'the same-stream image is named');
});

test('PDF: an identifier the OCR re-reads from its typed layer counts once', async (t) => {
  // A stamped page: extraction read the typed PAN, and the OCR render
  // sees the same PAN again. The page marker carries the typed text, so
  // the client subtracts it — one page, one PAN.
  t.after(() => { delete SR.ocrRecognizeScannedPdf; });
  const combined = 'q BT /F1 12 Tf (PAN ABCDE1234F) Tj ET Q q 612 0 0 792 0 0 cm /Im0 Do Q';
  const mixed = file('stamp.pdf', [Buffer.concat([
    Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Length ${combined.length} >>\nstream\n${combined}\nendstream\nendobj\n%%EOF\n`),
  ])], 'application/pdf');
  SR.ocrRecognizeScannedPdf = async (f, opts) => {
    opts.onPage('PAN ABCDE1234F', 1, 1, { typedText: 'PAN ABCDE1234F' });
    return { ok: true, pagesScanned: 1, totalPages: 1 };
  };
  const scan = await SR.scanFiles([mixed]);
  assert.equal(scan.classes.pan, 1, 'the typed PAN is not counted twice');
  assert.equal(scan.total, 1);
});

test('PDF: a meaningful raster the budget could not inspect keeps the file partly read', async (t) => {
  // The host classified a typed page's raster as content but had no OCR
  // budget left for it: the reply names it, the file stays visibly
  // unscanned with the reason recorded, and coverage shrinks to the pages
  // actually read.
  t.after(() => { delete SR.ocrRecognizeScannedPdf; });
  const combined = 'q BT /F1 12 Tf (PAN ABCDE1234F) Tj ET Q q 612 0 0 792 0 0 cm /Im0 Do Q';
  const mixed = file('stamp.pdf', [Buffer.concat([
    Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Length ${combined.length} >>\nstream\n${combined}\nendstream\nendobj\n%%EOF\n`),
  ])], 'application/pdf');
  SR.ocrRecognizeScannedPdf = async (f, opts) => {
    opts.onPage('PAN ABCDE1234F', 1, 6, { typedText: 'PAN ABCDE1234F' });
    return { ok: true, pagesScanned: 5, totalPages: 6, rasterInspected: 5, rasterUninspected: 1, rasterDecorated: 2 };
  };
  const scan = await SR.scanFiles([mixed]);
  assert.equal(scan.unscannedFiles, 1, 'detected but uninspected raster is a real gap');
  assert.deepEqual(scan.skipped, { pdfPagesUnread: 1, pdfRasterUninspected: 1, pdfDecorationImages: 2 });
  assert.equal(scan.classes.pan, 1, 'the typed PAN still counts once');
  assert.ok(scan.scannedBytes > 0 && scan.scannedBytes < mixed.size, 'coverage covers only the read pages');
});

test('PDF: an OCR page counts what it found beyond its typed layer', async (t) => {
  // The render's raster held a second PAN the extraction never saw:
  // after subtracting the typed layer, the extra identifier survives.
  t.after(() => { delete SR.ocrRecognizeScannedPdf; });
  const combined = 'q BT /F1 12 Tf (PAN ABCDE1234F) Tj ET Q q 612 0 0 792 0 0 cm /Im0 Do Q';
  const mixed = file('stamp.pdf', [Buffer.concat([
    Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Length ${combined.length} >>\nstream\n${combined}\nendstream\nendobj\n%%EOF\n`),
  ])], 'application/pdf');
  SR.ocrRecognizeScannedPdf = async (f, opts) => {
    opts.onPage('PAN ABCDE1234F PAN XYZZZ2222X', 1, 1, { typedText: 'PAN ABCDE1234F' });
    return { ok: true, pagesScanned: 1, totalPages: 1 };
  };
  const scan = await SR.scanFiles([mixed]);
  assert.equal(scan.classes.pan, 2, 'the raster PAN is new content and counts');
});

test('PDF: a raster PAN survives when the OCR fumbles the typed PAN (no class subtraction)', async (t) => {
  // The case class-count subtraction erased: typed layer holds PAN A, the
  // render's raster holds PAN B, and the OCR reads only PAN B. Typed
  // counts 1, OCR counts 1 — subtracting per class produced zero and the
  // scanned identifier was lost. Deduplicating by identity keeps it: the
  // two PANs are different identifiers, so nothing is absorbed.
  t.after(() => { delete SR.ocrRecognizeScannedPdf; });
  const combined = 'q BT /F1 12 Tf (PAN ABCDE1234F) Tj ET Q q 612 0 0 792 0 0 cm /Im0 Do Q';
  const mixed = file('stamp.pdf', [Buffer.concat([
    Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Length ${combined.length} >>\nstream\n${combined}\nendstream\nendobj\n%%EOF\n`),
  ])], 'application/pdf');
  SR.ocrRecognizeScannedPdf = async (f, opts) => {
    // The OCR render sees the typed PAN but fails to recognise it; the
    // raster's PAN B comes through clean.
    opts.onPage('PAN BCDEF2345G', 1, 1, { typedText: 'PAN ABCDE1234F' });
    return { ok: true, pagesScanned: 1, totalPages: 1 };
  };
  const scan = await SR.scanFiles([mixed]);
  assert.equal(scan.classes.pan, 2, 'both PANs are represented — nothing was subtracted away');
  assert.equal(scan.total, 2);
  assert.equal(scan.strongTotal, 2);
});

test('PDF: two same-class identifiers across layers each count', async (t) => {
  // Typed PAN A and raster PAN B are two people, not one number seen
  // twice: distinct identifiers of one class are never removed.
  t.after(() => { delete SR.ocrRecognizeScannedPdf; });
  const combined = 'q BT /F1 12 Tf (PAN ABCDE1234F) Tj ET Q q 612 0 0 792 0 0 cm /Im0 Do Q';
  const mixed = file('stamp.pdf', [Buffer.concat([
    Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Length ${combined.length} >>\nstream\n${combined}\nendstream\nendobj\n%%EOF\n`),
  ])], 'application/pdf');
  SR.ocrRecognizeScannedPdf = async (f, opts) => {
    opts.onPage('PAN BCDEF2345G', 1, 1, { typedText: 'PAN ABCDE1234F' });
    return { ok: true, pagesScanned: 1, totalPages: 1 };
  };
  const scan = await SR.scanFiles([mixed]);
  assert.equal(scan.classes.pan, 2, 'distinct same-class identifiers both count');
});

test('PDF: a repeated identifier is absorbed once per occurrence, not once ever', async (t) => {
  // The typed layer holds PAN A once; the OCR render shows PAN A twice
  // (typed text plus the same PAN in the raster). One rendering is the
  // typed layer's, absorbed; the second is a genuinely new occurrence.
  t.after(() => { delete SR.ocrRecognizeScannedPdf; });
  const combined = 'q BT /F1 12 Tf (PAN ABCDE1234F) Tj ET Q q 612 0 0 792 0 0 cm /Im0 Do Q';
  const mixed = file('stamp.pdf', [Buffer.concat([
    Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Length ${combined.length} >>\nstream\n${combined}\nendstream\nendobj\n%%EOF\n`),
  ])], 'application/pdf');
  SR.ocrRecognizeScannedPdf = async (f, opts) => {
    opts.onPage('PAN ABCDE1234F PAN ABCDE1234F', 1, 1, { typedText: 'PAN ABCDE1234F' });
    return { ok: true, pagesScanned: 1, totalPages: 1 };
  };
  const scan = await SR.scanFiles([mixed]);
  assert.equal(scan.classes.pan, 2, 'the typed occurrence plus the raster occurrence');
});

test('PDF: OCR finds an identifier the text extraction missed', async (t) => {
  // The typed layer holds only an invoice reference; the raster holds the
  // PAN. Extraction saw nothing sensitive; the OCR page must count it.
  t.after(() => { delete SR.ocrRecognizeScannedPdf; });
  const combined = 'q BT /F1 12 Tf (invoice 2026-12-30 ref 4471) Tj ET Q q 612 0 0 792 0 0 cm /Im0 Do Q';
  const mixed = file('stamp.pdf', [Buffer.concat([
    Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Length ${combined.length} >>\nstream\n${combined}\nendstream\nendobj\n%%EOF\n`),
  ])], 'application/pdf');
  SR.ocrRecognizeScannedPdf = async (f, opts) => {
    opts.onPage('PAN BCDEF2345G', 1, 1, { typedText: 'invoice 2026-12-30 ref 4471' });
    return { ok: true, pagesScanned: 1, totalPages: 1 };
  };
  const scan = await SR.scanFiles([mixed]);
  assert.equal(scan.classes.pan, 1, 'the OCR-only identifier counts');
  assert.equal(scan.total, 1);
});

test('PDF: extraction finds an identifier the OCR missed', async (t) => {
  // The raster rendered as noise, but the typed layer's PAN rides along
  // in the page marker. It was already counted from extraction; the OCR
  // page must not lose it — nor add it a second time.
  t.after(() => { delete SR.ocrRecognizeScannedPdf; });
  const combined = 'q BT /F1 12 Tf (PAN ABCDE1234F) Tj ET Q q 612 0 0 792 0 0 cm /Im0 Do Q';
  const mixed = file('stamp.pdf', [Buffer.concat([
    Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Length ${combined.length} >>\nstream\n${combined}\nendstream\nendobj\n%%EOF\n`),
  ])], 'application/pdf');
  SR.ocrRecognizeScannedPdf = async (f, opts) => {
    // OCR read the page as blur; the typed text is what it re-read.
    opts.onPage('.', 1, 1, { typedText: 'PAN ABCDE1234F' });
    return { ok: true, pagesScanned: 1, totalPages: 1 };
  };
  const scan = await SR.scanFiles([mixed]);
  assert.equal(scan.classes.pan, 1, 'the typed PAN counted once, from extraction');
  assert.equal(scan.total, 1);
});

test('PDF: repeated and distinct identifiers across pages count per page', async (t) => {
  // Page 1 typed PAN A (OCR re-reads it, counts once). Page 2 typed PAN A
  // again plus raster PAN B. A appears on two pages — two occurrences;
  // B appears once.
  t.after(() => { delete SR.ocrRecognizeScannedPdf; });
  const page = (text) => `q BT /F1 12 Tf (${text}) Tj ET Q q 612 0 0 792 0 0 cm /Im0 Do Q`;
  const s1 = page('PAN ABCDE1234F');
  const s2 = page('PAN ABCDE1234F');
  const bytes = Buffer.concat([
    Buffer.from('%PDF-1.4\n'),
    Buffer.from(`1 0 obj\n<< /Length ${s1.length} >>\nstream\n${s1}\nendstream\nendobj\n`),
    Buffer.from(`2 0 obj\n<< /Length ${s2.length} >>\nstream\n${s2}\nendstream\nendobj\n%%EOF\n`),
  ]);
  const mixed = file('twice.pdf', [bytes], 'application/pdf');
  SR.ocrRecognizeScannedPdf = async (f, opts) => {
    opts.onPage('PAN ABCDE1234F', 1, 2, { typedText: 'PAN ABCDE1234F' });
    opts.onPage('PAN ABCDE1234F PAN BCDEF2345G', 2, 2, { typedText: 'PAN ABCDE1234F' });
    return { ok: true, pagesScanned: 2, totalPages: 2 };
  };
  const scan = await SR.scanFiles([mixed]);
  assert.equal(scan.classes.pan, 3, 'A on page one, A on page two, B in page two\'s raster');
  assert.equal(scan.total, 3);
  assert.equal(scan.strongTotal, 3);
  assert.equal(scan.strongCounts.pan, 3, 'strong counts stay consistent with totals');
});

test('PDF: page-streaming dedupe keeps strong/total arithmetic consistent', async (t) => {
  // Mixed strengths across pages: every page's dedupe keeps counts and
  // strongCounts in lockstep — strongTotal is always the sum of
  // strongCounts and total the sum of counts, also mid-stream in the
  // partial snapshots.
  t.after(() => { delete SR.ocrRecognizeScannedPdf; });
  const page = (text) => `q BT /F1 12 Tf (${text}) Tj ET Q q 612 0 0 792 0 0 cm /Im0 Do Q`;
  const s = page('statement');
  const bytes = Buffer.concat([
    Buffer.from('%PDF-1.4\n'),
    Buffer.from(`1 0 obj\n<< /Length ${s.length} >>\nstream\n${s}\nendstream\nendobj\n`),
    Buffer.from(`2 0 obj\n<< /Length ${s.length} >>\nstream\n${s}\nendstream\nendobj\n%%EOF\n`),
  ]);
  const mixed = file('stmt.pdf', [bytes], 'application/pdf');
  const partials = [];
  SR.ocrRecognizeScannedPdf = async (f, opts) => {
    opts.onPage('PAN ABCDE1234F acct 1234 5678 9012', 1, 2, { typedText: 'statement' });
    opts.onPage('PAN ABCDE1234F card 4111 1111 1111 1111', 2, 2, { typedText: 'statement' });
    return { ok: true, pagesScanned: 2, totalPages: 2 };
  };
  const scan = await SR.scanFiles([mixed], { onProgress: (snapshot) => partials.push({ ...snapshot.classes, total: snapshot.total, strongTotal: snapshot.strongTotal }) });
  for (const [i, p] of partials.entries()) {
    assert.equal(p.strongTotal <= p.total, true, `partial ${i}: strong never exceeds total`);
  }
  const sums = Object.values(scan.classes).reduce((a, b) => a + b, 0);
  assert.equal(scan.total, sums, 'total is the sum of the class counts');
  const strongSums = Object.values(scan.strongCounts).reduce((a, b) => a + b, 0);
  assert.equal(scan.strongTotal, strongSums, 'strongTotal is the sum of the strongCounts');
  // The second page re-read the first page's PAN? No — separate pages,
  // each occurrence counts: pan 2, bank 1, creditcard 1.
  assert.equal(scan.classes.pan, 2);
  assert.equal(scan.classes.bank, 1);
  assert.equal(scan.classes.creditcard, 1);
});

// ── Strength-preserving merging ───────────────────────────────────────────
//
// A mixed page's OCR render re-reads the typed text around its raster.
// A matched pair is ONE occurrence counted once, with the strongest
// evidence either layer produced: typed weak + OCR strong merges to
// strong, strong + weak stays strong, weak + weak stays weak. Distinct
// occurrences — different values, or a second rendering — keep their own
// strengths. The filler in these fixtures keeps identifiers outside each
// other's 40-char context window, so the layer strengths are exactly the
// ones the scenario names.

test('PDF: a weak typed PAN the OCR reads strongly merges to one strong detection', async (t) => {
  // The acceptance case: extraction read the PAN bare (weak); the OCR
  // render saw the keyword around it (strong). The pair is one
  // occurrence — counted once, promoted to strong, not two detections.
  t.after(() => { delete SR.ocrRecognizeScannedPdf; });
  const combined = 'q BT /F1 12 Tf (BCDEF2345G) Tj ET Q q 612 0 0 792 0 0 cm /Im0 Do Q';
  const mixed = file('cover.pdf', [Buffer.concat([
    Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Length ${combined.length} >>\nstream\n${combined}\nendstream\nendobj\n%%EOF\n`),
  ])], 'application/pdf');
  SR.ocrRecognizeScannedPdf = async (f, opts) => {
    opts.onPage('PAN BCDEF2345G', 1, 1, { typedText: 'BCDEF2345G' });
    return { ok: true, pagesScanned: 1, totalPages: 1 };
  };
  const scan = await SR.scanFiles([mixed]);
  assert.equal(scan.classes.pan, 1, 'one occurrence, not two');
  assert.equal(scan.total, 1);
  assert.equal(scan.strongTotal, 1, 'the OCR layer\'s strong evidence survived the merge');
  assert.equal(scan.strongCounts.pan, 1);
});

test('PDF: a strong typed PAN stays strong when the OCR re-reads it weakly', async (t) => {
  t.after(() => { delete SR.ocrRecognizeScannedPdf; });
  const combined = 'q BT /F1 12 Tf (PAN ABCDE1234F) Tj ET Q q 612 0 0 792 0 0 cm /Im0 Do Q';
  const mixed = file('cover.pdf', [Buffer.concat([
    Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Length ${combined.length} >>\nstream\n${combined}\nendstream\nendobj\n%%EOF\n`),
  ])], 'application/pdf');
  SR.ocrRecognizeScannedPdf = async (f, opts) => {
    opts.onPage('ABCDE1234F', 1, 1, { typedText: 'PAN ABCDE1234F' });
    return { ok: true, pagesScanned: 1, totalPages: 1 };
  };
  const scan = await SR.scanFiles([mixed]);
  assert.equal(scan.classes.pan, 1);
  assert.equal(scan.strongTotal, 1, 'the strong typed side is kept');
  assert.equal(scan.strongCounts.pan, 1);
});

test('PDF: weak reads in both layers stay one weak detection', async (t) => {
  t.after(() => { delete SR.ocrRecognizeScannedPdf; });
  const combined = 'q BT /F1 12 Tf (BCDEF2345G) Tj ET Q q 612 0 0 792 0 0 cm /Im0 Do Q';
  const mixed = file('cover.pdf', [Buffer.concat([
    Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Length ${combined.length} >>\nstream\n${combined}\nendstream\nendobj\n%%EOF\n`),
  ])], 'application/pdf');
  SR.ocrRecognizeScannedPdf = async (f, opts) => {
    opts.onPage('BCDEF2345G', 1, 1, { typedText: 'BCDEF2345G' });
    return { ok: true, pagesScanned: 1, totalPages: 1 };
  };
  const scan = await SR.scanFiles([mixed]);
  assert.equal(scan.classes.pan, 1);
  assert.equal(scan.total, 1);
  assert.equal(scan.strongTotal, 0, 'no layer saw it strong — nothing invented');
});

test('PDF: an extra OCR rendering of one PAN is a second detection with its own strength', async (t) => {
  // The typed layer holds the PAN once (weak); the OCR render shows it
  // twice, once with keyword context (strong) and once without (weak).
  // One pair merges to strong, the extra rendering stands alone as weak:
  // two detections, one strong.
  t.after(() => { delete SR.ocrRecognizeScannedPdf; });
  const combined = 'q BT /F1 12 Tf (BCDEF2345G) Tj ET Q q 612 0 0 792 0 0 cm /Im0 Do Q';
  const mixed = file('twice.pdf', [Buffer.concat([
    Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Length ${combined.length} >>\nstream\n${combined}\nendstream\nendobj\n%%EOF\n`),
  ])], 'application/pdf');
  SR.ocrRecognizeScannedPdf = async (f, opts) => {
    opts.onPage('PAN BCDEF2345G ' + 'x '.repeat(20) + 'BCDEF2345G', 1, 1, { typedText: 'BCDEF2345G' });
    return { ok: true, pagesScanned: 1, totalPages: 1 };
  };
  const scan = await SR.scanFiles([mixed]);
  assert.equal(scan.classes.pan, 2, 'the pair plus the extra rendering');
  assert.equal(scan.total, 2);
  assert.equal(scan.strongTotal, 1, 'the merged pair is strong; the extra rendering stays weak');
});

test('PDF: distinct PANs across layers keep their own strengths', async (t) => {
  // Typed PAN A bare (weak), raster PAN B with context (strong): two
  // occurrences, one strong — nothing is absorbed across identities and
  // no class-wide promotion invents a second strong.
  t.after(() => { delete SR.ocrRecognizeScannedPdf; });
  const combined = 'q BT /F1 12 Tf (ABCDE1234F) Tj ET Q q 612 0 0 792 0 0 cm /Im0 Do Q';
  const mixed = file('two.pdf', [Buffer.concat([
    Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Length ${combined.length} >>\nstream\n${combined}\nendstream\nendobj\n%%EOF\n`),
  ])], 'application/pdf');
  SR.ocrRecognizeScannedPdf = async (f, opts) => {
    opts.onPage('PAN BCDEF2345G', 1, 1, { typedText: 'ABCDE1234F' });
    return { ok: true, pagesScanned: 1, totalPages: 1 };
  };
  const scan = await SR.scanFiles([mixed]);
  assert.equal(scan.classes.pan, 2);
  assert.equal(scan.total, 2);
  assert.equal(scan.strongTotal, 1, 'only the strong OCR occurrence counts as strong');
});

test('PDF: one strong and one weak PAN of the same class merge per occurrence', async (t) => {
  // Typed layer: PAN A strong, PAN B weak. The OCR re-reads only B —
  // strongly. Exactly B's occurrence promotes; A is untouched. No
  // class-wide promotion: the result is two strong, not three.
  t.after(() => { delete SR.ocrRecognizeScannedPdf; });
  const typed = 'PAN ABCDE1234F ' + 'x '.repeat(20) + 'BCDEF2345G';
  const combined = `q BT /F1 12 Tf (${typed}) Tj ET Q q 612 0 0 792 0 0 cm /Im0 Do Q`;
  const mixed = file('sibling.pdf', [Buffer.concat([
    Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Length ${combined.length} >>\nstream\n${combined}\nendstream\nendobj\n%%EOF\n`),
  ])], 'application/pdf');
  SR.ocrRecognizeScannedPdf = async (f, opts) => {
    opts.onPage('PAN BCDEF2345G', 1, 1, { typedText: typed });
    return { ok: true, pagesScanned: 1, totalPages: 1 };
  };
  const scan = await SR.scanFiles([mixed]);
  assert.equal(scan.classes.pan, 2, 'A and B, each counted once');
  assert.equal(scan.total, 2);
  assert.equal(scan.strongTotal, 2, 'A was already strong; B promoted; nothing class-wide');
});

test('PDF: several classes promote independently on one page', async (t) => {
  // Typed PAN and bank account both bare (weak); the OCR render saw the
  // context keywords for both. Each class merges on its own identity.
  t.after(() => { delete SR.ocrRecognizeScannedPdf; });
  const combined = 'q BT /F1 12 Tf (BCDEF2345G 1234 5678 9012) Tj ET Q q 612 0 0 792 0 0 cm /Im0 Do Q';
  const mixed = file('mixed.pdf', [Buffer.concat([
    Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Length ${combined.length} >>\nstream\n${combined}\nendstream\nendobj\n%%EOF\n`),
  ])], 'application/pdf');
  SR.ocrRecognizeScannedPdf = async (f, opts) => {
    opts.onPage('PAN BCDEF2345G acct 1234 5678 9012', 1, 1, { typedText: 'BCDEF2345G 1234 5678 9012' });
    return { ok: true, pagesScanned: 1, totalPages: 1 };
  };
  const scan = await SR.scanFiles([mixed]);
  assert.equal(scan.classes.pan, 1);
  assert.equal(scan.classes.bank, 1);
  assert.equal(scan.total, 2);
  assert.equal(scan.strongCounts.pan, 1, 'the PAN promoted');
  assert.equal(scan.strongCounts.bank, 1, 'the account promoted independently');
  assert.equal(scan.strongTotal, 2);
});

test('PDF: the same PAN on separate pages merges per occurrence', async (t) => {
  // PAN A typed bare on pages 1 and 3 — two occurrences. The OCR reads
  // page 1's copy with keyword context (strong) and page 3's copy bare
  // (weak): exactly one promotion, the other occurrence stays weak.
  t.after(() => { delete SR.ocrRecognizeScannedPdf; });
  const page = (text) => `q BT /F1 12 Tf (${text}) Tj ET Q q 612 0 0 792 0 0 cm /Im0 Do Q`;
  const s1 = page('BCDEF2345G');
  const s2 = page('filler page two');
  const s3 = page('BCDEF2345G');
  const bytes = Buffer.concat([
    Buffer.from('%PDF-1.4\n'),
    Buffer.from(`1 0 obj\n<< /Length ${s1.length} >>\nstream\n${s1}\nendstream\nendobj\n`),
    Buffer.from(`2 0 obj\n<< /Length ${s2.length} >>\nstream\n${s2}\nendstream\nendobj\n`),
    Buffer.from(`3 0 obj\n<< /Length ${s3.length} >>\nstream\n${s3}\nendstream\nendobj\n%%EOF\n`),
  ]);
  const mixed = file('across.pdf', [bytes], 'application/pdf');
  SR.ocrRecognizeScannedPdf = async (f, opts) => {
    opts.onPage('PAN BCDEF2345G', 1, 3, { typedText: 'BCDEF2345G' });
    opts.onPage('nothing on page two', 2, 3, { typedText: 'filler page two' });
    opts.onPage('BCDEF2345G', 3, 3, { typedText: 'BCDEF2345G' });
    return { ok: true, pagesScanned: 3, totalPages: 3 };
  };
  const scan = await SR.scanFiles([mixed]);
  assert.equal(scan.classes.pan, 2, 'two occurrences, one per page');
  assert.equal(scan.total, 2);
  assert.equal(scan.strongTotal, 1, 'only page one\'s occurrence merged to strong');
});

test('PDF: separator-only differences across layers are one occurrence', async (t) => {
  // The typed layer wrote the card number with spaces; the OCR read it
  // with hyphens. Identity folds separators — never digits, letters or
  // check digits — so the pair is one occurrence, and the strongest
  // evidence of the two carries. (Personnummer and hetu keep their
  // century markers out of the fold; the monitor's detection scope never
  // surfaces those classes, so their punctuation-sensitive matching is
  // pinned where identity is defined — the merge-layer tests in
  // pii.test.mjs construct them directly.)
  t.after(() => { delete SR.ocrRecognizeScannedPdf; });
  const combined = 'q BT /F1 12 Tf (4111 1111 1111 1111) Tj ET Q q 612 0 0 792 0 0 cm /Im0 Do Q';
  const mixed = file('card.pdf', [Buffer.concat([
    Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Length ${combined.length} >>\nstream\n${combined}\nendstream\nendobj\n%%EOF\n`),
  ])], 'application/pdf');
  SR.ocrRecognizeScannedPdf = async (f, opts) => {
    opts.onPage('4111-1111-1111-1111', 1, 1, { typedText: '4111 1111 1111 1111' });
    return { ok: true, pagesScanned: 1, totalPages: 1 };
  };
  const scan = await SR.scanFiles([mixed]);
  assert.equal(scan.classes.creditcard, 1, 'one occurrence, not two');
  assert.equal(scan.total, 1);
  assert.equal(scan.strongTotal, 1);
});

test('PDF: promotions land in the partial snapshots and keep the arithmetic', async (t) => {
  // Enforcement and events read the streaming snapshots, so the
  // weak-to-strong promotion must be visible the page it happens — and
  // every snapshot, partial or final, must keep total the sum of the
  // class counts, strongTotal the sum of the strong counts, and each
  // class's strong count at or under its count.
  t.after(() => { delete SR.ocrRecognizeScannedPdf; });
  const page = (text) => `q BT /F1 12 Tf (${text}) Tj ET Q q 612 0 0 792 0 0 cm /Im0 Do Q`;
  const s1 = page('BCDEF2345G');
  const s2 = page('statement page two');
  const bytes = Buffer.concat([
    Buffer.from('%PDF-1.4\n'),
    Buffer.from(`1 0 obj\n<< /Length ${s1.length} >>\nstream\n${s1}\nendstream\nendobj\n`),
    Buffer.from(`2 0 obj\n<< /Length ${s2.length} >>\nstream\n${s2}\nendstream\nendobj\n%%EOF\n`),
  ]);
  const mixed = file('stream.pdf', [bytes], 'application/pdf');
  const partials = [];
  SR.ocrRecognizeScannedPdf = async (f, opts) => {
    opts.onPage('PAN BCDEF2345G', 1, 2, { typedText: 'BCDEF2345G' });
    opts.onPage('nothing personal here', 2, 2, { typedText: 'statement page two' });
    return { ok: true, pagesScanned: 2, totalPages: 2 };
  };
  const scan = await SR.scanFiles([mixed], {
    onProgress: (snap) => partials.push({
      classes: { ...snap.classes },
      strongCounts: { ...snap.strongCounts },
      total: snap.total,
      strongTotal: snap.strongTotal,
    }),
  });
  // Every snapshot — the pre-OCR typed publish, each page, the resolve —
  // keeps the arithmetic in lockstep.
  for (const [i, p] of partials.entries()) {
    const sum = Object.values(p.classes).reduce((a, b) => a + b, 0);
    const strongSum = Object.values(p.strongCounts).reduce((a, b) => a + b, 0);
    assert.equal(p.total, sum, `partial ${i}: total is the sum of the class counts`);
    assert.equal(p.strongTotal, strongSum, `partial ${i}: strongTotal is the sum of the strong counts`);
    for (const [klass, count] of Object.entries(p.classes)) {
      assert.ok((p.strongCounts[klass] || 0) <= count, `partial ${i}: strong never exceeds count for ${klass}`);
    }
  }
  // The promotion is visible mid-stream, not only in the final aggregate:
  // some snapshot past the first page carries pan strong.
  const promoted = partials.some((p) => (p.strongCounts.pan || 0) === 1 && (p.classes.pan || 0) === 1);
  assert.ok(promoted, 'a partial snapshot shows the promoted PAN');
  assert.equal(scan.classes.pan, 1);
  assert.equal(scan.strongCounts.pan, 1, 'the promotion survived to the final aggregate');
  assert.equal(scan.strongTotal, 1);
});

test('PDF: an occurrence strong in extraction stays strong when the page re-scan disagrees', async (t) => {
  // The context-window divergence: the keyword ends page one and the
  // number starts page two, so the whole-document extraction's window
  // spans the page boundary and counts the PAN strong. The host relays
  // page two's own text layer — the number alone, weak — and the OCR
  // render reads it with context, strong. The merge owes a promotion the
  // aggregate cannot pay (the occurrence was already counted strong; no
  // weak slot exists), and the clamp suppresses it: the count must not
  // break and the strong evidence must not double — one detection, one
  // strong, exactly what the document holds.
  t.after(() => { delete SR.ocrRecognizeScannedPdf; });
  const s1 = 'q BT /F1 12 Tf (PAN see over) Tj ET Q';
  const s2 = 'q BT /F1 12 Tf (BCDEF2345G) Tj ET Q q 612 0 0 792 0 0 cm /Im0 Do Q';
  const bytes = Buffer.concat([
    Buffer.from('%PDF-1.4\n'),
    Buffer.from(`1 0 obj\n<< /Length ${s1.length} >>\nstream\n${s1}\nendstream\nendobj\n`),
    Buffer.from(`2 0 obj\n<< /Length ${s2.length} >>\nstream\n${s2}\nendstream\nendobj\n%%EOF\n`),
  ]);
  const mixed = file('across-pages.pdf', [bytes], 'application/pdf');
  const partials = [];
  SR.ocrRecognizeScannedPdf = async (f, opts) => {
    opts.onPage('', 1, 2, { typedText: 'PAN see over' });
    opts.onPage('PAN BCDEF2345G', 2, 2, { typedText: 'BCDEF2345G' });
    return { ok: true, pagesScanned: 2, totalPages: 2 };
  };
  const scan = await SR.scanFiles([mixed], {
    onProgress: (snap) => partials.push({
      pan: snap.classes.pan || 0,
      strongPan: snap.strongCounts.pan || 0,
      total: snap.total,
      strongTotal: snap.strongTotal,
    }),
  });
  assert.equal(scan.classes.pan, 1, 'one occurrence, counted once');
  assert.equal(scan.total, 1);
  assert.equal(scan.strongCounts.pan, 1, 'the extraction\'s strong evidence stands');
  assert.equal(scan.strongTotal, 1, 'the spurious promotion did not double the strong count');
  for (const [i, p] of partials.entries()) {
    assert.ok(p.strongPan <= p.pan, `partial ${i}: strong never exceeds count`);
    assert.equal(p.strongTotal, p.strongPan, `partial ${i}: strongTotal stays the sum of the strong counts`);
    assert.equal(p.total, p.pan, `partial ${i}: total stays the sum of the class counts`);
  }
});

test('PDF: a sibling weak occurrence still promotes alongside the divergence', async (t) => {
  // The same divergence, plus a second PAN the extraction read bare
  // (weak) and the OCR read with context (strong). The clamp has one
  // weak slot for the class; the promotion that takes it must be the
  // legitimate one in effect — whatever the emission order, the net
  // strong count is the truth: PAN A strong (extraction saw it strong,
  // OCR agrees), PAN B promoted weak-to-strong. Two detections, two
  // strong — and the legitimate promotion is never lost to the clamp.
  t.after(() => { delete SR.ocrRecognizeScannedPdf; });
  const page2 = 'BCDEF2345G ' + 'x '.repeat(20) + 'ABCDE1234F';
  const s1 = 'q BT /F1 12 Tf (PAN see over) Tj ET Q';
  const s2 = `q BT /F1 12 Tf (${page2}) Tj ET Q q 612 0 0 792 0 0 cm /Im0 Do Q`;
  const bytes = Buffer.concat([
    Buffer.from('%PDF-1.4\n'),
    Buffer.from(`1 0 obj\n<< /Length ${s1.length} >>\nstream\n${s1}\nendstream\nendobj\n`),
    Buffer.from(`2 0 obj\n<< /Length ${s2.length} >>\nstream\n${s2}\nendstream\nendobj\n%%EOF\n`),
  ]);
  const mixed = file('across-pages-two.pdf', [bytes], 'application/pdf');
  SR.ocrRecognizeScannedPdf = async (f, opts) => {
    opts.onPage('', 1, 2, { typedText: 'PAN see over' });
    opts.onPage('PAN BCDEF2345G ' + 'x '.repeat(20) + 'PAN ABCDE1234F', 2, 2, { typedText: page2 });
    return { ok: true, pagesScanned: 2, totalPages: 2 };
  };
  const scan = await SR.scanFiles([mixed]);
  assert.equal(scan.classes.pan, 2, 'two occurrences, each counted once');
  assert.equal(scan.total, 2);
  assert.equal(scan.strongCounts.pan, 2, 'A strong as extracted; B promoted by the OCR context');
  assert.equal(scan.strongTotal, 2, 'the legitimate promotion landed despite the divergence');
});


test('PDF: a letter with a logo on every page scans fully once the host covers it', async (t) => {
  // Six typed pages, each stream drawing a small letterhead logo: files.js
  // starts the OCR job because streams draw raster, and the host's page
  // accounting (text layers for decorated pages, the classify walk past
  // the stopping rule) reports every page read. Coverage follows it — the
  // letter is not partly unread for its stationery.
  t.after(() => { delete SR.ocrRecognizeScannedPdf; });
  const page = (n) => zlib.deflateSync(Buffer.from(
    `q BT /F1 12 Tf (Meeting notes page ${n} nothing personal) Tj ET Q q 60 0 0 20 480 700 cm /Im0 Do Q`
  ));
  const parts = [Buffer.from('%PDF-1.4\n')];
  for (let n = 1; n <= 6; n++) {
    const body = page(n);
    parts.push(Buffer.from(`${n} 0 obj\n<< /Length ${body.length} >> /Filter /FlateDecode\nstream\n`), body, Buffer.from('\nendstream\nendobj\n'));
  }
  parts.push(Buffer.from('%%EOF\n'));
  const letter = file('letter.pdf', parts, 'application/pdf');
  let jobs = 0;
  SR.ocrRecognizeScannedPdf = async (f, opts) => {
    jobs += 1;
    return { ok: true, pagesScanned: 6, totalPages: 6 };
  };
  const scan = await SR.scanFiles([letter]);
  assert.equal(jobs, 1, 'the raster draws still start the OCR job');
  assert.equal(scan.unscannedFiles, 0, 'the host covered every page');
  assert.equal(scan.scannedBytes, letter.size);
  assert.deepEqual(scan.skipped, {});
});

test('PDF: an inline image beside text keeps the file partly read', async () => {
  // The inline dictionary carries numeric values (/W 10 /H 10): a real
  // inline image. The stream counts as image-bearing, so without an OCR
  // client the raster never passes as read.
  const combined = 'q BT /F1 12 Tf (PAN ABCDE1234F) Tj ET Q BI /W 10 /H 10 /BPC 8 /CS /G /F /AHx ID 00112233445566778899aabbccddeeff EI Q';
  const inline = file('inline.pdf', [Buffer.concat([
    Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Length ${combined.length} >>\nstream\n${combined}\nendstream\nendobj\n%%EOF\n`),
  ])], 'application/pdf');
  const scan = await SR.scanFiles([inline]);
  assert.equal(scan.classes.pan, 1, 'the typed text was read');
  assert.equal(scan.unscannedFiles, 1, 'the inline raster keeps the file from passing as fully read');
  assert.ok(scan.skipped.pdfImageStreams >= 1, 'the inline image is named');
});

test('PDF: a mixed document with an uncompressed image page still triggers OCR', async (t) => {
  t.after(() => { delete SR.ocrRecognizeScannedPdf; });
  const textPage = 'q BT /F1 12 Tf (PAN ABCDE1234F) Tj ET Q';
  const imagePage = 'q 550 0 0 210 0 0 cm /Im0 Do Q';
  const bytes = Buffer.concat([
    Buffer.from('%PDF-1.4\n'),
    Buffer.from('1 0 obj\n<< /Length 40 >> /Filter /FlateDecode\nstream\n'),
    zlib.deflateSync(textPage),
    Buffer.from('\nendstream\nendobj\n'),
    Buffer.from('2 0 obj\n<< /Length 30 >>\nstream\n'),
    Buffer.from(imagePage),
    Buffer.from('\nendstream\nendobj\n%%EOF\n'),
  ]);
  const mixed = file('mixed.pdf', [bytes], 'application/pdf');
  let sawMixed = false;
  SR.ocrRecognizeScannedPdf = async (f, opts) => {
    sawMixed = opts.mixed === true;
    opts.onPage('', 1, 2);
    opts.onPage('PAN BCDEF2345G', 2, 2);
    return { ok: true, pagesScanned: 2, totalPages: 2 };
  };
  const scan = await SR.scanFiles([mixed]);
  assert.equal(sawMixed, true, 'the uncompressed image-only page is recognized as scanned content');
  assert.equal(scan.classes.pan, 2);
  assert.equal(scan.unscannedFiles, 0);
  assert.deepEqual(scan.skipped, {});
});

test('PDF: mixed OCR coverage keeps an unread extraction stream visible', async (t) => {
  t.after(() => { delete SR.ocrRecognizeScannedPdf; });
  const textPage = 'q BT /F1 12 Tf (PAN ABCDE1234F) Tj ET Q';
  const imagePage = 'q 550 0 0 210 0 0 cm /Im0 Do Q';
  const bytes = Buffer.concat([
    Buffer.from('%PDF-1.4\n'),
    Buffer.from('1 0 obj\n<< /Length 40 >> /Filter /FlateDecode\nstream\n'),
    zlib.deflateSync(textPage),
    Buffer.from('\nendstream\nendobj\n'),
    Buffer.from('2 0 obj\n<< /Length 30 >> /Filter /FlateDecode\nstream\n'),
    zlib.deflateSync(imagePage),
    Buffer.from('\nendstream\nendobj\n'),
    Buffer.from('3 0 obj\n<< /Length 4 >>\nstream\n\x00\x01\x02\x03\nendstream\nendobj\n%%EOF\n'),
  ]);
  const mixed = file('mixed.pdf', [bytes], 'application/pdf');
  SR.ocrRecognizeScannedPdf = async (f, opts) => {
    opts.onPage('', 1, 2);
    opts.onPage('PAN BCDEF2345G', 2, 2);
    return { ok: true, pagesScanned: 2, totalPages: 2 };
  };
  const scan = await SR.scanFiles([mixed]);
  assert.equal(scan.classes.pan, 2);
  assert.equal(scan.unscannedFiles, 1, 'the unread stream remains a visible gap');
  assert.equal(scan.skipped.pdfStreamsUnread, 1);
});

test('PDF: a mixed document whose OCR fails keeps the extracted text and the gap', async (t) => {
  t.after(() => { delete SR.ocrRecognizeScannedPdf; });
  const textPage = 'q BT /F1 12 Tf (PAN ABCDE1234F) Tj ET Q';
  const imagePage = 'q 550 0 0 210 0 0 cm /Im0 Do Q';
  const bytes = Buffer.concat([
    Buffer.from('%PDF-1.4\n'),
    Buffer.from('1 0 obj\n<< /Length 40 >> /Filter /FlateDecode\nstream\n'),
    zlib.deflateSync(textPage),
    Buffer.from('\nendstream\nendobj\n'),
    Buffer.from('2 0 obj\n<< /Length 40 >> /Filter /FlateDecode\nstream\n'),
    zlib.deflateSync(imagePage),
    Buffer.from('\nendstream\nendobj\n%%EOF\n'),
  ]);
  const mixed = file('mixed.pdf', [bytes], 'application/pdf');
  SR.ocrRecognizeScannedPdf = async (f, opts) => {
    opts.onPage('', 1, 2);
    const err = new Error('ocr: timed out');
    err.pagesRead = 1;
    err.totalPages = 2;
    throw err;
  };
  const scan = await SR.scanFiles([mixed]);
  assert.equal(scan.classes.pan, 1, 'the typed page was still counted');
  assert.equal(scan.unscannedFiles, 1);
  assert.equal(scan.scannedBytes, Math.round(mixed.size / 2));
  assert.deepEqual(scan.skipped, { ocrFailed: 1, pdfPagesUnread: 1 });
});

test('PDF: pages the stopping rule never reached shrink coverage visibly', async (t) => {
  t.after(() => { delete SR.ocrRecognizeScannedPdf; });
  const imageOp = Buffer.from('q 100 0 0 100 10 10 cm /Im1 Do Q');
  const f = pdf(imageOp, { noFilter: true });
  // The rule stopped after three of eight pages (identifiers on 1, two
  // clean pages in a row after).
  SR.ocrRecognizeScannedPdf = async (file, opts) => {
    opts.onPage('PAN ABCDE1234F', 1, 8);
    opts.onPage('nothing on this page', 2, 8);
    opts.onPage('nothing here either', 3, 8);
    return { ok: true, pagesScanned: 3, totalPages: 8 };
  };
  const scan = await SR.scanFiles([f]);
  assert.equal(scan.unscannedFiles, 1, 'five unread pages keep the file visibly unscanned');
  assert.equal(scan.scannedBytes, Math.round((f.size * 3) / 8), 'coverage is the fraction actually read');
  assert.deepEqual(scan.skipped, { pdfPagesUnread: 5 });
  assert.equal(scan.total, 1, 'what the three pages held was still counted');
});

test('PDF: a job that dies mid-document keeps the pages it already read', async (t) => {
  t.after(() => { delete SR.ocrRecognizeScannedPdf; });
  const imageOp = Buffer.from('q 100 0 0 100 10 10 cm /Im1 Do Q');
  const f = pdf(imageOp, { noFilter: true });
  // Two pages streamed in, then the client gave up (its liveness timeout
  // fires as a rejection carrying what arrived). The identifiers of the
  // read pages must survive; the unread remainder stays honestly unscanned.
  SR.ocrRecognizeScannedPdf = async (file, opts) => {
    opts.onPage('PAN ABCDE1234F', 1, 8);
    opts.onPage('PAN BCDEF2345G', 2, 8);
    const err = new Error('ocr: timed out');
    err.pagesRead = 2;
    err.totalPages = 8;
    throw err;
  };
  const scan = await SR.scanFiles([f]);
  assert.equal(scan.total, 2, 'both streamed pages were counted (summed, not max-merged)');
  assert.equal(scan.classes.pan, 2);
  assert.equal(scan.unscannedFiles, 1);
  assert.equal(scan.scannedBytes, Math.round((f.size * 2) / 8));
  assert.deepEqual(scan.skipped, { ocrFailed: 1, pdfPagesUnread: 6 });
});

test('PDF: page counts reach onProgress while the job is still running', async (t) => {
  t.after(() => { delete SR.ocrRecognizeScannedPdf; });
  const imageOp = Buffer.from('q 100 0 0 100 10 10 cm /Im1 Do Q');
  const f = pdf(imageOp, { noFilter: true });
  let resolved = false;
  SR.ocrRecognizeScannedPdf = async (file, opts) => {
    opts.onPage('PAN ABCDE1234F', 1, 3);
    opts.onPage('nothing on page two', 2, 3);
    await new Promise((r) => setTimeout(r, 20)); // the job keeps the scan waiting
    resolved = true;
    opts.onPage('nothing on page three', 3, 3);
    return { ok: true, pagesScanned: 3, totalPages: 3 };
  };
  const progress = [];
  const scan = await SR.scanFiles([f], {
    onProgress: (snap) => progress.push({
      resolved,
      pan: snap.classes.pan || 0,
      total: snap.total,
      scannedBytes: snap.scannedBytes,
      pending: snap.pendingFiles,
    }),
  });
  const third = Math.round(f.size / 3);
  const seen = progress.filter((p) => p.pan >= 1);
  assert.ok(seen.length >= 1, 'the page with the identifier surfaced through onProgress');
  assert.equal(seen[0].resolved, false, 'it surfaced while the OCR job was still running');
  assert.equal(seen[0].scannedBytes, third, 'coverage is the fraction of pages read so far');
  assert.equal(seen[0].pending, 1, 'the in-flight file still counts as pending');
  // The aggregate merges the file's result exactly once at resolve: three
  // per-page snapshots must not triple the counts.
  assert.equal(scan.total, 1);
  assert.equal(scan.classes.pan, 1);
  assert.equal(scan.scannedBytes, f.size, 'the final aggregate counts the whole file once');
});

test('PDF: a failed scanned-PDF job is a counted ocr failure, never silent', async (t) => {
  t.after(() => { delete SR.ocrRecognizeScannedPdf; });
  const imageOp = Buffer.from('q 100 0 0 100 10 10 cm /Im1 Do Q');
  SR.ocrRecognizeScannedPdf = async () => { throw new Error('pdf: open: encrypted'); };
  const scan = await SR.scanFiles([pdf(imageOp, { noFilter: true })]);
  assert.equal(scan.unscannedFiles, 1);
  assert.equal(scan.scannedBytes, 0);
  assert.deepEqual(scan.skipped, { ocrFailed: 1 });
  assert.equal(scan.total, 0);
});

test('PDF: kerned text split across TJ/Tj chunks is joined without spaces (P2-10)', async () => {
  const tj = Buffer.from('BT [(PAN ) -12 (ABCDE) 8 (1234F)] TJ ET');
  const scan = await SR.scanFiles([pdf(tj)]);
  assert.equal(scan.classes.pan, 1, 'TJ kerning does not split the PAN');

  const separate = Buffer.from('BT (mail x@) Tj (y.com) Tj ET');
  const mail = await SR.scanFiles([pdf(separate)]);
  assert.equal(mail.classes.email, 1, 'adjacent Tj on one line concatenates');
});

test('PDF: text positioned piece by piece on one baseline is joined', async () => {
  // Many generators emit one Td/Tm per glyph or word with zero vertical
  // movement; flushing on every positioning operator split identifiers.
  // The move advances by the piece's estimated width (9 chars x 0.5 x 10pt),
  // so the pieces sit end to end as a real generator lays them out.
  const td = Buffer.from('BT 72 720 Td (PAN ABCDE) Tj 45 0 Td (1234F) Tj ET');
  const tdScan = await SR.scanFiles([pdf(td)]);
  assert.equal(tdScan.classes.pan, 1, 'Td with ty=0 continues the line');

  const tm = Buffer.from(
    'BT 1 0 0 1 72 720 Tm (mail x@) Tj 1 0 0 1 100 720 Tm (y.com) Tj ET'
  );
  const tmScan = await SR.scanFiles([pdf(tm)]);
  assert.equal(tmScan.classes.email, 1, 'Tm on the same baseline continues the line');

  // A vertical move is still a line boundary: identifiers must not fuse
  // across lines.
  const lines = Buffer.from('BT 72 720 Td (ABCDE) Tj 0 -14 Td (1234F) Tj ET');
  const lineScan = await SR.scanFiles([pdf(lines)]);
  assert.equal(lineScan.classes.pan, undefined, 'lines are still separated');
});

test('PDF: separately positioned table columns are also scanned separated, recovering matches', async () => {
  // A PAN in one column and a city in the next are on the same baseline;
  // gluing them produces ABCDE1234FMumbai, which no longer matches. The
  // separated variant recovers the PAN (and the count is not doubled).
  const cols = Buffer.from('BT 72 720 Td (PAN ABCDE1234F) Tj 180 0 Td (Mumbai) Tj ET');
  const pan = await SR.scanFiles([pdf(cols)]);
  assert.equal(pan.classes.pan, 1, 'the column boundary does not hide the PAN');
  assert.equal(pan.total, 1, 'joined and separated matches are merged per class, not summed');

  const mail = Buffer.from('BT 1 0 0 1 72 720 Tm (mail x@y.com) Tj 1 0 0 1 200 720 Tm (Pune) Tj ET');
  const mailScan = await SR.scanFiles([pdf(mail)]);
  assert.equal(mailScan.classes.email, 1, 'an email followed by another column still matches');

  // Piecewise glyph positioning is still recovered by the joined variant.
  // Each move matches the piece's estimated advance (3 and 6 chars x 0.5
  // x 10pt), so the pieces sit end to end.
  const glyphs = Buffer.from('BT 72 720 Td (ABC) Tj 15 0 Td (DE1234) Tj 30 0 Td (F) Tj ET');
  const glyphScan = await SR.scanFiles([pdf(glyphs)]);
  assert.equal(glyphScan.classes.pan, 1, 'glyph-by-glyph positioning still matches via the joined text');
});

test('PDF: neighbouring number columns never fuse into one number', async () => {
  // The digit patterns allow separators between digits, so a space-joined
  // "98765 43210" (and the glued "9876543210") both match a mobile. Under
  // a block rule that false positive can clear a file input wrongly: each
  // positioned piece is its own unit, and the joined variant only glues
  // pieces within about one font size of each other — a 60-unit column gap
  // is far wider, so the two numbers never fuse.
  const cols = Buffer.from('BT 72 720 Td (98765) Tj 60 0 Td (43210) Tj ET');
  const scan = await SR.scanFiles([pdf(cols)]);
  assert.equal(scan.classes.mobile, undefined, 'two number columns are not one mobile');
  assert.equal(scan.total, 0, 'no identifier is invented from adjacent columns');

  // A number genuinely split across pieces by kerning inside one show run
  // is still one number: the joined variant keeps those glued.
  const kerned = Buffer.from('BT [(9876) -20 (543210)] TJ ET');
  const kernedScan = await SR.scanFiles([pdf(kerned)]);
  assert.equal(kernedScan.classes.mobile, 1, 'kerning-split digits still match');

  // A single column holding one mobile still matches in both variants.
  const one = Buffer.from('BT 72 720 Td (call 9876543210) Tj 60 0 Td (office) Tj ET');
  const oneScan = await SR.scanFiles([pdf(one)]);
  assert.equal(oneScan.classes.mobile, 1, 'a real mobile in one column is found');
});

test('PDF: numbers placed one digit at a time are still one number', async () => {
  // Generators that position each character separately (one Td per glyph)
  // must not shred identifiers into per-digit units: the pieces sit about
  // one character width apart — well inside one font size — so the joined
  // variant glues them. Under a block rule a shredded mobile/Aadhaar would
  // never fire, while the PDF still reports as scanned.
  const perTd = (s) => s.split('').map((c) => `(${c}) Tj 5 0 Td `).join('');

  const mobile = Buffer.from(`BT /F1 10 Tf 72 720 Td ${perTd('9876543210')}ET`);
  const mScan = await SR.scanFiles([pdf(mobile)]);
  assert.equal(mScan.classes.mobile, 1, 'a mobile placed one digit per Td matches');

  const aadhaar = Buffer.from(`BT /F1 10 Tf 72 720 Td ${perTd('234567890124')}ET`);
  const aScan = await SR.scanFiles([pdf(aadhaar)]);
  assert.equal(aScan.classes.aadhaar, 1, 'an Aadhaar placed one digit per Td matches');

  const pan = Buffer.from(`BT /F1 10 Tf 72 720 Td ${perTd('ABCDE1234F')}ET`);
  const pScan = await SR.scanFiles([pdf(pan)]);
  assert.equal(pScan.classes.pan, 1, 'a PAN placed one character per Td matches');
});

test('PDF: pieces shown without a move between them accumulate their widths', async () => {
  // (ABCD) Tj (E) Tj with no positioning operator between: the run's
  // estimated end must count all five characters, not just the last one —
  // otherwise the next move is judged against a gap that isn't there and
  // splits the PAN.
  const content = Buffer.from('BT /F1 10 Tf 72 720 Td (ABCD) Tj (E) Tj 30 0 Td (1234F) Tj ET');
  const scan = await SR.scanFiles([pdf(content)]);
  assert.equal(scan.classes.pan, 1, 'the run accumulates across consecutive shows');
});

test('PDF: number columns drawn right to left do not fuse', async () => {
  // An RTL layout places the next column to the left, so the gap is a
  // large negative number. The magnitude counts in both directions: two
  // number cells far apart are separate columns, never one number.
  const content = Buffer.from('BT /F1 10 Tf 72 720 Td (98765) Tj -60 0 Td (43210) Tj ET');
  const scan = await SR.scanFiles([pdf(content)]);
  assert.equal(scan.classes.mobile, undefined, 'RTL number columns are not one mobile');
  assert.equal(scan.total, 0, 'no identifier is invented from RTL columns');
});

test('PDF: two moves in a row still measure the column gap', async () => {
  // Consecutive positioning operators with no text between them: the end
  // position must survive the moves, so the gap is the total displacement
  // from the last text — not "no gap" because the first move cleared it.
  // Otherwise two number cells 60 units apart merge into a false mobile.
  const content = Buffer.from('BT /F1 10 Tf 72 720 Td (98765) Tj 30 0 Td 30 0 Td (43210) Tj ET');
  const scan = await SR.scanFiles([pdf(content)]);
  assert.equal(scan.classes.mobile, undefined, 'two moves in a row do not hide the column gap');
  assert.equal(scan.total, 0, 'no identifier is invented from the merged columns');
});

test('PDF: opaque glyph-ID extraction is reported unscanned, not covered (P2-10)', async () => {
  // Glyph IDs with no usable text mapping: control bytes, not human text.
  const glyphs = Buffer.from('BT <00010002000300040005000600070008> Tj ET');
  const scan = await SR.scanFiles([pdf(glyphs)]);
  assert.equal(scan.total, 0);
  assert.equal(scan.scannedBytes, 0, 'no coverage claimed');
  assert.equal(scan.unscannedFiles, 1, 'under-coverage is visible');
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
    skipped: {},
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

// ---- 1c-9: the remaining scan-budget scopes -----------------------------

test('a stream past the decompression cap is cancelled, not left inflating', async () => {
  // The cap throw used to leave the pipe running: the reader kept pulling
  // the bomb through DecompressionStream in the background, so the cap
  // bounded memory but not the CPU. Spy on getReader to observe that the
  // breach path now cancels the pump.
  const realGetReader = ReadableStream.prototype.getReader;
  let cancels = 0;
  ReadableStream.prototype.getReader = function (...args) {
    const r = realGetReader.apply(this, args);
    const realCancel = r.cancel.bind(r);
    r.cancel = (...a) => { cancels++; return realCancel(...a); };
    return r;
  };
  try {
    // 64 MB of zeros deflate to ~64 KB (method 8): the reader's stream cap
    // is 8 MB, so the inflate breaches and must cancel its pump.
    const bombDocx = office('bomb.docx', [
      { name: '[Content_Types].xml', data: Buffer.from('<?xml version="1.0"?><Types/>') },
      { name: 'word/document.xml', data: Buffer.alloc(64 * 1024 * 1024) },
    ], DOCX_TYPE);
    const scan = await SR.scanFiles([bombDocx]);
    assert.ok(cancels >= 1, 'the breached reader was cancelled');
    assert.equal(scan.total, 0, 'the bomb yielded no scanned text');
    assert.equal(scan.unscannedFiles, 1, 'and it is visible as unscanned');
    assert.equal(scan.kinds['bomb.docx'], 'docx');
  } finally {
    ReadableStream.prototype.getReader = realGetReader;
  }
});

test('submissions are bounded by a file cap, and the loss is visible', async () => {
  // 300 tiny CSVs, every one scannable and far under the byte budget: the
  // file cap is what stops the loop, and the files it stopped count as
  // unscanned rather than vanishing.
  const files = [];
  for (let i = 0; i < 300; i++) files.push(file(`f${i}.csv`, [`id,pan\n${i},ABCDE1234F\n`]));
  const scan = await SR.scanFiles(files);
  assert.equal(Object.keys(scan.kinds).length, SR.MAX_SCAN_FILES, 'only capped-count files were attempted');
  assert.equal(scan.unscannedFiles, files.length - SR.MAX_SCAN_FILES, 'the rest are visible as unscanned');
  assert.ok(scan.total > 0, 'the scanned files still contribute');
  assert.equal(scan.bytes, files.reduce((n, f) => n + f.size, 0), 'every file is counted in bytes');
  // The cap is opt-overridable for callers that know better.
  const wide = await SR.scanFiles(files.slice(0, 5), { maxFiles: 2 });
  assert.equal(Object.keys(wide.kinds).length, 2);
  assert.equal(wide.unscannedFiles, 3);
});

test('files past the byte budget count as unscanned, not invisible', async () => {
  const a = file('a.txt', ['x'.repeat(4 * 1024 * 1024)]);
  const b = file('b.txt', ['y'.repeat(4 * 1024 * 1024)]);
  const c = file('c.txt', ['PAN ABCDE1234F']);
  const scan = await SR.scanFiles([a, b, c]);
  assert.equal(scan.scannedBytes, SR.SCAN_LIMIT, 'a fills 4 MB, b the last 1 MB');
  assert.equal(scan.unscannedFiles, 1, 'c was never attempted and is reported');
  assert.equal(scan.total, 0);
});

test('encrypted container entries are skipped and the decision is recorded', async () => {
  // General-purpose bit 0 marks ciphertext; the reader must not inflate it
  // (garbage output would get scanned as document text) and must say so.
  const mixed = office('mixed.docx', [
    { name: '[Content_Types].xml', data: Buffer.from('<?xml version="1.0"?><Types/>') },
    { name: 'word/document.xml', data: Buffer.from('<w:t>PAN ABCDE1234F</w:t>'), flag: 1 },
    { name: 'word/header1.xml', data: Buffer.from('<w:t>account 123456789012</w:t>') },
  ], DOCX_TYPE);
  const scan = await SR.scanFiles([mixed]);
  assert.equal(scan.classes.bank, 1, 'the readable part was still scanned');
  assert.ok(!scan.classes.pan, 'the encrypted part was not scanned as text');
  assert.equal(scan.skipped.encrypted, 1, 'the skip is recorded');
  assert.equal(scan.unscannedFiles, 0, 'partial coverage is not under-coverage');

  const all = office('locked.docx', [
    { name: '[Content_Types].xml', data: Buffer.from('<?xml version="1.0"?><Types/>') },
    { name: 'word/document.xml', data: Buffer.from('<w:t>PAN ABCDE1234F</w:t>'), flag: 1 },
  ], DOCX_TYPE);
  const locked = await SR.scanFiles([all]);
  assert.equal(locked.total, 0);
  assert.equal(locked.unscannedFiles, 1, 'nothing readable: under-coverage is visible');
  assert.equal(locked.skipped.encrypted, 1);
});

test('ZIP64 containers are read through their 64-bit EOCD', async () => {
  // Sentinels in the classic EOCD (0xFFFF / 0xFFFFFFFF) used to be walked
  // as literal values; the locator's ZIP64 record carries the real ones.
  const z = office('big.docx', [
    { name: '[Content_Types].xml', data: Buffer.from('<?xml version="1.0"?><Types/>') },
    { name: 'word/document.xml', data: Buffer.from('<w:t>PAN ABCDE1234F</w:t>') },
  ], DOCX_TYPE);
  const z64file = file('big.docx', [zip64([
    { name: '[Content_Types].xml', data: Buffer.from('<?xml version="1.0"?><Types/>') },
    { name: 'word/document.xml', data: Buffer.from('<w:t>PAN ABCDE1234F</w:t>') },
  ])], DOCX_TYPE);
  const plain = await SR.scanFiles([z]);
  const z64 = await SR.scanFiles([z64file]);
  assert.deepEqual({ ...z64.classes }, { ...plain.classes }, 'ZIP64 reads the same parts');
  assert.equal(z64.classes.pan, 1);
  assert.equal(z64.scannedBytes, z64.bytes);
});

test('the scan byte budget is charged even when extraction yields no text (P1-10)', async () => {
  // Near-cap-like image-only PDFs and empty-container docx: each is read
  // (or decompressed) but yields no text. They must still consume the
  // budget, or hundreds could be processed for free.
  const unreadablePdf = (n) => {
    const pad = Buffer.alloc(1024 * 1024, 0x41);
    const body = Buffer.concat([Buffer.from('%PDF-1.4\n%'), pad, Buffer.from('\n%%EOF\n')]);
    return new File([body], `scan${n}.pdf`, { type: 'application/pdf' });
  };
  const files = [unreadablePdf(1), unreadablePdf(2), unreadablePdf(3), unreadablePdf(4), unreadablePdf(5), unreadablePdf(6)];
  let reads = 0;
  const spy = files.map((f) => {
    const orig = f.arrayBuffer.bind(f);
    f.arrayBuffer = (...a) => { reads++; return orig(...a); };
    return f;
  });
  const scan = await SR.scanFiles(spy);
  assert.ok(reads <= 5, `at most the byte budget's worth of files were read, got ${reads}`);
  assert.equal(scan.scannedBytes, 0);
  assert.equal(scan.unscannedFiles, files.length, 'every file is reported unscanned');
  assert.equal(scan.kinds['scan6.pdf'], 'pdf');
  assert.equal(scan.bytes, files.reduce((n, f) => n + f.size, 0));

  // Binary-looking text files are read to the cap, so they consume it too.
  const binary = Buffer.from(Array.from({ length: 1024 * 1024 }, (_, i) => (i % 2 ? 1 : 65)));
  const bt = [0, 1, 2, 3, 4, 5].map((n) => file(`bin${n}.txt`, [binary]));
  const bscan = await SR.scanFiles(bt);
  assert.equal(bscan.unscannedFiles, bt.length);
  assert.equal(bscan.scannedBytes, 0);
});

test('a file named __proto__ becomes an own key of kinds, not prototype surgery', async () => {
  const scan = await SR.scanFiles([file('__proto__', ['PAN ABCDE1234F'], 'text/plain')]);
  assert.ok(Object.getOwnPropertyNames(scan.kinds).includes('__proto__'));
  assert.equal(scan.kinds.__proto__, 'text');
  assert.equal(Object.getPrototypeOf(scan.kinds), Object.prototype, 'the aggregate prototype is untouched');
});

// ---- OCR images ----------------------------------------------------------
//
// This file's process deliberately does NOT load src/ocr.js, so the tests
// above pin the fallback: with no OCR client, images stay size-only by
// design and are not counted as misses. These tests inject a stub for the
// one seam files.js uses (SR.ocrRecognizeImage) and pin the wiring and the
// coverage semantics around it: a read image is scanned like a document,
// an image whose OCR failed is reported — never claimed clean — and the
// image path never spends the text byte budget.

function withOcr(stub, run) {
  const saved = SR.ocrRecognizeImage;
  SR.ocrRecognizeImage = stub;
  return run().finally(() => {
    if (saved === undefined) delete SR.ocrRecognizeImage;
    else SR.ocrRecognizeImage = saved;
  });
}

const pngFile = (name, size) => file(name, [Buffer.alloc(size, 7)], 'image/png');

test('an image the OCR reads is scanned like a document', async () => {
  const png = pngFile('scan.png', 64);
  const scan = await withOcr(async () => ({ text: 'PAN ABCDE1234F' }), () => SR.scanFiles([png]));
  assert.equal(scan.classes.pan, 1);
  assert.equal(scan.strongCounts.pan, 1, 'context keywords survive OCR text');
  assert.equal(scan.scannedBytes, png.size);
  assert.equal(scan.unscannedFiles, 0);
  assert.equal(scan.kinds['scan.png'], 'image');
});

test('OCR ran and found no text: scanned, not unscanned', async () => {
  // A photograph of a person is a successful scan with zero matches — the
  // distinction from "could not process" is the whole point.
  const png = pngFile('photo.png', 64);
  const scan = await withOcr(async () => ({ text: '' }), () => SR.scanFiles([png]));
  assert.equal(scan.total, 0);
  assert.equal(scan.scannedBytes, png.size);
  assert.equal(scan.unscannedFiles, 0);
  assert.deepEqual(scan.skipped, {});
});

test('a failed OCR is reported unscanned, never claimed clean', async () => {
  const png = pngFile('undecodable.png', 64);
  const scan = await withOcr(
    async () => { throw new Error('ocr: no image decoder'); },
    () => SR.scanFiles([png])
  );
  assert.equal(scan.total, 0);
  assert.equal(scan.scannedBytes, 0);
  assert.equal(scan.unscannedFiles, 1, 'the image was expected to be scanned');
  assert.equal(scan.skipped.ocrFailed, 1, 'the reason survives next to the count');
  assert.equal(scan.kinds['undecodable.png'], 'image');
});

test('images never spend the text byte budget', async () => {
  const a = file('a.csv', ['x'.repeat(3 * 1024 * 1024)]);
  const png = pngFile('shot.png', 2 * 1024 * 1024);
  const b = file('b.csv', ['y'.repeat(1024 * 1024) + ' PAN ABCDE1234F\n']);
  const scan = await withOcr(async () => ({ text: 'PAN ABCDE1234F' }), () => SR.scanFiles([a, png, b]));
  assert.equal(scan.classes.pan, 2, 'the image and the budget-persistent CSV both scanned');
  assert.equal(scan.scannedBytes, a.size + png.size + b.size, 'every scanned file reports its bytes');
  assert.equal(scan.unscannedFiles, 0);
});

test('the file cap applies to images too', async () => {
  const imgs = [pngFile('a.png', 16), pngFile('b.png', 16), pngFile('c.png', 16)];
  const scan = await withOcr(async () => ({ text: '' }), () => SR.scanFiles(imgs, { maxFiles: 2 }));
  assert.equal(Object.keys(scan.kinds).length, 2);
  assert.equal(scan.unscannedFiles, 1, 'the third image was never attempted and is visible');
});

test('SVG stays size-only even with an OCR client', async () => {
  // An SVG is a text format carrying markup, not pixels: rendering it to
  // OCR the drawn page while ignoring text it carries as XML is the wrong
  // trade — it was never promised as scannable.
  const svg = file('vector.svg', [Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')], 'image/svg+xml');
  const scan = await withOcr(async () => ({ text: 'PAN ABCDE1234F' }), () => SR.scanFiles([svg]));
  assert.equal(scan.total, 0);
  assert.equal(scan.scannedBytes, 0);
  assert.equal(scan.unscannedFiles, 0);
  assert.equal(scan.kinds['vector.svg'], 'unscanned');
});

// ---- progress snapshots (2026-12-21 recheck item 1) ----------------------
//
// A caller that cannot wait for the whole scan — the upload's overall time
// budget, a page that is closing — reports from the latest snapshot and
// must count the files the scan never reached as unscanned. These tests pin
// the snapshot cadence and the pendingFiles arithmetic.

test('progress snapshots expose pending files as the scan runs', async () => {
  const snapshots = [];
  const imgs = [pngFile('a.png', 16), pngFile('b.png', 16), pngFile('c.png', 16)];
  const scan = await withOcr(
    () => new Promise((resolve) => setTimeout(() => resolve({ text: '' }), 5)),
    () => SR.scanFiles(imgs, { onProgress: (s) => snapshots.push(s) })
  );
  assert.equal(scan.unscannedFiles, 0);
  assert.deepEqual(
    snapshots.map((s) => s.pendingFiles),
    [3, 2, 1, 0],
    'one snapshot before the loop, one per resolved file'
  );
  assert.equal(snapshots[0].bytes, imgs.reduce((n, f) => n + f.size, 0), 'bytes are known from the start');
  // Snapshots are copies: an earlier one is not mutated by later files.
  assert.deepEqual(snapshots[0].classes, {});
  const final = await withOcr(async () => ({ text: 'PAN ABCDE1234F' }), () => SR.scanFiles(imgs));
  assert.equal(final.classes.pan, 3, 'the aggregate itself is unchanged by the progress feature');
});

test('cap-skipped files resolve as pending, too', async () => {
  const snapshots = [];
  const imgs = [pngFile('a.png', 16), pngFile('b.png', 16), pngFile('c.png', 16)];
  const scan = await withOcr(
    async () => ({ text: '' }),
    () => SR.scanFiles(imgs, { maxFiles: 1, onProgress: (s) => snapshots.push(s) })
  );
  assert.equal(scan.unscannedFiles, 2);
  assert.deepEqual(snapshots.map((s) => s.pendingFiles), [3, 2, 1, 0], 'cap-skips are resolutions');
  assert.equal(snapshots[2].unscannedFiles, 1, 'the first cap-skip is visible in its snapshot');
});

test('images with no OCR client are never pending (the fallback is preserved)', async () => {
  // No SR.ocrRecognizeImage: images are unscanned by design, not an
  // unscanned count — a caller stopping early must not bill them as pending.
  const snapshots = [];
  await SR.scanFiles([pngFile('a.png', 16)], { onProgress: (s) => snapshots.push(s) });
  assert.deepEqual(snapshots.map((s) => s.pendingFiles), [0]);
});
