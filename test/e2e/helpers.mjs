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
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';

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
        res.end(JSON.stringify({ accepted: batches.at(-1).events.length }));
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
export async function launchWithExtension({ chromium, profileDir }) {
  const context = await chromium.launchPersistentContext(profileDir, {
    channel: 'chromium',
    headless: true,
    ignoreHTTPSErrors: true,
    args: [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      `--disable-extensions-except=${EXT_ROOT}`,
      `--load-extension=${EXT_ROOT}`,
      '--ignore-certificate-errors',
    ],
  });
  let worker = context.serviceWorkers().find((w) => w.url().endsWith('src/background.js'));
  if (!worker) worker = await context.waitForEvent('serviceworker', { timeout: 15000 });
  return { context, worker };
}

// Configure policy from outside the extension: the service worker has
// chrome.storage, and a policyOverrides write triggers rebuildBase through
// the onChanged listener. We then wait until the composed policy and the
// reporter actually see the endpoint.
export async function configurePolicy(worker, overrides) {
  await worker.evaluate((o) => chrome.storage.local.set({ policyOverrides: o }), overrides);
  // `policy` is a script-scoped binding in the worker; the onChanged →
  // rebuildBase chain makes the endpoint visible within a tick or two.
  for (let i = 0; i < 50; i++) {
    const endpoint = await worker.evaluate(
      () => (typeof policy === 'undefined' ? '' : policy.governance.endpoint)
    );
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
