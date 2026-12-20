/*
 * Shadow AI Monitor — on-device file content scanning.
 *
 * Reads the contents of text-like uploads (and best-effort PDF text) at the
 * moment of submission, counts identifier classes with the shared engine,
 * and discards everything. Nothing is stored; only per-class counts reach
 * the event, like pastes.
 *
 * Limits: at most SR.SCAN_LIMIT bytes per submission are scanned (larger
 * text files are scanned up to the cap; larger PDFs are size-only), at most
 * SR.MAX_SCAN_FILES files are attempted per submission, and decompression
 * is capped to bound zip bombs — both for PDF streams and for Office Open
 * XML parts; a stream past its cap is CANCELLED, not merely abandoned, so
 * the bomb stops inflating. Extraction is best-effort: image-only or
 * encrypted PDFs and containers with no readable text yield nothing and
 * fall back to size-only reporting — `unscannedFiles` on the aggregate
 * makes that visible instead of silent. Inside a container the decisions
 * are explicit and recorded: ZIP64 archives are read through their 64-bit
 * EOCD, encrypted entries are never inflated (counted in `skipped`), and
 * files beyond either cap count as unscanned when their kind is one the
 * scan would have read. Images, archives, legacy binary office formats
 * (.doc/.xls/.ppt) and UTF-16 text stay size-only.
 */
