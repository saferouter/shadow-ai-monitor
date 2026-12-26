// E2E helpers: a local HTTPS event stub, a mock chat page, and the
// extension launcher.
//
// Why each piece exists:
// - The extension refuses non-HTTPS endpoints (sanitize), so the stub runs
//   TLS with a throwaway self-signed certificate; Chromium is launched with
//   --ignore-certificate-errors.
// - The extension injects content scripts only on registry hosts, so the
//   mock chat page is served by fulfilling https://chatgpt.com/** at the
//   route layer — the extension still genuinely injects, and no real
//   network is touched.
// - There are no host_permissions, so the reporter's POST is subject to
//   CORS: the stub answers preflights permissively.
import { spawnSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

export const EXT_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');

// A fresh self-signed certificate per run, via openssl (present on the CI
// image and dev machines; if it is missing the suite tells you plainly).
export function makeCert(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const key = path.join(dir, 'key.pem');
  const cert = path.join(dir, 'cert.pem');
  const res = spawnSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-sha256', '-days', '2',
    '-nodes', '-keyout', key, '-out', cert, '-subj', '/CN=collector.e2e.test',
  ]);
  if (res.status !== 0) throw new Error(`openssl failed: ${res.stderr}`);
  return { key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
}

// The governance endpoint stub. Records every batch; always 200.
export function startStub(cert) {
  const batches = [];
  const server = https.createServer({ key: cert.key, cert: cert.cert }, (req, res) => {
    const cors = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'authorization, content-type',
    };
    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors);
      res.end();
      return;
    }
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      if (req.url !== '/events') {
        res.writeHead(404, cors).end();
        return;
      }
      try {
        const parsed = JSON.parse(body);
        batches.push({
          auth: req.headers.authorization || '',
          events: parsed.events || [parsed],
        });
        res.writeHead(200, { 'content-type': 'application/json', ...cors });
        res.end(JSON.stringify({
          accepted: batches.at(-1).events.length,
          duplicates: 0,
          invalid: 0,
          storageFailed: 0,
          errors: [],
        }));
      } catch (e) {
        res.writeHead(400, cors).end();
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        url: `https://127.0.0.1:${server.address().port}/events`,
        batches,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

// A mock AI chat: a composer textarea and a file input, nothing else. The
// registry app name shown in events comes from the real registry entry for
// the host we are fulfilling.
export const MOCK_PAGE = `<!doctype html><html><body>
  <h1>Mock Chat</h1>
  <textarea id="composer" placeholder="Message ChatGPT..."></textarea>
  <input id="attachment" type="file" />
</body></html>`;

// Launch a persistent context with the real extension loaded. New-headless
// Chromium (channel 'chromium') supports MV3 service workers and extensions.
export async function launchWithExtension({ chromium, profileDir, extensionDir }) {
  // CI installs the exact browser Playwright expects. Locally a cached
  // Chromium may be a different revision; SAM_CHROMIUM_PATH overrides the
  // executable without affecting the default path.
  const executablePath = process.env.SAM_CHROMIUM_PATH || undefined;
  const extRoot = extensionDir || EXT_ROOT;
  const context = await chromium.launchPersistentContext(profileDir, {
    ...(executablePath ? { executablePath } : { channel: 'chromium' }),
    headless: true,
    ignoreHTTPSErrors: true,
    args: [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      `--disable-extensions-except=${extRoot}`,
      `--load-extension=${extRoot}`,
      '--ignore-certificate-errors',
    ],
  });
  // Real clipboard access so e2e can produce genuinely trusted paste events
  // (synthetic ClipboardEvents are ignored by the content script — P1-11).
  try {
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], {
      origin: 'https://chatgpt.com',
    });
  } catch (e) { /* clipboard permission is best-effort */ }
  let worker = context.serviceWorkers().find((w) => w.url().endsWith('src/background.js'));
  if (!worker) worker = await context.waitForEvent('serviceworker', { timeout: 15000 });
  return { context, worker };
}

// Trusted input helpers. The content script ignores synthetic (isTrusted:
// false) paste/drop/change events, so e2e drives real user input:
// - paste: write to the OS clipboard, focus the composer, press Ctrl/Cmd+V.
// - drop: CDP Input.dispatchDragEvent with a DragData payload (files or
//   text), which Chromium delivers as a trusted drop.
export async function pasteTrusted(page, selector, text) {
  await page.bringToFront();
  await page.evaluate(async (content) => {
    await navigator.clipboard.writeText(content);
  }, text);
  await page.click(selector);
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+V' : 'Control+V');
}

