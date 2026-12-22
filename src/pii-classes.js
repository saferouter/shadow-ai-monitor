/*
 * Indian PII Recognizers — JavaScript implementation.
 *
 * The same identifier classes and check-digit validators as the Python
 * package, for browsers and service workers. Shape-only at match time;
 * the checks that make a match definitive (Verhoeff for Aadhaar, Luhn for
 * cards, mod-36 for GSTIN) happen in code.
 *
 * Dependency-free; attaches to globalThis.SR (SafeRouter namespace).
 * Vendored by shadow-ai-monitor; keep the two rule sets in sync through
 * the shared vectors in js/vectors.json.
 */
(function () {
  'use strict';
  const SR = (globalThis.SR = globalThis.SR || {});

  // Priority order mirrors the gateway: email first (so the UPI rule never
  // swallows an address), credit cards, Aadhaar, GSTIN, PAN, UPI,
  // +91-prefixed mobile before the bare mobile rule, ABHA, IFSC, bank
  // accounts last (deliberately broad — over-matching is the safe
  // direction). GSTIN claims before PAN because every GSTIN embeds a
  // PAN-shaped substring.
  SR.CLASSES = Object.freeze([
    'email',
    'creditcard',
    'aadhaar',
    'gstin',
    'pan',
    'upi',
    'mobile91',
    'mobile',
    'abha',
    'ifsc',
    'bank',
  ]);

  // Regexes — identical shapes to the gateway's rules.
  //
  // Measured noise (seeded corpus, 3,000 generated samples each; the noise
  // script prints the table and the noise test pins it in the library and in
  // its consumers). Rates are samples with at least one match:
  //
  //   bank        100% of date-times, ~90% of log lines and of any 9+ digit
  //               run, ~26% of hex ids. Always weak without bank context.
  //   mobile      100% of bare 10-digit runs leading 6-9, 0% otherwise.
  //   pan         100% of PAN-shaped tokens, only ~38% strong: the format
  //               has no check digit.
  //   ifsc        100% of IFSC-shaped tokens and 100% "strong": the strength
  //               rule trusts an uppercase prefix, which is shape, not proof.
  //   creditcard  ~10% of arbitrary 16-digit runs (Luhn); the rest fall to bank.
  //   aadhaar     ~10% of 12-digit runs leading 2-9 (Verhoeff).
  //   gstin       ~3% of GSTIN-shaped tokens (mod-36 check).
  //   prose, SVG path data, money amounts, IP addresses: no class matches.
  //
  // Classes claim spans in SR.CLASSES order, so a validated class wins over a
  // broader one: a Verhoeff-valid 12-digit number is aadhaar, not bank. Strong
  // counts are a triage signal, not a filter: every match is counted and
  // enforced; strongClasses only splits out the vouched subset.
  SR.REGEX = Object.freeze({
    // Standard email shape (the gateway uses its builtin email rule).
    // Bounded local part (RFC: 64 chars): a failed start costs at most
    // ~128 steps, so one '@' in a long word run cannot make the scan
    // quadratic. A longer run still matches; the span shrinks to the last
    // 64 characters of it.
    // Deliberately not matched: user@host without a TLD, display names, and
    // obfuscated forms ("user [at] host").
    email: /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
    // 13–19 digits, contiguous or space/hyphen grouped; Luhn decides.
    // A run that fails Luhn is not a card (it can still fall through to bank).
    creditcard: /(?<!\d)(?<!\d[ -])\d(?:[ -]?\d){12,18}(?![ -]?\d)/g,
    // Aadhaar: leading digit 2–9, optionally space-grouped; Verhoeff decides.
    // A 12-digit run leading 0/1, or failing Verhoeff, falls through to bank.
    aadhaar: /(?<!\d)(?<!\d[ -])[2-9]\d{3}[\s-]?\d{4}[\s-]?\d{4}(?![ -]?\d)/g,
    // GSTIN: 2-digit state + PAN + entity code + reserved + check char.
    // Position 14 accepts Z/D/C (TDS/TCS variants) — the checksum decides;
    // over-matching is the safe direction. Its PAN-shaped substring is
    // claimed here first, before the pan rule runs.
    gstin: /\b\d{2}[A-Za-z]{5}\d{4}[A-Za-z][1-9A-Z][A-Z0-9][A-Za-z0-9]\b/g,
    // PAN: 5 letters, 4 digits, 1 letter — normalised to uppercase first.
    // The format has no check digit: every PAN-shaped token matches. A
    // holder-type character or nearby keyword makes it strong, nothing more.
    pan: /\b[A-Za-z]{5}\d{4}[A-Za-z]\b/g,
    // UPI ID: local@handle, handle 2–64 letters (gateway's shape).
    // The letters-only handle keeps email addresses in the email class,
    // which is claimed first.
    upi: /\b[A-Za-z0-9._-]{2,256}@[A-Za-z]{2,64}\b/g,
    // +91-prefixed mobile — prefix must be replaced too; must precede bare.
    // Without the +91 the next rule is the one that matches.
    mobile91: /\+91[\-\s]?[6-9](?:[\-\s]?\d){9}(?![ -]?\d)/g,
    // Bare 10-digit mobile — also catches other grouped 10-digit numbers
    // (account numbers, for instance). The safe direction.
    // Only a 6–9 lead matches; always weak without phone context.
    mobile: /(?<!\d)(?<!\d[ -])[6-9](?:[\-\s]?\d){9}(?![ -]?\d)/g,
    // ABHA: gateway's grouped 14+-digit shape. Only that shape; no checksum.
    abha: /(?<!\d)\d{2}-\d{4}-\d{4}-\d{4}-\d{2}(?![ -]?\d)/g,
    // IFSC: 4 letters + 0 + 6 alphanumerics, case-insensitive like PAN
    // (the 0 is enforced by shape). No checksum exists: lowercase junk like
    // 'item0000001' fits and stays weak; an uppercase prefix is called strong
    // on shape alone.
    ifsc: /\b[A-Za-z]{4}0[A-Za-z0-9]{6}\b/g,
    // Bank accounts: 9 or more digits, contiguous or space/hyphen grouped.
    // (Real Indian accounts are 9-18 digits, but the pattern is
    // deliberately unbounded — over-matching is the safe direction.)
    // Dates and ids match too; always weak without bank context.
    bank: /(?<!\d)\d(?:[ -]?\d){8,}/g,
  });

  // --- Validators -------------------------------------------------------

  // Verhoeff (Aadhaar): tables per the standard algorithm.
  const VERHOEFF_D = [
    [0,1,2,3,4,5,6,7,8,9],
    [1,2,3,4,0,6,7,8,9,5],
    [2,3,4,0,1,7,8,9,5,6],
    [3,4,0,1,2,8,9,5,6,7],
    [4,0,1,2,3,9,5,6,7,8],
    [5,9,8,7,6,0,4,3,2,1],
    [6,5,9,8,7,1,0,4,3,2],
    [7,6,5,9,8,2,1,0,4,3],
    [8,7,6,5,9,3,2,1,0,4],
    [9,8,7,6,5,4,3,2,1,0],
  ];
  const VERHOEFF_P = [
    [0,1,2,3,4,5,6,7,8,9],
    [1,5,7,6,2,8,3,0,9,4],
    [5,8,0,3,7,9,6,1,4,2],
    [8,9,1,6,0,4,3,5,2,7],
    [9,4,5,3,1,2,6,8,7,0],
    [4,2,8,6,5,7,3,9,0,1],
    [2,7,9,3,8,0,6,4,1,5],
    [7,0,4,6,9,1,3,2,5,8],
  ];
  const VERHOEFF_INV = [0,4,3,2,1,5,6,7,8,9];

  SR.verhoeffValid = function (digits) {
    const clean = String(digits).replace(/\D/g, '');
    if (!clean) return false;
    let c = 0;
    const rev = clean.split('').reverse();
    for (let i = 0; i < rev.length; i++) {
      c = VERHOEFF_D[c][VERHOEFF_P[i % 8][+rev[i]]];
    }
    return c === 0;
  };

  // Check digit that makes `prefixDigits + check` Verhoeff-valid.
  SR.verhoeffCheckDigit = function (prefixDigits) {
    const clean = String(prefixDigits).replace(/\D/g, '');
    if (!clean) throw new Error('prefix has no digits');
    let c = 0;
    const rev = clean.split('').reverse();
    // The check digit will sit at position 0 of the reversed full number,
    // so existing digits shift one place: use (i+1) % 8.
    for (let i = 0; i < rev.length; i++) {
      c = VERHOEFF_D[c][VERHOEFF_P[(i + 1) % 8][+rev[i]]];
    }
    return VERHOEFF_INV[c];
  };

  // Luhn (credit cards).
  SR.luhnValid = function (digits) {
    const clean = String(digits).replace(/\D/g, '');
    if (!clean) return false;
    const rev = clean.split('').reverse();
    let sum = 0;
    for (let i = 0; i < rev.length; i++) {
      let d = +rev[i];
      if (i % 2 === 1) {
        d *= 2;
        if (d > 9) d -= 9;
      }
      sum += d;
    }
    return sum % 10 === 0;
  };

  SR.luhnCheckDigit = function (prefixDigits) {
    const clean = String(prefixDigits).replace(/\D/g, '');
    if (!clean) throw new Error('prefix has no digits');
    const rev = clean.split('').reverse();
    let sum = 0;
    for (let i = 0; i < rev.length; i++) {
      let d = +rev[i];
      if (i % 2 === 0) {
        // After the check digit is appended, this position is odd — double.
        d *= 2;
        if (d > 9) d -= 9;
      }
      sum += d;
    }
    return (10 - (sum % 10)) % 10;
  };

  // GSTIN checksum (mod-36 Luhn over the first 14 characters; weights
  // alternate 1, 2 starting at 1).
  const GST_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  SR.gstinValid = function (gstin) {
    const s = String(gstin).toUpperCase();
    if (!/^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z][A-Z0-9][A-Z0-9]$/.test(s)) return false;
    return SR.gstinCheckChar(s.slice(0, 14)) === s[14];
  };

  SR.gstinCheckChar = function (first14) {
    let total = 0;
    for (let i = 0; i < 14; i++) {
      const product = GST_ALPHABET.indexOf(first14[i]) * (i % 2 === 0 ? 1 : 2);
      total += Math.floor(product / 36) + (product % 36);
    }
    return GST_ALPHABET[(36 - (total % 36)) % 36];
  };

  // Contextual validators: a shape match is only accepted when the
  // class's check passes (P-1). IFSC's 0 is enforced by its regex shape;
  // GSTIN's Z is enforced by its regex shape.
  SR.validMatch = function (className, raw) {
    switch (className) {
      case 'aadhaar':
        return SR.verhoeffValid(SR.canonicalize('aadhaar', raw));
      case 'creditcard':
        return SR.luhnValid(SR.canonicalize('creditcard', raw));
      case 'gstin':
        return SR.gstinValid(SR.canonicalize('gstin', raw));
      default:
        return true;
    }
  };

  // --- Match strength ----------------------------------------------------
  //
  // Mirrors the Python implementation: shape-only classes (bank, bare
  // mobile, ABHA) are "weak" unless a context keyword appears within ±40
  // characters; a PAN is strong when its 4th character is a valid
  // holder-type code or a PAN keyword is nearby; an IFSC is strong when
  // its four-letter prefix is uppercase (real codes) or bank context is
  // nearby -- the shape also fits lowercase junk like `item0000001`;
  // everything else is strong. Detection never changes -- countMatches
  // still counts everything, and strongCounts/strongTotal carry the
  // vouched subset.

  SR.CONTEXT_WINDOW = 40;
  SR.PAN_HOLDERS = 'PCHFATBLJG';
  SR.CONTEXT_KEYWORDS = Object.freeze({
    bank: ['account', 'a/c', 'acct', 'savings', 'neft', 'imps', 'rtgs', 'ifsc', 'micr', 'bank', 'branch', 'beneficiary', 'deposit'],
    // IFSC is matched case-insensitively, so lowercase junk like
    // 'item0000001' fits the shape; bank context rescues a lowercase code
    // written in prose, and an all-uppercase prefix is strong on its own.
    ifsc: ['account', 'a/c', 'acct', 'savings', 'neft', 'imps', 'rtgs', 'ifsc', 'micr', 'bank', 'branch', 'beneficiary', 'deposit'],
    mobile: ['mobile', 'phone', 'contact', 'call', 'whatsapp', 'cell', 'tel'],
    abha: ['abha', 'abdm', 'health id', 'ayushman', 'pmjay', 'pm-jay'],
    pan: ['pan', 'permanent account', 'income tax'],
  });
  const KEYWORD_RES = {};
  for (const [klass, words] of Object.entries(SR.CONTEXT_KEYWORDS)) {
    KEYWORD_RES[klass] = words.map((word) => {
      const body = word
        .split(/\s+/)
        .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
        .join('\\s+');
      return new RegExp(`\\b${body}\\b`, 'i');
    });
  }

  SR.matchStrength = function (className, raw, window) {
    if (!SR.CONTEXT_KEYWORDS[className]) return 'strong';
    if (className === 'pan' && SR.PAN_HOLDERS.includes(raw[3].toUpperCase())) return 'strong';
    if (className === 'ifsc' && raw.slice(0, 4) === raw.slice(0, 4).toUpperCase()) return 'strong';
    // Every keyword needs a letter; skip the scans for digit-dense text
    // (a CSV of account numbers, say) so per-match strength work stays
    // constant and cheap.
    if (!/[a-z]/i.test(window)) return 'weak';
    const res = KEYWORD_RES[className];
    for (let i = 0; i < res.length; i++) {
      if (res[i].test(window)) return 'strong';
    }
    return 'weak';
  };

  // Detection counter for the paste-watch path (monitored sites):
  // claims spans in priority order and counts matches per class without
  // rewriting — the read-only half of the engine.
  //
  // Two guards keep large pastes cheap:
  // - digits from common Indic scripts and fullwidth forms are normalised
  //   to ASCII first (1:1 per character, so offsets stay valid) — matches
  //   the Python implementation;
  // - the @-shaped classes (email, upi) are skipped when the text has no
  //   '@', avoiding quadratic regex backtracking on large @-free inputs.
  SR.normalizeDigits = function (text) {
    const ranges = [
      [0x0660, 0x0669], // Arabic-Indic ٠-٩
      [0x06F0, 0x06F9], // Extended Arabic-Indic ۰-۹
      [0x0966, 0x096F], // Devanagari ०-९
      [0x09E6, 0x09EF], // Bengali ০-৯
      [0x0A66, 0x0A6F], // Gurmukhi ੦-੯
      [0x0AE6, 0x0AEF], // Gujarati ૦-૯
      [0x0B66, 0x0B6F], // Oriya ୦-୯
      [0x0BE6, 0x0BEF], // Tamil ௦-௯
      [0x0C66, 0x0C6F], // Telugu ౦-౯
      [0x0CE6, 0x0CEF], // Kannada ೦-೯
      [0x0D66, 0x0D6F], // Malayalam ൦-൯
      [0xFF10, 0xFF19], // Fullwidth ０-９
    ];
    const map = {};
    for (const [base] of ranges) {
      for (let d = 0; d <= 9; d++) map[base + d] = 48 + d;
    }
    return String(text).replace(/[\u0660-\u0669\u06F0-\u06F9\u0966-\u096F\u09E6-\u09EF\u0A66-\u0A6F\u0AE6-\u0AEF\u0B66-\u0B6F\u0BE6-\u0BEF\u0C66-\u0C6F\u0CE6-\u0CEF\u0D66-\u0D6F\uFF10-\uFF19]/g, (ch) =>
      String.fromCharCode(map[ch.charCodeAt(0)])
    );
  };

  SR.countMatches = function (text) {
    const counts = {};
    const strongCounts = {};
    let total = 0;
    let strongTotal = 0;
    if (typeof text !== 'string' || text.length === 0) {
      return { counts, total, strongCounts, strongTotal };
    }
    text = SR.normalizeDigits(text);
    const hasAt = text.includes('@');
    // Accepted spans live in two lists, both kept ascending and disjoint:
    // `merged` holds the spans accepted by fully processed classes, `pass`
    // the spans accepted so far by the class in flight (exec() yields
    // candidates in ascending order and overlapping candidates are
    // rejected, so plain pushes keep each list sorted). Every candidate
    // costs two binary searches -- the old single array was scanned
    // linearly over every claimed span, which made match-dense text (a
    // wide CSV of phone numbers, say) quadratic in the number of matches.
    let merged = { starts: [], ends: [] };
    const pass = { starts: [], ends: [] };
    const overlapsList = (spans, start, end) => {
      const { starts, ends } = spans;
      let lo = 0;
      let hi = starts.length - 1;
      let i = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (starts[mid] <= start) { i = mid; lo = mid + 1; } else { hi = mid - 1; }
      }
      if (i >= 0 && ends[i] > start) return true;
      return i + 1 < starts.length && starts[i + 1] < end;
    };
    for (const className of SR.CLASSES) {
      if (!hasAt && (className === 'email' || className === 'upi')) continue;
      const re = SR.REGEX[className];
      re.lastIndex = 0;
      pass.starts.length = 0;
      pass.ends.length = 0;
      let m;
      while ((m = re.exec(text)) !== null) {
        const start = m.index;
        const end = start + m[0].length;
        if (overlapsList(merged, start, end) || overlapsList(pass, start, end)) continue;
        if (!SR.validMatch(className, m[0])) continue;
        pass.starts.push(start);
        pass.ends.push(end);
        counts[className] = (counts[className] || 0) + 1;
        total += 1;
        const window = text.slice(
          Math.max(0, start - SR.CONTEXT_WINDOW),
          Math.min(text.length, end + SR.CONTEXT_WINDOW)
        );
        if (SR.matchStrength(className, m[0], window) === 'strong') {
          strongCounts[className] = (strongCounts[className] || 0) + 1;
          strongTotal += 1;
        }
      }
      if (pass.starts.length) {
        // Fold this class's spans into the merged list (both sorted and
        // disjoint, so a two-pointer merge suffices).
        const a = merged;
        const b = pass;
        const starts = [];
        const ends = [];
        let i = 0;
        let j = 0;
        while (i < a.starts.length && j < b.starts.length) {
          if (a.starts[i] <= b.starts[j]) {
            starts.push(a.starts[i]);
            ends.push(a.ends[i]);
            i += 1;
          } else {
            starts.push(b.starts[j]);
            ends.push(b.ends[j]);
            j += 1;
          }
        }
        for (; i < a.starts.length; i++) { starts.push(a.starts[i]); ends.push(a.ends[i]); }
        for (; j < b.starts.length; j++) { starts.push(b.starts[j]); ends.push(b.ends[j]); }
        merged = { starts, ends };
      }
    }
    return { counts, total, strongCounts, strongTotal };
  };
  // --- Canonicalisation --------------------------------------------------
  // Two spellings of the same value ("98765 43210" and "9876543210",
  // "abcde1234f" and "ABCDE1234F") must yield the same surrogate.

  SR.canonicalize = function (className, raw) {
    const digits = () => String(raw).replace(/\D/g, '');
    switch (className) {
      case 'pan':
      case 'ifsc':
      case 'gstin':
        return String(raw).toUpperCase();
      case 'email':
        return String(raw).toLowerCase();
      case 'upi':
        return String(raw).toLowerCase();
      case 'aadhaar':
      case 'mobile':
      case 'abha':
      case 'bank':
      case 'creditcard':
        return digits();
      case 'mobile91': {
        // Canonical form excludes the +91 prefix: '+919876543210' and
        // '+91 98765 43210' are the same number.
        const s = String(raw);
        const m = s.match(/^\+91/);
        return (m ? s.slice(m[0].length) : s).replace(/\D/g, '');
      }
      default:
        return String(raw);
    }
  };
})();
