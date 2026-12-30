/*
 * Chrome Web Store screenshot capture — real UI only.
 *
 * Loads the PACKAGED release (dist/shadow-ai-monitor-<version>.zip, extracted)
 * into a clean temporary Chromium profile with Playwright and captures the
 * store screenshot set from the actual extension UI:
 *
 *   01  the real popup document (fresh local-only profile, 200% view scale
 *       so the fixed-width popup fills the frame — a browser zoom level, the
 *       UI itself is untouched)
 *   02  options page — "What happens when something is detected": default /
 *       upload actions and per-site / per-class controls
 *   03  a genuine detector-triggered warn toast on a route-fulfilled local
 *       fixture page served for the registry host chatgpt.com (trusted
 *       clipboard paste of the acceptance-suite's dummy identifiers)
 *   04  options page — the optional governance section with every field
 *       empty: the state that defines local-only operation
 *   05  a trusted file drop (CDP Input.dispatchDragEvent, the e2e helper's
 *       method) of a synthetic text file with the upload action set to
 *       "Block the upload" through the real options UI — the drop is
 *       stopped synchronously, before any content is read
 *   06  options page — "What to detect": the per-region detection profiles
 *
 *   (02 and 06 are separate frames because the two sections together are
 *   ~1550px tall and the capture frame is 800px; a single frame would cut a
 *   panel mid-control. CWS listings accept the set in any order.)
 *
 * Nothing here modifies extension behaviour: the extension runs exactly as
 * shipped, in local-only mode (no endpoint is ever configured), so nothing
 * it does can leave the machine. Every expected element is asserted; a
 * missing element fails the run rather than producing a wrong screenshot.
 *
 * Usage:  node scripts/capture-cws-screenshots.mjs [--headed] [--out DIR]
 * Needs:  playwright chromium (same as `npm run test:e2e`), the release
 *         zip from `npm run build && npm run package`.
 */
import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { unzipTo, dropTrusted, pasteTrusted } from '../test/e2e/helpers.mjs';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const outArg = process.argv.includes('--out') ? process.argv[process.argv.indexOf('--out') + 1] : null;
const OUT = outArg ? path.resolve(ROOT, outArg) : path.resolve(ROOT, 'artifacts/chrome-web-store/screenshots');
const WORK = process.env.SAM_CWS_WORK || '/tmp/sam-cws-screenshots';
const HEADLESS = !process.argv.includes('--headed');
const WIDTH = 1280;
const HEIGHT = 800;

// The deterministic fixtures used by the acceptance suite and the reviewer
// guide — deliberately dummy values (check-digit shapes, example.com), never
// real data. The file NAME carries none of them.
const PASTE_FIXTURE = 'PAN ABCDE1234F and email sam@example.com';
const FILE_NAME = 'vendor-onboarding.txt';
const FILE_BODY = [
  'Vendor onboarding — internal notes (synthetic test document).',
  '',
  'Contact: sam@example.com',
  'PAN: ABCDE1234F',
  '',
  'Nothing in this file is real; it exists only to exercise the',
  'on-device detector for the screenshot run.',
].join('\n');

