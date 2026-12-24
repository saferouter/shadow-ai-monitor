/*
 * Indian PII Recognizers — JavaScript implementation.
 *
 * The same identifier classes, check-digit validators, context rules and
 * strength semantics as the Python package, for browsers and service
 * workers. Shape-only at match time; checksum checks (Verhoeff for Aadhaar,
 * Luhn for cards, mod-36 for GSTIN) happen in code.
 *
 * Dependency-free; attaches to globalThis.SR (SafeRouter namespace).
 * Vendored by shadow-ai-monitor; keep the two rule sets in sync through
 * the shared vectors in js/vectors.json.
 */
(function () {
  'use strict';
  const SR = (globalThis.SR = globalThis.SR || {});

  // Priority order mirrors the Python implementation: validated and narrow
  // shapes claim spans before broader ones. GSTIN claims before PAN because
  // every GSTIN embeds a PAN-shaped substring; email/ABHA-address claim
  // before UPI; mobile91 before bare mobile; bank accounts last.
  SR.CLASSES = Object.freeze([
    'email',
    'creditcard',
    'aadhaar',
    'gstin',
    'iec',
    'pan',
    'abha_address',
    'upi',
    'landline',
    'mobile91',
    'mobile',
    'abha',
    'ifsc',
    'passport',
    'voter_id',
    'driving_licence',
    'cin',
    'llpin',
    'tan',
    'din',
    'dob',
    'address',
    'pincode',
    'name',
    'utr',
    'bank',
  ]);

  SR.CONTEXT_WINDOW = 40;
  SR.PAN_HOLDERS = 'PCHFATBLJG';
  SR.CHECKSUM_CLASSES = Object.freeze(['aadhaar', 'creditcard', 'gstin']);

  // Common entity taxonomy (matches indian_pii/taxonomy.py).
  SR.ENTITY_TYPES = Object.freeze({
    email: 'IN_EMAIL',
    creditcard: 'IN_CREDITCARD',
    aadhaar: 'IN_AADHAAR',
    gstin: 'IN_GSTIN',
    pan: 'IN_PAN',
    abha_address: 'IN_ABHA_ADDRESS',
    upi: 'IN_UPI',
    mobile91: 'IN_MOBILE91',
    mobile: 'IN_MOBILE',
    abha: 'IN_ABHA',
    ifsc: 'IN_IFSC',
    passport: 'IN_PASSPORT',
    voter_id: 'IN_VOTER_ID',
    driving_licence: 'IN_DRIVING_LICENCE',
    cin: 'IN_CIN',
    llpin: 'IN_LLPIN',
    tan: 'IN_TAN',
    iec: 'IN_IEC',
    din: 'IN_DIN',
    landline: 'IN_LANDLINE',
    dob: 'IN_DOB',
    pincode: 'IN_PINCODE',
    name: 'IN_NAME',
    address: 'IN_ADDRESS',
    utr: 'IN_UTR',
    bank: 'IN_BANK',
  });

  SR.ENTITY_CATEGORIES = Object.freeze({
    email: 'contact', creditcard: 'financial', aadhaar: 'identity',
    gstin: 'tax_business', pan: 'tax_business', abha_address: 'healthcare',
    upi: 'financial', mobile91: 'contact', mobile: 'contact', abha: 'healthcare',
    ifsc: 'financial', passport: 'identity', voter_id: 'identity',
    driving_licence: 'identity', cin: 'tax_business', llpin: 'tax_business',
    tan: 'tax_business', iec: 'tax_business', din: 'tax_business',
    landline: 'contact', dob: 'personal', address: 'personal',
    pincode: 'personal', name: 'personal', utr: 'financial', bank: 'financial',
  });

  SR.PLACEHOLDERS = Object.freeze({
    email: '<EMAIL_ADDRESS>',
    creditcard: '<CREDIT_CARD>',
    aadhaar: '<AADHAAR>',
    gstin: '<GSTIN>',
    iec: '<IEC>',
    pan: '<PAN>',
    abha_address: '<ABHA_ADDRESS>',
    upi: '<UPI_ID>',
    mobile91: '<PHONE_NUMBER>',
    mobile: '<PHONE_NUMBER>',
    abha: '<ABHA_NUMBER>',
    ifsc: '<IFSC_CODE>',
    passport: '<PASSPORT>',
    voter_id: '<VOTER_ID>',
    driving_licence: '<DRIVING_LICENCE>',
    cin: '<CIN>',
    llpin: '<LLPIN>',
    tan: '<TAN>',
    din: '<DIN>',
    landline: '<LANDLINE>',
    dob: '<DATE_OF_BIRTH>',
    address: '<ADDRESS>',
    pincode: '<PINCODE>',
    name: '<PERSON_NAME>',
    utr: '<UTR>',
    bank: '<BANK_ACCOUNT>',
  });

  // Rear-name and address building blocks shared with the Python patterns.
  // Digits and sentence punctuation (such as the Devanagari danda) are
  // excluded from Indic tokens so a span never absorbs them.
  const INDIC_WORD_CLASS =
    '\\u0900-\\u0963\\u0970-\\u097f' + // Devanagari
    '\\u0980-\\u09e3\\u09f0-\\u09ff' + // Bengali
    '\\u0a01-\\u0a65\\u0a70-\\u0a7f' + // Gurmukhi
    '\\u0a81-\\u0ae5\\u0af0-\\u0aff' + // Gujarati
    '\\u0b01-\\u0b65\\u0b70-\\u0b7f' + // Oriya
    '\\u0b82-\\u0be5\\u0bf0-\\u0bff' + // Tamil
    '\\u0c00-\\u0c65\\u0c70-\\u0c7f' + // Telugu
    '\\u0c80-\\u0ce5\\u0cf0-\\u0cff' + // Kannada
    '\\u0d00-\\u0d65\\u0d70-\\u0d7f';  // Malayalam
  const NAME_BOUNDARY_CLASS = 'A-Za-z' + INDIC_WORD_CLASS;
  // A Latin name token ends in a letter. A dot is allowed only for a known
  // title abbreviation or a single-letter initial, so sentence-final periods
  // are never swallowed into a name span.
  const LATIN_NAME_TOKEN =
    "(?:(?:Dr|Mr|Mrs|Ms|Miss|Prof|Shri|Smt|Sri|Kumari)\\.|[A-Z]\\.|[A-Z][A-Za-z'-]*)";
  const INDIC_NAME_TOKEN = '[' + INDIC_WORD_CLASS + ']{1,32}';
  const NAME_TOKEN = '(?:' + LATIN_NAME_TOKEN + '|' + INDIC_NAME_TOKEN + ')';
  // Address words likewise end in a letter; an internal dot is allowed only
  // when it is followed by another letter. Common dotted abbreviations and
  // initials (St., Rd., No., M.G.) remain valid word tokens, while a
  // sentence-final period is not swallowed into the address span.
  const ADDRESS_ABBREVIATION =
    "(?:(?:[A-Za-z]\\.){1,4}|" +
    "(?:St|Rd|No|Dr|Mr|Mrs|Ms|Prof|Apt|Ave|Blvd|Ln|Sq|Hwy|Dept|Dist|Dt|" +
    "Jr|Sr|Mt|Ft|Co|Ltd|Inc|Govt)\\.)";
  const ADDRESS_WORD =
    '(?:' + ADDRESS_ABBREVIATION + '|' +
    "[A-Za-z](?:[A-Za-z'-]|\\.(?=[A-Za-z])){0,23}[A-Za-z]?)";

  // Regexes — identical shapes to the Python patterns.
  //
  // These objects are private to the scanner. The public SR.REGEX and
  // SR.RECOGNIZERS[*].regex properties return fresh clones, so a consumer
  // mutating lastIndex can never change detector state. The scanner still
  // resets lastIndex before and after every class scan.
  const INTERNAL_REGEX = Object.freeze({
    // Standard email shape. Bounded local part: a failed start costs at most
    // ~128 steps, so one '@' in a long word run cannot make the scan
    // quadratic. A longer run still matches; the span shrinks to the last
    // 64 characters.
    email: /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
    // 13–19 digits, contiguous or space/hyphen grouped; Luhn decides.
    creditcard: /(?<![A-Za-z0-9])(?<!\d[ -])\d(?:[ -]?\d){12,18}(?![A-Za-z0-9])(?![ -]?\d)/g,
    // Aadhaar: leading digit 2–9, optionally space-grouped; Verhoeff decides.
    aadhaar: /(?<![A-Za-z0-9])(?<!\d[ -])[2-9]\d{3}[\s-]?\d{4}[\s-]?\d{4}(?![A-Za-z0-9])(?![ -]?\d)/g,
    // GSTIN: 2-digit state + PAN + entity code + reserved + check char.
    gstin: /\b\d{2}[A-Za-z]{5}\d{4}[A-Za-z][1-9A-Z][A-Z0-9][A-Za-z0-9]\b/g,
    // IEC: ten-digit legacy code or PAN-shaped current code. Context gated.
    iec: /(?<![A-Za-z0-9])(?:[0-9]{10}|[A-Za-z]{5}[0-9]{4}[A-Za-z])(?![A-Za-z0-9])/g,
    // PAN: 5 letters, 4 digits, 1 letter.
    pan: /\b[A-Za-z]{5}\d{4}[A-Za-z]\b/g,
    // ABHA address: local part @ abdm / sbx / ndhm.
    abha_address: /\b[A-Za-z0-9._-]{2,64}@(?:[Aa][Bb][Dd][Mm]|[Ss][Bb][Xx]|[Nn][Dd][Hh][Mm])\b/g,
    // UPI ID: local@handle, handle 2–64 letters.
    upi: /\b[A-Za-z0-9._-]{2,256}@[A-Za-z]{2,64}\b/g,
    // +91-prefixed mobile — must precede bare mobile.
    mobile91: /(?<![A-Za-z0-9])\+91[\-\s]?[6-9](?:[\-\s]?\d){9}(?![A-Za-z0-9])(?![ -]?\d)/g,
    // Bare 10-digit mobile — also catches grouped 10-digit numbers.
    mobile: /(?<![A-Za-z0-9])(?<!\d[ -])[6-9](?:[\-\s]?\d){9}(?![A-Za-z0-9])(?![ -]?\d)/g,
    // ABHA: official 14-digit grouping and legacy 16-digit grouping.
    abha: /(?<![A-Za-z0-9])(?:[0-9]{2}-[0-9]{4}-[0-9]{4}-[0-9]{4}-[0-9]{2}|[0-9]{2}-[0-9]{4}-[0-9]{4}-[0-9]{4})(?![A-Za-z0-9])(?![ -]?\d)/g,
    // IFSC: 4 letters + 0 + 6 alphanumerics (case-insensitive).
    ifsc: /\b[A-Za-z]{4}0[A-Za-z0-9]{6}\b/g,
    // Passport: 1 letter + 7 digits.
    passport: /(?<![A-Za-z0-9])[A-Za-z][0-9]{7}(?![A-Za-z0-9])/g,
    // Voter ID / EPIC: 3 letters + 7 digits.
    voter_id: /(?<![A-Za-z0-9])[A-Za-z]{3}[0-9]{7}(?![A-Za-z0-9])/g,
    // Driving licence: SS RTO YYYY NNNNNNN (optional separators).
    driving_licence: /(?<![A-Za-z0-9])[A-Za-z]{2}[-\s]?[0-9]{2}[-\s]?[0-9]{4}[-\s]?[0-9]{7}(?![A-Za-z0-9])/g,
    // CIN: listed/unlisted + NIC + state + year + type + registration.
    cin: /(?<![A-Za-z0-9])[LUlu][0-9]{5}[A-Za-z]{2}[0-9]{4}[A-Za-z]{3}[0-9]{6}(?![A-Za-z0-9])/g,
    // LLPIN: 3 letters, hyphen, 4 digits.
    llpin: /(?<![A-Za-z0-9])[A-Za-z]{3}-[0-9]{4}(?![A-Za-z0-9])/g,
    // TAN: 4 letters + 5 digits + 1 letter.
    tan: /(?<![A-Za-z0-9])[A-Za-z]{4}[0-9]{5}[A-Za-z](?![A-Za-z0-9])/g,
    // DIN: 8 digits, context required.
    din: /(?<![A-Za-z0-9])[0-9]{8}(?![A-Za-z0-9])(?![ -]?\d)/g,
    // Landline: optional +91, STD code, separator, 6-8 digit subscriber.
    landline: /(?<![A-Za-z0-9])(?:\+?91[\s-]?)?(?:\([0-9]{2,5}\)|[0-9]{2,5})[\s-][0-9]{3,4}[\s-]?[0-9]{3,4}(?![A-Za-z0-9])(?![ -]?\d)/g,
    // DOB: DD/MM/YYYY, ISO YYYY-MM-DD, or named-month forms.
    dob: /(?<![0-9A-Za-z])(?:[0-3]?[0-9][/.-][0-1]?[0-9][/.-](?:19|20)[0-9]{2}|(?:19|20)[0-9]{2}[/.-][0-1]?[0-9][/.-][0-3]?[0-9]|[0-3]?[0-9]\s+[A-Za-z]{3,9},?\s+(?:19|20)[0-9]{2}|[A-Za-z]{3,9}\s+[0-3]?[0-9],?\s+(?:19|20)[0-9]{2})(?![0-9A-Za-z])/g,
    // Residential address heuristic (context required).
    address: new RegExp(
      '(?<![A-Za-z0-9])' +
      '(?:(?:(?:Flat|House|Plot|Door|Shop|Unit|Apt|Apartment)[ \\t]+)?' +
      '[0-9]{1,4}(?:st|nd|rd|th)?[A-Za-z]?[,\\s]+)?' +
      '(?:' + ADDRESS_WORD + '[,\\s]+){0,5}?' +
      '(?:Road|Rd|Street|St|Lane|Nagar|Colony|Sector|Phase|Block|Village|' +
      'Tehsil|District|Taluk|Apartment|Apartments|Flats?|Building|Marg|' +
      'Chowk|Park|Society|Layout|Extension|Cross|Residency|Heights|' +
      'Enclave|Vihar)' +
      '(?![A-Za-z])' +
      '(?:[,\\s]+(?:' + ADDRESS_WORD + '|' +
      '[0-9]{1,4}(?:st|nd|rd|th)?[A-Za-z]?(?![0-9A-Za-z]))){0,4}',
      'gi'
    ),
    // PIN code: 6 digits, leading 1-8, context required.
    pincode: /(?<![A-Za-z0-9])[1-8][0-9]{5}(?![A-Za-z0-9])(?![ -]?\d)/g,
    // Name heuristic: 2-4 capitalised Latin or Indic-script words, context
    // required.
    name: new RegExp(
      '(?<![' + NAME_BOUNDARY_CLASS + '])' +
      NAME_TOKEN +
      '(?:[ \\t]+' + NAME_TOKEN + '){1,3}' +
      '(?![' + NAME_BOUNDARY_CLASS + '])',
      'g'
    ),
    // UTR / transaction reference: 12-22 alphanumerics with a digit.
    utr: /(?<![A-Za-z0-9])(?=[A-Za-z0-9]{0,21}[0-9])[A-Za-z0-9]{12,22}(?![A-Za-z0-9])/g,
    // Bank accounts: 9 or more digits, contiguous or grouped.
    bank: /(?<![A-Za-z0-9])(?<!\d[ -])\d(?:[ -]?\d){8,}(?![A-Za-z0-9])(?![ -]?\d)/g,
  });

  const cloneRegex = (re) => new RegExp(re.source, re.flags);

  SR.REGEX = {};
  for (const className of SR.CLASSES) {
    Object.defineProperty(SR.REGEX, className, {
      enumerable: true,
      get() {
        return cloneRegex(INTERNAL_REGEX[className]);
      },
    });
  }
  Object.freeze(SR.REGEX);

  // --- Validators -------------------------------------------------------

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

  SR.verhoeffCheckDigit = function (prefixDigits) {
    const clean = String(prefixDigits).replace(/\D/g, '');
    if (!clean) throw new Error('prefix has no digits');
    let c = 0;
    const rev = clean.split('').reverse();
    for (let i = 0; i < rev.length; i++) {
      c = VERHOEFF_D[c][VERHOEFF_P[(i + 1) % 8][+rev[i]]];
    }
    return VERHOEFF_INV[c];
  };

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
        d *= 2;
        if (d > 9) d -= 9;
      }
      sum += d;
    }
    return (10 - (sum % 10)) % 10;
  };

  const GST_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  SR.gstinValid = function (gstin) {
    const s = String(gstin).toUpperCase();
    if (!/^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z][A-Z0-9][A-Z0-9]$/.test(s)) return false;
    return SR.gstinCheckChar(s.slice(0, 14)) === s[14];
  };

  SR.gstinCheckChar = function (first14) {
    const s = String(first14).toUpperCase();
    if (s.length !== 14 || /[^0-9A-Z]/.test(s)) {
      throw new Error('need 14 characters from 0-9A-Z');
    }
    let total = 0;
    for (let i = 0; i < 14; i++) {
      const product = GST_ALPHABET.indexOf(s[i]) * (i % 2 === 0 ? 1 : 2);
      total += Math.floor(product / 36) + (product % 36);
    }
    return GST_ALPHABET[(36 - (total % 36)) % 36];
  };

  // Structural validators. No public checksum exists for these formats.
  const STATE_CODES = 'AN AP AR AS BR CH CG DD DL DN GA GJ HR HP JK JH KA KL LA LD MH ML MN MP MZ NL OD OR PB PY RJ SK TN TR TS TG UK UP UT WB'.split(' ');
  const STATE_SET = {};
  for (const s of STATE_CODES) STATE_SET[s] = true;
  const CURRENT_YEAR = new Date().getFullYear();

  SR.panValid = (v) => /^[A-Z]{5}[0-9]{4}[A-Z]$/.test(String(v).toUpperCase());
  SR.ifscValid = (v) => /^[A-Z]{4}0[A-Z0-9]{6}$/.test(String(v).toUpperCase());
  SR.passportValid = (v) => /^[A-Z][0-9]{7}$/.test(String(v).toUpperCase());
  SR.voterIdValid = (v) => /^[A-Z]{3}[0-9]{7}$/.test(String(v).toUpperCase());
  SR.drivingLicenceValid = (v) => {
    const s = String(v).replace(/[^A-Za-z0-9]/g, '').toUpperCase();
    if (!/^[A-Z]{2}[0-9]{2}[0-9]{4}[0-9]{7}$/.test(s)) return false;
    const year = parseInt(s.slice(4, 8), 10);
    return STATE_SET[s.slice(0, 2)] === true && year >= 1950 && year <= CURRENT_YEAR + 1;
  };
  SR.cinValid = (v) => {
    const s = String(v).trim().toUpperCase();
    if (!/^[LU][0-9]{5}[A-Z]{2}[0-9]{4}[A-Z]{3}[0-9]{6}$/.test(s)) return false;
    const year = parseInt(s.slice(8, 12), 10);
    return STATE_SET[s.slice(6, 8)] === true && year >= 1850 && year <= CURRENT_YEAR + 1;
  };
  SR.llpinValid = (v) => /^[A-Z]{3}-[0-9]{4}$/.test(String(v).trim().toUpperCase());
  SR.tanValid = (v) => /^[A-Z]{4}[0-9]{5}[A-Z]$/.test(String(v).toUpperCase());
  SR.dinValid = (v) => /^[0-9]{8}$/.test(String(v).trim());
  SR.iecValid = (v) => /^(?:[0-9]{10}|[A-Z]{5}[0-9]{4}[A-Z])$/.test(String(v).trim().toUpperCase());
  SR.utrValid = (v) => {
    const s = String(v).trim().toUpperCase();
    return /^[A-Z0-9]{12,22}$/.test(s) && /[0-9]/.test(s);
  };
  const landlineDigits = (value) => {
    let digits = String(value).replace(/\D/g, '');
    if (digits.startsWith('91') && (digits.length === 12 || digits.length === 13)) digits = digits.slice(2);
    if (digits.startsWith('0')) digits = digits.slice(1);
    return digits;
  };
  const landlineHasPrefix = (value) => {
    const digits = String(value).replace(/\D/g, '');
    if (digits.startsWith('0')) return true;
    return digits.startsWith('91') && (digits.length === 12 || digits.length === 13);
  };
  SR.landlineValid = (v) => {
    const national = landlineDigits(v);
    if (!/^[0-9]{10}$/.test(national)) return false;
    if (national.startsWith('9') && !landlineHasPrefix(v)) return false;
    return true;
  };
  SR.pincodeValid = (v) => /^[1-8][0-9]{5}$/.test(String(v).trim());
  SR.abhaValid = (v) => /^(?:[0-9]{2}-[0-9]{4}-[0-9]{4}-[0-9]{4}-[0-9]{2}|[0-9]{2}-[0-9]{4}-[0-9]{4}-[0-9]{4})$/.test(String(v).trim());
  SR.abhaAddressValid = (v) => /^[a-z0-9._-]{2,64}@(?:abdm|sbx|ndhm)$/.test(String(v).trim().toLowerCase());

  const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
  SR.dobValid = (v) => {
    const s = String(v).trim().replace(/\s+/g, ' ');
    if (!s) return false;
    let day = null, month = null, year = null, m = null;
    m = s.match(/^([0-9]{1,2})[/.-]([0-9]{1,2})[/.-]([0-9]{4})$/);
    if (m) { day = +m[1]; month = +m[2]; year = +m[3]; }
    if (!m) {
      m = s.match(/^([0-9]{4})[/.-]([0-9]{1,2})[/.-]([0-9]{1,2})$/);
      if (m) { year = +m[1]; month = +m[2]; day = +m[3]; }
    }
    if (!m) {
      m = s.match(/^([0-9]{1,2})[ \t]+([A-Za-z]{3,9}),?[ \t]+([0-9]{4})$/);
      if (m) { day = +m[1]; month = MONTHS[m[2].toLowerCase().slice(0, 3)] || null; year = +m[3]; }
    }
    if (!m) {
      m = s.match(/^([A-Za-z]{3,9})[ \t]+([0-9]{1,2}),?[ \t]+([0-9]{4})$/);
      if (m) { month = MONTHS[m[1].toLowerCase().slice(0, 3)] || null; day = +m[2]; year = +m[3]; }
    }
    if (!m || month === null || day === null || year === null) return false;
    if (year < 1900 || year > CURRENT_YEAR) return false;
    const dt = new Date(Date.UTC(year, month - 1, day));
    return dt.getUTCFullYear() === year && dt.getUTCMonth() === month - 1 && dt.getUTCDate() === day;
  };
  const ADDRESS_CUE = /\b(?:road|rd|street|st|lane|nagar|colony|sector|phase|block|village|tehsil|district|taluk|apartments?|flats?|building|marg|chowk|park|society|layout|extension|cross|residency|heights|enclave|vihar)\b/i;
  // Validation is case-insensitive on Latin letters (matching Python's
  // name_valid), while still rejecting sentence-final punctuation.
  const LATIN_NAME_VALID_TOKEN =
    '(?:(?:Dr|Mr|Mrs|Ms|Miss|Prof|Shri|Smt|Sri|Kumari)\\.|[A-Za-z]\\.|[A-Za-z][A-Za-z\'-]*)';
  const NAME_VALID_TOKEN =
    '(?:' + LATIN_NAME_VALID_TOKEN + '|[' + INDIC_WORD_CLASS + ']+)';
  const NAME_VALID_RE = new RegExp(
    '^' + NAME_VALID_TOKEN + '(?:[ \\t]+' + NAME_VALID_TOKEN + '){1,3}$'
  );
  SR.nameValid = (v) => {
    const s = String(v).trim().replace(/\s+/g, ' ');
    return s.length > 0 && s.length <= 80 && NAME_VALID_RE.test(s);
  };
  SR.addressValid = (v) => {
    const s = String(v).trim().replace(/\s+/g, ' ');
    if (!s || /[.,;:!?]$/.test(s)) return false;
    return s.length >= 5 && s.length <= 240 && ADDRESS_CUE.test(s);
  };

  const VALIDATORS = {
    aadhaar: (v) => SR.verhoeffValid(v),
    creditcard: (v) => SR.luhnValid(v),
    gstin: (v) => SR.gstinValid(v),
    ifsc: (v) => SR.ifscValid(v),
    pan: (v) => SR.panValid(v),
    abha: (v) => SR.abhaValid(v),
    abha_address: (v) => SR.abhaAddressValid(v),
    passport: (v) => SR.passportValid(v),
    voter_id: (v) => SR.voterIdValid(v),
    driving_licence: (v) => SR.drivingLicenceValid(v),
    cin: (v) => SR.cinValid(v),
    llpin: (v) => SR.llpinValid(v),
    tan: (v) => SR.tanValid(v),
    din: (v) => SR.dinValid(v),
    iec: (v) => SR.iecValid(v),
    utr: (v) => SR.utrValid(v),
    landline: (v) => SR.landlineValid(v),
    pincode: (v) => SR.pincodeValid(v),
    dob: (v) => SR.dobValid(v),
    name: (v) => SR.nameValid(v),
    address: (v) => SR.addressValid(v),
  };

  SR.validMatch = function (className, raw) {
    if (!SR.CLASSES.includes(className)) return false;
    const validator = VALIDATORS[className];
    return validator ? validator(raw) : true;
  };

  // --- Context and match strength ---------------------------------------

  SR.CONTEXT_KEYWORDS = Object.freeze({
    bank: ['account', 'a/c', 'acct', 'savings', 'neft', 'imps', 'rtgs', 'ifsc', 'micr', 'bank', 'branch', 'beneficiary', 'deposit'],
    ifsc: ['account', 'a/c', 'acct', 'savings', 'neft', 'imps', 'rtgs', 'ifsc', 'micr', 'bank', 'branch', 'beneficiary', 'deposit'],
    mobile: ['mobile', 'phone', 'contact', 'call', 'whatsapp', 'cell', 'tel'],
    abha: ['abha', 'abdm', 'health id', 'ayushman', 'pmjay', 'pm-jay'],
    pan: ['pan', 'permanent account', 'income tax'],
    passport: ['passport', 'passport number', 'passport no', 'passport no.', 'travel document', 'पासपोर्ट'],
    voter_id: ['voter', 'voter id', 'voter card', 'epic', 'epic number', 'election', 'electoral', 'elector', 'मतदाता', 'मतदाता पहचान'],
    driving_licence: ['driving licence', 'driving license', 'driving licence no', 'driving license no', 'driving licence number', 'driving license number', 'dl', 'dl no', 'sarathi', 'ड्राइविंग लाइसेंस'],
    cin: ['cin', 'corporate identification number', 'corporate identity number', 'company identification number', 'mca', 'registration number'],
    llpin: ['llpin', 'llp', 'llp identification number', 'limited liability partnership', 'mca'],
    tan: ['tan', 'tax deduction', 'tax collected', 'tds', 'tcs', 'withholding'],
    din: ['din', 'director identification number', 'director identification no', 'director id'],
    iec: ['iec', 'import export code', 'importer exporter code', 'importer-exporter code', 'dgft'],
    utr: ['utr', 'unique transaction reference', 'transaction reference', 'transaction ref', 'neft reference', 'rtgs reference', 'rrn', 'bank reference'],
    landline: ['landline', 'tel', 'telephone', 'phone', 'std', 'landline number', 'office number'],
    pincode: ['pin', 'pincode', 'pin code', 'postal code', 'post code', 'zip', 'zip code', 'address', 'pata', 'पता', 'road', 'rd', 'street', 'st', 'lane', 'nagar', 'colony', 'sector', 'phase', 'block', 'village', 'tehsil', 'district', 'taluk', 'apartment', 'apartments', 'flat', 'flats', 'building', 'marg', 'chowk', 'park', 'society', 'layout', 'extension', 'cross', 'residency', 'heights', 'enclave', 'vihar'],
    dob: ['dob', 'd.o.b', 'date of birth', 'birth date', 'birthdate', 'born', 'जन्म', 'जन्म तिथि', 'janm tithi'],
    name: ['name', 'full name', 'customer name', 'patient name', 'employee name', 'naam', 'नाम', 'नाव', 'নাম', 'નામ', 'ਨਾਮ', 'ନାମ', 'பெயர்', 'పేరు', 'ಹೆಸರು', 'പേര്', 'പേര്\u200d', 'mr', 'mrs', 'ms', 'miss', 'dr', 'shri', 'smt', 'sri', 'kumari', 'prof'],
    address: ['address', 'addr', 'residence', 'residential', 'mailing address', 'home address', 'permanent address', 'correspondence address', 'pata', 'पता', 'निवास'],
  });

  // Explicit non-PII labels that disqualify a shape-only candidate when no
  // positive context keyword for the class is present.
  SR.NEGATIVE_CONTEXT = Object.freeze({
    bank: ['order', 'order id', 'order_id', 'order number', 'tracking', 'tracking number', 'tracking reference', 'reference', 'timestamp', 'ts', 'epoch', 'sku', 'batch', 'batch identifier', 'lot', 'shipment lot', 'utr', 'ticket'],
    mobile: ['order', 'order id', 'order_id', 'order number', 'tracking', 'tracking number', 'tracking reference', 'reference', 'timestamp', 'ts', 'epoch', 'sku', 'batch', 'lot', 'ticket', 'log'],
    ifsc: ['sku', 'item code', 'product code', 'part number', 'catalog', 'order', 'order id', 'order_id', 'batch'],
    abha: ['batch', 'batch identifier', 'lot', 'reference', 'tracking'],
  });

  // Documentation/example phrases that do not vouch for a PAN whose holder
  // character is already invalid (for example the canonical ABCDE1234F).
  SR.DOCUMENTATION_CONTEXT = Object.freeze({
    pan: ['pan format', 'pan example', 'example pan', 'sample pan', 'dummy pan', 'format example', 'training slide'],
  });

  // Context that says a checksum-failing card/Aadhaar-shaped run should be
  // rejected rather than reinterpreted as a bank account.
  SR.INVALID_FALLBACK_CONTEXT = Object.freeze({
    aadhaar: ['aadhaar', 'adhaar', 'आधार', 'uidai'],
    creditcard: ['card', 'credit card', 'debit card', 'creditcard', 'visa', 'mastercard', 'rupay'],
  });

  SR.CONTEXT_REQUIRED = Object.freeze([
    'din', 'iec', 'utr', 'landline', 'pincode', 'dob', 'name', 'address',
  ]);
  const CONTEXT_REQUIRED_SET = {};
  for (const c of SR.CONTEXT_REQUIRED) CONTEXT_REQUIRED_SET[c] = true;

  const KEYWORD_BOUNDARY = 'A-Za-z0-9_\\u0900-\\u0D7F';
  const escapeRegex = (part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const compileAnyKeywords = (words) => {
    const bodies = words.map((word) =>
      word.trim().replace(/\s+/g, ' ').split(/\s+/).map(escapeRegex).join('\\s+')
    );
    return new RegExp(
      `(?<![${KEYWORD_BOUNDARY}])(?:${bodies.join('|')})(?![${KEYWORD_BOUNDARY}])`,
      'i'
    );
  };
  const KEYWORD_RES = {};
  for (const [klass, words] of Object.entries(SR.CONTEXT_KEYWORDS)) {
    KEYWORD_RES[klass] = words.map((word) => {
      const body = word.split(/\s+/).map(escapeRegex).join('\\s+');
      return new RegExp(`(?<![${KEYWORD_BOUNDARY}])${body}(?![${KEYWORD_BOUNDARY}])`, 'i');
    });
  }
  const NEGATIVE_RES = {};
  for (const [klass, words] of Object.entries(SR.NEGATIVE_CONTEXT)) {
    NEGATIVE_RES[klass] = compileAnyKeywords(words);
  }
  const DOCUMENTATION_RES = {};
  for (const [klass, words] of Object.entries(SR.DOCUMENTATION_CONTEXT)) {
    DOCUMENTATION_RES[klass] = compileAnyKeywords(words);
  }
  const FALLBACK_RES = {};
  for (const [klass, words] of Object.entries(SR.INVALID_FALLBACK_CONTEXT)) {
    FALLBACK_RES[klass] = compileAnyKeywords(words);
  }

  const matchesAny = (re, window) =>
    Boolean(re && window && /[A-Za-z\u0900-\u0D7F]/.test(window) && re.test(window));

  SR.hasContext = function (className, window) {
    const res = KEYWORD_RES[className];
    if (!res) return false;
    if (!/[A-Za-z\u0900-\u0D7F]/.test(window)) return false;
    for (let i = 0; i < res.length; i++) {
      if (res[i].test(window)) return true;
    }
    return false;
  };

  SR.hasNegativeContext = function (className, window) {
    return matchesAny(NEGATIVE_RES[className], window);
  };

  SR.hasDocumentationContext = function (className, window) {
    return matchesAny(DOCUMENTATION_RES[className], window);
  };

  const fullMatch = (className, raw) => {
    const re = INTERNAL_REGEX[className];
    return new RegExp(`^(?:${re.source})$`).test(raw);
  };

  const blockedBankFallback = (raw, window) => {
    if (
      fullMatch('aadhaar', raw) &&
      !SR.verhoeffValid(raw) &&
      matchesAny(FALLBACK_RES.aadhaar, window)
    ) {
      return true;
    }
    if (
      fullMatch('creditcard', raw) &&
      !SR.luhnValid(raw) &&
      matchesAny(FALLBACK_RES.creditcard, window)
    ) {
      return true;
    }
    return false;
  };

  // A negative label is a preceding field/key/header ("Order ID <value>",
  // `"ts": <value>`, a CSV header). Looking only to the left avoids
  // suppressing a real identifier merely because an unrelated "reference"
  // or "order" follows it in the sentence.
  const NEGATIVE_CONTEXT_LOOKBEHIND = 64;

  SR.isDisqualified = function (className, raw, window, preceding) {
    if (SR.NEGATIVE_CONTEXT[className]) {
      if (SR.hasContext(className, window)) return false;
      if (className === 'ifsc' && raw.slice(0, 4) === raw.slice(0, 4).toUpperCase()) {
        return false;
      }
      const negativeWindow = preceding === undefined ? window : preceding;
      if (SR.hasNegativeContext(className, negativeWindow)) return true;
    }
    if (className === 'pan') {
      if (
        raw.length >= 4 &&
        !SR.PAN_HOLDERS.includes(raw[3].toUpperCase()) &&
        SR.hasDocumentationContext('pan', window)
      ) {
        return true;
      }
    }
    if (className === 'bank') {
      if (SR.hasContext('bank', window)) return false;
      if (blockedBankFallback(raw, window)) return true;
    }
    return false;
  };

  SR.matchStrength = function (className, raw, window) {
    if (!SR.CONTEXT_KEYWORDS[className]) return 'strong';
    if (className === 'pan' && raw.length >= 4 && SR.PAN_HOLDERS.includes(raw[3].toUpperCase())) return 'strong';
    if (className === 'ifsc' && raw.slice(0, 4) === raw.slice(0, 4).toUpperCase()) return 'strong';
    if (SR.hasContext(className, window)) return 'strong';
    return 'weak';
  };

  // --- Normalisation and canonicalisation -------------------------------

  SR.normalizeDigits = function (text) {
    const ranges = [
      [0x0660, 0x0669], // Arabic-Indic
      [0x06F0, 0x06F9], // Extended Arabic-Indic
      [0x0966, 0x096F], // Devanagari
      [0x09E6, 0x09EF], // Bengali
      [0x0A66, 0x0A6F], // Gurmukhi
      [0x0AE6, 0x0AEF], // Gujarati
      [0x0B66, 0x0B6F], // Oriya
      [0x0BE6, 0x0BEF], // Tamil
      [0x0C66, 0x0C6F], // Telugu
      [0x0CE6, 0x0CEF], // Kannada
      [0x0D66, 0x0D6F], // Malayalam
      [0xFF10, 0xFF19], // Fullwidth
    ];
    const map = {};
    for (const [base] of ranges) {
      for (let d = 0; d <= 9; d++) map[base + d] = 48 + d;
    }
    return String(text).replace(/[\u0660-\u0669\u06F0-\u06F9\u0966-\u096F\u09E6-\u09EF\u0A66-\u0A6F\u0AE6-\u0AEF\u0B66-\u0B6F\u0BE6-\u0BEF\u0C66-\u0C6F\u0CE6-\u0CEF\u0D66-\u0D6F\uFF10-\uFF19]/g, (ch) =>
      String.fromCharCode(map[ch.charCodeAt(0)])
    );
  };

  SR.canonicalize = function (className, raw) {
    const s = String(raw);
    const digits = () => s.replace(/\D/g, '');
    switch (className) {
      case 'pan':
      case 'ifsc':
      case 'gstin':
      case 'passport':
      case 'voter_id':
      case 'cin':
      case 'llpin':
      case 'tan':
      case 'iec':
      case 'utr':
        return s.toUpperCase();
      case 'driving_licence':
        return s.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
      case 'email':
      case 'upi':
      case 'abha_address':
        return s.toLowerCase();
      case 'aadhaar':
      case 'mobile':
      case 'abha':
      case 'bank':
      case 'creditcard':
      case 'pincode':
      case 'din':
        return digits();
      case 'mobile91': {
        const m = s.match(/^\+91/);
        return (m ? s.slice(m[0].length) : s).replace(/\D/g, '');
      }
      case 'landline':
        return landlineDigits(s);
      case 'dob':
        return s.trim().replace(/\s+/g, ' ');
      case 'name':
      case 'address':
        return s.trim().replace(/\s+/g, ' ').toLowerCase();
      default:
        return s;
    }
  };

  // --- Span-claiming scanner --------------------------------------------

  function overlapsList(spans, start, end) {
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
  }

  function scan(text, classes) {
    if (typeof text !== 'string' || text.length === 0) return [];
    let wanted = null;
    if (classes !== undefined && classes !== null) {
      let arr;
      if (typeof classes === 'string') {
        arr = [classes];
      } else {
        let iterator;
        try {
          iterator = classes[Symbol.iterator];
        } catch (err) {
          iterator = undefined;
        }
        if (typeof iterator !== 'function') {
          throw new TypeError('classes: must be an iterable of class names');
        }
        arr = Array.from(classes);
      }
      wanted = {};
      for (const c of arr) {
        if (!SR.CLASSES.includes(c)) throw new Error(`unknown identifier class(es): ${c}`);
        wanted[c] = true;
      }
    }
    text = SR.normalizeDigits(text);
    const hasAt = text.includes('@');
    let merged = { starts: [], ends: [] };
    const pass = { starts: [], ends: [] };
    const found = [];
    for (const className of SR.CLASSES) {
      if (wanted && !wanted[className]) continue;
      if (!hasAt && (className === 'email' || className === 'upi' || className === 'abha_address')) continue;
      const re = INTERNAL_REGEX[className];
      pass.starts.length = 0;
      pass.ends.length = 0;
      const contextRequired = CONTEXT_REQUIRED_SET[className] === true;
      re.lastIndex = 0;
      try {
        let m;
        while ((m = re.exec(text)) !== null) {
          const start = m.index;
          const raw = m[0];
          const end = start + raw.length;
          if (overlapsList(merged, start, end) || overlapsList(pass, start, end)) continue;
          if (!SR.validMatch(className, raw)) continue;
          const window = text.slice(
            Math.max(0, start - SR.CONTEXT_WINDOW),
            Math.min(text.length, end + SR.CONTEXT_WINDOW)
          );
          if (contextRequired && !SR.hasContext(className, window)) continue;
          const preceding = SR.NEGATIVE_CONTEXT[className]
            ? text.slice(Math.max(0, start - NEGATIVE_CONTEXT_LOOKBEHIND), start)
            : undefined;
          if (SR.isDisqualified(className, raw, window, preceding)) continue;
          pass.starts.push(start);
          pass.ends.push(end);
          const strength = SR.matchStrength(className, raw, window);
          found.push({
            start,
            end,
            text: raw,
            dataClass: className,
            strength,
            validated: SR.CHECKSUM_CLASSES.includes(className),
            entityType: SR.ENTITY_TYPES[className],
            category: SR.ENTITY_CATEGORIES[className],
          });
        }
      } finally {
        re.lastIndex = 0;
      }
      if (pass.starts.length) {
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
    return found;
  }

  // Span-level API (parity with Python detect()).
  SR.detect = function (text, classes) {
    return scan(text, classes)
      .slice()
      .sort((a, b) => a.start - b.start || a.end - b.end);
  };

  SR.redact = function (text, placeholder) {
    if (!text) return text;
    const found = SR.detect(text);
    let out = '';
    let last = 0;
    for (const item of found) {
      out += text.slice(last, item.start);
      if (placeholder && typeof placeholder === 'object') {
        out += Object.prototype.hasOwnProperty.call(placeholder, item.dataClass)
          ? placeholder[item.dataClass]
          : '<masked>';
      } else if (placeholder) {
        out += placeholder;
      } else {
        out += SR.PLACEHOLDERS[item.dataClass];
      }
      last = item.end;
    }
    out += text.slice(last);
    return out;
  };

  // Existing count-oriented API, preserved for Shadow AI Monitor.
  SR.countMatches = function (text) {
    const counts = {};
    const strongCounts = {};
    let total = 0;
    let strongTotal = 0;
    const found = scan(text);
    for (const item of found) {
      counts[item.dataClass] = (counts[item.dataClass] || 0) + 1;
      total += 1;
      if (item.strength === 'strong') {
        strongCounts[item.dataClass] = (strongCounts[item.dataClass] || 0) + 1;
        strongTotal += 1;
      }
    }
    return { counts, total, strongCounts, strongTotal };
  };

  // Per-class metadata registry (mirrors Python RECOGNIZERS).
  SR.RECOGNIZERS = Object.freeze(SR.CLASSES.reduce((acc, className) => {
    acc[className] = Object.freeze({
      dataClass: className,
      entityType: SR.ENTITY_TYPES[className],
      category: SR.ENTITY_CATEGORIES[className],
      placeholder: SR.PLACEHOLDERS[className],
      get regex() { return cloneRegex(INTERNAL_REGEX[className]); },
      validator: VALIDATORS[className] || null,
      contextKeywords: Object.freeze((SR.CONTEXT_KEYWORDS[className] || []).slice()),
      contextRequired: CONTEXT_REQUIRED_SET[className] === true,
      checksumValidated: SR.CHECKSUM_CLASSES.includes(className),
    });
    return acc;
  }, {}));
})();