// Trusted file selection for an <input type=file>. Playwright's
// setInputFiles dispatches synthetic change events under our persistent
// context (isTrusted false), which the content script now rejects (P1-11).
// CDP DOM.setFileInputFiles makes the browser dispatch trusted input/change
// events for the real input node.
export async function setInputFilesTrusted(page, selector, files = []) {
  const list = Array.isArray(files) ? files : [files];
  const dir = tmpdir('sam-e2e-files-');
  const paths = [];
  for (let i = 0; i < list.length; i++) {
    const f = list[i];
    const filePath = f.path
      ? f.path
      : path.join(dir, f.name || `file-${i}`);
    if (!f.path) {
      if (typeof f.buffer === 'string') fs.writeFileSync(filePath, f.buffer);
      else fs.writeFileSync(filePath, f.buffer || Buffer.alloc(0));
    }
    paths.push(filePath);
  }
  const cdp = await page.context().newCDPSession(page);
  try {
    const { root } = await cdp.send('DOM.getDocument');
    const { nodeId } = await cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector });
    if (!nodeId) throw new Error(`file input not found: ${selector}`);
    await cdp.send('DOM.setFileInputFiles', { nodeId, files: paths });
  } finally {
    await cdp.detach().catch(() => {});
    if (!list.some((f) => f.path)) {
      // The browser has read the selection by now; the temp copies are done.
      setTimeout(() => fs.rmSync(dir, { recursive: true, force: true }), 5000).unref();
    }
  }
}

export async function dropTrusted(page, selector, { text, filePaths } = {}) {
  const rect = await page.locator(selector).evaluate((el) => {
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  });
  const cdp = await page.context().newCDPSession(page);
  try {
    const data = { items: [], files: filePaths || [], dragOperationsMask: 1 };
    if (typeof text === 'string') data.items.push({ mimeType: 'text/plain', data: text });
    for (const type of ['dragEnter', 'dragOver', 'drop']) {
      await cdp.send('Input.dispatchDragEvent', {
        type,
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        data,
      });
    }
  } finally {
    await cdp.detach().catch(() => {});
  }
}

// Configure policy from outside the extension: the service worker has
// chrome.storage, and a policyOverrides write triggers rebuildBase through
// the onChanged listener. We then wait until the composed policy and the
// reporter actually see the endpoint.
export async function configurePolicy(worker, overrides) {
  await worker.evaluate((o) => chrome.storage.local.set({ policyOverrides: o }), overrides);
  // storage.onChanged normally applies the write. Also await ready() and
  // rebuild explicitly: on a cold-starting CI worker the listener can miss
  // the first change or the initial load can still be resolving.
  await worker.evaluate(() => ready().then(() => rebuildBase()));
  // `policy` is a script-scoped binding in the worker; confirm the composed
  // policy and reporter actually see the endpoint before the test proceeds.
  for (let i = 0; i < 150; i++) {
    let endpoint = '';
    try {
      endpoint = await worker.evaluate(
        () => (typeof policy === 'undefined' ? '' : policy.governance.endpoint)
      );
    } catch (e) { /* worker restarting: retry */ }
    if (endpoint) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('policy never reached the service worker');
}

// Push the persisted queue out now (the popup's "Send now" path).
export async function flush(worker) {
  await worker.evaluate(() => flushNow(true));
}

export async function pollFor(fn, { tries = 60, ms = 100 } = {}) {
  for (let i = 0; i < tries; i++) {
    const value = await fn(); // async predicates (page.evaluate) supported
    if (value !== undefined && value !== false && value !== null) return value;
    await new Promise((r) => setTimeout(r, ms));
  }
  return undefined;
}

export function tmpdir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// Minimal ZIP extractor for the release package: a zip our own packager
// wrote (deflate/store, no zip64), read straight from the central
// directory — no external unzip tool needed, in CI or anywhere.
export function unzipTo(zipPath, dir) {
  const buf = fs.readFileSync(zipPath);
  let eocd = buf.length - 22;
  for (; eocd >= 0; eocd--) {
    if (buf.readUInt32LE(eocd) === 0x06054b50) break;
  }
  if (eocd < 0) throw new Error('not a zip archive');
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) throw new Error('corrupt central directory');
    const method = buf.readUInt16LE(off + 10);
    const compressedSize = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    const name = buf.subarray(off + 46, off + 46 + nameLen).toString('utf8');
    off += 46 + nameLen + extraLen + commentLen;
    const localNameLen = buf.readUInt16LE(localOff + 26);
    const localExtraLen = buf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + localNameLen + localExtraLen;
    const data = buf.subarray(dataStart, dataStart + compressedSize);
    const out = method === 0 ? data : zlib.inflateRawSync(data);
    const dest = path.join(dir, name);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, out);
  }
}