// The local test page served for the registry host. It is deliberately
// generic — no third-party branding, no real provider UI — because it is a
// deterministic fixture, not a depiction of any product.
const FIXTURE_PAGE = `<!doctype html><html><head><meta charset="utf-8">
<title>AI Assistant</title><style>
  body { margin:0; font:15px/1.5 system-ui,sans-serif; background:#f4f5f8; color:#1f2937; }
  header { padding:14px 24px; background:#ffffff; border-bottom:1px solid #e2e5ec; font-weight:600; }
  header span { color:#6b7280; font-weight:400; font-size:13px; margin-left:10px; }
  main { max-width:720px; margin:0 auto; padding:32px 24px; }
  .pane { background:#ffffff; border:1px solid #e2e5ec; border-radius:12px; padding:16px; }
  textarea { width:100%; box-sizing:border-box; min-height:96px; border:1px solid #d3d8e2;
             border-radius:8px; padding:10px 12px; font:inherit; resize:none; }
  .hint { color:#9aa3b2; font-size:13px; margin:8px 2px 0; }
  .row { display:flex; gap:10px; margin-top:12px; align-items:center; }
  button { padding:8px 18px; border-radius:8px; border:1px solid #d3d8e2; background:#ffffff;
           color:#374151; font:inherit; cursor:pointer; }
  button.primary { background:#2563eb; border-color:#2563eb; color:#ffffff; }
  .dropnote { color:#9aa3b2; font-size:12px; margin-left:auto; }
</style></head><body>
<header>AI Assistant <span>internal workspace</span></header>
<main>
  <div class="pane">
    <textarea id="composer" placeholder="Message"></textarea>
    <div class="row">
      <button class="primary">Send</button>
      <button>Attach file</button>
      <span class="dropnote">or drag a file onto the message box</span>
    </div>
    <p class="hint">Submissions on supported AI sites are checked locally before they are sent.</p>
  </div>
</main>
</body></html>`;

const must = (ok, what) => {
  if (!ok) throw new Error(`capture precondition failed: ${what}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function pngSize(file) {
  const b = fs.readFileSync(file);
  return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
}

async function settle(page, ms = 350) {
  await page.waitForTimeout(ms);
}

// Bring a settings section into the 1280x800 frame. Sections near the frame
// height are pinned to the bottom edge with a clearance larger than the
// inter-section gap, so the following section's legend never peeks in; the
// residual sliver above is the previous section's border/padding only. The
// post-scroll assertion guarantees no panel is cut mid-control.
async function frameSection(page, selector) {
  const found = await page.evaluate((sel) => !!document.querySelector(sel), selector);
  must(found, `${selector} must exist on the options page`);
  await page.evaluate((sel) => {
    const el = document.querySelector(sel);
    const top = window.scrollY + el.getBoundingClientRect().top;
    const bottom = window.scrollY + el.getBoundingClientRect().bottom;
    const tall = el.getBoundingClientRect().height > window.innerHeight - 90;
    window.scrollTo(0, tall ? bottom - (window.innerHeight - 10) : top - 10);
  }, selector);
  await settle(page, 300);
  const fits = await page.evaluate((sel) => {
    const r = document.querySelector(sel).getBoundingClientRect();
    return { top: Math.round(r.top), bottom: Math.round(r.bottom), inner: window.innerHeight };
  }, selector);
  must(fits.top >= 0 && fits.bottom <= fits.inner,
    `${selector} must sit fully inside the frame (top ${fits.top}, bottom ${fits.bottom}, frame ${fits.inner}px)`);
}

async function sectionLegend(page, selector) {
  return page.evaluate((sel) => {
    const fs = document.querySelector(sel);
    return fs ? ((fs.querySelector('legend') || {}).textContent || '').trim() : '';
  }, selector);
}

async function openExtensionPage(ctx, worker, file, { readyHook } = {}) {
  const id = new URL(worker.url()).host;
  const page = await ctx.newPage();
  await page.goto(`chrome-extension://${id}/${file}`);
  if (readyHook) {
    await page.waitForFunction(readyHook, null, { timeout: 15000 });
  }
  return page;
}

// The popup renders from an async policy round trip; wait for the real
// values instead of a fixed sleep, then assert them.
async function waitPopupReady(page, expectedVersion) {
  await page.waitForFunction(() => {
    const mode = document.getElementById('mode');
    const version = document.getElementById('version');
    return mode && version && /^v\d/.test(version.textContent || '');
  }, null, { timeout: 15000 });
  const state = await page.evaluate(() => ({
    mode: document.getElementById('mode').textContent.trim(),
    summary: document.getElementById('summary').textContent.trim(),
    scope: document.getElementById('scope').textContent.trim(),
    reporting: document.getElementById('reporting').textContent.trim(),
    queue: document.getElementById('queue').textContent.trim(),
    version: document.getElementById('version').textContent.trim(),
  }));
  must(state.mode === 'local', `popup must be in local mode (got "${state.mode}")`);
  must(state.version === expectedVersion, `popup must show ${expectedVersion} (got "${state.version}")`);
  must(/local-only/.test(state.reporting), `reporting must read local-only (got "${state.reporting}")`);
  return state;
}

// --- capture run -------------------------------------------------------------

fs.rmSync(WORK, { recursive: true, force: true });
fs.mkdirSync(WORK, { recursive: true });
fs.mkdirSync(OUT, { recursive: true });

const repoManifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
const zipPath = path.join(ROOT, 'dist', `shadow-ai-monitor-${repoManifest.version}.zip`);
must(fs.existsSync(zipPath), `release package missing: ${zipPath} (run npm run build && npm run package)`);
const extDir = path.join(WORK, 'package');
fs.mkdirSync(extDir, { recursive: true });
unzipTo(zipPath, extDir);
const pkgManifest = JSON.parse(fs.readFileSync(path.join(extDir, 'manifest.json'), 'utf8'));
must(pkgManifest.version === repoManifest.version,
  `package version ${pkgManifest.version} must match the repo ${repoManifest.version}`);
must(pkgManifest.name === repoManifest.name, 'package name must match the repo');
const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT }).toString().trim();
console.log(`package: shadow-ai-monitor v${pkgManifest.version} @ ${commit.slice(0, 12)} (extracted to ${extDir})`);

