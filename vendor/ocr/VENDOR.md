# Vendored OCR engine

The OCR engine ships inside the extension package. Nothing is fetched at
runtime: running OCR is not a network event, and no copy of the model data
is cached outside the package (`cacheMethod: 'none'`).

| File | Source | Version | License |
|---|---|---|---|
| `tesseract.min.js` | npm `tesseract.js` | 7.0.0 | Apache-2.0 (`js-LICENSE.txt`) |
| `worker.min.js` | npm `tesseract.js` | 7.0.0 | Apache-2.0 (`js-LICENSE.txt`) |
| `tesseract-core-simd-lstm.wasm.js` | npm `tesseract.js-core` | 7.0.0 | Apache-2.0 (`CORE-LICENSE`) |
| `tesseract-core-simd-lstm.wasm` | npm `tesseract.js-core` | 7.0.0 | Apache-2.0 (`CORE-LICENSE`) |
| `lang/eng.traineddata.gz` | npm `@tesseract.js-data/eng` 1.0.0, `4.0.0_best_int` | — | Apache-2.0 (`eng-LICENSE.txt`) |

The `4.0.0_best_int` pack is what tesseract.js itself downloads by default
for LSTM-only recognition (its default `oem`), quantized for best accuracy
at integer precision.

## Why exactly these files

- The offscreen host (`src/ocr-host.js`) passes `corePath` pointing at the
  `.wasm.js` **file** (not a directory). tesseract.js treats a `corePath`
  ending in `.js` as a literal core script and skips its own feature
  detection — the SIMD-LSTM build is pinned deliberately, because the
  manifest's `minimum_chrome_version` (120) guarantees WebAssembly SIMD.
  Vendoring only this variant saves ~7 MB of fallback binaries that cannot
  be reached under the manifest's own floor.
- `workerBlobURL: false` is required in MV3: tesseract.js defaults to
  wrapping the worker script in a `blob:` URL, and a blob worker cannot
  `importScripts` a `chrome-extension://` file.
- Extension pages compile WebAssembly only when the manifest declares the
  CSP allowance for it. Measured, not assumed: with no `content_security_policy`
  key the effective policy is `script-src 'self'` and the engine aborts with
  `Compiling or instantiating WebAssembly module violates the following
  Content Security policy directive` — and aborts silently, so the init
  promise never settles. The manifest therefore declares the documented
  minimum form with the wasm allowance:
  `script-src 'self' 'wasm-unsafe-eval'; object-src 'self'`. Nothing is
  loosened beyond the wasm keyword: no `unsafe-eval`, no remote sources.

## Refreshing

Bump the versions by re-downloading the five files above (matching the
`tesseract.js-core` version from the `tesseract.js` release you adopt), keep
the same file names, update the table, and re-run `npm test` — the wiring
test asserts every file this code loads actually exists in the package.
