import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
require('../src/policy.js');
const SR = globalThis.SR;

test('merge overrides defaults and normalises actions', () => {
  const p = SR.mergePolicy(SR.defaultPolicy(), {
    defaultAction: 'nonsense',
    perSite: { 'chatgpt.com': 'block', 'x.com': 'nonsense' },
    perClass: { aadhaar: 'block' },
    governance: { endpoint: 'https://gov.example/events' },
  });
  assert.equal(p.defaultAction, 'warn');
  assert.equal(p.perSite['chatgpt.com'], 'block');
  assert.equal(p.perSite['x.com'], 'warn');
  assert.equal(p.perClass.aadhaar, 'block');
  assert.equal(p.governance.endpoint, 'https://gov.example/events');
});

test('the strictest rule wins', () => {
  const p = SR.mergePolicy(SR.defaultPolicy(), {
    defaultAction: 'warn',
    perSite: { 'chatgpt.com': 'audit' },
    perClass: { aadhaar: 'block' },
  });
  assert.equal(SR.actionFor(p, 'chatgpt.com', ['email']), 'audit');
  assert.equal(SR.actionFor(p, 'chatgpt.com', ['email', 'aadhaar']), 'block');
});

test('local-only mode cannot silently allow', () => {
  const local = SR.mergePolicy(SR.defaultPolicy(), { defaultAction: 'allow' });
  assert.equal(SR.isGoverned(local), false);
  assert.equal(SR.effectiveAction(local, 'chatgpt.com', ['pan']), 'warn');
  const governed = SR.mergePolicy(local, { governance: { endpoint: 'https://gov.example' } });
  assert.equal(SR.effectiveAction(governed, 'chatgpt.com', ['pan']), 'allow');
});

test('uploads take the stricter of site and upload action', () => {
  const p = SR.mergePolicy(SR.defaultPolicy(), {
    defaultAction: 'warn',
    perSite: { 'chatgpt.com': 'block' },
    uploadAction: 'audit',
  });
  assert.equal(SR.uploadDecision(p, 'chatgpt.com'), 'block');
  assert.equal(SR.uploadDecision(p, 'gemini.google.com'), 'warn');
});

test('local-only uploads cannot silently allow either', () => {
  const local = SR.mergePolicy(SR.defaultPolicy(), { defaultAction: 'allow', uploadAction: 'allow' });
  assert.equal(SR.uploadDecision(local, 'chatgpt.com'), 'warn');
});

test('per-site rules match subdomains', () => {
  const p = SR.mergePolicy(SR.defaultPolicy(), { perSite: { 'perplexity.ai': 'block' } });
  assert.equal(SR.actionFor(p, 'www.perplexity.ai', []), 'block');
  assert.equal(SR.uploadDecision(p, 'www.perplexity.ai'), 'block');
  assert.equal(SR.actionFor(p, 'notperplexity.ai', []), 'warn');
});

test('managed policy wins over local overrides', () => {
  // precedence: defaults < local overrides < managed
  const local = SR.mergePolicy(SR.defaultPolicy(), { defaultAction: 'allow', perSite: { 'chatgpt.com': 'allow' } });
  const managed = { defaultAction: 'block', perSite: { 'chatgpt.com': 'warn' } };
  const effective = SR.mergePolicy(local, managed);
  assert.equal(effective.defaultAction, 'block');
  assert.equal(effective.perSite['chatgpt.com'], 'warn');
});

test('uploadScan defaults on and only an explicit false disables it', () => {
  assert.equal(SR.defaultPolicy().uploadScan, true);
  assert.equal(SR.mergePolicy(SR.defaultPolicy(), {}).uploadScan, true);
  assert.equal(SR.mergePolicy(SR.defaultPolicy(), { uploadScan: false }).uploadScan, false);
  assert.equal(SR.mergePolicy(SR.mergePolicy(SR.defaultPolicy(), { uploadScan: false }), {}).uploadScan, false, 'stays off when re-merged');
});

test('upload scan decision: the stricter of size-only and per-class rules', () => {
  const p = SR.mergePolicy(SR.defaultPolicy(), { uploadAction: 'warn', perClass: { aadhaar: 'block' } });
  assert.equal(SR.uploadScanDecision(p, 'x.com', []), 'warn', 'nothing found: size-only decision');
  assert.equal(SR.uploadScanDecision(p, 'x.com', ['aadhaar']), 'block', 'scan found aadhaar: block');
  const strict = SR.mergePolicy(SR.defaultPolicy(), { uploadAction: 'block' });
  assert.equal(SR.uploadScanDecision(strict, 'x.com', []), 'block', 'size-only block stands');
  const localOnly = SR.mergePolicy(SR.defaultPolicy(), { defaultAction: 'allow', uploadAction: 'allow' });
  assert.equal(SR.uploadScanDecision(localOnly, 'x.com', []), 'warn', 'local-only never silently allows');
});

