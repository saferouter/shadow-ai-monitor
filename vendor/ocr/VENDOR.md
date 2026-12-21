# Vendored OCR engine

The OCR engine ships inside the extension package. Nothing is fetched at
runtime: running OCR is not a network event, and no copy of the model data
is cached outside the package (`cacheMethod: 'none'`).

## Tesseract (image OCR)

| File | Source | Version | License |
|---|---|---|---|
| `tesseract.min.js` | npm `tesseract.js` | 7.0.0 | Apache-2.0 (`js-LICENSE.txt`) |
| `worker.min.js` | npm `tesseract.js` | 7.0.0 | Apache-2.0 (`js-LICENSE.txt`) |
| `tesseract-core-simd-lstm.wasm.js` | npm `tesseract.js-core` | 7.0.0 | Apache-2.0 (`CORE-LICENSE`) |
| `tesseract-core-simd-lstm.wasm` | npm `tesseract.js-core` | 7.0.0 | Apache-2.0 (`CORE-LICENSE`) |
| `lang/eng.traineddata.gz` | npm `@tesseract.js-data/eng` 1.0.0, `4.0.0_best_int` | — | Apache-2.0 (`eng-LICENSE.txt`) |

## pdf.js (scanned-PDF page rendering)

Used only in the offscreen document, to render the pages of image-only
("scanned") PDFs to bitmaps for the OCR engine. The `pdf.min.mjs` +
`pdf.worker.min.mjs` pair is the standard ESM build: pdf.js parses and
plans on a module worker, and — with `intent: 'print'`, which the host
uses deliberately (display-intent rendering schedules through
`requestAnimationFrame`, which never fires in an offscreen document) —
rasterizes on the main thread against the canvas the host provides.

| File | Source | Version | License |
|---|---|---|---|
| `pdf/pdf.min.mjs` | npm `pdfjs-dist` | 6.5.438 | Apache-2.0 (`pdf/PDFJS-LICENSE.txt`) |
| `pdf/pdf.worker.min.mjs` | npm `pdfjs-dist` | 6.5.438 | Apache-2.0 (`pdf/PDFJS-LICENSE.txt`) |

SHA-256 of the packaged files as shipped (`sha256sum` from the package
root, paths relative to `vendor/ocr/`) — so a refresh can be checked
against what was actually reviewed:

```
000c27d9cd0def655f77b36c72a389c0ab13793aa31cb4d7aab56d09c0afbc7e  tesseract.min.js
576b7df7e3393e137e51849357c9adb53fe7ac1bb69bfa06cf3d61520f182c6d  worker.min.js
c58b46a4c796c0b8afccf77591d5b875b6896b45d402bbce8caa6f5362447b38  tesseract-core-simd-lstm.wasm.js
34e8d50cac216427d86bf397d610fdd9f49492539bbcdfbfccc4eda20c810bea  tesseract-core-simd-lstm.wasm
45b4cb346724ac1774f1c36f42f182b887bcdb28ebe63e6fff90ac41f3fcff91  lang/eng.traineddata.gz
3a88402882cfa3e7e72c2c9b5149f52f0f88baf1c5b62aa11a41abdbc2072440  pdf/pdf.min.mjs
1e64c8240e54735ec5913b37acd5134747799cb8c6bb3777c70adbc01232d2aa  pdf/pdf.worker.min.mjs
```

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
