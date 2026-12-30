/*
 * Chrome pass — the real-browser acceptance checks for SPEC-1 and SPEC-2
 * (plus real-Chrome evidence for SPEC-6), automated with Playwright.
 *
 * Runs the unpacked extension in a persistent Chromium profile and walks:
 *   A. limited mode + delivery  — save a collector endpoint (permission
 *      prompt declined), popup shows the access mode, a paste on a registry
 *      site reaches the real collector through the CORS fallback.
 *   B. quarantine — with an undelivered event in the queue, switch the
 *      endpoint's origin; the popup shows the quarantine banner, Discard
 *      empties it, and the new origin never receives the events.
 *   C. full mode — the optional host permission granted, the popup shows
 *      "full", and delivery works against an endpoint that sends NO CORS
 *      headers (impossible in limited mode).
 *   D. auth pause — a 401 endpoint pauses reporting; the popup shows
 *      PAUSED with the reason.
 *   E. permission lifecycle — Save opens the real prompt and grants an
 *      endpoint that sends no CORS headers; changing the endpoint revokes
 *      the old optional grant; clearing it revokes optional collector
 *      grants; required AI-site content-script origins survive every
 *      reconciliation and warning detection stays operational.
 *
 * Usage:  node scripts/chrome-pass.mjs [--headed]
 * Needs:  playwright (npm i -D playwright && npx playwright install chromium),
 *         the sibling collector checkout, and openssl for the throwaway
 *         test certificate. Leg C (the optional-permission grant) needs a
 *         real display: headed, the bubble is answered automatically via
 *         xdotool (Tab+Return; coordinate fallback) when DISPLAY is set —
 *         otherwise answer the prompt by hand. Headless cannot grant.
 */
import { chromium } from 'playwright';
import http from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

// Roots: this repo and the collector repo, relative to this script.
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const EXT = process.env.SAM_EXT_DIR || ROOT;
const COLLECTOR_DIR = process.env.SAM_COLLECTOR_DIR ||
  [path.resolve(ROOT, '../shadow-ai-collector'), path.resolve(ROOT, '../collector')]
    .find((dir) => fs.existsSync(path.join(dir, 'server.js'))) ||
  path.resolve(ROOT, '../shadow-ai-collector');
const WORK = process.env.SAM_PASS_WORK || '/tmp/sam-chrome-pass';
const HEADLESS = !process.argv.includes('--headed');
const REQUIRED_ORIGINS = JSON.parse(
  fs.readFileSync(path.join(EXT, 'manifest.json'), 'utf8')
).content_scripts.flatMap((cs) => cs.matches || []);

const results = [];
function record(leg, what, ok, detail = '') {
  results.push({ leg, what, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  [${leg}] ${what}${detail ? ' — ' + detail : ''}`);
}
function section(name) { console.log(`\n=== ${name} ===`); }

// --- services ---------------------------------------------------------------

// The extension contract is https-only (the options page rejects http
// endpoints), so every test endpoint is a TLS front-end proxying to a
// plain-HTTP backend. One shared self-signed cert; Chrome runs with
// --ignore-certificate-errors.
import tls from 'node:tls';
import https from 'node:https';

const TLS_KEY = path.join(WORK, 'key.pem');
const TLS_CERT = path.join(WORK, 'cert.pem');

// One throwaway self-signed cert per run (the extension contract is
// https-only, so every test endpoint is TLS; Chrome runs with
// --ignore-certificate-errors). Generated here, never committed.
function ensureTlsCert() {
  if (fs.existsSync(TLS_KEY) && fs.existsSync(TLS_CERT)) return;
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048',
    '-keyout', TLS_KEY, '-out', TLS_CERT,
    '-days', '2', '-nodes', '-subj', '/CN=localhost',
    '-addext', 'subjectAltName=DNS:localhost',
  ], { stdio: 'ignore' });
}

// Front-end: TLS on tlsPort → backend http server on 127.0.0.1:backendPort.
function startTlsFront(tlsPort, backendPort) {
  const server = https.createServer({ key: fs.readFileSync(TLS_KEY), cert: fs.readFileSync(TLS_CERT) }, (req, res) => {
    const proxied = http.request(
      { host: '127.0.0.1', port: backendPort, path: req.url, method: req.method, headers: req.headers },
      (pr) => {
        res.writeHead(pr.statusCode, pr.headers);
        pr.pipe(res);
      }
    );
    proxied.on('error', () => { try { res.writeHead(502); res.end(); } catch { /* already sent */ } });
    req.pipe(proxied);
  });
  return {
    listen: () => new Promise((r) => server.listen(tlsPort, r)),
    close: () => new Promise((r) => server.close(r)),
  };
}

// The real reference collector, permissive CORS, token auth (SPEC-3's
// token mode end to end).
function startReferenceCollector(port, dbPath) {
  const child = spawn('node', ['server.js'], {
    cwd: COLLECTOR_DIR,
    env: {
      ...process.env,
      SAM_PORT: String(port),
      SAM_DB: dbPath,
      SAM_TOKEN: 'pass-token-123456',
      SAM_ADMIN_TOKEN: 'adm-pass',
      SAM_ALLOW_UNAUTHENTICATED_INGEST: 'false',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr.on('data', (d) => process.stderr.write(`[collector:${port}] ${d}`));
  return {
    async ready() {
      for (let i = 0; i < 60; i++) {
        try { if ((await fetch(`http://localhost:${port}/health`)).ok) return; } catch { /* retry */ }
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error(`collector :${port} never became healthy`);
    },
    rows() {
      const db = new DatabaseSync(dbPath);
      try { return db.prepare('SELECT * FROM events ORDER BY received_at, event_id').all(); }
      finally { db.close(); }
    },
    stop() { child.kill('SIGTERM'); },
  };
}

