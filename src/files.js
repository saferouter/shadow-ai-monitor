/*
 * Shadow AI Monitor — on-device file content scanning.
 *
 * Reads the contents of text-like uploads (and best-effort PDF text) at the
 * moment of submission, counts identifier classes with the shared engine,
 * and discards everything. Nothing is stored; only per-class counts reach
 * the event, like pastes.
 *
 * Limits: at most SR.SCAN_LIMIT bytes per submission are scanned (larger
 * text files are scanned up to the cap; larger PDFs are size-only), and
 * PDF decompression is capped to bound zip bombs. Extraction is
 * best-effort: image-only or encrypted PDFs yield no text and fall back to
 * size-only reporting — `unscannedFiles` on the aggregate makes that
 * visible instead of silent. Office documents (DOCX/XLSX), images,
 * archives and UTF-16 text stay size-only.
 */
(function () {
  'use strict';
  const SR = (globalThis.SR = globalThis.SR || {});

  SR.SCAN_LIMIT = 5 * 1024 * 1024; // bytes scanned per submission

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
    if (type === 'application/pdf' || extensionOf(file.name) === 'pdf') return 'pdf';
    if (type.startsWith('text/')) return 'text';
    if (TEXT_EXTENSIONS.has(extensionOf(file.name))) return 'text';
    return null; // images, archives, office docs, unknown: size-only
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
      if (size > cap) throw new Error('decompressed stream too large');
      parts.push(value);
    }
    const out = new Uint8Array(size);
    let at = 0;
    for (const part of parts) { out.set(part, at); at += part.length; }
    return latin1(out);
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

  async function scanOne(file, limitBytes) {
    const kind = kindOf(file);
    const result = { kind, scannedBytes: 0, unscanned: false, counts: {}, total: 0, strongCounts: {}, strongTotal: 0 };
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
      return { kind, scannedBytes: 0, unscanned: true, counts: {}, total: 0, strongCounts: {}, strongTotal: 0 };
    }
  }

  // Scan a submission's files and aggregate. Resolves with
  // { classes, total, strongCounts, strongTotal, bytes, scannedBytes,
  //   unscannedFiles, kinds } — mirrors countMatches so upload events read
  // like paste events. `unscannedFiles` counts text/PDF files that were
  // expected to be scannable but yielded nothing (binary noise, a PDF with
  // no extractable text, over-cap PDFs) so under-coverage is visible.
  SR.scanFiles = async function (files, opts) {
    const limitBytes = Math.max(1, Number(opts && opts.limitBytes) || SR.SCAN_LIMIT);
    const list = Array.from(files || []);
    const aggregate = {
      classes: {},
      total: 0,
      strongCounts: {},
      strongTotal: 0,
      bytes: 0,
      scannedBytes: 0,
      unscannedFiles: 0,
      kinds: {},
    };
    let budget = limitBytes;
    for (const file of list) {
      aggregate.bytes += file.size || 0;
      if (budget <= 0) continue; // cap reached: remaining files stay size-only
      const one = await scanOne(file, budget);
      budget -= one.scannedBytes;
      aggregate.scannedBytes += one.scannedBytes;
      if (one.unscanned) aggregate.unscannedFiles += 1;
      aggregate.kinds[file.name] = one.kind || 'unscanned';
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
})();