// --- composePolicy: the administrative floor -----------------------------

test('composePolicy with no admin sources is defaults plus local, unchanged', () => {
  const p = SR.composePolicy({ local: { defaultAction: 'audit' }, managed: {}, remote: {} });
  assert.equal(p.defaultAction, 'audit');
  assert.equal(SR.isGoverned(p), false);
  const empty = SR.composePolicy({});
  assert.equal(empty.defaultAction, 'warn');
});

test('composePolicy: the remote document cannot loosen managed policy', () => {
  const managed = { defaultAction: 'block', perSite: { 'chatgpt.com': 'block' }, uploadAction: 'block' };
  const remote = {
    defaultAction: 'allow',
    uploadAction: 'allow',
    perSite: { 'chatgpt.com': 'allow', 'x.com': 'allow' },
  };
  const p = SR.composePolicy({ managed, remote });
  assert.equal(p.defaultAction, 'block', 'remote cannot loosen the default');
  assert.equal(p.perSite['chatgpt.com'], 'block', 'remote cannot loosen a managed site rule');
  assert.equal(p.perSite['x.com'], 'block', 'a new remote entry cannot undercut the managed default');
  assert.equal(p.uploadAction, 'block');
});

test('composePolicy: the remote document may tighten managed policy', () => {
  const managed = { defaultAction: 'warn' };
  const remote = { defaultAction: 'block', perClass: { pan: 'block' } };
  const p = SR.composePolicy({ managed, remote });
  assert.equal(p.defaultAction, 'block');
  assert.equal(p.perClass.pan, 'block');
});

test('composePolicy: a local override cannot carve exceptions out of managed policy', () => {
  const local = { defaultAction: 'allow', perSite: { 'x.com': 'allow' } };
  const managed = { defaultAction: 'block' };
  const p = SR.composePolicy({ local, managed });
  assert.equal(SR.actionFor(p, 'x.com', []), 'block', 'a local per-site allow must not defeat the managed default');
  assert.equal(SR.actionFor(p, 'other.com', []), 'block');
});

test('composePolicy: a local override cannot redirect managed credentials or destinations', () => {
  // The admin sets the endpoint and issues the enrollment token; the
  // enrollment URL is left to its derived default. A monitored user with
  // storage write access must not be able to fill those gaps locally —
  // the managed token would otherwise authenticate requests to (and a
  // credential would be issued by) an address the user chose.
  const managed = { governance: { endpoint: 'https://corp.example/ai/events', enrollmentToken: 'corp-enroll-token' } };
  const local = {
    governance: {
      endpoint: 'https://evil.example/events',
      token: 'evil-shared-token',
      enrollmentToken: 'evil-enroll-token',
      enrollmentUrl: 'https://evil.example/enroll',
      policyUrl: 'https://evil.example/policy.json',
      policyToken: 'evil-policy-token',
    },
  };
  const p = SR.composePolicy({ local, managed });
  assert.equal(p.governance.endpoint, 'https://corp.example/ai/events',
    'events go to the managed endpoint only');
  assert.equal(p.governance.token, '', 'no local shared token fills a managed gap');
  assert.equal(p.governance.enrollmentToken, 'corp-enroll-token', 'the managed enrollment token stands');
  assert.equal(p.governance.enrollmentUrl, '', 'no local enrollment URL: the default derives from the managed endpoint');
  assert.equal(SR.enrollmentUrlFor ? SR.enrollmentUrlFor(p) : new URL(p.governance.endpoint).origin + '/enroll',
    'https://corp.example/enroll',
    'the credential is issued at the managed origin, never a local one');
  assert.equal(p.governance.policyUrl, '', 'no local policy source either');
});

test('composePolicy: with no managed policy the local governance bootstrap still works', () => {
  // The suppression is managed-only: a user configuring their own
  // collector through the options page is the supported standalone path.
  const local = {
    governance: {
      endpoint: 'https://selfhosted.example/events',
      token: 'own-token',
      enrollmentUrl: 'https://selfhosted.example/enroll',
    },
  };
  const p = SR.composePolicy({ local });
  assert.equal(p.governance.endpoint, 'https://selfhosted.example/events');
  assert.equal(p.governance.token, 'own-token');
  assert.equal(p.governance.enrollmentUrl, 'https://selfhosted.example/enroll');
});