// A CORS-silent endpoint: answers POST with 200, sends no CORS headers
// anywhere. Limited mode cannot fetch it; full mode can.
function startNoCorsSink(port) {
  const got = [];
  const server = http.createServer((req, res) => {
    if (req.method === 'POST') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        got.push(JSON.parse(body));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ accepted: 1, duplicates: 0, invalid: 0, errors: [] }));
      });
      return;
    }
    res.writeHead(405, {}); // deliberately no CORS headers, no preflight 204
    res.end();
  });
  return {
    got,
    listen: () => new Promise((r) => server.listen(port, r)),
    close: () => new Promise((r) => server.close(r)),
  };
}

// A CORS-permissive endpoint that always fails with 500 — the enqueue-time
// flush rejects, the event stays queued under backoff, which is the state
// the quarantine-on-destination-change rule protects.
function startFailingSink(port) {
  const hit = [];
  const CORS = {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'POST, OPTIONS',
    'access-control-allow-headers': 'authorization, content-type',
  };
  const server = http.createServer((req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, CORS);
      return res.end();
    }
    hit.push(Date.now());
    res.writeHead(500, { ...CORS, 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'sink failure' }));
  });
  return {
    hit,
    listen: () => new Promise((r) => server.listen(port, r)),
    close: () => new Promise((r) => server.close(r)),
  };
}

// A CORS-permissive endpoint that always answers 401 — reachable in
// limited mode, exercises the true PAUSE_STATUS path in the reporter.
function startUnauthorizedSink(port) {
  const hit = [];
  const CORS = {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'POST, OPTIONS',
    'access-control-allow-headers': 'authorization, content-type',
  };
  const server = http.createServer((req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, CORS);
      return res.end();
    }
    hit.push(Date.now());
    res.writeHead(401, { ...CORS, 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'unauthorized' }));
  });
  return {
    hit,
    listen: () => new Promise((r) => server.listen(port, r)),
    close: () => new Promise((r) => server.close(r)),
  };
}

// --- browser helpers ---------------------------------------------------------

function swUrl(worker) { return worker.url(); }

async function openExtensionPage(ctx, worker, file) {
  const id = new URL(worker.url()).host;
  const page = await ctx.newPage();
  await page.goto(`chrome-extension://${id}/${file}`);
  if (file === 'src/options.html') {
    // options.js load() asynchronously populates every field from storage;
    // fill only after it finishes or a late load overwrites the test input.
    await page.waitForFunction(() => window.__samOptionsLoaded === true, null, { timeout: 10000 });
  }
  return page;
}

// A saved configuration lands in stages: options.set → storage.onChanged →
// rebuild → recordDeliveryMode. Poll storage until the mode is recorded.
async function waitForDeliveryMode(worker, ms = 15000) {
  // recordDeliveryMode runs at the end of every rebuild, so a mode of
  // limited/full is the completion signal of a save that configured an
  // endpoint ('none' is only ever the pre-configuration record).
  return pollUntil(async () => {
    const s = await worker.evaluate(() => chrome.storage.local.get(['deliveryMode']));
    const m = s.deliveryMode && s.deliveryMode.mode;
    return m === 'limited' || m === 'full' ? s.deliveryMode : null;
  }, ms);
}

