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
 * scan would have read. Images are OCR'd on-device when the OCR client is
 * present (see src/ocr.js) under a pixel budget of their own — the byte
 * budget below is never spent on them; an image the OCR cannot process is
 * reported as unscanned with `skipped.ocrFailed`, never claimed clean.
 * Archives, legacy binary office formats (.doc/.xls/.ppt) and UTF-16 text
 * stay size-only.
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

  // Raster images the OCR path can plausibly decode. SVG is deliberately
  // absent: it is a text format (and is matched by MIME below as an
  // exclusion, since image/svg+xml starts with 'image/'), and rendering it
  // to pixels would OCR the page the SVG draws while missing text it may
  // carry as XML — it stays size-only. HEIC/HEIF are images but Chromium
  // cannot decode them; they count as an OCR failure rather than being
  // hidden as "not an image", because a submitted photo of a document is
  // exactly what the scan exists to catch.
  const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'webp', 'bmp', 'gif']);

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
    if (type === 'image/svg+xml' || ext === 'svg') return null; // text format, not pixels
    if (type.startsWith('image/') || IMAGE_EXTENSIONS.has(ext)) return 'image';
    if (type.startsWith('text/')) return 'text';
    if (TEXT_EXTENSIONS.has(ext)) return 'text';
    return null; // archives, legacy binary office formats, unknown: size-only
  }

  // The OCR path is live only when the client module was injected. Without
  // it (an old bundle, a test harness), images fall back to size-only by
  // design — the same posture as archives — rather than counting every
  // image as a failure the deployment never promised to handle.
  function ocrAvailable() {
    return typeof SR.ocrRecognizeImage === 'function';
  }

  // The scanned-PDF path is live only when the client offers it — the same
  // posture as images: an old bundle or a test harness without the OCR
  // client falls back to size-only reporting rather than counting every
  // scanned PDF as a failure the deployment never promised to handle.
  function pdfOcrAvailable() {
    return typeof SR.ocrRecognizeScannedPdf === 'function';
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

  // Best-effort PDF text: decompress FlateDecode streams and read the
  // content-stream text operators. Not a full PDF parser — enough to find
  // identifiers in text-based PDFs. Adjacent show operators on one line are
  // concatenated directly (kerned text split across TJ/Tj chunks must not
  // gain spaces), while pieces positioned separately on the same baseline
  // are also collected as separate units: table columns must not glue a PAN
  // to a city, and two neighbouring number columns must not fuse into a
  // false number (the digit patterns allow separators between digits, so
  // even a space would merge 98765 + 43210 into a mobile). The joined
  // variant decides by gap size: pieces within about one font size of each
  // other are one run (identifiers placed a glyph or a kerning step at a
  // time still match), wider gaps are separate columns. Both variants are
  // scanned and the higher per-class count is taken. A text-positioning
  // operator ends the line. Extraction that produced only opaque glyph bytes
  // is rejected as no text, so the scan is reported unscanned rather than
  // claiming coverage (P2-10).
  async function pdfText(buffer, caps) {
    const bytes = new Uint8Array(buffer);
    const raw = latin1(bytes);
    const joinedUnits = [];
    const separatedUnits = [];
    // Coverage decisions, surfaced by the caller: a stream that was never
    // read, and a stream that draws raster content — an image-only page,
    // or a page whose stamp text and image share one stream, in either
    // case content the text extraction can never read. A document
    // carrying either was only partly scanned even when text was found.
    const skipped = { pdfStreamsUnread: 0, pdfImageStreams: 0 };
    // Streams that are not page content at all — raster XObjects (JPEG and
    // friends), metadata — are skipped silently: they were never going to
    // yield text, so they say nothing about page coverage. The stream's
    // dictionary belongs to its own object, so it must be sliced from the
    // current object's header — a fixed look-back can reach into the
    // previous object (an image XObject before a text page) and wrongly
    // suppress the text stream.
    const nonContent = (dictionary) =>
      /\/Subtype\s*\/Image\b|\/Filter\s*\/(?:DCTDecode|JPXDecode|CCITTFaxDecode|JBIG2Decode|RunLengthDecode)\b|\/Type\s*\/Metadata\b/.test(dictionary);
    let total = 0;
    let afterLastStream = 0;
    const streamRe = /stream\r?\n/g;
    let m;
    while ((m = streamRe.exec(raw)) !== null && total < caps.total) {
      const start = m.index + m[0].length;
      const end = raw.indexOf('endstream', start);
      if (end < 0) break;
      // Advance past the 'endstream' keyword itself: the next search must
      // not match the 'stream\n' inside 'endstream\n', which would
      // mis-slice every stream after the first (a two-page PDF's second
      // page was never read).
      streamRe.lastIndex = end + 9;
      const objectWindow = raw.slice(afterLastStream, m.index);
      afterLastStream = end + 9;
      const objRe = /\b\d+\s+\d+\s+obj\b/g;
      let objEnd = 0;
      let om;
      while ((om = objRe.exec(objectWindow)) !== null) objEnd = om.index + om[0].length;
      const dictionary = objEnd ? objectWindow.slice(objEnd) : objectWindow;
      let slice = bytes.subarray(start, end);
      // strip the EOL that terminates the stream keyword
      let e = slice.length;
      while (e > 0 && (slice[e - 1] === 10 || slice[e - 1] === 13)) e--;
      slice = slice.subarray(0, e);
      if (nonContent(dictionary)) continue;
      if (!slice.length || slice.length > caps.stream) { skipped.pdfStreamsUnread += 1; continue; }
      let content = null;
      try {
        content = await inflate(slice, caps.stream);
      } catch (err) {
        // Not Flate (an embedded image, say). Uncompressed content streams
        // still show their text operators — take those, skip everything else.
        const asText = latin1(slice);
        if (/\bT[jJ]\b/.test(asText)) content = asText;
        // An uncompressed image-only page content stream has no text
        // operators but still draws an XObject; classify it as page
        // content so the image gap (and OCR trigger) is recorded.
        else if (/\bDo\b/.test(asText)) content = asText;
      }
      if (!content) { skipped.pdfStreamsUnread += 1; continue; }
      total += content.length;
      const { joined, separated } = pdfContentLines(content);
      for (const line of joined) if (line.trim()) joinedUnits.push(line);
      for (const piece of separated) if (piece.trim()) separatedUnits.push(piece);
      // A stream that draws raster content — an XObject draw (`/Im0 Do`)
      // or an inline image (`BI ... ID`) — holds something text
      // extraction can never read. Most often that is an image-only
      // page; but a scanner's cover page puts the stamp text and the
      // image in ONE stream, where the text extraction reads its text
      // and the raster stays unread. Count the stream either way: the
      // caller then runs OCR (mixed, when text was found) or reports the
      // file partly read. An inline image's dictionary is `/Name value`
      // pairs whose value may be a number (`/W 10`), a name, an array,
      // or be absent; without the value shapes a real inline image never
      // matches and passes as read. A vector-only `/Do` (a form
      // watermark) now costs no OCR pass at all: the host judges each
      // page by drawn image size and a decorated page's text layer
      // stands for it.
      if (/\/\S+\s+Do\b/.test(content)
        || /\bBI\b\s*(?:\/[A-Za-z0-9#]+\s+(?:\[[^\]]*\]\s+|[^\s/[\]()<>{}]+\s+)?)*ID\b/.test(content)) {
        skipped.pdfImageStreams += 1;
      }
    }
    return {
      joined: cleanPdfUnits(joinedUnits),
      separated: cleanPdfUnits(separatedUnits),
      skipped,
    };
  }

  // Parse the subset of content-stream syntax needed to follow text-showing
  // operators: strings, arrays of strings/numbers, and operators. Everything
  // else (names, dictionaries, inline images) is skipped.
  function pdfContentLines(content) {
    const tokens = [];
    let i = 0;
    const n = content.length;
    const isWs = (c) => c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f' || c === '\v' || c === '\0';
    const isDelim = (c) => c === '(' || c === ')' || c === '<' || c === '>' || c === '[' || c === ']' || c === '/' || c === '%';
    while (i < n) {
      const ch = content[i];
      if (isWs(ch)) { i++; continue; }
      if (ch === '%') { while (i < n && content[i] !== '\n' && content[i] !== '\r') i++; continue; }
      if (ch === '(') {
        const r = readPdfLiteralString(content, i);
        tokens.push({ type: 'string', value: r.value });
        i = r.end;
        continue;
      }
      if (ch === '<') {
        if (content[i + 1] === '<') { i += 2; continue; } // dictionary opener
        const end = content.indexOf('>', i + 1);
        if (end < 0) break;
        tokens.push({ type: 'string', value: decodeHexString(content.slice(i + 1, end)) });
        i = end + 1;
        continue;
      }
      if (ch === '>' && content[i + 1] === '>') { i += 2; continue; }
      if (ch === '[') {
        // Array operand: collect the strings inside; TJ shows them in order.
        const strings = [];
        i++;
        let depth = 1;
        while (i < n && depth > 0) {
          const c = content[i];
          if (isWs(c)) { i++; continue; }
          if (c === '[') { depth++; i++; continue; }
          if (c === ']') { depth--; i++; continue; }
          if (c === '(') {
            const r = readPdfLiteralString(content, i);
            strings.push(r.value);
            i = r.end;
            continue;
          }
          if (c === '<' && content[i + 1] !== '<') {
            const end = content.indexOf('>', i + 1);
            if (end < 0) { i = n; break; }
            strings.push(decodeHexString(content.slice(i + 1, end)));
            i = end + 1;
            continue;
          }
          // Skip numbers (kerning adjustments) and other operands.
          while (i < n && !isWs(content[i]) && !isDelim(content[i])) i++;
          if (i < n && content[i] !== '[' && content[i] !== ']' && content[i] !== '(' && content[i] !== '<') i++;
        }
        tokens.push({ type: 'array', strings });
        continue;
      }
      if (ch === '/') {
        i++;
        while (i < n && !isWs(content[i]) && !isDelim(content[i])) i++;
        tokens.push({ type: 'other' });
        continue;
      }
      // Number / operator token.
      const start = i;
      while (i < n && !isWs(content[i]) && !isDelim(content[i])) i++;
      if (i === start) { i++; continue; }
      const word = content.slice(start, i);
      if (/^[+\-.0-9]+$/.test(word)) {
        tokens.push({ type: 'number', value: Number(word) });
      } else {
        tokens.push({ type: 'op', value: word });
      }
    }

    const joinedLines = [];
    const separatedPieces = [];
    let joined = '';
    let separatedRun = '';
    let pending = null;
    const nums = [];
    let lastTmY = null;
    let afterBoundary = false; // a same-baseline positioning op precedes the next text
    let boundaryGap = null; // x from the previous piece's estimated end to the next piece's start
    let pieceEndEst = null; // estimated baseline x where the last shown piece ends
    let curX = 0; // running x of the text position: Td/TD deltas accumulate, Tm sets it
    let tmScale = 1; // |a| of the text matrix, scaling positions and the size estimate
    let fontSize = 10; // nominal until a Tf operator says otherwise (real PDFs set it)
    const flushLine = () => {
      if (joined) joinedLines.push(joined);
      if (separatedRun) separatedPieces.push(separatedRun);
      joined = '';
      separatedRun = '';
      afterBoundary = false;
      boundaryGap = null;
      pieceEndEst = null;
    };
    const appendText = () => {
      if (pending === null) return;
      if (afterBoundary && joined && boundaryGap !== null
          && Math.abs(boundaryGap) > fontSize * tmScale) {
        // The next piece starts more than about one font size away from
        // where the previous piece is estimated to end — to the right, or
        // to the left in a right-to-left layout: a new column, not a
        // continuation. End the joined line here so the uncrossable unit
        // sentinel goes between them; two number columns never fuse into
        // one number. Pieces closer than that (glyph-by-glyph positioning,
        // kerning steps) stay joined, so numbers split across pieces still
        // match. The gap is an estimate: glyph widths are not read.
        joinedLines.push(joined);
        joined = '';
      }
      joined += pending;
      separatedRun += pending;
      // Running end of the current run of pieces: re-anchor when this
      // piece follows a position move (or starts a run), otherwise
      // accumulate this piece's advance onto it. Each piece adds its
      // estimated width (about half a font size per character, scaled by
      // the text matrix). The end survives moves, so consecutive moves
      // measure the total displacement from the last text.
      if (pieceEndEst === null || afterBoundary) pieceEndEst = curX;
      pieceEndEst += pending.length * 0.5 * fontSize * tmScale;
      afterBoundary = false;
      boundaryGap = null;
    };
    // A positioning operator on the same baseline ends the current
    // separated piece: each piece is scanned as its own unit, so columns
    // neither glue together nor merge through an allowed digit separator.
    // The joined variant decides by gap size whether to glue the pieces or
    // treat the next one as a new column. The running end survives the
    // move — appendText re-anchors it when the next piece arrives — so
    // two moves in a row still measure the gap from the last text.
    const markBoundary = () => {
      if (separatedRun) { separatedPieces.push(separatedRun); separatedRun = ''; }
      afterBoundary = true;
      boundaryGap = pieceEndEst !== null ? curX - pieceEndEst : null;
    };
    for (const tok of tokens) {
      if (tok.type === 'string') { pending = tok.value; continue; }
      if (tok.type === 'array') { pending = tok.strings.join(''); continue; }
      if (tok.type === 'number') { nums.push(tok.value); continue; }
      if (tok.type === 'other') continue;
      const op = tok.value;
      if (op === 'Tj' || op === 'TJ') {
        appendText();
      } else if (op === 'Tf') {
        const size = nums.length ? nums[nums.length - 1] : 0;
        if (size > 0) fontSize = size;
      } else if (op === "'" || op === '"') {
        // Move to the next line, then show the string.
        flushLine();
        lastTmY = null;
        appendText();
      } else if (op === 'Td' || op === 'TD') {
        // Vertical movement starts a new line; horizontal movement on the
        // same baseline positions a new piece, which both variants record.
        const ty = nums.length >= 2 ? nums[nums.length - 1] : 0;
        const tx = nums.length >= 2 ? nums[nums.length - 2] : 0;
        curX += tx * tmScale;
        if (ty !== 0) { flushLine(); lastTmY = null; }
        else markBoundary();
      } else if (op === 'Tm') {
        // The text matrix sets the position absolutely and scales the text
        // space: |a| scales both the Td deltas and the font-size estimate.
        if (nums.length >= 6) {
          const a = nums[nums.length - 6];
          tmScale = Math.abs(a) || 1;
          curX = nums[nums.length - 2];
        }
        // The last operand is the text-matrix y position: same y means the
        // same baseline (piecewise positioning), a new y means a new line.
        const y = nums.length >= 6 ? nums[nums.length - 1] : null;
        if (y !== null) {
          if (lastTmY === null || Math.abs(y - lastTmY) > 0.5) flushLine();
          else markBoundary();
          lastTmY = y;
        } else {
          flushLine();
          lastTmY = null;
        }
      } else if (op === 'T*' || op === 'BT' || op === 'ET') {
        flushLine();
        lastTmY = null;
        if (op === 'BT') { curX = 0; tmScale = 1; }
      }
      nums.length = 0;
      pending = null;
    }
    flushLine();
    return { joined: joinedLines, separated: separatedPieces };
  }

  function readPdfLiteralString(s, start) {
    let i = start + 1;
    let depth = 1;
    let out = '';
    while (i < s.length) {
      const ch = s[i];
      if (ch === '\\') {
        const next = s[i + 1];
        if (next === undefined) { i++; break; }
        if (next === '\r' || next === '\n') {
          // line continuation
          i += 2;
          if (next === '\r' && s[i] === '\n') i++;
          continue;
        }
        if (/[0-7]/.test(next)) {
          let oct = next;
          i += 2;
          for (let k = 0; k < 2 && i < s.length && /[0-7]/.test(s[i]); k++) oct += s[i++];
          out += String.fromCharCode(parseInt(oct, 8));
          continue;
        }
        const map = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', '(': '(', ')': ')', '\\': '\\' };
        out += map[next] !== undefined ? map[next] : next;
        i += 2;
        continue;
      }
      if (ch === '(') { depth++; out += ch; i++; continue; }
      if (ch === ')') {
        depth--;
        if (depth === 0) return { value: out, end: i + 1 };
        out += ch;
        i++;
        continue;
      }
      out += ch;
      i++;
    }
    return { value: out, end: i };
  }

  // Drop opaque/control-only extraction (glyph IDs without a usable ToUnicode
  // map look like runs of control bytes). If the stream is mostly control
  // noise, report no text so the PDF counts as unscanned instead of falsely
  // covered.
  function cleanPdfUnits(units) {
    let good = 0;
    let bad = 0;
    const cleaned = [];
    for (const unit of units) {
      let s = '';
      for (const ch of unit) {
        const code = ch.charCodeAt(0);
        if (code === 0 || (code < 32 && code !== 9 && code !== 10 && code !== 13) || code === 0x7f) {
          bad += 1;
          continue;
        }
        if (code === 0xfffd) { bad += 1; continue; }
        s += ch;
        good += 1;
      }
      if (s.trim()) cleaned.push(s);
    }
    if (!good) return '';
    if (bad > 0 && (bad > good * 0.25 || bad > 16 && good < 8)) return '';
    return cleaned.join('\u0000');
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
  // some generators escape everything. Out-of-range/surrogate numeric
  // references are dropped rather than throwing and marking a whole
  // document unscanned (P3-11).
  function safeFromCodePoint(cp) {
    if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return '';
    return String.fromCodePoint(cp);
  }

  function decodeXmlEntities(s) {
    return s.replace(/&(?:#x([0-9A-Fa-f]+)|#(\d+)|amp|lt|gt|quot|apos);/g, (all, hex, dec) => {
      if (hex) return safeFromCodePoint(parseInt(hex, 16));
      if (dec) return safeFromCodePoint(parseInt(dec, 10));
      return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[all.slice(1, -1)];
    });
  }

  const TAG_PREFIX = '(?:[A-Za-z_][\\w.-]*:)?';

  // Text nodes of one element type (w:t, a:t, t) in a fragment.
  function textNodes(xml) {
    const re = new RegExp(`<${TAG_PREFIX}t(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${TAG_PREFIX}t>`, 'g');
    const out = [];
    let m;
    while ((m = re.exec(xml)) !== null) {
      const value = decodeXmlEntities(m[1]);
      if (value) out.push(value);
    }
    return out;
  }

  // Prose: runs inside one paragraph are concatenated directly (Word splits
  // words across <w:r> runs for formatting/proofing; a space would break a
  // PAN/email). Distinct paragraphs are separated by a sentinel no identifier
  // pattern can cross.
  function paragraphsText(xml) {
    const withBreaks = xml.replace(
      new RegExp(`<${TAG_PREFIX}(?:br|tab|cr)\\b[^>]*\\/?>`, 'g'),
      '\u0000'
    );
    const paras = [];
    const re = new RegExp(`<${TAG_PREFIX}p(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${TAG_PREFIX}p>`, 'g');
    let m;
    let found = false;
    while ((m = re.exec(withBreaks)) !== null) {
      found = true;
      const t = textNodes(m[1]).join('');
      if (t) paras.push(t);
    }
    if (found) return paras.join('\u0000');
    return textNodes(withBreaks).join('\u0000');
  }

  // Shared strings are a dictionary, not document text: each <si> is one
  // string (rich-text runs concatenated), referenced by index from sheets.
  function parseSharedStrings(xml) {
    const out = [];
    const re = new RegExp(
      `<${TAG_PREFIX}si(?:\\s[^>]*)?(?:\\/>|>([\\s\\S]*?)<\\/${TAG_PREFIX}si>)`,
      'g'
    );
    let m;
    while ((m = re.exec(xml)) !== null) {
      let inner = m[1] || '';
      // Phonetic runs are pronunciation metadata, not cell text.
      inner = inner.replace(
        new RegExp(`<${TAG_PREFIX}rPh(?:\\s[^>]*)?>[\\s\\S]*?<\\/${TAG_PREFIX}rPh>`, 'g'),
        ''
      );
      out.push(textNodes(inner).join(''));
    }
    return out;
  }

  // A worksheet has <c> cells. t="s" means <v> is a shared-string INDEX (not
  // text — extracting it made 0 1 2 3… match the bank pattern); resolve it,
  // read inline strings, skip booleans/errors, and take numeric/formula
  // string values as text. Distinct cells are separated by a sentinel, never
  // a space, so adjacent numeric cells cannot fuse through space-tolerant
  // patterns (P1-7).
  function worksheetText(xml, shared) {
    const cells = [];
    // Try the self-closing form FIRST: a pattern that allows any
    // non-'>' in the open-tag attributes also matches `<c r="A1" s="1"/>`
    // and then runs on to the next cell's `</c>`, reading that cell's
    // type with this (empty) cell's attributes.
    const cellRe = new RegExp(
      `<${TAG_PREFIX}c\\b([^>]*?)\\/>|<${TAG_PREFIX}c\\b([^>]*)>([\\s\\S]*?)<\\/${TAG_PREFIX}c>`,
      'g'
    );
    let m;
    let found = false;
    const vRe = new RegExp(`<${TAG_PREFIX}v(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${TAG_PREFIX}v>`);
    while ((m = cellRe.exec(xml)) !== null) {
      found = true;
      const attrs = m[1] !== undefined ? m[1] : (m[2] || '');
      const inner = m[3] || '';
      const tm = /\bt\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(attrs);
      const type = tm ? (tm[1] !== undefined ? tm[1] : tm[2]) : '';
      let value = '';
      if (type === 's') {
        const vm = vRe.exec(inner);
        if (vm) {
          const idx = Number(decodeXmlEntities(vm[1]).trim());
          if (Number.isInteger(idx) && idx >= 0 && idx < shared.length) value = shared[idx];
        }
      } else if (type === 'inlineStr') {
        value = textNodes(inner).join('');
      } else if (type === 'b' || type === 'e') {
        value = '';
      } else {
        const vm = vRe.exec(inner);
        if (vm) value = decodeXmlEntities(vm[1]);
      }
      if (value) cells.push(value);
    }
    if (found) return cells.join('\u0000');
    // Tolerant fallback for simplified sheet XML without <c> wrappers: each
    // <v>/<t> is still a separate unit.
    const units = [];
    const unitRe = new RegExp(`<${TAG_PREFIX}(?:v|t)(?:\\s[^>]*)?>([^<]*)<\\/${TAG_PREFIX}(?:v|t)>`, 'g');
    while ((m = unitRe.exec(xml)) !== null) {
      const value = decodeXmlEntities(m[1]);
      if (value) units.push(value);
    }
    return units.join('\u0000');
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
    // aggregate: `encrypted` entries are never inflated, and an
    // office text part that could not be inflated (a part over the
    // stream cap, a corrupt or unsupported entry) is skipped — counted so
    // a file whose text came from its other parts cannot pose as fully
    // scanned. Counted for the text parts alone — a non-text entry was
    // never going to be read either way.
    const skipped = { encrypted: 0, officePartsUnread: 0 };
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
      if (localOff + 30 > bytes.length || view.getUint32(localOff, true) !== 0x04034b50) {
        skipped.officePartsUnread += 1;
        continue;
      }
      const dataAt = localOff + 30 + view.getUint16(localOff + 26, true) + view.getUint16(localOff + 28, true);
      const raw = bytes.subarray(dataAt, dataAt + compSize);
      if (raw.length < compSize) { skipped.officePartsUnread += 1; continue; }
      let text = null;
      if (method === 0) {
        text = utf8(raw); // stored
      } else if (method === 8) {
        try { text = await inflateRaw(raw, caps.stream); } catch (e) {
          // Over the stream cap (a large worksheet or shared-strings
          // table), or corrupt: this part's text is not read. Recorded so
          // the file's coverage is partial when other parts yield text.
          skipped.officePartsUnread += 1;
          continue;
        }
      } else {
        skipped.officePartsUnread += 1;
        continue;
      }
      if (text === null) { skipped.officePartsUnread += 1; continue; }
      // OOXML parts are UTF-8 by spec; inflated bytes are decoded as UTF-8
      // by inflateRaw's final step as well.
      total += text.length;
      if (total > caps.total) throw new Error('decompressed document too large');
      parts.push({ name, text });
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
    let shared = [];
    for (const part of parts) {
      if (/^xl\/sharedStrings\.xml$/.test(part.name)) {
        shared = parseSharedStrings(part.text);
      }
    }
    const units = [];
    for (const part of parts) {
      if (/^xl\/sharedStrings\.xml$/.test(part.name)) continue; // dictionary
      const text = /^xl\/worksheets\/sheet\d+\.xml$/.test(part.name)
        ? worksheetText(part.text, shared)
        : paragraphsText(part.text);
      if (text) units.push(text);
    }
    return { text: units.join('\u0000'), skipped };
  }

  // Scan both PDF variants (joined and column-separated) and take the higher
  // count for each class, so neither piecewise glyph positioning nor separate
  // table columns hide an identifier. Strong counts follow the chosen variant.
  function mergeCounts(a, b) {
    const counts = {};
    const strongCounts = {};
    const classes = new Set([
      ...Object.keys((a && a.counts) || {}),
      ...Object.keys((b && b.counts) || {}),
    ]);
    for (const cls of classes) {
      const ac = Number((a && a.counts && a.counts[cls]) || 0);
      const bc = Number((b && b.counts && b.counts[cls]) || 0);
      const as = Number((a && a.strongCounts && a.strongCounts[cls]) || 0);
      const bs = Number((b && b.strongCounts && b.strongCounts[cls]) || 0);
      const chooseB = bc > ac || (bc === ac && bs > as);
      const count = chooseB ? bc : ac;
      if (count <= 0) continue;
      counts[cls] = count;
      const strong = chooseB ? bs : as;
      if (strong > 0) strongCounts[cls] = Math.min(strong, count);
    }
    let total = 0;
    let strongTotal = 0;
    for (const k of Object.keys(counts)) total += counts[k];
    for (const k of Object.keys(strongCounts)) strongTotal += strongCounts[k];
    return { counts, total, strongCounts, strongTotal };
  }

  async function scanOne(file, limitBytes, onPartial) {
    const kind = kindOf(file);
    const result = { kind, charged: 0, scannedBytes: 0, unscanned: false, counts: {}, total: 0, strongCounts: {}, strongTotal: 0, skipped: {} };
    if (!kind || file.size <= 0) return result;
    try {
      if (kind === 'image') {
        // The pixel budget lives inside the OCR client (decode guard and
        // downscale, src/ocr.js); the byte budget is never spent on images.
        // A resolved job counts as scanned even when the image held no
        // readable text — OCR ran and found none — while a failed job is
        // reported unscanned, never claimed clean.
        let o;
        try {
          o = await SR.ocrRecognizeImage(file);
        } catch (err) {
          result.scannedBytes = 0;
          result.unscanned = true;
          result.skipped = { ocrFailed: 1 };
          return result;
        }
        result.scannedBytes = file.size;
        const found = SR.scanPII(o && typeof o.text === 'string' ? o.text : '');
        result.counts = found.counts;
        result.total = found.total;
        result.strongCounts = found.strongCounts;
        result.strongTotal = found.strongTotal;
        return result;
      }
      if (kind === 'pdf') {
        if (file.size > limitBytes) { result.unscanned = true; return result; } // large PDFs: size-only
        // Attempted extraction consumes the budget even when it yields no
        // text: reloading/decompressing an eligible file is real work (P1-10).
        result.charged = file.size;
        const buffer = await file.arrayBuffer();
        const extracted = await pdfText(buffer, { stream: 8 * 1024 * 1024, total: 16 * 1024 * 1024 });
        const hasExtractedText = Boolean(extracted.joined || extracted.separated);
        const imageStreams = Number(extracted.skipped.pdfImageStreams) || 0;
        const streamsUnread = Number(extracted.skipped.pdfStreamsUnread) || 0;
        const applyExtractedCounts = () => {
          const joinedFound = extracted.joined ? SR.scanPII(extracted.joined) : null;
          const separatedFound = extracted.separated && extracted.separated !== extracted.joined
            ? SR.scanPII(extracted.separated)
            : null;
          const found = joinedFound && separatedFound
            ? mergeCounts(joinedFound, separatedFound)
            : (joinedFound || separatedFound || { counts: {}, total: 0, strongCounts: {}, strongTotal: 0 });
          result.counts = found.counts;
          result.total = found.total;
          result.strongCounts = found.strongCounts;
          result.strongTotal = found.strongTotal;
        };
        // A document with no extractable text is scanned by OCR whole; a
        // mixed document (extracted text plus image-only page content)
        // sends its untyped pages through the same OCR job in mixed mode,
        // where text-layer pages are skipped so their extracted text is
        // not counted twice.
        const needsOcr = !hasExtractedText || imageStreams > 0;
        if (needsOcr && pdfOcrAvailable()) {
          const mixed = hasExtractedText;
          if (mixed) applyExtractedCounts();
          // The typed text is counted the moment extraction lands: publish
          // the partial NOW, so the caller's block rules act on identifiers
          // in the typed layer without waiting for the OCR job's first
          // page. The onPage stream below keeps publishing as pages land.
          if (mixed && onPartial) onPartial(result);
          let o = null;
          let failure = null;
          let pagesRead = 0;
          let totalPagesKnown = null;
          try {
            o = await SR.ocrRecognizeScannedPdf(file, {
              mixed,
              onPage: (pageText, page, totalPages, meta) => {
                if (Number(page) > pagesRead) pagesRead = Number(page);
                if (Number(totalPages) > 0) totalPagesKnown = Number(totalPages);
                // Sum semantics, exactly like scanFiles merges files:
                // each page's counts are new content, not a re-read of
                // the same text (mergeCounts' max would drop repeats).
                // One exception: a page whose typed text rides along in
                // its OCR render. That typed part was already counted
                // from extraction, so detections are merged by
                // identifier identity, one-to-one: an OCR re-read of the
                // typed PAN adds nothing, while every detection the
                // typed layer cannot vouch for — a different PAN the
                // raster holds, even one the OCR reads while fumbling
                // the typed value — is kept and counted. Class-count
                // subtraction would have erased it (a PAN lost to a
                // fumbled PAN of the same class); identity never does.
                //
                // A matched pair is ONE occurrence counted once, with
                // the strongest evidence either layer produced. The
                // merge returns the kept (new) detections plus a
                // promotion for every pair the OCR layer saw as strong
                // while the typed side counted weak; the promotion
                // upgrades the aggregate's strong side only — clamped to
                // the class's weak slots, so a page re-scan whose
                // context differs from the extraction-time count can
                // never push strongCounts past counts. The divergence
                // itself (a keyword on the page before puts the
                // whole-document scan's context window across a page
                // boundary the per-page re-scan cannot see) is pinned by
                // test: extraction strong + re-scan weak + OCR strong
                // suppresses the promotion, and the occurrence's strong
                // evidence stands anyway — it was already counted
                // strong. The promotion lands before the snapshot below
                // publishes, so enforcement and events see the promoted
                // strength this page, not a page later or never. Counts
                // and total are untouched by a promotion: the occurrence
                // was already counted once. This function only ever
                // adds.
                const merged = SR.mergeLayerDetections(
                  SR.scanPIIItems(typeof pageText === 'string' ? pageText : ''),
                  meta && typeof meta.typedText === 'string' ? SR.scanPIIItems(meta.typedText) : null,
                );
                for (const item of merged.kept) {
                  result.counts[item.class] = (result.counts[item.class] || 0) + 1;
                  result.total += 1;
                  if (item.strength === 'strong') {
                    result.strongCounts[item.class] = (result.strongCounts[item.class] || 0) + 1;
                    result.strongTotal += 1;
                  }
                }
                for (const cls of merged.promotions) {
                  if ((result.strongCounts[cls] || 0) < (result.counts[cls] || 0)) {
                    result.strongCounts[cls] = (result.strongCounts[cls] || 0) + 1;
                    result.strongTotal += 1;
                  }
                }
                // Coverage grows with each page actually read, so a
                // partial snapshot reports the fraction read so far —
                // not the whole file, not zero.
                if (totalPagesKnown > 0) {
                  result.scannedBytes = Math.round((file.size * pagesRead) / totalPagesKnown);
                }
                // Surface the page now: the caller's block rules apply
                // per page, not when the whole document finishes. The
                // aggregate in scanFiles merges this file's result once,
                // at resolve — the partial is only a view.
                if (onPartial) onPartial(result);
              },
            });
          } catch (err) {
            failure = err;
          }
          if (failure) {
            // The identifiers of the pages read before the failure are
            // already counted above; the unread remainder is a real gap,
            // never a clean verdict.
            const pages = Math.max(pagesRead, Number(failure && failure.pagesRead) || 0);
            const total = Math.max(pages, Number(failure && failure.totalPages) || totalPagesKnown || 0);
            result.scannedBytes = total > 0 ? Math.round((file.size * pages) / total) : 0;
            result.unscanned = true;
            result.skipped = { ocrFailed: 1 };
            if (total > pages) result.skipped.pdfPagesUnread = total - pages;
            if (mixed && streamsUnread > 0) result.skipped.pdfStreamsUnread = streamsUnread;
            return result;
          }
          const pagesScanned = Math.max(0, Number(o && o.pagesScanned) || pagesRead);
          const totalPages = Math.max(pagesScanned, Number(o && o.totalPages) || 0);
          if (totalPages > pagesScanned) {
            // Pages the stopping rule never reached are real content we
            // did not look at: the file stays visibly unscanned, coverage
            // shrinks to the fraction actually read, and the count of
            // unread pages survives next to the numbers.
            result.unscanned = true;
            result.skipped = { pdfPagesUnread: totalPages - pagesScanned };
          } else if (mixed && totalPages === 0) {
            // No page count came back from a mixed document: the image
            // streams were still not read, so keep that gap visible.
            result.unscanned = true;
            result.skipped = { pdfImageStreams: imageStreams };
          }
          // The host's page classification may name raster it detected but
          // could not inspect (the OCR page budget, a walk stopped at
          // content): the file is partial whatever the page arithmetic
          // said, and the reason is recorded — no detected raster silently
          // rides home on a clean verdict. Decoration draws the host
          // deliberately skipped (letterhead logos) are counted too: the
          // skip is a decision, never a silence.
          const rasterUninspected = Math.max(0, Number(o && o.rasterUninspected) || 0);
          if (rasterUninspected > 0) {
            result.unscanned = true;
            result.skipped = Object.assign(result.skipped || {}, { pdfRasterUninspected: rasterUninspected });
          }
          const rasterDecorated = Math.max(0, Number(o && o.rasterDecorated) || 0);
          if (rasterDecorated > 0) {
            result.skipped = Object.assign(result.skipped || {}, { pdfDecorationImages: rasterDecorated });
          }
          if (mixed && streamsUnread > 0) {
            // Extraction also left a stream unread; OCR covering the pages
            // does not prove that stream's content was accounted for.
            result.unscanned = true;
            result.skipped = Object.assign(result.skipped || {}, { pdfStreamsUnread: streamsUnread });
          }
          result.scannedBytes = totalPages > 0
            ? Math.round((file.size * pagesScanned) / totalPages)
            : 0;
          return result;
        }
        if (!hasExtractedText) {
          result.unscanned = true;
          return result;
        }
        result.scannedBytes = file.size;
        applyExtractedCounts();
        // Text was found — but that is not the whole document if any
        // stream was never read or held only raster content (a typed cover
        // page over a scanned ID is the classic case). The file's coverage
        // is partial: it counts as unscanned, with the decision recorded,
        // so a "fully scanned" event cannot hide an unread ID.
        const unread = streamsUnread + imageStreams;
        if (unread > 0) {
          result.unscanned = true;
          result.skipped = Object.assign(result.skipped || {}, extracted.skipped);
        }
        return result;
      }
      if (kind === 'docx' || kind === 'xlsx' || kind === 'pptx') {
        // Office Open XML: the document's text parts are inflated and
        // scanned like any other text. Legacy .doc/.xls/.ppt (binary, not
        // zip) never reach this branch — they stay size-only.
        if (file.size > limitBytes) { result.unscanned = true; return result; }
        result.charged = file.size;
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
        const found = SR.scanPII(text);
        result.counts = found.counts;
        result.total = found.total;
        result.strongCounts = found.strongCounts;
        result.strongTotal = found.strongTotal;
        // Text came from some parts — but a part that was skipped (over
        // the stream cap, corrupt) means the document was only partly
        // read: a large worksheet or shared-strings table must not
        // disappear into a "fully scanned" verdict.
        if ((skipped.officePartsUnread || 0) > 0) result.unscanned = true;
        return result;
      }
      // text-like file: scan up to the cap
      const size = Math.min(file.size, limitBytes);
      result.charged = size;
      const buffer = await file.slice(0, size).arrayBuffer();
      const text = new TextDecoder('utf-8').decode(buffer);
      if (looksBinary(text)) {
        // decode noise (UTF-16 text, say): skipped rather than scanned
        result.unscanned = true;
        return result;
      }
      result.scannedBytes = size;
      const found = SR.scanPII(text);
      result.counts = found.counts;
      result.total = found.total;
      result.strongCounts = found.strongCounts;
      result.strongTotal = found.strongTotal;
      return result;
    } catch (err) {
      return { kind, charged: result.charged, scannedBytes: 0, unscanned: true, counts: {}, total: 0, strongCounts: {}, strongTotal: 0, skipped: {} };
    }
  }

  // Scan a submission's files and aggregate. Resolves with
  // { classes, total, strongCounts, strongTotal, bytes, scannedBytes,
  //   unscannedFiles, skipped, kinds } — mirrors SR.scanPII so upload
  // events read like paste events. `unscannedFiles` counts files that were
  // expected to be scannable but were not scanned — yielded nothing
  // (binary noise, a PDF with no extractable text, an image the OCR could
  // not process), sat over the byte budget, or sat over the file cap — so
  // under-coverage is visible. `skipped` records the decisions behind a
  // count (encrypted entries never inflated; images whose OCR failed)
  // so a "why" survives next to the count.
  //
  // `opts.onProgress` receives a snapshot of that same aggregate after the
  // loop starts and again each time an attemptable file's outcome is
  // decided (scanned, unscanned, or skipped by a cap), so a caller that
  // cannot wait for the whole scan — the upload's overall time budget, a
  // page that is closing — can report what is known so far. A scanned PDF
  // surfaces each of its pages the same way, as a snapshot of the
  // aggregate plus the pages read so far, while its job is still running.
  // Each snapshot
  // is a copy and adds `pendingFiles`: attemptable files whose turn has
  // not come yet. A caller that stops waiting must count those as
  // unscanned in its report, so leaving early shrinks nothing silently.
  // Files that are never scanned by design (archives; images with no OCR
  // client) are not attemptable and never appear as pending.
  SR.scanFiles = async function (files, opts) {
    const limitBytes = Math.max(1, Number(opts && opts.limitBytes) || SR.SCAN_LIMIT);
    const maxFiles = Math.max(1, Number(opts && opts.maxFiles) || SR.MAX_SCAN_FILES);
    const onProgress = opts && typeof opts.onProgress === 'function' ? opts.onProgress : null;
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
    for (const file of list) aggregate.bytes += file.size || 0;
    let budget = limitBytes;
    let scanned = 0;
    // Attemptable files, counted up front: kindOf reads name/type only —
    // no I/O — so this pre-pass is free and lets the first snapshot state
    // how many files are still outstanding.
    let attemptable = 0;
    for (const file of list) {
      const kind = kindOf(file);
      if (kind !== null && !(kind === 'image' && !ocrAvailable())) attemptable += 1;
    }
    let resolved = 0; // attemptable files whose outcome is decided
    const snapshot = () => ({
      classes: Object.assign({}, aggregate.classes),
      total: aggregate.total,
      strongCounts: Object.assign({}, aggregate.strongCounts),
      strongTotal: aggregate.strongTotal,
      bytes: aggregate.bytes,
      scannedBytes: aggregate.scannedBytes,
      unscannedFiles: aggregate.unscannedFiles,
      skipped: Object.assign({}, aggregate.skipped),
      kinds: Object.assign({}, aggregate.kinds),
      pendingFiles: attemptable - resolved,
    });
    if (onProgress) onProgress(snapshot());
    // A scanned PDF streams its pages: each page surfaces as a snapshot of
    // the aggregate so far plus the file's partial contribution, so a
    // caller's block rules see page 1 of a long document while the job is
    // still reading page 3. The aggregate itself is merged only when the
    // file resolves — the partial is a view, never a second merge.
    const partialSnapshot = (partial) => {
      const snap = snapshot(); // the in-flight file still counts as pending
      for (const [klass, count] of Object.entries(partial.counts || {})) {
        snap.classes[klass] = (snap.classes[klass] || 0) + count;
      }
      snap.total += partial.total || 0;
      for (const [klass, count] of Object.entries(partial.strongCounts || {})) {
        snap.strongCounts[klass] = (snap.strongCounts[klass] || 0) + count;
      }
      snap.strongTotal += partial.strongTotal || 0;
      snap.scannedBytes += partial.scannedBytes || 0;
      return snap;
    };
    for (const file of list) {
      const kind = kindOf(file); // name/type only — no I/O
      if (kind === null || (kind === 'image' && !ocrAvailable())) {
        // Archives, legacy binary office formats, unknown — and images
        // when no OCR client is present — are never scanned by design.
        // Not a cap slot (nothing to do) and not an unscanned count
        // (nothing was expected).
        recordKind(aggregate.kinds, file.name, 'unscanned');
        continue;
      }
      if ((budget <= 0 && kind !== 'image') || scanned >= maxFiles) {
        // Over a cap (byte budget or file count): the file is part of the
        // submission and its size is reported, but it was never attempted.
        // It counts as unscanned — same rule as an over-cap PDF — so the
        // caps cannot hide coverage loss. Images ride a pixel budget of
        // their own inside the OCR client, so byte-budget exhaustion does
        // not skip them; the file cap applies to every kind. kinds stays
        // bounded by maxFiles.
        aggregate.unscannedFiles += 1;
        resolved += 1;
        if (onProgress) onProgress(snapshot());
        continue;
      }
      scanned++;
      const one = await scanOne(file, budget,
        onProgress ? (partial) => onProgress(partialSnapshot(partial)) : null);
      // Images never charge the byte budget: their scanOne leaves `charged`
      // at 0 (their budget is pixels, inside the OCR client).
      budget -= Math.max(0, Number(one.charged) || 0);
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
      resolved += 1;
      if (onProgress) onProgress(snapshot());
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