// The synthetic drop file, created for this run inside the work dir only.
fs.writeFileSync(path.join(WORK, FILE_NAME), FILE_BODY);

const executablePath = process.env.SAM_CHROMIUM_PATH || undefined;
const ctx = await chromium.launchPersistentContext(path.join(WORK, 'profile'), {
  ...(executablePath ? { executablePath } : { channel: 'chromium' }),
  headless: HEADLESS,
  viewport: { width: WIDTH, height: HEIGHT },
  deviceScaleFactor: 1,
  locale: 'en-US',
  ignoreDefaultArgs: ['--disable-extensions'],
  args: [
    '--no-sandbox',
    '--disable-dev-shm-usage',
    `--disable-extensions-except=${extDir}`,
    `--load-extension=${extDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--window-position=0,0',
    `--window-size=${WIDTH},${HEIGHT}`,
  ],
});

const shots = [];
try {
  let worker = ctx.serviceWorkers().find((w) => w.url().endsWith('src/background.js'));
  if (!worker) worker = await ctx.waitForEvent('serviceworker', { timeout: 20000 });
  must(worker, 'extension service worker must start');
  const expectedVersion = `v${pkgManifest.version}`;

  // A fresh install auto-opens the onboarding page; close it so no stray tab
  // sits behind the captures (it is the real first-run behaviour, just not a
  // screenshot subject here).
  await sleep(800);
  for (const p of ctx.pages()) {
    if (p.url().includes('onboarding')) await p.close().catch(() => {});
  }

  await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], {
    origin: 'https://chatgpt.com',
  }).catch(() => {});

  const shoot = async (page, name, state) => {
    const file = path.join(OUT, name);
    await page.screenshot({ path: file });
    const size = pngSize(file);
    must(size.width === WIDTH && size.height === HEIGHT,
      `${name} must be ${WIDTH}x${HEIGHT} (got ${size.width}x${size.height})`);
    shots.push({ file, name, state, bytes: fs.statSync(file).size });
    console.log(`captured ${name} (${WIDTH}x${HEIGHT}, ${(fs.statSync(file).size / 1024).toFixed(0)} KiB)`);
  };

  // ---- 01: the real popup, fresh local-only profile ------------------------
  const popup = await openExtensionPage(ctx, worker, 'src/popup.html');
  const popupState = await waitPopupReady(popup, expectedVersion);
  await settle(popup, 250);
  // The popup body is a fixed 300px column; at 100% it fills a quarter of
  // the 1280x800 store frame. Render it at a browser-zoom-equivalent view
  // scale (the layout is fixed-width, so no reflow is possible) — same
  // pixels a user gets with Ctrl+Plus on the popup page. The scale is
  // derived from the real content height so nothing clips.
  const bodyH = await popup.evaluate(() => document.body.scrollHeight);
  // Only clean divisors of 1280 keep the scaled viewport integral (1.98
  // rounds to a 1279px raster); the largest one that fits the frame wins.
  const viewScale = [2.0, 1.6, 1.25].find((s) => bodyH * s <= HEIGHT - 4) || 1;
  must(viewScale > 1, `popup content (${bodyH}px) must fit the frame at a zoom step`);
  const popupCdp = await ctx.newCDPSession(popup);
  await popupCdp.send('Emulation.setPageScaleFactor', { pageScaleFactor: viewScale });
  await settle(popup, 350);
  must(bodyH * viewScale <= HEIGHT, `scaled popup must fit the frame (${Math.round(bodyH * viewScale)}px of ${HEIGHT}px)`);
  await shoot(popup, '01-extension-overview.png', {
    surface: `src/popup.html (the extension popup document, rendered at ${Math.round(viewScale * 100)}% view scale)`,
    state: `fresh install, local-only: mode=${popupState.mode}, reporting="${popupState.reporting}", ` +
      `monitoring="${popupState.scope}", agent=${popupState.version}; no endpoint configured`,
  });
  await popupCdp.detach().catch(() => {});

  // ---- 02 + 04 + 06: the options page, three genuine scroll regions -------
  const options = await openExtensionPage(ctx, worker, 'src/options.html', {
    readyHook: () => window.__samOptionsLoaded === true,
  });
  const sel = await options.evaluate(() => ({
    defaultAction: document.getElementById('defaultAction').value,
    uploadAction: document.getElementById('uploadAction').value,
  }));
  console.log(`policy controls on load: defaultAction=${sel.defaultAction}, uploadAction=${sel.uploadAction}`);

  // 02 — policy actions: default action, file-drop action, per-site and
  // per-identifier overrides. (The detection regions section is framed
  // separately as 06: together the two sections are ~1550px and would not
  // fit one 800px frame without cutting a panel mid-control.)
  await frameSection(options, 'main fieldset:nth-of-type(2)');
  const actionsLegend = await sectionLegend(options, 'main fieldset:nth-of-type(2)');
  must(actionsLegend === 'What happens when something is detected',
    `second fieldset must be the actions section (got legend "${actionsLegend}")`);
  await shoot(options, '02-detection-and-policy.png', {
    surface: 'src/options.html — "What happens when something is detected"',
    state: `Default action and File drop / upload selects at their defaults (both "Warn and record") ` +
      `with the per-site and per-identifier override fields and the on-device upload scan toggle below`,
  });

  // 04 — the governance section with every field empty: local-only mode.
  await frameSection(options, 'main fieldset:nth-of-type(3)');
  const gov = await options.evaluate(() => {
    const ids = ['endpoint', 'token', 'enrollmentToken', 'enrollmentUrl', 'policyUrl'];
    const filled = ids.filter((id) => (document.getElementById(id) || {}).value);
    return { filled };
  });
  must(gov.filled.length === 0,
    `governance fields must all be empty for the local-only shot (filled: ${gov.filled.join(', ')})`);
  await shoot(options, '04-local-only-privacy.png', {
    surface: 'src/options.html — "Governance system (optional)"',
    state: 'every governance field empty (no endpoint/token/URL configured) — the ' +
      '"Empty = local-only mode: the agent warns but reports nowhere" state',
  });

  // 06 — detection regions and profiles at their shipped defaults.
  await frameSection(options, '#detectionFieldset');
  const detLegend = await sectionLegend(options, '#detectionFieldset');
  must(detLegend === 'What to detect',
    `detection fieldset legend must be "What to detect" (got "${detLegend}")`);
  await shoot(options, '06-detection-regions.png', {
    surface: 'src/options.html — "What to detect"',
    state: 'region detection profiles at their shipped defaults: Global and India enabled ' +
      '(Recommended each), United States / Singapore / European Union present but unchecked',
  });

  // ---- 03 + 05: genuine detector interventions on the local fixture page ---
  async function fixturePage() {
    const page = await ctx.newPage();
    await page.route('https://chatgpt.com/**', (route) => route.fulfill({
      contentType: 'text/html',
      body: FIXTURE_PAGE,
    }));
    await page.goto('https://chatgpt.com/');
    await page.bringToFront();
    await page.waitForSelector('#composer');
    return page;
  }
  async function waitToast(page) {
    const host = await page.waitForSelector('#sam-toast', { state: 'attached', timeout: 10000 });
    must(host, 'the warning toast (#sam-toast) must appear');
    // The visible box sits in a closed shadow root; the host's box is the
    // on-screen signal. Give the gate round trip + paint a beat to settle.
    await settle(page, 400);
  }

  // 03 — a real clipboard paste of the dummy identifiers (Ctrl/Cmd+V, so the
  // content script sees a trusted event; synthetic pastes are ignored).
  const p3 = await fixturePage();
  await pasteTrusted(p3, '#composer', PASTE_FIXTURE);
  await waitToast(p3);
  const pasted = await p3.inputValue('#composer');
  must(pasted.includes('ABCDE1234F'), 'the fixture paste must have landed in the composer');
  await shoot(p3, '03-detection-intervention.png', {
    surface: 'route-fulfilled local fixture page on registry host chatgpt.com (content script injected for real)',
    state: `trusted clipboard paste of the reviewer-guide dummy identifiers ` +
      `("PAN ABCDE1234F and email sam@example.com") → warn toast (amber) bottom-left, ` +
      `default action warn, local-only so no false-positive link is shown`,
  });
  await p3.close();

  // 05 — the file-submission intervention. The upload action is switched to
  // "Block the upload" through the real options UI (select + Save, with the
  // "Saved" status as the readiness signal), then the synthetic file is
  // dropped: the drop decision is made synchronously, before any content is
  // read, and the submission is stopped — the page never receives the file.
  await options.selectOption('#uploadAction', 'block');
  await options.click('#save');
  await options.waitForFunction(
    () => ((document.getElementById('status') || {}).textContent || '').startsWith('Saved'),
    null, { timeout: 10000 });
  const savedText = await options.evaluate(() => document.getElementById('status').textContent.trim());
  console.log(`options save: "${savedText}"`);

  const p5 = await fixturePage();
  await dropTrusted(p5, '#composer', { filePaths: [path.join(WORK, FILE_NAME)] });
  await waitToast(p5);
  // The synchronous decision toast is replaced by the completed one (final
  // scan counts) once the on-device scan settles; a small text file scans
  // in well under a second, so this lands on the final toast, inside the
  // 8 s hide window.
  await settle(p5, 2200);
  const intact = await p5.evaluate(() => ({
    url: location.href,
    composer: document.getElementById('composer').value,
  }));
  must(intact.url === 'https://chatgpt.com/' && intact.composer === '',
    'the blocked drop must leave the page and composer untouched (no submission reached the site)');
  await shoot(p5, '05-file-inspection.png', {
    surface: 'route-fulfilled local fixture page on registry host chatgpt.com',
    state: `upload action set to "Block the upload" via the options page, then a trusted ` +
      `drag-and-drop of synthetic ${FILE_NAME} → the synchronous pre-read block toast, updated ` +
      `with the on-device scan counts (counts only, never the values); the drop was stopped — ` +
      `the page never received the file`,
  });
  await p5.close();

  // Restore the shipped default so the run leaves the settings exactly as
  // it found them (the profile is temporary; this exercises the real reset
  // path and keeps the state semantics clean).
  await options.selectOption('#uploadAction', 'warn');
  await options.click('#save');
  await options.waitForFunction(
    () => ((document.getElementById('status') || {}).textContent || '').startsWith('Saved'),
    null, { timeout: 10000 });

  await ctx.close();
} catch (err) {
  await ctx.close().catch(() => {});
  console.error(String(err && err.message || err));
  process.exit(1);
} finally {
  // The temp profile, the extracted package and the synthetic file live only
  // under WORK; remove them. The screenshots under OUT are kept.
  fs.rmSync(WORK, { recursive: true, force: true });
}

// ---- capture-manifest.json ---------------------------------------------------
shots.sort((a, b) => a.name.localeCompare(b.name));
const manifest = {
  generatedAt: new Date().toISOString(),
  extension: {
    name: pkgManifest.name,
    version: pkgManifest.version,
    source: `dist/shadow-ai-monitor-${pkgManifest.version}.zip`,
    commit,
    installedAs: 'unpacked from the extracted release package into a clean temporary Chromium profile',
  },
  capture: {
    browser: 'Playwright Chromium (channel: chromium)',
    headless: HEADLESS,
    viewport: { width: WIDTH, height: HEIGHT },
    deviceScaleFactor: 1,
    mode: 'local-only (no governance endpoint configured at any point)',
    script: 'scripts/capture-cws-screenshots.mjs',
    syntheticData: {
      paste: 'PAN ABCDE1234F and email sam@example.com (reviewer-guide dummy values)',
      file: `${FILE_NAME} (synthetic document created in the temporary work dir; the name carries no detected values)`,
    },
  },
  screenshots: shots.map((s) => ({
    file: path.basename(s.file),
    dimensions: pngSize(s.file),
    bytes: s.bytes,
    surface: s.state.surface,
    state: s.state.state,
  })),
};
fs.writeFileSync(path.join(OUT, 'capture-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);

// ---- contact-sheet.png --------------------------------------------------------
// A plain labelled review sheet rendered by the same real browser; the full
// resolution originals stay untouched next to it.
const cellWidth = 620;
const cellHeight = Math.round(cellWidth * HEIGHT / WIDTH); // 16:10 cells
const sheet = `<!doctype html><html><head><meta charset="utf-8"><style>
  body { margin:0; padding:28px; background:#ffffff; font:14px/1.4 system-ui,sans-serif; color:#111827; }
  h1 { font-size:18px; margin:0 0 4px; }
  p.sub { color:#6b7280; margin:0 0 22px; font-size:13px; }
  .grid { display:grid; grid-template-columns:repeat(2, ${cellWidth}px); gap:22px; }
  figure { margin:0; }
  img { width:${cellWidth}px; height:${cellHeight}px; border:1px solid #d1d5db; border-radius:6px; display:block; }
  figcaption { margin-top:6px; font-size:13px; color:#374151; }
  figcaption b { color:#111827; }
</style></head><body>
<h1>Shadow AI Monitor ${pkgManifest.version} — Chrome Web Store screenshot set</h1>
<p class="sub">Captured from the packaged release (commit ${commit.slice(0, 12)}) in a clean Chromium profile, local-only mode, ${WIDTH}&times;${HEIGHT}. Full-resolution originals are alongside this sheet.</p>
<div class="grid">
${shots.map((s, i) => `  <figure><img src="file://${s.file}"><figcaption><b>${i + 1} · ${path.basename(s.file)}</b><br>${s.state.surface}</figcaption></figure>`).join('\n')}
</div></body></html>`;
fs.writeFileSync(path.join(OUT, 'contact-sheet.html'), sheet);
{
  const browser = await chromium.launch({ channel: 'chromium' });
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  await page.goto(`file://${path.join(OUT, 'contact-sheet.html')}`);
  await page.waitForFunction(() => [...document.images].every((i) => i.complete && i.naturalWidth > 0), null, { timeout: 20000 });
  await page.screenshot({ path: path.join(OUT, 'contact-sheet.png'), fullPage: true });
  await browser.close();
  console.log(`captured contact-sheet.png`);
}

console.log(`\nDONE: ${shots.length} screenshots + contact sheet + manifest in ${OUT}`);