async function waitForMode(worker, mode, origins = null, ms = 15000) {
  return pollUntil(async () => {
    const s = await worker.evaluate(() => chrome.storage.local.get('deliveryMode'));
    const dm = s.deliveryMode;
    if (!dm || dm.mode !== mode) return null;
    if (origins && JSON.stringify([...dm.origins].sort()) !== JSON.stringify([...origins].sort())) {
      return null;
    }
    return dm;
  }, ms);
}

async function requiredOriginsStatus(worker) {
  const all = await worker.evaluate(() => chrome.permissions.getAll());
  const origins = new Set((all && all.origins) || []);
  const missing = REQUIRED_ORIGINS.filter((o) => !origins.has(o));
  return { ok: missing.length === 0, missing, origins };
}

// The queue lives in the worker's storage; events are queued by the paste
// handler asynchronously after the toast.
async function waitForQueueDepth(worker, min = 1, ms = 10000) {
  return pollUntil(async () => {
    const s = await worker.evaluate(() => chrome.storage.local.get('eventQueue'));
    const q = Array.isArray(s.eventQueue) ? s.eventQueue : [];
    return q.length >= min ? q.length : null;
  }, ms);
}

// Fresh service-worker handle: MV3 workers idle out; ctx.serviceWorkers()
// returns the live one and the event fires when a message wakes it.
async function currentWorker(ctx, known) {
  const [live] = ctx.serviceWorkers();
  if (live) return live;
  return known; // last known handle still evaluates if the worker is alive
}

async function pollUntil(fn, ms, what) {
  const end = Date.now() + ms;
  for (;;) {
    let v;
    try { v = await fn(); } catch { v = null; }
    if (v) return v;
    if (Date.now() > end) return null;
    await new Promise((r) => setTimeout(r, 250));
  }
}

// A paste that content.js observes. The registry site is route-fulfilled,
// so the pass needs no network. The content script ignores synthetic
// ClipboardEvents (isTrusted — P1-11), so this is a real clipboard paste:
// write the clipboard, focus the composer, press Ctrl/Cmd+V. The clipboard
// permission is granted on the context after launch.
async function pasteOnFakeChatGPT(page, text) {
  await page.route('https://chatgpt.com/**', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><html><body><textarea id="prompt"></textarea></body></html>',
    }));
  await page.goto('https://chatgpt.com/');
  await page.bringToFront();
  await page.evaluate(async (payload) => {
    await navigator.clipboard.writeText(payload);
  }, text);
  await page.click('#prompt');
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+V' : 'Control+V');
}

// A fresh tab avoids the per-tab toast gate, so this is a clean check that
// AI-site monitoring still injects and warns after a permission reconciliation.
async function monitoringWorks(ctx, label) {
  const page = await ctx.newPage();
  try {
    await pasteOnFakeChatGPT(page, `PAN ABCDE1234F ${label}`);
    const shown = await pollUntil(
      () => page.evaluate(() => !!document.querySelector('#sam-toast')).catch(() => false),
      8000);
    return !!shown;
  } finally {
    await page.close().catch(() => {});
  }
}

// In a headed run, saving the options page calls chrome.permissions.request
// and opens the optional-site-access bubble. Decline it (Escape = Deny) so
// Legs A/B stay in limited mode and the bubble does not sit in front of the
// explicit grant in Leg C. Headless auto-declines on its own.
async function saveOptions(page, xdo) {
  await page.bringToFront();
  await page.click('#save');
  if (!xdo) return;
  await page.waitForTimeout(1500);
  xdo(['key', 'Escape']);
  // Wait for the save handler to finish (the permission request resolves
  // once the bubble is denied). Retry Escape if the bubble was slow to open.
  for (let i = 0; i < 12; i++) {
    await page.waitForTimeout(500);
    const text = (await page.textContent('#status').catch(() => '')) || '';
    if (/Saved|Saved with|limited mode|must be/.test(text)) break;
    xdo(['key', 'Escape']);
  }
}

