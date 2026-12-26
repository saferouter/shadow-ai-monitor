// End-to-end against the REAL collector (saferouter/shadow-ai-collector), not a stub.
//
// This is the test the 2026-12-20 review asked for (§1-ter): the unit suite
// and the stub-based e2e agreed the exception-request was fine while the
// real collector rejected it — an Object.keys array for classes, a NaN
// total, a missing relatedEventId, and paste-typed events carrying scan
// metrics were all invisible until a real server said no. Only a real
// server can say yes.
//
// The flow exercises every event type the extension emits — visit, paste,
// upload, drop, exception-request — through the real schema validator and
// into real SQLite, then reads them back through the admin API and asserts
// the collector stored everything it accepted (invalid-events and
// rejected-batch counters at zero: nothing silently lost).
//
// Run: npm run test:e2e   (needs the collector checkout next to this repo;
// CI checks it out at a pinned SHA — see the e2e job)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright';

import path from 'node:path';
import {
  MOCK_PAGE, configurePolicy, dropTrusted, flush, launchWithExtension,
  makeCert, pasteTrusted, pollFor, setInputFilesTrusted, startCollector, tmpdir,
} from './helpers.mjs';

const cert = makeCert(tmpdir('sam-collector-e2e-cert-'));
const TOKEN = 'e2e-collector-ingest-token-0123456789';
const ADMIN = 'e2e-collector-admin-token-9876543210';

async function api(collector, path) {
  const res = await fetch(`${collector.base}${path}`, {
    headers: { authorization: `Bearer ${ADMIN}` },
  });
  assert.equal(res.status, 200, `${path} answered 200`);
  return res.json();
}

test('every emitted event type is accepted and stored by the real collector, and the contest link lands (§1-ter)', async (t) => {
  const collector = await startCollector(t, cert, { token: TOKEN, adminToken: ADMIN });
  const profile = tmpdir('sam-collector-e2e-profile-');
  const { context, worker } = await launchWithExtension({ chromium, profileDir: profile });
  t.after(async () => {
    await context.close();
    fs.rmSync(profile, { recursive: true, force: true });
  });
  await configurePolicy(worker, {
    governance: { endpoint: collector.url, token: TOKEN },
    reportVisits: true, // the visit event rides the first policy refresh
  });
  const page = await context.newPage();
  await page.route('https://chatgpt.com/**', (route) =>
    route.fulfill({ contentType: 'text/html', body: MOCK_PAGE }));
  await page.goto('https://chatgpt.com/', { waitUntil: 'load' });

  // --- visit: fires from the policy refresh on load ----------------------
  // (given time to land; asserted against the store at the end)

  // --- paste: text submission, warn toast with the escape-hatch link ----
  // Trusted clipboard paste (synthetic events are ignored — P1-11).
  await pasteTrusted(page, '#composer', 'PAN ABCDE1234F, call 9876543210');
  await page.waitForSelector('#sam-toast', { state: 'attached', timeout: 5000 });

  // --- upload: the real input, really scanned ----------------------------
  await setInputFilesTrusted(page, '#attachment', {
    name: 'clients.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from('name,id\nPriya,ABCDE1234F\n'),
  });

  // --- drop: a file dragged in, scanned like an upload -------------------
  // A real CDP drag-and-drop with a real file on disk (trusted event).
  const dropDir = tmpdir('sam-collector-e2e-drop-');
  t.after(() => fs.rmSync(dropDir, { recursive: true, force: true }));
  const dropFile = path.join(dropDir, 'notes.csv');
  fs.writeFileSync(dropFile, 'PAN ABCDE1234F\n');
  await dropTrusted(page, '#composer', { filePaths: [dropFile] });

  // --- exception-request: click the REAL link in the closed shadow root --
  // The toast paints at position:fixed;left:16px;bottom:16px with the link
  // as its last line (≈ box bottom − padding − one 13px line, dy ≈ 30–50
  // above the viewport edge). Closed shadow roots cannot be scripted, but
  // physical clicks still hit their content, so aim the mouse at the band
  // where the link renders — then verify by outcome: the appeal must appear
  // in the collector's store, linked to the paste.
  let clicked = false;
  for (const dy of [34, 40, 46, 52, 58, 64]) {
    const box = await page.evaluate((dy) => ({ x: 80, y: window.innerHeight - dy }), dy);
    await page.mouse.click(box.x, box.y);
    await new Promise((r) => setTimeout(r, 150));
    const contests = await api(collector, '/api/events?type=exception-request&limit=10');
    if (contests.length > 0) { clicked = true; break; }
    await flush(worker);
  }
  assert.ok(clicked, 'a physical click on the toast found the escape-hatch link and the appeal reached the collector');

  await flush(worker);

  // --- every type landed in real SQLite ----------------------------------
  const seen = await pollFor(async () => {
    const types = ['visit', 'paste', 'upload', 'drop', 'exception-request'];
    const found = {};
    for (const type of types) {
      const rows = await api(collector, `/api/events?type=${type}&limit=20`);
      if (!rows.length) return undefined; // not all there yet
      found[type] = rows;
    }
    return found;
  }, { tries: 50, ms: 200 });
  assert.ok(seen, 'all five event types were stored by the collector');

  // The paste is a real classification, not a size-only echo.
  assert.equal(seen.paste[0].action, 'warned');
  assert.deepEqual(seen.paste[0].classes, { pan: 1, mobile: 1 });
  assert.equal(seen.paste[0].totalIdentifiers, 2);

  // The upload was scanned on-device and says so with contract-valid fields.
  assert.ok(seen.upload[0].scannedBytes > 0, 'upload scan coverage stored');
  assert.ok(seen.upload[0].unscannedFiles !== undefined);
  // The real collector stores the submission identifier: every upload of
  // this run names its submission, so its events can be grouped there.
  assert.ok(seen.upload.every((e) => typeof e.submissionId === 'string' && e.submissionId.length > 0), 'uploads carry submissionId through the real collector');
  assert.ok(seen.drop.every((e) => typeof e.submissionId === 'string' && e.submissionId.length > 0), 'drops carry submissionId too');
  assert.ok(seen.paste.every((e) => e.submissionId === undefined), 'pastes carry none');

  // The contest references the paste it contests, with the counts OBJECT —
  // the exact shapes the review found broken.
  const contest = seen['exception-request'][0];
  assert.equal(contest.relatedEventId, seen.paste[0].eventId, 'the appeal references its flagged event');
  assert.equal(contest.totalIdentifiers >= 1, true, 'the appeal carries a real count, not a NaN-derived null');
  assert.equal(typeof contest.classes, 'object', 'classes is an object of counts');
  assert.ok(Object.keys(contest.classes).length > 0, 'classes is not empty and not an array');

  // Nothing was silently lost: the collector refused nothing, so both
  // rejection counters stay at zero (the review's complaint was that the
  // only trace of a refusal was a total in this very footer).
  const stats = await api(collector, '/api/stats?days=1');
  assert.equal(stats.ingest.invalidEvents, 0, 'no event was refused by the schema');
  assert.equal(stats.ingest.rejectedBatches, 0, 'no batch was refused wholesale');
  assert.equal(stats.ingest.storageFailures, 0, 'no storage failure occurred');
  assert.deepEqual(stats.ingest.topRejectionReasons, [], 'no rejection reasons recorded');
});

