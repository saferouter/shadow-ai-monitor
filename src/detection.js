/*
 * Shadow AI Monitor — detection scope, user configuration and result
 * adaptation.
 *
 * The recognizers come from @saferouter/pii-recognizers (pinned to an exact
 * Git commit in package.json and bundled locally as src/pii-recognizers.js
 * by scripts/build.mjs). Nothing here re-implements detection: this file is
 * the single adapter between the canonical package and the Monitor.
 *
 * ── User-facing detection configuration ─────────────────────────────────
 * People choose WHAT the extension looks for; policy (a separate model in
 * policy.js) chooses what HAPPENS when it finds it. The configuration is a
 * plain object stored in chrome.storage.local as `detectionConfig`:
 *
 *   {
 *     schemaVersion: 1,
 *     regions: { IN: 'recommended', US: 'comprehensive', SG: 'custom' },
 *     global: 'recommended',
 *     custom: { IN: ['pan', 'aadhaar'], global: ['email', 'iban'] },
 *   }
 *
 * - regions: profile per selected region ('recommended' | 'comprehensive' |
 *   'custom'); regions not selected contribute nothing. Region selection is
 *   deliberately NOT exclusive — a business can detect several regions.
 * - global: the same three profiles for the package's global classes
 *   (email, payment card, date of birth, IBAN, international phone).
 * - custom: per-region/global class lists used when that scope's profile is
 *   'custom'. Classes are the canonical package's ids.
 *
 * The effective detection set is the UNION of every selected region's
 * profile classes and the global profile classes; a class is never
 * duplicated, and the package resolves the final set. The settings UI is
 * derived from the package registry (SR.RECOGNIZERS metadata) — there is no
 * second PII catalogue here: profile lists reference registry ids, and
 * every id is validated against the live registry before it is enabled.
 *
 * Upgrade default: a missing stored configuration (every install from
 * before configurable detection, and a brand-new install before onboarding
 * writes one) resolves to the pre-configuration scope — the Indian classes
 * plus global email, payment card and date of birth — so an upgrade
 * silently keeps exactly the behaviour the user had.
 */
