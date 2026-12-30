#!/usr/bin/env node
// Generate docs/COVERAGE.md from registry/registry.json plus the
// submission-path behavior fixed in src/content.js (1c-15).
//
// The per-application table is GENERATED so it cannot drift from the
// registry; the submission-path table and the gaps section are static
// because they describe code, not data. `npm run build` regenerates
// this file alongside src/registry.js and manifest.json — a registry
// edit that forgets the coverage matrix is impossible.
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const registry = JSON.parse(fs.readFileSync(path.join(root, 'registry/registry.json'), 'utf8'));

// How the extension handles each submission path (code-derived; the
// enforcement column is what the code can actually do, not an aim).
const PATH_ROWS = `
| Submission path | Reported | Enforcement available | Notes |
|---|---|---|---|
| Paste: text | yes | per-class **block** (preventDefault) when a governed identifier is detected — content-conditional | counts computed on-device; toast on warn/block; only browser-trusted events are inspected; text beyond 1 MiB is scanned for its first 1 MiB and is at least warned, failing closed to block when the policy blocks any identifier class (the cap is not a bypass); editors embedded in origin-less frames (about:blank/srcdoc) are injected via the manifest's origin fallback and attributed to the creator origin (script-populated about:blank frames depend on the Chromium injection window — srcdoc is the verified path) |
| Paste: file(s) (screenshot, PDF copied from the desktop) | yes (as \`upload\`) | **upload-wide block** (site/\`uploadAction\` decision) — synchronous, before content is known; the scan only enriches the report afterward | a clipboard can carry text alongside the file: both are reported as separate events; pasted images are OCR'd on-device and scanned; PDFs are read in layers — typed text is extracted, pages without a text layer are rendered and OCR'd, and a typed page whose raster is more than decoration (a pasted scan, not a logo) is OCR'd too — pages in order, stopping at two consecutive identifier-free OCR pages, with the engine reading at most five pages of one document however deep they sit; each page is counted as it streams back, and raster the host detected but could not inspect keeps the file unscanned with the reason recorded; the event is settled within the upload's overall scan budget (~10 s) or at \`pagehide\`, with unreached files counted unscanned |
| Drag-and-drop: file(s) | yes (as \`drop\`) | **upload-wide block** (site/\`uploadAction\` decision) — a drop cannot be withdrawn once handled; scan only enriches the report | only browser-trusted drops are inspected; dropped images are OCR'd on-device and scanned; PDFs are read in layers under the same rules as pastes — typed extraction, scanned-page OCR, raster-on-typed-page OCR, a five-page engine budget — with the same streaming, scan budget and \`pagehide\` settlement as pasted files |
| Drag-and-drop: text | yes (as \`drop\`) | per-class **block** (preventDefault) when a governed identifier is detected — content-conditional | a file drag exposes its local path as text/plain — deliberately not scanned (a filename is not submitted text) |
| File picker (\`<input type="file">\`) | yes (as \`upload\`) | upload-wide **stop** when the decision is block; the per-class scan applies block rules to whatever it has found, as soon as it finds it — mid-scan the input is cleared the moment a block-level class appears (per page for a scanned PDF: each page streams through the progress callback while the job is still reading), at the budget/\`pagehide\` settlement the rule is judged on the counts known then, and a block-level match that only turns up after the report still clears the input and is recorded as a second, final event carrying the deltas (per-class counts and scanned bytes; \`unscannedFiles\` 0, the first event already claimed the files it could not scan) under the same \`submissionId\` — recorded as **warned**, never blocked: the submission was not stopped and clearing the input cannot un-send File objects the page already holds (**best-effort**) — sites that upload the moment a file is selected run their own handler first, and while the scan runs the site-level decision is shown immediately and the event is settled by one overall scan budget (~10 s per submission, unreached files counted unscanned; \`pagehide\` settles the same way) rather than by one OCR pass per image — so the upload-wide stop is the reliable path | inputs in shadow DOM (open or closed, via \`chrome.dom.openOrClosedShadowRoot\`) are hooked best-effort, including late-attached roots and content added later (click-time discovery plus a throttled idle sweep; disconnected roots are dropped); the input is cleared after the scan, which stops submit-time upload flows; both the \`input\` and \`change\` events of a file selection are intercepted (deduplicated), so a site reading files in an \`input\` handler is governed by the same decision |
| Page visit | yes (once per load, when policy enables) | none — audit only | carries no identifier counts by contract |
`;

