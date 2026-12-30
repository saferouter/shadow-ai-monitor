/*
 * Export icons/icon.svg to the PNG sizes manifest.json declares.
 *
 * Every size comes from the one source — the favicon-style mark
 * (shield + eye, thicker strokes) the project adopted for its legibility
 * in a 1x toolbar slot — so the toolbar, the extensions page and the
 * store listing all show the identical artwork. Nothing is ever baked
 * into the exports: no state dot, no background — using Chromium (the
 * same rendering family Chrome itself uses) with the alpha channel
 * preserved so the shield floats cleanly on light and dark toolbars.
 * Sizes are the four the manifest references.
 *
 * Usage: node scripts/export-icons.mjs
 */
import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const SOURCE = 'icon.svg';
const SIZES = [16, 32, 48, 128];

function must(ok, what) {
  if (!ok) throw new Error(`icon export precondition failed: ${what}`);
}

function loadSvg(file) {
  const svg = fs.readFileSync(path.join(ROOT, 'icons', file), 'utf8');
  must(svg.includes('viewBox="0 0 16 16"'), `${file} must keep its 16x16 viewBox`);
  must(!/<rect\b/.test(svg), `${file} must not gain an opaque background rect`);
  must(!svg.includes('cx="12.5"'), `${file}: no state dot may be baked into the exports`);
  return svg;
}

function pngInfo(file) {
  const b = fs.readFileSync(file);
  must(b.readUInt32BE(0) === 0x89504e47, `${file} is not a PNG`);
  return {
    width: b.readUInt32BE(16),
    height: b.readUInt32BE(20),
    // IHDR colour type: 6 = truecolour with alpha (byte 25 of the file)
    rgba: b[25] === 6,
  };
}

const browser = await chromium.launch({ channel: 'chromium', args: ['--no-sandbox'] });
try {
  const page = await browser.newPage();
  for (const size of SIZES) {
    const svg = loadSvg(SOURCE);
    // Size the root element per target; the viewBox keeps the artwork
    // identical at every size. The source is authored 16x16, so the
    // substitution only bites for the upscales. `shape-rendering` is left
    // alone so the raster matches what Chrome draws on the toolbar.
    const sized = size === 16 ? svg : svg.replace(
      /<svg([^>]*?)width="16" height="16"/,
      `<svg$1width="${size}" height="${size}"`
    );
    must(size === 16 || sized !== svg, `sizing ${SOURCE} to ${size} failed`);
    await page.setContent(
      `<!doctype html><style>html,body{margin:0;background:transparent}</style>${sized}`,
      { waitUntil: 'load' }
    );
    const out = path.join(ROOT, 'icons', `icon${size}.png`);
    await page.locator('svg').screenshot({ path: out, omitBackground: true });

    const info = pngInfo(out);
    must(info.width === size && info.height === size,
      `icon${size}.png must be ${size}x${size} (got ${info.width}x${info.height})`);
    must(info.rgba, `icon${size}.png must keep its alpha channel`);
    console.log(`icons/icon${size}.png  ${info.width}x${info.height}  RGBA  ← ${SOURCE}  ${(fs.statSync(out).size / 1024).toFixed(1)} KiB`);
  }
} finally {
  await browser.close();
}
console.log(`DONE: icons/${SOURCE} exported to all manifest sizes`);