(function () {
  'use strict';
  const SR = (globalThis.SR = globalThis.SR || {});

  SR.SCAN_LIMIT = 5 * 1024 * 1024; // bytes scanned per submission
  // Files attempted per submission (1c-9). The byte budget bounds what is
  // read; this bounds the per-file overhead (a read + a container walk per
  // file) so a pathological submission — thousands of one-byte files —
  // cannot turn the scan into an unbounded loop in the page. Generous
  // against real submissions (form multi-file, email attachments: tens).
  SR.MAX_SCAN_FILES = 256;

  const TEXT_EXTENSIONS = new Set([
    'txt', 'text', 'csv', 'tsv', 'json', 'md', 'markdown', 'log', 'xml',
    'html', 'htm', 'yaml', 'yml', 'ini', 'cfg', 'conf', 'env', 'sql',
    'js', 'mjs', 'cjs', 'ts', 'jsx', 'tsx', 'py', 'rb', 'php', 'java',
    'kt', 'swift', 'c', 'h', 'cpp', 'cs', 'go', 'rs', 'sh', 'bash', 'ps1',
    'css', 'scss', 'toml', 'properties', 'srt', 'vtt', 'rtf',
  ]);

  function extensionOf(name) {
    const m = /\.([A-Za-z0-9]+)$/.exec(String(name || ''));
    return m ? m[1].toLowerCase() : '';
  }

  function kindOf(file) {
    const type = String(file.type || '');
    const ext = extensionOf(file.name);
    if (type === 'application/pdf' || ext === 'pdf') return 'pdf';
    if (
      type === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ||
      ext === 'docx' || ext === 'docm'
    ) return 'docx';
    if (
      type === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' ||
      ext === 'xlsx' || ext === 'xlsm'
    ) return 'xlsx';
    if (
      type === 'application/vnd.openxmlformats-officedocument.presentationml.presentation' ||
      ext === 'pptx' || ext === 'pptm'
    ) return 'pptx';
    if (type.startsWith('text/')) return 'text';
    if (TEXT_EXTENSIONS.has(ext)) return 'text';
    return null; // images, archives, legacy binary office formats, unknown: size-only
  }

  // Heuristic binary check: near-random bytes decode to control characters.
  function looksBinary(text) {
    const n = Math.min(text.length, 8192);
    let bad = 0;
    for (let i = 0; i < n; i++) {
      const c = text.charCodeAt(i);
      if (c < 9 || (c > 13 && c < 32)) bad++;
    }
    return n > 0 && bad / n > 0.02;
  }

  function latin1(bytes) {
    return new TextDecoder('latin1').decode(bytes);
  }

  function utf8(bytes) {
    return new TextDecoder('utf-8').decode(bytes);
  }

  // Decompress one zlib (RFC 1950) stream — PDF FlateDecode. Rejects past
  // the per-stream cap so a decompression bomb cannot run away.
  async function inflate(bytes, cap) {
    if (typeof DecompressionStream === 'undefined') throw new Error('no DecompressionStream');
    const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate')).getReader();
    const parts = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > cap) {
        // Cancel the pump before giving up (1c-9): without cancel, the pipe
        // keeps inflating the rest of the stream in the background and the
        // cap would bound memory but not the CPU a bomb burns. Best-effort
        // and not awaited — a source that stalls cancel must not hang the
        // scan.
        void reader.cancel().catch(() => {});
        throw new Error('decompressed stream too large');
      }
      parts.push(value);
    }
    const out = new Uint8Array(size);
    let at = 0;
    for (const part of parts) { out.set(part, at); at += part.length; }
    return latin1(out);
  }

  // Decompress one raw DEFLATE stream — the zip container format (Office
  // Open XML parts) has no zlib wrapper. Parts are UTF-8 by spec.
  async function inflateRaw(bytes, cap) {
    if (typeof DecompressionStream === 'undefined') throw new Error('no DecompressionStream');
    const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
    const parts = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > cap) {
        // Same cancel-on-breach as inflate (1c-9).
        void reader.cancel().catch(() => {});
        throw new Error('decompressed stream too large');
      }
      parts.push(value);
    }
    const out = new Uint8Array(size);
    let at = 0;
    for (const part of parts) { out.set(part, at); at += part.length; }
    return utf8(out);
  }

  // Best-effort PDF text: decompress FlateDecode streams, pull the literal
  // and hex strings out of the content, join them. Not a full PDF parser —
  // enough to find identifiers in text-based PDFs.
  async function pdfText(buffer, caps) {
    const bytes = new Uint8Array(buffer);
    const raw = latin1(bytes);
    const pieces = [];
    let total = 0;
    const streamRe = /stream\r?\n/g;
    let m;
    while ((m = streamRe.exec(raw)) !== null && total < caps.total) {
      const start = m.index + m[0].length;
      const end = raw.indexOf('endstream', start);
      if (end < 0) break;
      streamRe.lastIndex = end;
      let slice = bytes.subarray(start, end);
      // strip the EOL that terminates the stream keyword
      let e = slice.length;
      while (e > 0 && (slice[e - 1] === 10 || slice[e - 1] === 13)) e--;
      slice = slice.subarray(0, e);
      if (!slice.length || slice.length > caps.stream) continue;
      let content = null;
      try {
        content = await inflate(slice, caps.stream);
      } catch (err) {
        // Not Flate (an embedded image, say). Uncompressed content streams
        // still show their text operators — take those, skip everything else.
        const asText = latin1(slice);
        if (/\bT[jJ]\b/.test(asText)) content = asText;
      }
      if (!content) continue;
      total += content.length;
      pieces.push(content);
    }
    return pdfStrings(pieces.join('\n'));
  }

  // Literal strings "(…)" and hex strings "<…>" are what a content stream
  // shows text with; everything else is positioning operators.
  function pdfStrings(content) {
    const parts = [];
    const re = /\((?:\\.|[^\\()])*\)|<[0-9A-Fa-f\s]+>/g;
    let m;
    while ((m = re.exec(content)) !== null) {
      const token = m[0];
      if (token[0] === '(') {
        parts.push(unescapePdfString(token.slice(1, -1)));
      } else {
        parts.push(decodeHexString(token.slice(1, -1)));
      }
    }
    return parts.join(' ');
  }

  // Hex strings are either single-byte (WinAnsi/ASCII) or UTF-16BE with a
  // FE FF BOM. Odd trailing nibbles are ignored per the PDF spec.
  function decodeHexString(hex) {
    let h = hex.replace(/\s+/g, '');
    if (h.length % 2) h = h.slice(0, -1);
    if (!h) return '';
    if (h.length >= 4 && /^FEFF/i.test(h)) {
      let s = '';
      for (let i = 4; i + 3 < h.length; i += 4) {
        s += String.fromCharCode(parseInt(h.slice(i, i + 4), 16));
      }
      return s;
    }
    let s = '';
    for (let i = 0; i < h.length; i += 2) {
      s += String.fromCharCode(parseInt(h.slice(i, i + 2), 16));
    }
    return s;
  }

  function unescapePdfString(s) {
    return s.replace(/\\([0-7]{1,3}|.)/g, (all, esc) => {
      if (/^[0-7]+$/.test(esc)) return String.fromCharCode(parseInt(esc, 8));
      const map = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' };
      return map[esc] !== undefined ? map[esc] : esc;
    });
  }

  // ---- Office Open XML (DOCX / XLSX / PPTX) ------------------------------
  //
  // These are zip containers. A minimal reader walks the central directory,
  // inflates the parts that carry document text, and pulls the text nodes
  // out of the XML. Not an OOXML parser — enough to find identifiers in
  // the files people actually upload.

  // The parts that carry human-readable document text, per format.
  const OFFICE_TEXT_PARTS = [
    /^word\/(?:document|header\d*|footer\d*|footnotes|endnotes)\.xml$/,
    /^xl\/(?:sharedStrings\.xml|worksheets\/sheet\d+\.xml)$/,
    /^ppt\/(?:slides|notesSlides)\/(?:slide|notesSlide)\d+\.xml$/,
  ];

  function isOfficeTextPart(name) {
    return OFFICE_TEXT_PARTS.some((re) => re.test(name));
  }

  // Decode the entities XML requires; numeric references included, since
  // some generators escape everything.
  function decodeXmlEntities(s) {
    return s.replace(/&(?:#x([0-9A-Fa-f]+)|#(\d+)|amp|lt|gt|quot|apos);/g, (all, hex, dec) => {
      if (hex) return String.fromCodePoint(parseInt(hex, 16));
      if (dec) return String.fromCodePoint(parseInt(dec, 10));
      return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[all.slice(1)];
    });
  }

  // Pull the text out of an OOXML part. Word keeps prose in <w:t>, sheets
  // put cell values in <v> (and inline strings in <t>), slides use <a:t>.
  // Nodes are joined with a space, never concatenated: adjacent cells like
  // <v>98765</v><v>43210</v> must not fuse into a number that was never
  // in the document.
  function xmlText(xml) {
    const parts = [];
    const re = /<(?:\w+:)?(?:t|v)(?:\s[^>]*)?>([^<]*)<\/(?:\w+:)?(?:t|v)>/g;
    let m;
    while ((m = re.exec(xml)) !== null) {
      const value = decodeXmlEntities(m[1]);
      if (value) parts.push(value);
    }
    return parts.join(' ');
  }

  // Walk a zip's central directory and return the text parts.
  //   { name, text } for every part matching isOfficeTextPart, inflated
  // under the stream cap (zip bombs) with a total cap across parts.
  async function zipTextParts(bytes, caps) {
    if (bytes.length < 22) throw new Error('not a zip');
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    // End-of-central-directory: scan back past a possible trailing comment.
    let eocd = -1;
    const floor = Math.max(0, bytes.length - 22 - 65535);
    for (let i = bytes.length - 22; i >= floor; i--) {
      if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('not a zip');
    let count = view.getUint16(eocd + 10, true);
    let ptr = view.getUint32(eocd + 16, true);
    // ZIP64 (1c-9, recorded decision: supported, not skipped): when the
    // archive uses the 64-bit format the short fields here are 0xFFFF /
    // 0xFFFFFFFF sentinels and the real values live in a ZIP64 EOCD record
    // that the locator just before this EOCD points at. Parse it, so a
    // modern large archive is read rather than silently walked into
    // garbage offsets. If the locator or record is unreadable the
    // sentinels stand and the walk below breaks on the first signature
    // mismatch — the container then yields no text and surfaces as
    // unscanned, like any unreadable one.
    if (eocd >= 20 && view.getUint32(eocd - 20, true) === 0x07064b50) {
      const z64At = Number(view.getBigUint64(eocd - 20 + 8, true));
      if (z64At + 56 <= bytes.length && view.getUint32(z64At, true) === 0x06064b50) {
        if (count === 0xffff) count = Number(view.getBigUint64(z64At + 32, true));
        if (ptr === 0xffffffff) ptr = Number(view.getBigUint64(z64At + 48, true));
      }
    }
    const parts = [];
    // Decisions about entries that will not be read, kept for the
    // aggregate: only `encrypted` exists today. Counted for the text parts
    // alone — a non-text entry was never going to be read either way.
    const skipped = { encrypted: 0 };
    let total = 0;
    for (let n = 0; n < count && ptr + 46 <= bytes.length; n++) {
      if (view.getUint32(ptr, true) !== 0x02014b50) break;
      const flag = view.getUint16(ptr + 8, true);
      const method = view.getUint16(ptr + 10, true);
      const compSize = view.getUint32(ptr + 20, true);
      const nameLen = view.getUint16(ptr + 28, true);
      const extraLen = view.getUint16(ptr + 30, true);
      const commentLen = view.getUint16(ptr + 32, true);
      const localOff = view.getUint32(ptr + 42, true);
      const name = latin1(bytes.subarray(ptr + 46, ptr + 46 + nameLen));
      ptr += 46 + nameLen + extraLen + commentLen;
      if (!isOfficeTextPart(name)) continue;
      // Encrypted entries are never inflated (1c-9, recorded decision):
      // general-purpose bit 0 (or an AES method) marks ciphertext, and
      // feeding ciphertext to inflate either throws or — worse — decompress
      // garbage that then gets scanned as if it were document text.
      if (flag & 1 || method === 99) { skipped.encrypted++; continue; }
      // Local header: its name/extra lengths can differ from the central
      // entry's, so the data offset must come from the local record.
      if (localOff + 30 > bytes.length || view.getUint32(localOff, true) !== 0x04034b50) continue;
      const dataAt = localOff + 30 + view.getUint16(localOff + 26, true) + view.getUint16(localOff + 28, true);
      const raw = bytes.subarray(dataAt, dataAt + compSize);
      if (raw.length < compSize) continue;
      let text = null;
      if (method === 0) {
        text = utf8(raw); // stored
      } else if (method === 8) {
        try { text = await inflateRaw(raw, caps.stream); } catch (e) { continue; }
      }
      if (text === null) continue;
      // OOXML parts are UTF-8 by spec; inflated bytes are decoded as UTF-8
      // by inflateRaw's final step as well.
      total += text.length;
      if (total > caps.total) throw new Error('decompressed document too large');
      parts.push(text);
    }
    return { parts, skipped };
  }

  // Best-effort office text: concatenate the extracted text nodes of the
  // document parts. (Scanning the raw XML instead "works" for plain
  // identifiers — `<` and `>` bound the matches — but skips anything
  // entity-encoded and invites attribute-value false matches, so the
  // text-node pass is not optional.) The recorded container decisions ride
  // along so the aggregate can surface them.
  async function officeText(buffer, caps) {
    const { parts, skipped } = await zipTextParts(new Uint8Array(buffer), caps);
    return { text: parts.map(xmlText).join('\n'), skipped };
  }

  async function scanOne(file, limitBytes) {
    const kind = kindOf(file);
    const result = { kind, scannedBytes: 0, unscanned: false, counts: {}, total: 0, strongCounts: {}, strongTotal: 0, skipped: {} };
    if (!kind || file.size <= 0) return result;
    try {
      if (kind === 'pdf') {
        if (file.size > limitBytes) { result.unscanned = true; return result; } // large PDFs: size-only
        const buffer = await file.arrayBuffer();
        const text = await pdfText(buffer, { stream: 8 * 1024 * 1024, total: 16 * 1024 * 1024 });
        if (!text) {
          // Image-only, scanned or encrypted PDF: no text was extracted, so
          // nothing was scanned — claiming the file's bytes here would
          // overstate coverage on the dashboard.
          result.unscanned = true;
          return result;
        }
        result.scannedBytes = file.size;
        const found = SR.countMatches(text);
        result.counts = found.counts;
        result.total = found.total;
        result.strongCounts = found.strongCounts;
        result.strongTotal = found.strongTotal;
        return result;
      }
      if (kind === 'docx' || kind === 'xlsx' || kind === 'pptx') {
        // Office Open XML: the document's text parts are inflated and
        // scanned like any other text. Legacy .doc/.xls/.ppt (binary, not
        // zip) never reach this branch — they stay size-only.
        if (file.size > limitBytes) { result.unscanned = true; return result; }
        const buffer = await file.arrayBuffer();
        const { text, skipped } = await officeText(buffer, { stream: 8 * 1024 * 1024, total: 16 * 1024 * 1024 });
        result.skipped = skipped; // recorded container decisions (1c-9)
        if (!text) {
          // A valid container with no readable text parts (or one whose
          // parts would not inflate) — report it, don't claim it.
          result.unscanned = true;
          return result;
        }
        result.scannedBytes = file.size;
        const found = SR.countMatches(text);
        result.counts = found.counts;
        result.total = found.total;
        result.strongCounts = found.strongCounts;
        result.strongTotal = found.strongTotal;
        return result;
      }
      // text-like file: scan up to the cap
      const size = Math.min(file.size, limitBytes);
      const buffer = await file.slice(0, size).arrayBuffer();
      const text = new TextDecoder('utf-8').decode(buffer);
      if (looksBinary(text)) {
        // decode noise (UTF-16 text, say): skipped rather than scanned
        result.unscanned = true;
        return result;
      }
      result.scannedBytes = size;
      const found = SR.countMatches(text);
      result.counts = found.counts;
      result.total = found.total;
      result.strongCounts = found.strongCounts;
      result.strongTotal = found.strongTotal;
      return result;
    } catch (err) {
      return { kind, scannedBytes: 0, unscanned: true, counts: {}, total: 0, strongCounts: {}, strongTotal: 0, skipped: {} };
    }
  }

  // Scan a submission's files and aggregate. Resolves with
  // { classes, total, strongCounts, strongTotal, bytes, scannedBytes,
  //   unscannedFiles, skipped, kinds } — mirrors countMatches so upload
  // events read like paste events. `unscannedFiles` counts files that were
  // expected to be scannable but were not scanned — yielded nothing
  // (binary noise, a PDF with no extractable text), sat over the byte
  // budget, or sat over the file cap — so under-coverage is visible.
  // `skipped` records the container-level decisions (encrypted entries
  // never inflated) so a "why" survives next to the count.
  SR.scanFiles = async function (files, opts) {
    const limitBytes = Math.max(1, Number(opts && opts.limitBytes) || SR.SCAN_LIMIT);
    const maxFiles = Math.max(1, Number(opts && opts.maxFiles) || SR.MAX_SCAN_FILES);
    const list = Array.from(files || []);
    const aggregate = {
      classes: {},
      total: 0,
      strongCounts: {},
      strongTotal: 0,
      bytes: 0,
      scannedBytes: 0,
      unscannedFiles: 0,
      skipped: {},
      kinds: {},
    };
    let budget = limitBytes;
    let scanned = 0;
    for (const file of list) {
      aggregate.bytes += file.size || 0;
      const kind = kindOf(file); // name/type only — no I/O
      if (kind === null) {
        // Images, archives, legacy binary office formats, unknown: never
        // scanned by design. Not a cap slot (nothing to do) and not an
        // unscanned count (nothing was expected).
        recordKind(aggregate.kinds, file.name, 'unscanned');
        continue;
      }
      if (budget <= 0 || scanned >= maxFiles) {
        // Over a cap (byte budget or file count): the file is part of the
        // submission and its size is reported, but it was never attempted.
        // It counts as unscanned — same rule as an over-cap PDF — so the
        // caps cannot hide coverage loss. kinds stays bounded by maxFiles.
        aggregate.unscannedFiles += 1;
        continue;
      }
      scanned++;
      const one = await scanOne(file, budget);
      budget -= one.scannedBytes;
      aggregate.scannedBytes += one.scannedBytes;
      if (one.unscanned) aggregate.unscannedFiles += 1;
      for (const [reason, n] of Object.entries(one.skipped || {})) {
        aggregate.skipped[reason] = (aggregate.skipped[reason] || 0) + n;
      }
      recordKind(aggregate.kinds, file.name, one.kind || 'unscanned');
      for (const [klass, count] of Object.entries(one.counts)) {
        aggregate.classes[klass] = (aggregate.classes[klass] || 0) + count;
      }
      aggregate.total += one.total;
      for (const [klass, count] of Object.entries(one.strongCounts || {})) {
        aggregate.strongCounts[klass] = (aggregate.strongCounts[klass] || 0) + count;
      }
      aggregate.strongTotal += one.strongTotal || 0;
    }
    return aggregate;
  };

  // The kinds map is keyed by page-controlled file names; defineProperty
  // makes even a file named "__proto__" an own key instead of an operation
  // on the aggregate's prototype.
  function recordKind(kinds, name, value) {
    Object.defineProperty(kinds, name, { value, enumerable: true, writable: true, configurable: true });
  }
})();
