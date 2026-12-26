/*
 * Detection configuration: the user-facing "what to detect" settings.
 *
 * src/detection.js resolves stored selections (regions × profiles × custom
 * classes) into the effective class set through the canonical recognizer
 * registry — there is no second PII catalogue. These tests drive the pure
 * resolution and the runtime apply path directly (no chrome.storage), which
 * is exactly how the settings UI, the popup and the tests use it.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
require('../src/pii-recognizers.js');
require('../src/detection.js');
const SR = globalThis.SR;

// Registry-derived ground truth: the package decides what exists.
const regionClasses = (region) =>
  SR.getRecognizers().filter((r) => r.region === region).map((r) => r.id).sort();
const globalClasses = () => regionClasses('GLOBAL');
const config = (over = {}) => Object.assign(SR.defaultDetectionConfig(), over);

test('the catalogue is derived entirely from the recognizer registry', () => {
  const cat = SR.detectionCatalogue();
  assert.deepEqual(
    cat.map((s) => s.id),
    ['global', 'IN', 'US', 'SG', 'EU'],
    'one scope per registry region plus global'
  );
  for (const scope of cat) {
    const listed = scope.categories.flatMap((c) => c.classes).map((c) => c.id).sort();
    assert.deepEqual(listed, regionClasses(scope.id === 'global' ? 'GLOBAL' : scope.id));
    assert.ok(scope.count > 0);
  }
  // Global classes appear exactly once in the whole catalogue.
  for (const id of globalClasses()) {
    const where = cat.flatMap((s) => s.categories.flatMap((c) => c.classes)).filter((c) => c.id === id);
    assert.equal(where.length, 1, `${id} is listed under Global only`);
  }
  // Recommended flags trace back to the recommended profile lists.
  for (const scope of cat) {
    for (const cls of scope.categories.flatMap((c) => c.classes)) {
      assert.equal(cls.recommended, (SR.RECOMMENDED_CLASSES[scope.id] || []).includes(cls.id));
    }
  }
});

test('the region list is derived from the recognizer registry, not maintained here', () => {
  assert.deepEqual(
    SR.detectionRegions(),
    SR.knownRegions().filter((r) => r !== 'GLOBAL'),
    'regions are exactly the registry regions minus GLOBAL'
  );
  // Labels are a local display concern with a fallback: a region the
  // Monitor has not labelled shows as its own code, never breaks.
  assert.equal(SR.regionLabel('IN'), 'India');
  assert.equal(SR.regionLabel('XX'), 'XX');
});

test('recommended lists are curated registry ids that belong to their scope', () => {
  const all = SR.getRecognizers();
  for (const scope of ['global', ...SR.detectionRegions()]) {
    for (const id of SR.recommendedFor(scope)) {
      const spec = all.find((r) => r.id === id);
      assert.ok(spec, `${id} must exist in the registry`);
      const inScope = scope === 'global' ? spec.region === 'GLOBAL' : spec.region === scope;
      assert.ok(inScope, `recommended ${id} must belong to ${scope}`);
    }
  }
  // The resolver reports — and drops — a recommended id that does not
  // belong, the same as it does for a Custom selection.
  const c = {
    schemaVersion: 1,
    regions: { IN: 'recommended' },
    custom: {},
  };
  // (No curated list currently contains a foreign id; the resolver's
  // membership check is exercised directly below.)
  const resolved = SR.resolveDetectionConfig(c);
  assert.deepEqual(resolved.ignored, [], 'the shipped lists are consistent');
});

test('a region without a curated list falls back to registry metadata', () => {
  // No Monitor-curated list for an unknown region: Recommended resolves to
  // the package's own high-sensitivity classes for that region (here:
  // none, so the profile enables nothing rather than guessing).
  assert.deepEqual(SR.recommendedFor('XX'), []);
  // And resolving such a configuration never throws or mis-detects.
  const resolved = SR.resolveDetectionConfig({
    schemaVersion: 1,
    regions: { XX: 'recommended' },
  });
  assert.deepEqual(resolved.profiles, {});
  assert.deepEqual(resolved.ignored, ['unknown region XX']);
});

test('every class entry carries registry metadata, not invented labels', () => {
  for (const scope of SR.detectionCatalogue()) {
    for (const cls of scope.categories.flatMap((c) => c.classes)) {
      const spec = SR.RECOGNIZERS[cls.id];
      assert.equal(cls.description, spec.description);
      assert.equal(cls.region, spec.region);
      assert.equal(cls.checksumValidated, spec.checksum_validated);
      assert.equal(cls.contextRequired, spec.context_required);
      assert.ok(cls.title.length > 0);
      // Titles derive from the registry description, never the raw id.
      assert.ok(!cls.title.startsWith('in_') && cls.title !== cls.id,
        `${cls.id} should present a plain-language title`);
      assert.ok(Object.values(SR.CATEGORY_LABELS).includes(scope.categories.find(
        (c) => c.classes.some((x) => x.id === cls.id)
      ).label), 'categories use plain-language labels');
    }
  }
});

test('a missing configuration resolves to the upgrade default (unchanged behaviour)', () => {
  SR.applyDetectionConfig(undefined);
  const state = SR.detectionState();
  assert.ok(state.unconfigured, 'an absent configuration is reported as unconfigured');
  // Exactly the pre-configuration scope: all Indian classes plus global
  // email, card and DOB.
  const legacy = new Set([
    ...regionClasses('IN'),
    'email', 'creditcard', 'dob',
  ]);
  assert.deepEqual(state.classes.sort(), [...legacy].sort());
  // And it detects like it always did.
  assert.deepEqual(SR.scanPII('CIN U74999DL2015PTC123456 PIN 411001').counts, { cin: 1, pincode: 1 });
  assert.deepEqual(SR.scanPII('card 4111 1111 1111 1111').counts, { creditcard: 1 });
});

test('default (onboarding) configuration: India + Global recommended', () => {
  const resolved = SR.resolveDetectionConfig(SR.defaultDetectionConfig());
  assert.deepEqual(resolved.regions, ['IN']);
  assert.equal(resolved.profiles.IN, 'recommended');
  assert.equal(resolved.profiles.global, 'recommended');
  // The union includes global email/card/dob without duplication.
  for (const id of ['email', 'credit_card', 'dob']) {
    assert.ok(resolved.classes.includes(id), `${id} rides in via the Global profile`);
  }
  // Business codes and noisy heuristics stay off.
  for (const id of ['iec', 'cin', 'llpin', 'tan', 'din', 'address', 'pincode', 'name', 'landline']) {
    assert.ok(!resolved.classes.includes(id), `${id} must not be in the recommended set`);
  }
  // It scans accordingly.
  SR.applyDetectionConfig(SR.defaultDetectionConfig());
  assert.deepEqual(SR.scanPII('PAN ABCDE1234F mail raj@example.com').counts, { pan: 1, email: 1 });
  assert.equal(SR.scanPII('PIN 411001').total, 0, 'pincode is comprehensive/custom territory');
  // With the IEC recognizer off, the 10-digit shape legitimately falls
  // through to the (weak) bank class, as any bare 10-digit run does.
  const iec = SR.scanPII('IEC 0505001234');
  assert.equal(iec.counts.iec, undefined, 'business code off in recommended');
  assert.ok(!iec.strongCounts.bank, 'and it is not vouched as a bank account');
});

test('comprehensive enables every registry class of the region', () => {
  const c = config({ regions: { IN: 'comprehensive' }, global: 'custom', custom: { global: [] } });
  const resolved = SR.resolveDetectionConfig(c);
  assert.deepEqual(resolved.classes, regionClasses('IN').sort());
  SR.applyDetectionConfig(c);
  assert.deepEqual(SR.scanPII('IEC 0505001234').counts, { iec: 1 });
});

test('profiles are independently configurable per region', () => {
  // Recommended India, Comprehensive United States, Custom Singapore — the
  // example from the requirements.
  const c = {
    schemaVersion: 1,
    regions: { IN: 'recommended', US: 'comprehensive', SG: 'custom' },
    global: 'custom',
    custom: { SG: ['nric', 'uen'], global: ['email'] },
  };
  const resolved = SR.resolveDetectionConfig(c);
  assert.deepEqual(resolved.profiles, { IN: 'recommended', US: 'comprehensive', SG: 'custom', global: 'custom' });
  const classes = new Set(resolved.classes);
  assert.ok(classes.has('pan') && classes.has('aadhaar'), 'India recommended');
  assert.ok(classes.has('ssn') && classes.has('us_routing_number'), 'US comprehensive');
  assert.ok(classes.has('nric') && classes.has('uen'), 'Singapore custom');
  assert.ok(!classes.has('sg_passport'), 'Singapore custom is exact, not comprehensive');
  assert.ok(classes.has('email') && !classes.has('iban'), 'global custom is exact');
  assert.equal(classes.size, resolved.classes.length, 'no duplicates across scopes');
});

test('multiple regions and global classes union without duplication', () => {
  // India and the EU at once, with Global comprehensive.
  const c = {
    schemaVersion: 1,
    regions: { IN: 'recommended', EU: 'comprehensive' },
    global: 'comprehensive',
  };
  const resolved = SR.resolveDetectionConfig(c);
  const classes = new Set(resolved.classes);
  assert.equal(classes.size, resolved.classes.length);
  for (const id of [...regionClasses('EU'), ...globalClasses()]) assert.ok(classes.has(id), id);
  assert.ok(classes.has('aadhaar'));
  // Regions list records what the user selected, not global.
  assert.deepEqual(resolved.regions.sort(), ['EU', 'IN']);
});

test('custom selections persist exactly what the user picked', () => {
  const c = {
    schemaVersion: 1,
    regions: { IN: 'custom' },
    custom: { IN: ['pan', 'aadhaar', 'upi'] },
  };
  const resolved = SR.resolveDetectionConfig(c);
  assert.deepEqual(resolved.classes.sort(), ['aadhaar', 'pan', 'upi']);
  // Re-applying the same stored object gives the same set (persistence).
  assert.deepEqual(SR.resolveDetectionConfig(c).classes, resolved.classes);
  SR.applyDetectionConfig(c);
  assert.deepEqual(SR.scanPII('PAN ABCDE1234F Aadhaar 2345 6789 0123 GSTIN 27AAACR5055K1Z7').counts, { pan: 1 });
  // An Aadhaar-shaped but Verhoeff-invalid number: still no match anywhere.
  assert.equal(SR.scanPII('aadhaar 2345 6789 0123').total, 0);
});

test('invalid and unsupported selections degrade gracefully, never crash', () => {
  const c = {
    schemaVersion: 1,
    regions: { IN: 'custom', SG: 'custom', XX: 'recommended', FR: 'comprehensive' },
    global: 'occasional',
    custom: {
      IN: ['pan', 'ssn', 'not_a_class', 42], // ssn is a US class, not India's
      SG: 'nric', // not an array
    },
  };
  const resolved = SR.resolveDetectionConfig(c);
  assert.deepEqual(resolved.profiles, { IN: 'custom', SG: 'custom' }, 'unknown region/profile dropped');
  assert.ok(!resolved.classes.includes('ssn'), 'a class outside its scope is dropped');
  assert.ok(!resolved.classes.includes('not_a_class'));
  assert.ok(resolved.classes.includes('pan'), 'the valid part of a mixed list survives');
  assert.ok(
    resolved.ignored.length >= 5,
    `every dropped piece is reported: ${JSON.stringify(resolved.ignored)}`
  );
  assert.ok(resolved.ignored.some((s) => s.includes('unknown region')), 'unknown regions are named');
  assert.ok(resolved.ignored.some((s) => s.includes('ssn')), 'foreign classes are named');
  SR.applyDetectionConfig(c);
  assert.deepEqual(SR.scanPII('PAN ABCDE1234F').counts, { pan: 1 });
});

test('an empty configuration detects nothing at all (explicit user choice)', () => {
  SR.applyDetectionConfig({ schemaVersion: 1, regions: {}, global: '' });
  assert.equal(SR.scanPII('PAN ABCDE1234F mail raj@example.com card 4111 1111 1111 1111').total, 0);
});

test('malformed stored values fall back to the upgrade default', () => {
  for (const bad of ['nonsense', 7, [], true]) {
    SR.applyDetectionConfig(bad);
    // A non-object is not a configuration: treated like none.
    const state = SR.detectionState();
    assert.ok(state.unconfigured, `${JSON.stringify(bad)} behaves as unconfigured`);
    assert.ok(state.classes.includes('pan'), 'legacy scope still in force');
  }
  // The shared normalizer is what makes every surface agree with the
  // scanner: the popup and settings page resolve stored values through it.
  assert.equal(SR.normalizeDetectionConfig('nonsense'), undefined);
  assert.equal(SR.normalizeDetectionConfig(7), undefined);
  assert.equal(SR.normalizeDetectionConfig([]), undefined);
  assert.equal(SR.normalizeDetectionConfig(undefined), undefined);
  const cfg = SR.defaultDetectionConfig();
  assert.deepEqual(JSON.parse(JSON.stringify(SR.normalizeDetectionConfig(cfg))), cfg);
});

test('applyDetectionConfig switches scope immediately and reversibly', () => {
  const a = config({ regions: { IN: 'recommended' } });
  const b = config({ regions: { US: 'comprehensive' }, global: 'custom', custom: { global: [] } });
  SR.applyDetectionConfig(a);
  assert.deepEqual(SR.scanPII('PAN ABCDE1234F').counts, { pan: 1 });
  assert.equal(SR.scanPII('SSN 123-45-6789').counts.ssn || 0, 0, 'US off under India-only');
  SR.applyDetectionConfig(b);
  assert.equal(SR.scanPII('PAN ABCDE1234F').counts.pan || 0, 0, 'India off under US-only');
  // A context-required US class: bare shapes stay silent, labels count.
  assert.deepEqual(SR.scanPII('SSN 123-45-6789').counts, { ssn: 1 });
  SR.applyDetectionConfig(undefined);
  assert.deepEqual(SR.scanPII('PAN ABCDE1234F').counts, { pan: 1 }, 'back to the upgrade default');
});

test('the Monitor class-name mapping holds in every path', () => {
  // The canonical package's credit_card maps back to the Monitor's
  // creditcard for events and perClass policy, whatever the configuration.
  for (const c of [undefined, SR.defaultDetectionConfig(), config({ regions: { US: 'comprehensive', IN: 'comprehensive' }, global: 'comprehensive' })]) {
    SR.applyDetectionConfig(c);
    assert.deepEqual(SR.scanPII('card 4111 1111 1111 1111').counts, { creditcard: 1 });
  }
  const state = SR.detectionState();
  assert.ok(state.classes.includes('creditcard'), 'status uses the Monitor-facing names');
});

test('detection state never includes matched content', () => {
  SR.applyDetectionConfig(config({ regions: { IN: 'comprehensive' }, global: 'comprehensive' }));
  SR.scanPII('PAN ABCDE1234F Aadhaar 2345 6789 0123 Rahul Sharma');
  const json = JSON.stringify(SR.detectionState());
  assert.ok(!json.includes('ABCDE1234F'), 'no matched value leaks into state');
  assert.ok(!json.includes('Rahul'), 'no scanned text leaks into state');
});

test('the effective scope crosses to surfaces without storage as canonical ids', () => {
  // The OCR host (an offscreen document) has no chrome.storage; the worker
  // hands it the effective scope. detectionScopeIds returns the canonical
  // package ids a detect() classes filter accepts; applyDetectionClasses
  // validates and applies them directly.
  SR.applyDetectionConfig(SR.defaultDetectionConfig());
  const ids = SR.detectionScopeIds();
  assert.ok(ids.includes('pan') && ids.includes('credit_card'), 'canonical ids, not Monitor names');
  assert.ok(!ids.includes('creditcard'), 'no Monitor-facing name leaks into the scope list');
  assert.deepEqual([...ids].sort(), [...new Set(ids)].sort(), 'no duplicates');

  SR.applyDetectionClasses(ids, 'test');
  assert.deepEqual(SR.detectionState().classes.sort(),
    SR.monitorClassNames(ids).sort(), 'the applied list is exactly the handed scope');
  // Unknown entries are dropped, never thrown; a handed list may span
  // regions (a resolved configuration is a union), so membership in the
  // registry is the only test.
  SR.applyDetectionClasses(['pan', 'not_a_class', 42, 'ssn'], 'test');
  assert.deepEqual(SR.detectionState().classes.sort(), ['pan', 'ssn']);
  // And a configuration reapplied after a host-message state restores
  // region/profile bookkeeping.
  SR.applyDetectionConfig(SR.defaultDetectionConfig());
  assert.deepEqual(SR.detectionState().regions, ['IN']);
});