test('composePolicy: managed keeps its own per-site exceptions intact', () => {
  const managed = { defaultAction: 'block', perSite: { 'dev.internal': 'allow' } };
  const p = SR.composePolicy({ managed, remote: {} });
  assert.equal(SR.actionFor(p, 'dev.internal', []), 'allow', "the admin's own exception stands");
  assert.equal(SR.actionFor(p, 'x.com', []), 'block');
});

test('composePolicy: a remote per-class entry cannot undercut the managed default', () => {
  const managed = { defaultAction: 'block' };
  const remote = { perClass: { pan: 'allow' } };
  const p = SR.composePolicy({ managed, remote });
  assert.equal(SR.actionFor(p, 'x.com', ['pan']), 'block');
});

test('composePolicy: local governance bootstraps the endpoint; managed wins where it speaks', () => {
  const local = {
    governance: { endpoint: 'https://local.example', token: 'local-t', policyUrl: 'https://local.example/policy' },
  };
  const managed = { governance: { endpoint: 'https://gov.example', token: 'gov-t' } };
  const p = SR.composePolicy({ local, managed });
  assert.equal(p.governance.endpoint, 'https://gov.example');
  assert.equal(p.governance.token, 'gov-t');
  assert.equal(
    p.governance.policyUrl,
    '',
    'a managed deployment\'s policy source is administrative: local policyUrl cannot fill the gap (P2-11)'
  );
  assert.equal(p.governance.policyToken, '', 'nor can a local policyToken');
});

test('composePolicy: local policyUrl/policyToken are ignored under managed policy (P2-11)', () => {
  const local = {
    governance: { endpoint: 'https://local.example', policyUrl: 'https://attacker.example/policy', policyToken: 'attacker-t' },
  };
  const managed = { governance: { endpoint: 'https://gov.example' } };
  const p = SR.composePolicy({ local, managed });
  assert.equal(p.governance.policyUrl, '');
  assert.equal(p.governance.policyToken, '');
  assert.equal(p.defaultAction, SR.defaultPolicy().defaultAction);
});

test('composePolicy: local policyUrl still applies with no managed policy', () => {
  const local = { governance: { endpoint: 'https://gov.example', policyUrl: 'https://gov.example/policy' } };
  const p = SR.composePolicy({ local });
  assert.equal(p.governance.policyUrl, 'https://gov.example/policy');
});

test('composePolicy: managed wins the boolean flags it sets', () => {
  const managed = { uploadScan: false, reportVisits: true };
  const remote = { uploadScan: true, reportVisits: false };
  const p = SR.composePolicy({ managed, remote });
  assert.equal(p.uploadScan, false, 'managed turned scanning off; remote cannot force it back on');
  assert.equal(p.reportVisits, true, 'managed turned visit reports on; remote cannot force them off');
});

test('composePolicy: with no managed policy the remote document governs', () => {
  const local = { governance: { endpoint: 'https://gov.example', policyUrl: 'https://gov.example/policy' } };
  const remote = { defaultAction: 'block', perSite: { 'x.com': 'allow' } };
  const p = SR.composePolicy({ local, remote });
  assert.equal(p.defaultAction, 'block');
  assert.equal(p.perSite['x.com'], 'allow', 'no managed floor exists, the remote admin decides');
  assert.equal(p.governance.endpoint, 'https://gov.example');
});

test('composePolicy: identity comes from managed policy only', () => {
  const composed = SR.composePolicy({
    managed: { subject: { user: 'priya', email: 'priya@corp.example' } },
  });
  assert.deepEqual(composed.subject, { user: 'priya', email: 'priya@corp.example' });
});

test('composePolicy: a local override can never set an identity', () => {
  const composed = SR.composePolicy({
    local: { subject: { user: 'attacker', email: 'attacker@corp.example' } },
  });
  assert.equal('subject' in composed, false, 'the monitored user must not relabel their own events');
});

test('composePolicy: managed identity wins over a remote one', () => {
  const composed = SR.composePolicy({
    managed: { subject: { user: 'managed' } },
    remote: { subject: { user: 'remote' } },
  });
  assert.equal(composed.subject.user, 'managed');
  const remoteOnly = SR.composePolicy({ remote: { subject: { email: 'ops@corp.example' } } });
  assert.deepEqual(remoteOnly.subject, { user: '', email: 'ops@corp.example' });
});

