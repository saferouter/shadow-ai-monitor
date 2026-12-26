/*
 * Shadow AI Monitor — detection scope and result adaptation.
 *
 * The recognizers come from @saferouter/pii-recognizers (pinned to an exact
 * Git commit in package.json and bundled locally as src/pii-recognizers.js
 * by scripts/build.mjs). Nothing here re-implements detection: this file is
 * the single adapter between the canonical package and the Monitor.
 *
 * Scope: the Monitor enables exactly the classes it has always reported —
 * the Indian identifier classes plus the global email, payment-card and
 * date-of-birth recognizers. The package ships more (US, Singapore and
 * European regional classes, generic phone and IBAN) but those stay OFF:
 * enabling a region or a new global class is a deliberate, reviewed change.
 * Widen DETECTION_CLASSES (per class) or switch to an explicit
 * `regions: [...]` scope (whole region) when that change is made.
 *
 * The package renamed a few identifiers; SR.CLASS_MAP maps results back to
 * the class names the Monitor's perClass policy schema, event payload and
 * documentation have always used, so the Collector contract is unchanged.
 */
(function () {
  'use strict';
  const SR = (globalThis.SR = globalThis.SR || {});

  // The classes the Monitor reports, using the canonical package's ids.
  // The package resolves aliases too, but this list is explicit on purpose.
  SR.DETECTION_CLASSES = Object.freeze([
    // global layer — email, payment card, date of birth
    'email', 'credit_card', 'dob',
    // IN region — the Indian identifier classes
    'aadhaar', 'gstin', 'iec', 'pan', 'abha_address', 'upi', 'landline',
    'mobile91', 'mobile', 'abha', 'ifsc', 'passport', 'voter_id',
    'driving_licence', 'cin', 'llpin', 'tan', 'din', 'address', 'pincode',
    'name', 'utr', 'bank',
  ]);

  // Canonical package id -> the Monitor's stable class name.
  SR.CLASS_MAP = Object.freeze({ credit_card: 'creditcard' });
  const monitorClass = (id) => SR.CLASS_MAP[id] || id;

  // Count-oriented adapter — the shape content.js, files.js and the OCR
  // host consume: per-class counts keyed by the Monitor's class names,
  // totals, and the strong/weak split the event envelope reports.
  // Metadata only: matched text is used for nothing beyond counts here and
  // never retained.
  SR.scanPII = function (text) {
    const found = SR.detect(text, { classes: SR.DETECTION_CLASSES });
    const counts = {};
    const strongCounts = {};
    let total = 0;
    let strongTotal = 0;
    for (const item of found) {
      const className = monitorClass(item.class);
      counts[className] = (counts[className] || 0) + 1;
      total += 1;
      if (item.strength === 'strong') {
        strongCounts[className] = (strongCounts[className] || 0) + 1;
        strongTotal += 1;
      }
    }
    return { counts, total, strongCounts, strongTotal };
  };
})();