// Save with the real permission bubble answered Allow. Proves the click
// handler kept Chrome's user gesture through to the prompt; the caller
// verifies the grant via Chrome's permissions API.
async function saveOptionsWithAllow(page, xdo, worker, originPattern) {
  await page.bringToFront();
  await page.click('#save');
  if (!xdo) return false;
  await page.waitForTimeout(2000);
  xdo(['key', 'Tab']); xdo(['key', 'Return']); // Deny has focus → Tab lands on Allow
  const check = () => worker.evaluate(
    (o) => chrome.permissions.contains({ origins: [o] }), originPattern);
  let granted = await pollUntil(check, 8000);
  if (!granted) {
    xdo(['mousemove', '810', '253', 'click', '1']);
    granted = await pollUntil(check, 8000);
    if (granted) console.log('   save prompt answered via coordinate click');
  } else {
    console.log('   save prompt answered via keyboard');
  }
  return !!granted;
}

// --- the pass ----------------------------------------------------------------

fs.rmSync(WORK, { recursive: true, force: true });
fs.mkdirSync(WORK, { recursive: true });
ensureTlsCert();

const collector = startReferenceCollector(8793, `${WORK}/collector.db`);
const noCorsSink = startNoCorsSink(8795);
const authSink = startUnauthorizedSink(8796);
const failSink = startFailingSink(8797);
const saveSink = startNoCorsSink(8798);
// TLS front-ends: :8443 → collector(8793), :8444 → no-CORS(8795),
// :8445 → 401(8796), :8446 → 500-fail(8797), :8448 → no-CORS save sink(8798)
const frontCollector = startTlsFront(8443, 8793);
const frontNoCors = startTlsFront(8444, 8795);
const frontAuth = startTlsFront(8445, 8796);
const frontFail = startTlsFront(8446, 8797);
const frontSave = startTlsFront(8448, 8798);