// ---------------------------------------------------------------------------
// The REAL collector, behind a local TLS front.
//
// Why both: the extension refuses non-HTTPS endpoints (sanitize), and the
// collector serves plain HTTP by design (it is expected to sit behind a
// reverse proxy that owns TLS). The e2e must exercise the real server —
// schema validation, storage, the 200 {accepted, invalid, errors} body —
// so a thin HTTPS proxy pipes bytes to it; nothing is stubbed.
//
// The collector checkout is resolved in order: SAM_COLLECTOR_DIR, then the
// sibling `shadow-ai-collector` directory (the repo's name; `collector`
// stays as a compatibility fallback for older checkouts — local dev and
// the CI job, which checks it out next to this repo at a pinned SHA). A
// missing checkout is stated plainly, not guessed around.
export function collectorDir() {
  const candidates = [
    process.env.SAM_COLLECTOR_DIR,
    path.resolve(EXT_ROOT, '..', 'shadow-ai-collector'),
    path.resolve(EXT_ROOT, '..', 'collector'),
    path.resolve(EXT_ROOT, 'shadow-ai-collector'),
    path.resolve(EXT_ROOT, 'collector'),
  ].filter(Boolean);
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'server.js'))) return dir;
  }
  throw new Error(
    'collector checkout not found: set SAM_COLLECTOR_DIR, or place the ' +
      'saferouter/shadow-ai-collector repo next to this one (CI checks it out there)'
  );
}

function pickFreePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.listen(0, '127.0.0.1', () => {
      const port = probe.address().port;
      probe.close(() => resolve(port));
    });
    probe.on('error', reject);
  });
}

export async function startCollector(t, cert, { token, adminToken } = {}) {
  const dir = collectorDir();
  const dbPath = path.join(tmpdir('sam-e2e-collector-db-'), 'events.db');
  const httpPort = await pickFreePort();
  const tlsPort = await pickFreePort();
  const child = spawn(process.execPath, ['server.js'], {
    cwd: dir,
    env: {
      ...process.env,
      SAM_TOKEN: token,
      SAM_ADMIN_TOKEN: adminToken,
      SAM_HOST: '127.0.0.1',
      SAM_PORT: String(httpPort),
      SAM_DB: dbPath,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const logs = [];
  child.stdout.on('data', (c) => logs.push(c));
  child.stderr.on('data', (c) => logs.push(c));

  // HTTPS front: pipe the request through to the collector's HTTP port and
  // the response back, dropping only hop-by-hop headers.
  const front = https.createServer({ key: cert.key, cert: cert.cert }, (req, res) => {
    const upstream = http.request(
      { host: '127.0.0.1', port: httpPort, path: req.url, method: req.method, headers: req.headers },
      (ur) => {
        const headers = { ...ur.headers };
        delete headers['transfer-encoding'];
        delete headers.connection;
        res.writeHead(ur.statusCode, headers);
        ur.pipe(res);
      }
    );
    upstream.on('error', () => {
      try { res.writeHead(502, { 'content-type': 'application/json' }); res.end('{"error":"front: upstream unreachable"}'); } catch { /* already sent */ }
    });
    req.pipe(upstream);
  });

  await new Promise((resolve, reject) => {
    front.listen(tlsPort, '127.0.0.1', resolve);
    front.on('error', reject);
  });

  // Ready when the collector's own admin API answers (proves the server,
  // the store and the token all came up, not just that the port is open).
  const base = `http://127.0.0.1:${httpPort}`;
  let lastErr;
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) {
      throw new Error(`collector exited with ${child.exitCode}: ${logs.join('')}`);
    }
    try {
      const res = await fetch(`${base}/api/stats?days=1`, {
        headers: { authorization: `Bearer ${adminToken}` },
        signal: AbortSignal.timeout(1000),
      });
      if (res.ok) {
        t.after(async () => {
          await new Promise((r) => front.close(r));
          child.kill('SIGTERM');
          await new Promise((r) => child.on('exit', r));
          fs.rmSync(path.dirname(dbPath), { recursive: true, force: true });
        });
        return {
          url: `https://127.0.0.1:${tlsPort}/events`,
          base,
          dbPath,
          logs,
        };
      }
      lastErr = new Error(`stats answered ${res.status}`);
    } catch (e) {
      lastErr = e;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  child.kill('SIGTERM');
  front.close();
  throw new Error(`collector never became ready: ${lastErr?.message}\n${logs.join('')}`);
}
