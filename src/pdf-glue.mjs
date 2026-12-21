/*
 * Glue between the offscreen document's scripts. pdf.js v6 ships only as
 * an ES module, and extension-page CSP forbids inline scripts, so the
 * import cannot sit in offscreen.html; ocr-host.js stays a classic script
 * (the unit tests load it with vm as plain JavaScript). This module
 * bridges the two: it imports the renderer, points it at the vendored
 * workers as module workers (blob URLs would violate the page CSP), and
 * hands the library to the host through globalThis, which the host reads
 * lazily at job time.
 */
import * as pdfjsLib from '../vendor/ocr/pdf/pdf.min.mjs';

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
  '../vendor/ocr/pdf/pdf.worker.min.mjs',
  import.meta.url
).href;

globalThis.pdfjsLib = pdfjsLib;