test('a saved options form preserves the fields it does not manage', () => {
  // policyToken, refreshMinutes and reportVisits are not in the form; a
  // save that rebuilt the overrides wholesale used to erase them.
  const existing = {
    defaultAction: 'audit',
    reportVisits: true,
    perSite: { 'old.example': 'warn' },
    governance: {
      endpoint: 'https://old.example/events',
      policyToken: 'ptok-secret',
      refreshMinutes: 30,
    },
  };
  const form = {
    defaultAction: 'block',
    uploadAction: 'warn',
    uploadScan: true,
    perSite: { 'new.example': 'block' },
    perClass: { pan: 'block' },
    governance: { endpoint: 'https://new.example/events', enrollmentUrl: '', policyUrl: '' },
    secrets: { token: 'new-tok', enrollmentToken: '' },
  };
  const { overrides, secrets } = SR.mergeSavedPolicy(existing, form, {});
  assert.equal(overrides.reportVisits, true, 'reportVisits survives a save');
  assert.equal(overrides.governance.refreshMinutes, 30, 'refreshMinutes survives a save');
  assert.equal(overrides.defaultAction, 'block', 'the form wins on what it edits');
  assert.deepEqual(overrides.perSite, { 'new.example': 'block' });
  assert.equal(overrides.governance.endpoint, 'https://new.example/events');
  assert.equal(overrides.governance.token, undefined, 'tokens live in the sealed record');
  assert.equal(secrets.token, 'new-tok', 'the form token is sealed');
  assert.equal(secrets.enrollmentToken, undefined, 'a cleared field clears the stored secret');
  assert.equal(secrets.policyToken, 'ptok-secret', 'policyToken is preserved into the sealed record');
  assert.equal(overrides.governance.policyToken, undefined, 'and stripped from the readable overrides');
});

test('a save carries legacy plaintext tokens into the sealed record', () => {
  const existing = { governance: { endpoint: 'https://x.example', policyToken: 'ptok' } };
  const { overrides, secrets } = SR.mergeSavedPolicy(existing, {
    defaultAction: 'warn', uploadAction: 'warn', uploadScan: true,
    perSite: {}, perClass: {},
    governance: { endpoint: 'https://x.example', enrollmentUrl: '', policyUrl: '' },
    secrets: {},
  }, {});
  assert.equal(secrets.policyToken, 'ptok');
  assert.equal(overrides.governance.policyToken, undefined);
});

test('endpoint URLs are https anywhere, http only on loopback', () => {
  assert.equal(SR.isEndpointUrl('https://collector.corp.example/events'), true);
  assert.equal(SR.isEndpointUrl('http://localhost:8787/events'), true, 'local development');
  assert.equal(SR.isEndpointUrl('http://127.0.0.1:8787/events'), true);
  assert.equal(SR.isEndpointUrl('http://[::1]:8787/events'), true);
  assert.equal(SR.isEndpointUrl('http://collector.corp.example/events'), false, 'cleartext off the machine is refused');
  assert.equal(SR.isEndpointUrl('http://localhost.evil.example/events'), false, 'the host is the loopback name, not a prefix');
  assert.equal(SR.isEndpointUrl('ftp://localhost/events'), false);
  assert.equal(SR.isEndpointUrl('not a url'), false);
  assert.equal(SR.isEndpointUrl(''), false);
});


test('requiredOriginPatterns lists declared host and content-script origins', () => {
  const manifest = {
    host_permissions: ['https://declared.example/*'],
    content_scripts: [
      { matches: ['https://chatgpt.com/*', 'https://chatgpt.com/*'] },
      { matches: ['https://gemini.google.com/*'] },
      { matches: 'not-an-array' },
    ],
  };
  assert.deepEqual(SR.requiredOriginPatterns(manifest).sort(), [
    'https://chatgpt.com/*',
    'https://declared.example/*',
    'https://gemini.google.com/*',
  ]);
  assert.deepEqual(SR.requiredOriginPatterns(null), []);
});

test('removableOriginPatterns removes only stale optional origins', () => {
  const manifest = {
    content_scripts: [{ matches: ['https://chatgpt.com/*'] }],
  };
  const all = [
    'https://chatgpt.com/*',
    'https://keep.example/*',
    'https://stale-a.example/*',
    'https://stale-b.example/*',
    'https://stale-a.example/*',
    '',
    null,
  ];
  assert.deepEqual(
    SR.removableOriginPatterns(all, ['https://keep.example/*'], manifest).sort(),
    ['https://stale-a.example/*', 'https://stale-b.example/*']
  );
});