// The enrollment path end to end: the extension exchanges an admin-minted
// invitation at the REAL collector's /enroll, then reports with the device
// credential instead of a shared token. One profile, one revocable badge.
test('device enrollment: an invitation becomes this profile\'s credential and its events land', async (t) => {
  const collector = await startCollector(t, cert, { token: TOKEN, adminToken: ADMIN });
  // This repo's CI checks out the collector at a pinned SHA. Skip (rather
  // than fail) until that pin includes device enrollment.
  const probe = await fetch(`${collector.base}/api/enrollment-tokens`, {
    headers: { authorization: `Bearer ${ADMIN}` },
  });
  if (probe.status === 404) {
    t.skip('collector checkout predates device enrollment');
    return;
  }
  assert.equal(probe.status, 200);
  const profile = tmpdir('sam-collector-e2e-enroll-profile-');
  const { context, worker } = await launchWithExtension({ chromium, profileDir: profile });
  t.after(async () => {
    await context.close();
    fs.rmSync(profile, { recursive: true, force: true });
  });

  // An administrator mints the invitation; the plaintext comes back once.
  const inviteRes = await fetch(`${collector.base}/api/enrollment-tokens`, {
    method: 'POST',
    headers: { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' },
    body: JSON.stringify({ note: 'e2e', ttlDays: 1 }),
  });
  assert.equal(inviteRes.status, 200);
  const invite = await inviteRes.json();
  assert.match(invite.token, /^saie_/);

  // No shared token here: only the enrollment token is configured.
  await configurePolicy(worker, {
    governance: { endpoint: collector.url, enrollmentToken: invite.token },
  });

  const devices = await pollFor(async () => {
    // A first attempt can hit the fetch bound when the machine is loaded
    // (the full suite runs many browsers). The retry throttle exists for
    // steady state, not for this one-shot window; re-arm the attempt here —
    // the single-flight and refused-state guards still apply, so a real
    // refusal is never papered over.
    await worker.evaluate(() => ensureEnrollment().catch(() => {}));
    const rows = await api(collector, '/api/devices');
    return rows.length ? rows : undefined;
  }, { tries: 100, ms: 200 });
  assert.ok(devices, 'the profile enrolled with the real collector');
  assert.equal(devices.length, 1);
  assert.equal(devices[0].platform, 'browser');
  assert.equal(devices[0].revokedAt, null);
  assert.equal('credentialHash' in devices[0], false, 'the fleet never exposes credential material');

  const page = await context.newPage();
  await page.route('https://chatgpt.com/**', (route) =>
    route.fulfill({ contentType: 'text/html', body: MOCK_PAGE }));
  await page.goto('https://chatgpt.com/', { waitUntil: 'load' });
  await pasteTrusted(page, '#composer', 'PAN ABCDE1234F');
  await flush(worker);

  const stored = await pollFor(async () => {
    const rows = await api(collector, '/api/events?type=paste&limit=10');
    return rows.length ? rows : undefined;
  }, { tries: 100, ms: 200 });
  assert.ok(stored, 'the event arrived authenticated by the device credential');
  assert.equal(stored[0].deviceId, devices[0].deviceId, 'the event names the enrolled profile');

  const stats = await api(collector, '/api/stats?days=1');
  assert.equal(stats.ingest.rejectedBatches, 0, 'nothing was refused');
  assert.equal(stats.ingest.invalidEvents, 0);
});