(function () {
  'use strict';
  const SR = (globalThis.SR = globalThis.SR || {});

  const PROFILES = Object.freeze(['recommended', 'comprehensive', 'custom']);
  SR.DETECTION_PROFILES = PROFILES;

  // Regions come from the recognizer registry — SR.knownRegions() minus
  // GLOBAL (global has its own profile slot) — so a region added upstream
  // appears here without a Monitor change. Only the display labels are
  // maintained locally (SR.regionLabel falls back to the region code, so an
  // unlabelled region is still selectable and honest about it).
  const REGION_LABELS = Object.freeze({
    IN: 'India',
    US: 'United States',
    SG: 'Singapore',
    EU: 'European Union',
  });
  SR.REGION_LABELS = REGION_LABELS;

  const regionList = () => SR.knownRegions().filter((r) => r !== 'GLOBAL');

  SR.regionLabel = (region) => REGION_LABELS[region] || region;

  // Plain-language labels for the registry's own categories.
  const CATEGORY_LABELS = Object.freeze({
    identity: 'Identity documents',
    financial: 'Financial information',
    tax_business: 'Business & tax identifiers',
    contact: 'Contact details',
    healthcare: 'Health identifiers',
    personal: 'Personal information',
  });
  SR.CATEGORY_LABELS = CATEGORY_LABELS;

  const titleFromDescription = (spec) => {
    const d = String(spec.description || '').split('(')[0].trim();
    if (!d) return spec.id;
    return d.charAt(0).toUpperCase() + d.slice(1);
  };

  // Monitor-facing names for perClass policy keys, event classes keys and
  // documentation: canonical package id -> Monitor class name.
  SR.CLASS_MAP = Object.freeze({ credit_card: 'creditcard' });
  const monitorClass = (id) => SR.CLASS_MAP[id] || id;

  const monitorClasses = (ids) => {
    const seen = new Set();
    const out = [];
    for (const id of ids) {
      const m = monitorClass(id);
      if (!seen.has(m)) { seen.add(m); out.push(m); }
    }
    return out;
  };
  SR.monitorClassNames = monitorClasses;

  // ── Profiles ───────────────────────────────────────────────────────────
  //
  // The pre-configuration scope: what the extension detected before user
  // configuration existed (the Indian classes via an India Custom profile,
  // plus the global classes the Monitor then enabled). Expressed as a
  // regular configuration so it flows through the same validation.
  const LEGACY_CUSTOM = Object.freeze({
    IN: Object.freeze([
      'aadhaar', 'gstin', 'iec', 'pan', 'abha_address', 'upi', 'landline',
      'mobile91', 'mobile', 'abha', 'ifsc', 'passport', 'voter_id',
      'driving_licence', 'cin', 'llpin', 'tan', 'din', 'address', 'pincode',
      'name', 'utr', 'bank',
    ]),
    global: Object.freeze(['email', 'credit_card', 'dob']),
  });

  SR.legacyDetectionConfig = function () {
    return {
      schemaVersion: 1,
      regions: { IN: 'custom' },
      global: 'custom',
      custom: {
        IN: LEGACY_CUSTOM.IN.slice(),
        global: LEGACY_CUSTOM.global.slice(),
      },
    };
  };

  // Recommended profile: a sensible, high-confidence subset per scope —
  // commonly encountered classes with checksum validation, structural
  // validators or context-required heuristics that hold up in practice.
  // Everything here is a registry id; at resolve time every id is checked
  // for existence AND scope membership, exactly like a Custom selection,
  // so a curated list that drifts from the registry is reported and
  // dropped rather than silently mis-scoped. Business-registration codes,
  // low-signal heuristics (address, name) and rarely relevant shapes
  // (landline, pincode, E.164 phone, IBAN) are left to Comprehensive or
  // Custom.
  const RECOMMENDED = Object.freeze({
    global: Object.freeze(['email', 'credit_card', 'dob']),
    IN: Object.freeze([
      'aadhaar', 'pan', 'abha', 'abha_address', 'upi', 'bank', 'ifsc',
      'mobile', 'mobile91', 'passport', 'voter_id', 'driving_licence',
      'gstin', 'utr',
    ]),
    US: Object.freeze([
      'ssn', 'itin', 'us_passport', 'us_drivers_license',
      'us_bank_account', 'us_routing_number', 'us_phone',
    ]),
    SG: Object.freeze(['nric', 'fin', 'sg_passport', 'sg_bank_account', 'sg_phone']),
    EU: Object.freeze([
      'bsn', 'codice_fiscale', 'dni', 'hetu', 'national_register_number',
      'nie', 'nif', 'nir', 'personnummer', 'pesel', 'steuer_id',
    ]),
  });
  SR.RECOMMENDED_CLASSES = RECOMMENDED;

  // The classes a scope's Recommended profile enables. Curated lists cover
  // the regions the Monitor has reviewed; for a region the registry knows
  // but the Monitor has not curated, Recommended falls back to a
  // registry-metadata rule — the classes the package itself marks
  // high-sensitivity — so a new upstream region is never silently
  // detected-nothing.
  SR.recommendedFor = function (scope) {
    const curated = RECOMMENDED[scope];
    if (curated) return curated.slice();
    return Object.values(registry())
      .filter((spec) => spec.region === scope && spec.sensitivity === 'high')
      .map((spec) => spec.id)
      .sort();
  };

  // The configuration a fresh install is offered (onboarding writes it when
  // the user accepts the defaults): India + Global, Recommended profiles.
  SR.defaultDetectionConfig = function () {
    return {
      schemaVersion: 1,
      regions: { IN: 'recommended' },
      global: 'recommended',
      custom: {},
    };
  };

  // ── Registry access ────────────────────────────────────────────────────
  //
  // All metadata — regions, class ids, categories, descriptions — comes
  // from the recognizer package; nothing here defines a class the package
  // does not. The canonical id-keyed metadata API is SR.getRecognizers().
  let registryCache = null;

  function registry() {
    if (!registryCache) {
      registryCache = {};
      for (const spec of SR.getRecognizers()) {
        registryCache[spec.id] = {
          id: spec.id,
          region: spec.region,
          countries: spec.countries,
          category: spec.category,
          description: spec.description,
          sensitivity: spec.sensitivity,
          contextRequired: spec.context_required,
          checksumValidated: spec.checksum_validated,
        };
      }
    }
    return registryCache;
  }

  SR.detectionRegions = function () {
    return regionList();
  };

  // Catalogue for the settings UI: every scope the user can pick, its
  // classes derived from the registry, grouped by plain-language category.
  // A region's catalogue lists only that region's own classes; Global's
  // classes never repeat inside a regional scope (the union in
  // resolveDetectionConfig makes sure enabling, say, India alongside the
  // Global profile detects both without duplication).
  SR.detectionCatalogue = function () {
    const scopes = [{ id: 'global', label: 'Global' }];
    for (const region of regionList()) {
      scopes.push({ id: region, label: SR.regionLabel(region) });
    }
    return scopes.map((scope) => {
      const categories = [];
      const specs = Object.values(registry())
        .filter((spec) => (scope.id === 'global' ? spec.region === 'GLOBAL' : spec.region === scope.id))
        .sort((a, b) => titleFromDescription(a).localeCompare(titleFromDescription(b)));
      for (const spec of specs) {
        const label = CATEGORY_LABELS[spec.category] || 'Other sensitive identifiers';
        let cat = categories.find((c) => c.label === label);
        if (!cat) { cat = { label, classes: [] }; categories.push(cat); }
        cat.classes.push({
          id: spec.id,
          monitorId: monitorClass(spec.id),
          title: titleFromDescription(spec),
          description: spec.description,
          region: spec.region,
          countries: spec.countries.slice(),
          sensitivity: spec.sensitivity,
          contextRequired: spec.contextRequired,
          checksumValidated: spec.checksumValidated,
          recommended: SR.recommendedFor(scope.id).includes(spec.id),
        });
      }
      return { id: scope.id, label: scope.label, categories, count: specs.length };
    });
  };

  // ── Resolution: stored configuration -> effective class set ────────────
  //
  // Pure and total: anything invalid (unknown region, unknown profile,
  // unknown or foreign class id) is dropped into `ignored`, never thrown —
  // a broken or partially supported configuration must not disable
  // detection. Returns `{ classes, regions, profiles, ignored }`, where
  // `classes` are canonical package ids.
  SR.resolveDetectionConfig = function (config) {
    const all = registry();
    const known = (id) => Object.prototype.hasOwnProperty.call(all, id);
    const ignored = [];
    const profiles = {};
    const chosen = new Set();

    const addProfile = (scope, profile) => {
      if (!PROFILES.includes(profile)) {
        ignored.push(`${scope}: unknown profile ${JSON.stringify(profile)}`);
        return;
      }
      profiles[scope] = profile;
      if (profile === 'comprehensive') {
        for (const spec of Object.values(all)) {
          if (scope === 'global' ? spec.region === 'GLOBAL' : spec.region === scope) {
            chosen.add(spec.id);
          }
        }
      } else if (profile === 'recommended') {
        // Validated like a Custom selection: existence AND scope
        // membership, so a curated list that drifts from the registry is
        // reported, never mis-scoped.
        for (const id of SR.recommendedFor(scope)) {
          if (!known(id)) {
            ignored.push(`${scope}: recommended class ${id} is not in the recognizer registry`);
            continue;
          }
          const spec = all[id];
          const inScope = scope === 'global' ? spec.region === 'GLOBAL' : spec.region === scope;
          if (!inScope) {
            ignored.push(`${scope}: recommended class ${id} does not belong to this region`);
            continue;
          }
          chosen.add(id);
        }
      } else { // custom
        const list = (config.custom && config.custom[scope]) || [];
        if (!Array.isArray(list)) {
          ignored.push(`${scope}: custom class list must be an array`);
          return;
        }
        for (const id of list) {
          if (typeof id !== 'string') {
            ignored.push(`${scope}: non-string class ${JSON.stringify(id)}`);
            continue;
          }
          if (!known(id)) { ignored.push(`${scope}: unknown class ${id}`); continue; }
          const spec = all[id];
          const inScope = scope === 'global' ? spec.region === 'GLOBAL' : spec.region === scope;
          if (!inScope) { ignored.push(`${scope}: class ${id} does not belong to this region`); continue; }
          chosen.add(id);
        }
      }
    };

    if (config && typeof config === 'object' && !Array.isArray(config)) {
      if (config.regions && typeof config.regions === 'object' && !Array.isArray(config.regions)) {
        for (const scope of Object.keys(config.regions)) {
          if (!regionList().includes(scope)) {
            ignored.push(`unknown region ${scope}`);
            continue;
          }
          addProfile(scope, config.regions[scope]);
        }
      }
      if (config.global !== undefined && config.global !== null && config.global !== '') {
        addProfile('global', config.global);
      }
    }

    return {
      classes: [...chosen].sort(),
      regions: Object.keys(profiles).filter((s) => s !== 'global'),
      profiles,
      ignored,
    };
  };

  // ── Runtime state ──────────────────────────────────────────────────────
  //
  // `SR.applyDetectionConfig` is the single point where stored selections
  // become the live detection scope. With no configuration (fresh install
  // before storage loads, a non-browser test environment, or a storage
  // failure) the effective set is the upgrade default, so detection never
  // has a moment of "nothing configured".
  let effective = null;

  function setState(resolved, source, unconfigured) {
    effective = {
      classes: resolved.classes.slice(),
      regions: resolved.regions.slice(),
      profiles: Object.freeze({ ...resolved.profiles }),
      ignored: resolved.ignored.slice(),
      source,
      unconfigured: Boolean(unconfigured),
    };
  }

  SR.applyDetectionConfig = function (config, source) {
    // Anything that is not a plain configuration object (a string, a bare
    // list, a number — corrupted storage, say) is not a configuration at
    // all: treat it like an absent one so the upgrade default stays in
    // force rather than silently detecting nothing.
    const usable = config && typeof config === 'object' && !Array.isArray(config)
      ? config
      : undefined;
    if (!usable) {
      setState(SR.resolveDetectionConfig(SR.legacyDetectionConfig()), source || 'default', true);
      return effective;
    }
    setState(SR.resolveDetectionConfig(usable), source || 'stored', false);
    return effective;
  };

  // Status for the popup and settings UI. Metadata only: never the text
  // scanned and never any matched value.
  SR.detectionState = function () {
    const e = effective || SR.applyDetectionConfig(undefined, 'default');
    return {
      classes: monitorClasses(e.classes),
      regions: e.regions.slice(),
      profiles: { ...e.profiles },
      ignored: e.ignored.slice(),
      unconfigured: e.unconfigured,
      source: e.source,
    };
  };

  // The effective scope as canonical package ids — what a detect() classes
  // filter accepts directly. The OCR host is an offscreen document where
  // chrome.storage does not exist, so the service worker passes this list
  // in the ocr-pdf message and the host applies it before judging pages.
  SR.detectionScopeIds = function () {
    const e = effective || SR.applyDetectionConfig(undefined, 'default');
    return e.classes.slice();
  };

  // Apply a resolved class list directly (validated against the registry).
  // Used by the OCR host for the scope the worker handed it; unknown ids
  // are dropped, never thrown.
  SR.applyDetectionClasses = function (ids, source) {
    const all = registry();
    const valid = [];
    for (const id of Array.isArray(ids) ? ids : []) {
      if (typeof id === 'string' && Object.prototype.hasOwnProperty.call(all, id)) {
        valid.push(id);
      }
    }
    setState(
      { classes: [...new Set(valid)].sort(), regions: [], profiles: {}, ignored: [] },
      source || 'host-message',
      false
    );
    return effective;
  };

  // ── The count-oriented adapter content.js / files.js / ocr-host use ────
  //
  // { counts, total, strongCounts, strongTotal } keyed by the Monitor's
  // class names. Metadata only: matched text is used for nothing beyond
  // counts here and never retained.
  function scopeClasses() {
    return monitorClasses(effective ? effective.classes : SR.applyDetectionConfig(undefined).classes);
  }

  SR.scanPII = function (text) {
    const found = SR.detect(text, { classes: scopeClasses() });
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

  // ── Detection identity (mixed-PDF OCR deduplication) ───────────────────
  //
  // A mixed page's OCR render re-reads the typed text around its raster,
  // and the typed part was already counted from the stream extraction.
  // Collapsing the two layers by class counts cannot work: an OCR re-read
  // of the typed PAN and a NEW PAN found only in the raster are the same
  // class with the same count, and per-class subtraction erased the real
  // raster detection whenever the OCR fumbled the typed one. Aggregation
  // therefore works on identifier identity: a detection is dropped only
  // when the same underlying identifier was already counted from the
  // typed layer, matched one-to-one.
  //
  // Identity folds are per class, deliberately conservative: letters
  // upper-case, separators and non-alphanumerics dropped — which keeps
  // leading zeros, check digits, country prefixes and every digit of the
  // value intact, so two different identifiers of a class can never fold
  // into one. The only exceptions are classes where a separator itself
  // carries meaning: a Swedish personnummer's `+`/`-` century marker and
  // a Finnish hetu's century marker distinguish different people, so
  // those fold whitespace only and keep every punctuation mark. Folded
  // values exist in memory for the length of one page's aggregation;
  // they are never logged, sent anywhere, or retained.
  const IDENTITY_FOLD_PUNCT = new Set(['personnummer', 'hetu']);
  function identityKey(item) {
    const value = String(item.text || '').toUpperCase();
    const folded = IDENTITY_FOLD_PUNCT.has(item.class)
      ? value.replace(/\s+/g, '')
      : value.replace(/[^0-9A-Z]/g, '');
    return `${item.class}:${folded}`;
  }
  SR.detectionIdentity = identityKey;

  // Detections of one layer, reduced to what aggregation needs: the
  // monitor class name, the matched value, its span and its strength.
  // Internal to the scanning pipeline — a detection's text lives only as
  // long as the aggregation that consumes it.
  SR.scanPIIItems = function (text) {
    return (SR.detect(typeof text === 'string' ? text : '', { classes: scopeClasses() })).map((item) => ({
      class: monitorClass(item.class),
      text: item.text,
      start: item.start,
      end: item.end,
      strength: item.strength === 'strong' ? 'strong' : 'weak',
    }));
  };

  // Drop from `items` every detection whose identity the typed layer
  // already holds, one-to-one: the first occurrence is absorbed, a second
  // occurrence of the same identifier survives (two renderings of one
  // PAN on a page are two detections). Every detection the typed layer
  // cannot vouch for — a different value, a different class, or one the
  // OCR found where the extraction read nothing — is kept whole. Counts
  // are never reduced by this function; it only decides which detections
  // are new.
  SR.dedupeDetections = function (items, typedItems) {
    return SR.mergeLayerDetections(items, typedItems).kept;
  };

  // Occurrence-level merge of the two layers of a mixed PDF page: the OCR
  // render re-reads the typed text, so matching detections are the SAME
  // underlying occurrence, not new ones. Returns the OCR detections that
  // are new (kept) and the promotions the caller owes the aggregate:
  //
  //   - a matched occurrence counts ONCE, with the strongest evidence
  //     either layer produced — typed weak + OCR strong reads as strong,
  //     typed strong + OCR weak stays strong, weak + weak stays weak. The
  //     typed side was already counted (extraction runs first), so the
  //     only adjustment the aggregate can owe is a weak-to-strong upgrade
  //     on the pair: one `promotions` entry per such pair, carrying the
  //     monitor class. Promotions never touch counts or total — the
  //     occurrence was already counted once.
  //   - an unmatched OCR occurrence is a distinct detection (its own
  //     strength) — a second rendering of one PAN, or a different PAN.
  //   - unmatched typed occurrences stay exactly as the caller counted
  //     them.
  //
  // The match is one-to-one in encounter order, so the required
  // arithmetic holds whichever order the OCR layer emits repeat
  // occurrences in: one weak typed occurrence plus two matching OCR
  // occurrences (one strong, one weak) is two detections, one strong —
  // the pair merges to strong, the extra OCR occurrence stands alone as
  // weak. Strength is never promoted class-wide: a strong OCR detection
  // upgrades only the occurrence it matches.
  //
  // Identity folds stay per class and conservative (see identityKey), the
  // personnummer/hetu century markers included. The folded keys and the
  // strength buckets live only for this call — no folded identifier
  // survives the aggregation that consumed it, and nothing here logs,
  // transmits or retains raw values or keys.
  SR.mergeLayerDetections = function (items, typedItems) {
    const typed = new Map(); // identity key -> unclaimed typed strengths (true = strong)
    for (const item of Array.isArray(typedItems) ? typedItems : []) {
      const key = identityKey(item);
      let bucket = typed.get(key);
      if (!bucket) {
        bucket = [];
        typed.set(key, bucket);
      }
      bucket.push(item.strength === 'strong');
    }
    const kept = [];
    const promotions = [];
    for (const item of Array.isArray(items) ? items : []) {
      const key = identityKey(item);
      const bucket = typed.get(key);
      if (bucket && bucket.length > 0) {
        // Same occurrence seen twice: count once, strongest evidence wins.
        const typedStrong = bucket.shift();
        if (!typedStrong && item.strength === 'strong') promotions.push(item.class);
        continue;
      }
      kept.push(item);
    }
    return { kept, promotions };
  };

  // ── Persistence wiring ─────────────────────────────────────────────────
  //
  // In the browser (content scripts, offscreen document, options page),
  // configuration is read from chrome.storage.local on load and re-applied
  // whenever it changes — no restart, no reinstall. Outside a browser
  // (tests, non-Chrome harnesses) nothing is wired and callers apply
  // configurations directly, which the tests do.
  //
  // The normalizer is shared: the popup and the settings page resolve the
  // same stored value through it, so every surface agrees with the scanner
  // even when storage holds something malformed.
  SR.normalizeDetectionConfig = function (value) {
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
    return undefined; // malformed → upgrade default
  };

  // Whether the stored configuration has been loaded (or storage said
  // there is none). Until this is true, the effective scope may still be
  // the upgrade default while the user's real configuration is on its way
  // — a surface that must not act on a maybe-wrong scope (the content
  // script's cold-start harmless-paste bypass) waits for it.
  let configLoaded = false;
  SR.detectionReady = function () {
    return configLoaded;
  };

  if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local && chrome.storage.onChanged) {
    try {
      chrome.storage.local.get('detectionConfig').then(({ detectionConfig } = {}) => {
        configLoaded = true;
        SR.applyDetectionConfig(SR.normalizeDetectionConfig(detectionConfig), 'stored');
      }).catch(() => {
        // A storage failure must not disable detection: the upgrade
        // default stays in force until the next load or change.
        configLoaded = true;
        SR.applyDetectionConfig(undefined, 'default');
      });
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== 'local' || !Object.prototype.hasOwnProperty.call(changes, 'detectionConfig')) return;
        SR.applyDetectionConfig(SR.normalizeDetectionConfig(changes.detectionConfig.newValue), 'stored');
      });
    } catch (e) {
      // A storage failure must not disable detection: the upgrade default
      // stays in force until the next load or change.
      configLoaded = true;
      SR.applyDetectionConfig(undefined, 'default');
    }
  } else {
    // No browser storage: the caller decides the scope directly (tests,
    // non-Chrome harnesses), so the scope is as ready as it will ever be.
    configLoaded = true;
    SR.applyDetectionConfig(undefined, 'default');
  }
})();