const CAPABILITY_ROWS = {
  text: 'covered — paste and dragged text are inspected per class',
  'file-upload': 'covered — drops, file-picker selections, and files pasted from the desktop',
  'image-upload': 'covered with on-device OCR — image text is extracted (packaged Tesseract engine, English) and classified like pastes; images the OCR cannot process are reported as unscanned',
  voice: '**not covered** — no audio path is instrumented',
  connectors: '**not covered** — server-side integrations never transit the browser',
};

const SURFACE_NOTES = {
  web: '**covered** — the content script runs here (capture-phase document listeners)',
  desktop: 'not covered — the vendor desktop app does not run in the browser',
  mobile: 'not covered — the vendor mobile app does not run in the browser',
  api: 'not covered — direct API use never opens a browser page',
  ide: 'not covered — editor integrations do not run in the browser',
  extension: 'not covered — a vendor browser extension is a different extension context; content scripts do not inject into it',
  'office-embedded': 'not covered — embedded office surfaces run outside the instrumented page',
  'whatsapp-embedded': 'not covered — embedded surfaces run outside the instrumented page',
};

const lines = [];
lines.push('# Coverage matrix — what the extension sees, per app and per path');
lines.push('');
lines.push('> Generated by `scripts/coverage.mjs` from `registry/registry.json` —');
lines.push('> regenerate with `npm run build`; do not edit by hand. The');
lines.push('> submission-path table and the gaps below describe `src/content.js`');
lines.push('> as it is, not as it should be.');
lines.push('');
lines.push('The extension instruments the **web surface only**: capture-phase');
lines.push('window listeners for paste, drop, and file-input change (plus shadow-root');
lines.push('input hooks), and a one-shot visit report. Only browser-trusted events');
lines.push('(`isTrusted`) are acted on. Everything below is limited by that.');
lines.push('');
lines.push('## Submission paths (identical on every registered site)');
lines.push(PATH_ROWS);
lines.push('## Per-application coverage');
lines.push('');
lines.push('Reported for each registered app: which surfaces the vendor offers,');
lines.push('which the extension covers, and how each submission capability the');
lines.push('app actually has maps onto the paths above.');
lines.push('');
lines.push('| App | Tier | Type | Web surface | Other surfaces (not covered) | Capability coverage on web |');
lines.push('|---|---|---|---|---|---|');
for (const app of registry.apps) {
  const surfaces = app.surfaces ?? [];
  const web = surfaces.includes('web') ? 'yes' : '**no — not instrumented**';
  const others = surfaces.filter((s) => s !== 'web').join(', ') || '—';
  const caps = (app.capabilities ?? []).map((c) => `${c}: ${CAPABILITY_ROWS[c] ?? 'see registry'}`).join('<br>');
  lines.push(`| ${app.name} (\`${app.domain}\`) | ${app.tier} | ${app.type} | ${web} | ${others} | ${caps || '—'} |`);
}
lines.push('');
lines.push('## Surfaces beyond the browser');
lines.push('');
lines.push('The per-app table marks every vendor surface the extension does not');
lines.push('cover. That is inherent to a browser agent: it can only see what');
lines.push('transits a page it runs in. Where people use AI outside that page, a');
lines.push('different control layer is required — the agent is one part of a');
lines.push('posture, never all of it (docs/THREAT-MODEL.md: "a control that');
lines.push('raises cost and creates visibility, not a sandbox"). The one');
lines.push('in-browser gap is hand-typed text, listed in the gaps below.');
lines.push('');
lines.push('| Where AI is used instead | Why the extension cannot see it | What covers it instead |');
lines.push('|---|---|---|');
lines.push('| Vendor mobile app | nothing done there opens a page the content script can run in | MDM: allowlist or remove the app; the vendor\'s enterprise data controls |');
lines.push('| Vendor desktop app | a native process outside the browser — no DOM events to hook | endpoint DLP or an egress proxy, or block the binary outright |');
lines.push('| IDE integration (Cursor, Replit, ...) | runs inside the editor process, not in a Chromium page | approved-tooling policy plus endpoint/egress controls |');
lines.push('| Direct API use (keys, scripts, SDKs) | server-to-server or CLI — no page load, no events | API-key governance and SSO; enterprise terms with the vendor |');
lines.push('| The vendor\'s own browser extension | a different extension context — content scripts do not inject into it | an extension allowlist in the admin console |');
lines.push('| Embedded surfaces (Office add-ins, WhatsApp) | run inside host apps outside the instrumented page | the same layer as desktop apps: MDM and endpoint policy |');
lines.push('| Connectors and server-side flows | the vendor backend fetches data on the user\'s behalf; nothing transits the employee\'s browser | vendor admin: inventory connectors, set retention terms |');
lines.push('| Other browsers (Firefox, Safari, ...) | the agent runs only on managed Chromium | standardize the fleet on Chrome/Edge via policy |');
lines.push('');
lines.push('## Known gaps (verified in code, stated plainly)');
lines.push('');
lines.push('- **Typed text is not captured — by design.** The content script');
lines.push('  observes paste, drop and file-input change — the submission moments');
lines.push('  — and registers no keystroke or input-field listeners: watching a');
lines.push('  person type is keylogging everything they enter on the page, a line');
lines.push('  this agent does not cross (docs/PRIVACY.md — only pasted, dropped or');
lines.push('  selected text is read, at the moment of submission; docs/THREAT-MODEL.md');
lines.push('  lists hand-typing as a deliberate out-of-scope path). A hand-typed');
lines.push('  prompt therefore never reaches the classifier — and even captured');
lines.push('  text leaves the device as per-class counts, never content.');
lines.push('- **Clipboard-read APIs are not intercepted.** The listeners see');
lines.push('  `paste` events; a page that calls `navigator.clipboard.readText()`');
lines.push('  or `read()` reads the clipboard without a paste event. Sites in the');
lines.push('  registry prompt for clipboard permission independently of this');
lines.push('  extension.');
lines.push('- **SPA navigations do not re-report visits.** The visit report fires');
lines.push('  once per content-script load; a single-page app that swaps views');
lines.push('  without reloading produces one visit event, not one per route.');
lines.push('- **Voice input is not instrumented** (no path exists for it).');
lines.push('- **Connectors and server-side flows never transit the browser** —');
lines.push('  the extension cannot see data an app fetches on the user\'s behalf');
lines.push('  from its own backend.');
lines.push('- **Synthetic browser events are ignored.** Only browser-trusted');
lines.push('  (`isTrusted`) paste, drop and change events are inspected, so page');
lines.push('  scripts dispatching synthetic events cannot spoof telemetry or trigger');
lines.push('  blocks. A real user action is still required for coverage.');
lines.push('- **Custom JavaScript pickers and programmatic uploads are not seen.**');
lines.push('  A site that calls `showOpenFilePicker()` or uploads a file it built');
lines.push('  in script without an `<input type="file">`, drop or paste event is');
lines.push('  not intercepted. Shadow-DOM inputs are hooked best-effort via');
lines.push('  `MutationObserver`, click-time discovery through `composedPath()`, a');
lines.push('  throttled idle sweep for late-attached roots and');
lines.push('  `chrome.dom.openOrClosedShadowRoot` (closed roots where that API is');
lines.push('  unavailable, and inputs never attached to the page, are missed).');
lines.push('- **PDF scanning is layered, bounded and partial by design.** Typed text');
lines.push('  comes from FlateDecode content-stream text operators. Pages without a');
lines.push('  text layer (image-only, or the scanned pages of a mixed typed+scanned');
lines.push('  document) are rendered and OCR\'d. A typed page is not read as fully');
lines.push('  covered just because its text layer extracted: its raster is classified');
lines.push('  from the operator list against the visible page, and only a provably');
lines.push('  decoration-sized raster — small in drawn area and bitmap size alike,');
lines.push('  measurable, clipped to the page — lets the text layer stand. A pasted');
lines.push('  scan on a typed page is OCR\'d like any scanned page; raster that cannot');
lines.push('  be measured fails toward OCR; tiny logos are skipped by classification');
lines.push('  and counted, never in silence. The engine reads at most five pages of');
lines.push('  one document — a budget on engine-read pages, not a position cap — and');
lines.push('  pages past the stopping rule are claimed only when a text layer vouches');
lines.push('  for them and their raster is decoration or absent. Raster the host');
lines.push('  detected but could not inspect (budget spent, or the coverage walk');
lines.push('  stopped at content) is recorded in the skipped reasons and keeps the');
lines.push('  file in `unscannedFiles` rather than claimed as scanned. Encrypted,');
lines.push('  non-Flate and glyph-ID-only PDFs (no usable ToUnicode mapping) yield no');
lines.push('  text and are counted unscanned. Large PDFs over the 5 MB scan cap stay');
lines.push('  size-only and are reported unscanned.');
lines.push('- **Office scanning reads text nodes only.** DOCX/XLSX/PPTX parts are');
lines.push('  inflated under a cap and text nodes extracted; macros, charts,');
lines.push('  comments and embedded objects are not scanned, and legacy binary');
lines.push('  formats (.doc/.xls/.ppt) stay size-only.');
lines.push('- **Unregistered sites are not instrumented at all** — the manifest');
lines.push('  matches only the registry domains and their subdomains. This is the');
lines.push('  registry\'s job, and `scripts/build.mjs` regenerates the matches from');
lines.push('  it.');
lines.push('- **Sub-frames are covered**: the content script runs with');
lines.push('  `all_frames: true`, so embedded editors inside a registered page');
lines.push('  are in scope.');
lines.push('- **OCR covers raster images with the packaged English model.** SVG');
lines.push('  is deliberately excluded (it is a text format, not pixels), and');
lines.push('  formats Chromium cannot decode (HEIC) or images over the pixel');
lines.push('  budget are reported as unscanned — visible, never silently');
lines.push('  covered. Multilingual images need more language packs; see');
lines.push('  `vendor/ocr/VENDOR.md`.');
lines.push('- **Per-class upload blocking is best-effort; the upload-wide block');
lines.push('  is the enforcement path.** A per-identifier decision on a file can');
lines.push('  only fire after the on-device scan finishes — for images that is an');
lines.push('  OCR pass running for seconds, and a site that uploads the moment a');
lines.push('  file is selected may have already transmitted it. The upload-wide');
lines.push('  block (site/`uploadAction`) is applied synchronously, before any');
lines.push('  content is read, and never races. Documentation and the options UI');
lines.push('  state this distinction explicitly.');
lines.push('- The extension reports **counts only** — no content, no matched');
lines.push('  values (see `docs/PRIVACY.md`). Coverage of a path means coverage');
lines.push('  of its counts, never of its content.');
lines.push('');
lines.push('---');
lines.push('');
lines.push('Maintained by [SafeRouter](https://saferouter.in).');

fs.writeFileSync(path.join(root, 'docs/COVERAGE.md'), lines.join('\n') + '\n');
console.log('[coverage] docs/COVERAGE.md written from the registry');