try {
  section('starting services');
  await collector.ready();
  await noCorsSink.listen();
  await authSink.listen();
  await failSink.listen();
  await saveSink.listen();
  await frontCollector.listen();
  await frontNoCors.listen();
  await frontAuth.listen();
  await frontFail.listen();
  await frontSave.listen();
  console.log('https://localhost:8443 → collector :8793 (CORS-permissive, token auth);');
  console.log('https://localhost:8444 → no-CORS sink :8795; https://localhost:8445 → 401 sink :8796;');
  console.log('https://localhost:8446 → 500-fail sink :8797; https://localhost:8448 → save-prompt no-CORS sink :8798');

  const executablePath = process.env.SAM_CHROMIUM_PATH || undefined;
  const ctx = await chromium.launchPersistentContext(`${WORK}/profile`, {
    ...(executablePath ? { executablePath } : { channel: 'chromium' }),
    headless: HEADLESS,
    // Playwright injects --disable-extensions into its default args, which
    // silently defeats --load-extension.
    ignoreDefaultArgs: ['--disable-extensions'],
    args: [
      `--disable-extensions-except=${EXT}`,
      `--load-extension=${EXT}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--ignore-certificate-errors',
      // pinned so the leg-C coordinate fallback lands on the Allow button
      '--window-position=0,0', '--window-size=1280,900',
    ],
  });

  let worker = ctx.serviceWorkers()[0] || await new Promise((resolve) => {
    ctx.on('serviceworker', resolve);
    setTimeout(() => resolve(null), 20000);
  });
  if (!worker) throw new Error('extension service worker never started');
  console.log('extension SW:', worker.url());
  try {
    await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], {
      origin: 'https://chatgpt.com',
    });
  } catch (e) { /* clipboard permission is best-effort */ }
  const xdotool = !HEADLESS && process.env.DISPLAY
    ? (() => { try { return execFileSync('which', ['xdotool']).toString().trim(); } catch { return null; } })()
    : null;
  // Without a window manager (bare Xvfb) the browser window may not hold
  // input focus; find and focus it before sending synthetic keystrokes.
  const focusChrome = () => {
    if (!xdotool) return;
    for (const cls of ['chromium', 'Google-chrome', 'google-chrome', 'chrome']) {
      try {
        const ids = execFileSync(xdotool, ['search', '--onlyvisible', '--class', cls], { encoding: 'utf8' })
          .split('\n').map((v) => v.trim()).filter(Boolean);
        if (!ids.length) continue;
        const id = ids[ids.length - 1];
        try { execFileSync(xdotool, ['windowraise', id], { stdio: 'ignore' }); } catch { /* ignore */ }
        try { execFileSync(xdotool, ['windowfocus', '--sync', id], { stdio: 'ignore' }); } catch { /* ignore */ }
        return;
      } catch { /* try next class name */ }
    }
  };
  const xdo = (args) => {
    if (!xdotool) return;
    focusChrome();
    try { execFileSync(xdotool, args, { stdio: 'ignore' }); } catch { /* best effort */ }
  };
  // MV3 workers idle out; a restart between an event being queued and a
  // destination change matters for quarantine semantics.
  ctx.on('serviceworker', (w) => {
    worker = w;
    console.log(`[sw-restart] ${new Date().toISOString().slice(11, 19)} ${w.url()}`);
  });

  // ---- Leg A --------------------------------------------------------------
  section('Leg A — limited mode and delivery through the CORS fallback');
  const options = await openExtensionPage(ctx, worker, 'src/options.html');
  await options.fill('#endpoint', 'https://localhost:8443/events');
  await options.fill('#token', 'pass-token-123456');
  await saveOptions(options, xdo);
  // chrome.permissions.request is part of the save flow; in headless the
  // prompt auto-declines but the whole sequence takes a couple of seconds.
  const modeRec = await waitForDeliveryMode(worker);

  const storage = await worker.evaluate(() => chrome.storage.local.get(['deliveryMode', 'policyOverrides']));
  record('A', 'save completes with an endpoint configured',
    !!storage.policyOverrides?.governance?.endpoint,
    `endpoint=${storage.policyOverrides?.governance?.endpoint}`);
  const modeA = modeRec && modeRec.mode;
  record('A', 'a named delivery mode is recorded', modeA === 'limited' || modeA === 'full', `mode=${modeA}`);
  const grantedA = await worker.evaluate(() =>
    chrome.permissions.contains({ origins: ['https://localhost:8443/*'] }));
  record('A', 'nothing was granted for the collector without a prompt acceptance', grantedA === false,
    `contains=${grantedA}`);

  const popupA = await openExtensionPage(ctx, worker, 'src/popup.html');
  // The popup asks the worker for the effective policy; wait until it
  // reflects the saved configuration instead of a fixed sleep.
  await pollUntil(async () =>
    (await popupA.textContent('#mode').catch(() => '')) === 'governed', 10000);
  const accessShown = await popupA.locator('#accessRow').isVisible();
  const accessText = accessShown ? (await popupA.textContent('#access')).trim() : '(not shown)';
  record('A', 'popup shows the access mode', accessShown, `Site access = ${accessText}`);

  const aiPage = await ctx.newPage();
  await pasteOnFakeChatGPT(aiPage, 'PAN ABCDE1234F and email sam@example.com');
  const toastHost = await pollUntil(
    () => aiPage.evaluate(() => !!document.querySelector('#sam-toast')).catch(() => false),
    8000);
  record('A', 'employee warning toast appears on paste', !!toastHost,
    'the toast content sits in a closed shadow root; its host is the visible signal');

  // flushBtn is revealed only once the event is queued; poll for it.
  await pollUntil(async () => popupA.evaluate(() =>
    document.getElementById('flushBtn') && document.getElementById('flushBtn').style.display !== 'none'), 10000);
  await popupA.click('#flushBtn');
  await pollUntil(() => collector.rows().then((rows) =>
    rows.find((r) => r.site === 'chatgpt.com' && r.type === 'paste') || null), 10000);
  const rowsA = collector.rows();
  const delivered = rowsA.find((r) => r.site === 'chatgpt.com' && r.type === 'paste');
  record('A', 'event reaches the real collector through the CORS fallback', !!delivered,
    delivered ? `action=${delivered.action} classes=${delivered.classes}` : 'collector DB empty');
  record('A', 'the event is the warned paste', !!delivered && delivered.action === 'warned');
  const classesA = delivered ? JSON.parse(delivered.classes) : {};
  record('A', 'identifiers counted, content never sent',
    classesA.pan === 1 && classesA.email === 1 && !delivered.classes.includes('ABCDE1234F'));

  // ---- Leg B --------------------------------------------------------------
  // Events are flushed immediately on enqueue, so "queued but unflushed"
  // is not a state that survives: the quarantine rule protects events
  // STRANDED by a failing destination (delivery failed, backoff holds
  // them). Leg B builds exactly that: a failing endpoint queues an event
  // under backoff, then the destination moves — the queued event must
  // never reach the new collector.
  section('Leg B — quarantine on destination change');
  await options.fill('#endpoint', 'https://localhost:8446/events'); // failing endpoint
  await saveOptions(options, xdo);
  await waitForDeliveryMode(worker);

  // Verhoeff-valid Aadhaar: the recognizer rejects a checksum-failing shape
  // under its own cue rather than letting it fall through as a bank number.
  await pasteOnFakeChatGPT(aiPage, 'Aadhaar 2345 6789 0124 in a form');
  // The enqueue-time flush hits the failing sink and backs off; the event
  // stays queued for the old destination.
  const stranded = await pollUntil(async () => {
    const s = await worker.evaluate(() => chrome.storage.local.get(['eventQueue', 'reporterHealth']));
    const q = Array.isArray(s.eventQueue) ? s.eventQueue : [];
    return q.length >= 1 && (s.reporterHealth?.lastError || '').length > 0 ? q.length : null;
  }, 15000);
  record('B', 'a delivery failure strands the event in the queue', !!stranded,
    stranded ? `queue=${stranded}, backoff holding it` : 'queue never held the event');

  await options.fill('#endpoint', 'https://localhost:8444/events'); // new origin
  await saveOptions(options, xdo);
  await waitForDeliveryMode(worker);
  // The popup renders once at load (no storage.onChanged re-render), so
  // the quarantine write must have landed before the popup opens.
  const quarantinedB = await pollUntil(async () => {
    const s = await worker.evaluate(() => chrome.storage.local.get('eventQueue:quarantined'));
    const q = s['eventQueue:quarantined'];
    return q && Array.isArray(q.events) && q.events.length ? q : null;
  }, 10000);
  if (!quarantinedB) {
    const dump = await worker.evaluate(() => chrome.storage.local.get(null));
    console.log('[diagnostic] quarantine never landed; storage:');
    for (const [k, v] of Object.entries(dump)) {
      console.log(`   ${k} = ${JSON.stringify(v).slice(0, 140)}`);
    }
    console.log('[diagnostic] worker __dbg:', JSON.stringify(
      await worker.evaluate(() => (globalThis.__dbg || []).slice(-40))));
  }

  const popupB = await openExtensionPage(ctx, worker, 'src/popup.html');
  const quarantine = await pollUntil(async () => popupB.evaluate(() => {
    const box = document.querySelector('#quarantine');
    return box && getComputedStyle(box).display !== 'none'
      ? { visible: true, text: box.textContent.replace(/\s+/g, ' ').trim().slice(0, 90) }
      : null;
  }).catch(() => null), 10000);
  record('B', 'popup shows the quarantine banner', !!(quarantine && quarantine.visible),
    quarantine ? `"${quarantine.text}"` : 'banner never shown');

  // Discard now asks for confirmation (P3-12).
  popupB.once('dialog', (d) => d.accept());
  await popupB.click('#discardBtn');
  const afterDiscard = await pollUntil(async () => {
    const s = await worker.evaluate(() =>
      chrome.storage.local.get(['eventQueue:quarantined', 'quarantineStats']));
    const held = (s['eventQueue:quarantined'] || []).length;
    return held === 0 && s.quarantineStats?.discardedTotal === 1 ? s : null;
  }, 10000);
  record('B', 'discard clears the quarantine', !!afterDiscard,
    `discardedTotal=${afterDiscard?.quarantineStats?.discardedTotal}`);
  record('B', 'the discard count is recorded and visible',
    afterDiscard?.quarantineStats?.discardedTotal === 1);

  await popupB.click('#flushBtn'); // force a delivery attempt at the new origin
  await popupB.waitForTimeout(1500);
  record('B', 'quarantined events never reach the new destination', noCorsSink.got.length === 0,
    `sink got ${noCorsSink.got.length} envelope(s)`);

  // ---- Leg C --------------------------------------------------------------
  section('Leg C — full mode with the optional host permission');
  // In a headed run (a real or Xvfb display), the permission bubble renders
  // and can be answered programmatically: Deny holds the initial focus, so
  // Tab+Return activates Allow; the coordinate click is the fallback. In
  // headless the request never resolves and the manual note stands.
  const optionsC = await openExtensionPage(ctx, worker, 'src/options.html');
  await optionsC.bringToFront();
  await optionsC.click('#grant'); // real (trusted) click: the prompt needs a user gesture

  let granted = null;
  if (xdotool) {
    await optionsC.waitForTimeout(2000); // the bubble renders
    xdo(['key', 'Tab']); xdo(['key', 'Return']); // Deny has focus → Tab lands on Allow
    granted = await pollUntil(async () =>
      worker.evaluate(() => chrome.permissions.contains({ origins: ['https://localhost:8444/*'] })), 8000);
    if (!granted) { // fallback: the Allow button's position in the bubble
      xdo(['mousemove', '810', '253', 'click', '1']);
      granted = await pollUntil(async () =>
        worker.evaluate(() => chrome.permissions.contains({ origins: ['https://localhost:8444/*'] })), 8000);
      if (granted) console.log('   bubble answered via coordinate click');
    } else {
      console.log('   bubble answered via keyboard (Tab+Return on Deny-focused bubble)');
    }
  }

  // In a purely headed run without xdotool, a human answers here; in
  // headless the request never resolves and the manual note stands.
  const grantStatus = (await pollUntil(
    () => optionsC.textContent('#status').then((t) => t.trim() || null), 10000)) || '(status empty)';
  console.log(`   grant button status: "${grantStatus}"`);
  granted = granted === null
    ? await worker.evaluate(() => chrome.permissions.contains({ origins: ['https://localhost:8444/*'] }))
    : granted;

  const contains = granted;
  if (contains) {
    record('C', 'the optional permission is granted', true, grantStatus);
    const popupC = await openExtensionPage(ctx, worker, 'src/popup.html');
    await pollUntil(async () =>
      (await popupC.textContent('#access').catch(() => '')).trim() === 'full', 10000);
    const accessC = (await popupC.textContent('#access')).trim();
    record('C', 'popup shows full mode', accessC === 'full', `Site access = ${accessC}`);

    const pageC = await ctx.newPage();
    await pasteOnFakeChatGPT(pageC, 'PAN ZZZZZ9999Z direct-to-sink');
    await waitForQueueDepth(worker, 1);
    const popupC2 = await openExtensionPage(ctx, worker, 'src/popup.html');
    await popupC2.click('#flushBtn');
    await pollUntil(() => (noCorsSink.got.length > 0 ? true : null), 10000);
    record('C', 'delivery works against the CORS-silent endpoint', noCorsSink.got.length > 0,
      `sink got ${noCorsSink.got.length} envelope(s)`);
  } else {
    record('C', 'full-mode grant could not be automated here', false,
      `the extension permission prompt was declined in this environment ("${grantStatus}") — answer the prompt in a headed run to verify`);
  }

  // ---- Leg D --------------------------------------------------------------
  section('Leg D — auth failure pauses instead of dropping');
  await optionsC.fill('#endpoint', 'https://localhost:8445/events');
  await saveOptions(optionsC, xdo);
  await waitForDeliveryMode(worker);
  const pageD = await ctx.newPage();
  await pasteOnFakeChatGPT(pageD, 'PAN BBBBB1111B paused-queue');
  await waitForQueueDepth(worker, 1);
  const popupD = await openExtensionPage(ctx, worker, 'src/popup.html');
  await popupD.click('#flushBtn');
  // The flush → 401 → pause happens asynchronously; poll the worker's
  // health record instead of a fixed sleep.
  const health = await pollUntil(async () => {
    const s = await worker.evaluate(() => chrome.storage.local.get('reporterHealth'));
    return s.reporterHealth && s.reporterHealth.paused === 'auth' ? s.reporterHealth : null;
  }, 15000);
  record('D', 'the 401 was actually received by the endpoint', authSink.hit.length >= 1,
    `${authSink.hit.length} hit(s)`);
  record('D', 'reporting pauses and the event is kept',
    !!health && health.queueDepth >= 1,
    health ? `paused=${health.paused} queue=${health.queueDepth}` : 'never paused');
  // The popup re-renders after the flush response; poll it for PAUSED.
  const pausedShown = await pollUntil(async () => {
    const t = await popupD.textContent('#flush').catch(() => '');
    return /PAUSED/.test(t) ? t.trim() : null;
  }, 8000);
  record('D', 'popup shows PAUSED', !!pausedShown, pausedShown || 'not shown');

  // ---- Leg E — Save prompt, revocation, and AI-site monitoring -----------
  section('Leg E — Save prompt, stale-grant revocation and AI-site monitoring');
  const optionsE = await openExtensionPage(ctx, worker, 'src/options.html');
  await optionsE.fill('#endpoint', 'https://localhost:8448/events');
  await optionsE.fill('#token', 'pass-token-123456');
  const saveGranted = await saveOptionsWithAllow(optionsE, xdo, worker, 'https://localhost:8448/*');
  const grantedViaSave = await worker.evaluate(() =>
    chrome.permissions.contains({ origins: ['https://localhost:8448/*'] }));
  record('E', 'Save opens the real Chrome permission prompt and grants on Allow',
    grantedViaSave === true,
    `granted=${grantedViaSave} (save prompt ${saveGranted ? 'answered' : 'not answered'})`);

  const statusE = await pollUntil(async () => {
    const t = (await optionsE.textContent('#status').catch(() => '')).trim();
    return /^Saved with site access \(full mode\)/.test(t) ? t : null;
  }, 15000);
  record('E', 'Save reports full mode only after the actual grant', !!statusE,
    statusE || 'status never reported full mode');

  const modeE = await waitForMode(worker, 'full', ['https://localhost:8448/*'], 15000);
  record('E', 'deliveryMode records the granted destination as full', !!modeE,
    modeE ? `origins=${modeE.origins.join(',')}` : 'full mode not recorded');

  const pageE = await ctx.newPage();
  await pasteOnFakeChatGPT(pageE, 'PAN EEEEE1111E save-prompt-no-cors');
  await waitForQueueDepth(worker, 1);
  const popupE = await openExtensionPage(ctx, worker, 'src/popup.html');
  await popupE.click('#flushBtn');
  await pollUntil(() => (saveSink.got.length > 0 ? true : null), 10000);
  record('E', 'grant via Save delivers to a collector with no CORS headers',
    saveSink.got.length > 0, `sink got ${saveSink.got.length} envelope(s)`);

  const monitoringAfterGrant = await monitoringWorks(ctx, 'monitoring-after-grant');
  record('E', 'AI-site monitoring remains operational after the Save grant',
    monitoringAfterGrant);

  // Change endpoint to a different origin and deny the prompt: the old
  // optional grant must be revoked, the required registry origins kept.
  await optionsE.fill('#endpoint', 'https://localhost:8443/events');
  await saveOptions(optionsE, xdo);
  const oldGrantGone = await pollUntil(async () => {
    const r = await worker.evaluate(() => chrome.permissions.contains({
      origins: ['https://localhost:8448/*'],
    }));
    return r === false ? true : null;
  }, 10000);
  const requiredAfterChange = await requiredOriginsStatus(worker);
  record('E', 'changing the endpoint revokes the old optional grant', oldGrantGone === true,
    oldGrantGone ? 'old origin no longer granted' : 'old origin still granted');
  record('E', 'required AI-site content-script origins survive endpoint reconciliation',
    requiredAfterChange.ok,
    requiredAfterChange.ok ? `${REQUIRED_ORIGINS.length} required origins present`
      : `missing: ${requiredAfterChange.missing.slice(0, 4).join(', ')}`);
  const monitoringAfterChange = await monitoringWorks(ctx, 'monitoring-after-endpoint-change');
  record('E', 'AI-site monitoring remains operational after endpoint reconciliation',
    monitoringAfterChange);

  // Clear the endpoint: all optional collector origins are revoked, the
  // extension returns to local-only mode, and detection still warns.
  await optionsE.fill('#endpoint', '');
  await saveOptions(optionsE, xdo);
  const clearedMode = await waitForMode(worker, 'none', [], 15000);
  const allAfterClear = await requiredOriginsStatus(worker);
  const leftoverOptional = [...allAfterClear.origins].filter((o) => !REQUIRED_ORIGINS.includes(o));
  record('E', 'clearing the endpoint removes optional collector grants',
    clearedMode !== null && leftoverOptional.length === 0,
    leftoverOptional.length ? `leftover: ${leftoverOptional.join(', ')}` : 'no optional origins left');
  record('E', 'required AI-site content-script origins survive clearing the endpoint',
    allAfterClear.ok,
    allAfterClear.ok ? `${REQUIRED_ORIGINS.length} required origins present`
      : `missing: ${allAfterClear.missing.slice(0, 4).join(', ')}`);
  const monitoringAfterClear = await monitoringWorks(ctx, 'monitoring-after-clear');
  record('E', 'AI-site monitoring remains operational in local-only mode after clearing',
    monitoringAfterClear);

  await ctx.close();
} finally {
  collector.stop();
  await noCorsSink.close();
  await authSink.close();
  await failSink.close();
  await saveSink.close();
  await frontCollector.close();
  await frontNoCors.close();
  await frontAuth.close();
  await frontFail.close();
  await frontSave.close();
}

const fails = results.filter((r) => !r.ok);
console.log(`\n=== RESULT: ${results.length - fails.length}/${results.length} checks passed${fails.length ? `, ${fails.length} FAILED` : ''} ===`);
for (const f of fails) console.log(`  FAILED: [${f.leg}] ${f.what} — ${f.detail}`);
process.exit(fails.length ? 1 : 0);
