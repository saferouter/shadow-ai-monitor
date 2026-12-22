# Shadow AI Monitor

Shadow AI Monitor is an open-source browser extension that helps organisations
identify and control sensitive information shared with AI services. Maintained
by [SafeRouter](https://saferouter.in), it is designed to work locally without
requiring a large backend infrastructure.

A browser agent that watches AI websites on managed devices and tells you when
sensitive information is being pasted or uploaded into them. It warns the
employee, optionally blocks the submission, and reports metadata to whatever
governance system you run. If you run none, it still warns.

The extension is independently usable. It does not require a SafeRouter account
or subscription.

Apache-2.0.

## What it does

- **Detects** paste, file drop and file-input submissions on the AI services in
  the [registry](registry/registry.json) (28 apps at v0.1). The generated
  manifest matches each registered domain and its subdomains.
- **Counts Indian identifiers on-device** (PAN, Aadhaar, GSTIN, UPI IDs, mobile
  numbers, ABHA, IFSC, bank accounts, emails, cards) with check-digit validation
  where one exists. The content never leaves the page.
- **Scans uploads, not just sizes**: text-like files, PDFs and Office documents
  you drop or select are read on-device (first 5 MB per submission) and
  classified like pastes. DOCX/XLSX/PPTX are unpacked (the document's text
  parts are inflated under a decompression cap and scanned); **images are
  OCR'd on-device** — the packaged Tesseract engine runs in an
  extension-owned offscreen document under a pixel budget of its own, and
  the extracted text is classified like any other submission. Archives,
  legacy binary Office formats (.doc/.xls/.ppt) and UTF-16 text stay
  size-only, and a PDF with no extractable text, an image the OCR cannot
  process, or an Office container with no readable parts is reported as
  unscanned rather than silently covered. Contents are discarded after
  counting.
- **Reports match quality**: events carry a strong-match count next to the
  totals, so a dashboard can tell a vouched account number from a stray
  10-digit blob.
- **Lets employees contest a flag**: one click on the warning reports a
  suspected false positive to the same governance stream (metadata only).
- **Treats administrator policy as a floor**: once managed or remote policy
  exists, nothing can loosen it — the strictest value wins per field, and a
  local override cannot carve exceptions out of a managed block.
- **Warns** the employee in-page. **Blocks** the submission when policy says
  so — for text, only when a governed identifier is detected
  (content-conditional); for files, `uploadAction`/site block is upload-wide
  (the decision precedes content, because a drop cannot be withdrawn and a
  site may upload the moment a file is selected); file inputs can additionally
  be stopped after the per-class scan (best-effort against sites that act
  before the agent can stop them). That second check runs under one overall
  scan budget of about ten seconds per submission — the site-level warning or
  block shows immediately, whatever the scan has counted by the deadline is
  reported, files it never reached are counted as unscanned, and a page that
  closes earlier reports the same way at once — so the window is seconds,
  never the unbounded sum of one OCR pass per image; the upload-wide block is
  the enforcement path that never races.
- **Reports** a metadata event to any HTTPS endpoint you configure, with a
  bearer token. An optional enrollment handshake exchanges an admin-pushed
  enrollment token for this browser profile's own revocable device
  credential, so one device can be cut off without rotating the shared
  token ([`docs/ENROLLMENT.md`](docs/ENROLLMENT.md)); the shared token keeps
  working until enrollment succeeds. No governance endpoint configured =
  local-only mode, where
  `allow` and `audit` degrade to `warn`. A governed collector must return the
  v1 JSON acknowledgement; a plain `200` with an HTML/empty body is held and
  retried, not treated as delivery. A daily liveness ping rides the same
  envelope as an optional field on a zero-event batch, so a collector that
  does not know it sees a normal no-op.
- **Ignores synthetic events**: only browser-trusted paste, drop and
  file-input events are inspected; page scripts dispatching synthetic events
  cannot inject telemetry or trigger blocks (see "What it does not do").
- **Never reports silently broken**: site access (optional host permissions
  for the configured origins only), delivery mode, queue depth, dropped and
  held-event counts are all visible in the popup. See "Site access" below.
- **Stays out of the request path**: it does not rewrite prompts, replace
  identifiers or proxy AI traffic. It observes submissions and applies policy.

## What it does not do

- **PII entered via typing is never logged by this monitor.** There is no
  keystroke or input-field monitoring, by design: only submissions (paste,
  drop, file input) are observed, and even those leave the device as
  per-class counts, never content.
- It does not cover the surfaces a browser agent cannot reach: mobile apps,
  desktop apps, IDE integrations, direct API use, the vendor's own browser
  extensions, embedded surfaces, connectors and server-side flows, or
  unmanaged devices. `docs/COVERAGE.md` maps each to why the agent cannot
  see it and the control that covers it instead.
- It does not rewrite or surrogate PII (that is a separate, proprietary engine).
- It cannot block a whole AI site at the network level (use DNS/firewall for
  that); it blocks submissions in the page.
- It does not store or transmit prompt or file content; contents are read in
  memory only to count identifiers, then discarded.
- **It runs on Chrome and Edge (Chromium) today.** Firefox and Safari are not
  supported — the manifest and MV3 service-worker model are Chromium-specific.
- **Blocking is best-effort.** It stops the default insertion, but a page's own
  listener can still read the clipboard event. Treat it as a control, not a
  security sandbox.
- **Real user input only, and documented gaps.** Synthetic DOM events from
  page scripts are ignored (`isTrusted`). A site that opens its own file
  picker in JavaScript (`showOpenFilePicker`) or uploads files without an
  `<input type="file">`, drop or paste event is not seen. File inputs in
  shadow DOM (open or closed) are covered on a best-effort basis via
  `MutationObserver`, click-time discovery through `composedPath()` and a
  periodic sweep for roots attached after their host, and
  `chrome.dom.openOrClosedShadowRoot`; inputs never attached to the page
  are not seen.
- **PDF scanning is best-effort text extraction plus on-device OCR for
  scans.** FlateDecode content-stream text is read. An image-only/scanned
  PDF is then rendered page by page with the vendored pdf.js in the
  offscreen document and OCR'd under a stopping rule: pages are read in
  order and the scan stops at the first two consecutive pages with no
  identifiers, never past five pages of one document — so a one-page
  scanned ID is always read whole, and identifiers behind a clean cover
  page are still found. Each finished page is streamed back as it is
  read, so a job cut short keeps the identifiers of every page actually
  read; pages the rule never reached keep the file counted in
  `unscannedFiles` with coverage scaled to the pages actually read.
  Encrypted or glyph-ID-only PDFs cannot be read and stay reported as
  unscanned rather than claimed as scanned. The wasm image decoders
  (CCITT fax, JBIG2, JPEG-2000) are vendored with pdf.js — without them
  scanned pages render blank and read as clean.

## Install (development)

```bash
npm run build     # registry -> src/registry.js + manifest.json
npm test
```

Then in Chrome: `chrome://extensions` → Developer mode → *Load unpacked* →
this directory.

To try it with no backend at all, run the bundled local collector
(`node examples/collectors/local/server.mjs`) and point the extension at
`http://127.0.0.1:8787/events`; see [`examples/collectors/`](examples/collectors/).
Plain `http` is accepted only on a loopback host.

## Configure

Click the extension → **Open settings**:

- **Event endpoint** and **bearer token** (optional). Empty endpoint =
  local-only: warnings on the device, nothing reported.
- **Remote policy URL** (optional): a JSON policy merged over local settings.
- **Default action**: warn (default), block, audit or allow.
- **Upload action** for file drops and file inputs.
- **Per-site / per-identifier overrides**.

With no governance system configured, the agent never silently allows: an
`allow` or `audit` policy degrades to `warn`.

### Site access (host permissions)

The manifest holds **no standing host permissions**. Saving the settings
asks the browser for site access to **only the origins you configured**
(endpoint + policy URL). Two delivery modes result, and the popup shows
which is in effect:

- **full** — access granted: the service worker's cross-origin requests
  bypass CORS entirely, so any collector works, including ones behind
  proxies that strip CORS headers.
- **limited** — access declined: requests fall back to ordinary CORS.
  A collector that sends permissive CORS headers (like the reference
  collector) still works; one that does not will silently refuse, which is
  exactly what the popup is there to tell you.

The **Grant site access** button in settings works even when the
organisation's managed policy locks the rest of the form — granting access
to the admin-pushed destinations is a browser permission, not a policy
change. Nothing is ever granted for any other site.

Policy reference: [`docs/POLICY.md`](docs/POLICY.md). Event envelope:
[`docs/EVENT-SCHEMA.md`](docs/EVENT-SCHEMA.md).

## Reporting to a governance system

The agent POSTs batches to your endpoint:

```json
{ "schemaVersion": 1, "events": [
  { "schemaVersion": 1, "eventId": "…", "ts": "2026-12-19T…", "site": "chatgpt.com",
    "app": "ChatGPT", "type": "paste", "action": "warned",
    "classes": { "pan": 2 }, "totalIdentifiers": 2, "bytes": 120,
    "deviceId": "…", "agentVersion": "0.1.0" }
] }
```

Any endpoint that accepts that envelope **and answers with the collector JSON
acknowledgement** (`200`, `content-type: application/json`, an object with
`accepted` and the ack fields) works: a collector, an internal API, a SIEM
ingest that speaks the acknowledgement. A plain webhook returning an
arbitrary `200` (or redirecting to an SSO/captive-portal page) is not a valid
governed collector — the batch is held and retried, and paused with the queue
kept rather than dropped if the endpoint keeps failing. There is no SafeRouter
dependency in this repo.

## Layout

```
manifest.template.json   manifest source; npm run build fills matches from the registry
scripts/build.mjs        registry -> src/registry.js + manifest.json
scripts/noise.mjs        detector false-positive report over a seeded corpus (npm run noise)
src/pii-classes.js       identifier classes + validators (on-device)
src/policy.js            policy model and merge rules
src/events.js            metadata event envelope
src/reporter.js          batched, bounded delivery
src/content.js           paste / drop / file-input watcher
src/files.js             upload content extraction (text, PDF, Office)
src/ocr.js               OCR client: pixel budget, image prep, transport
src/ocr-host.js          OCR engine host (runs in the offscreen document)
src/offscreen.html       the extension-owned page that owns the engine
vendor/ocr/              packaged Tesseract engine + English model (see VENDOR.md)
src/background.js        config, device id, policy refresh, reporter, OCR routing
src/options.html|js      settings
src/popup.html|js        status
registry/                the AI application catalogue (contribute here)
examples/collectors/     drop-in collector templates (Worker, n8n, SQL rollups)
tests/                   node --test
docs/                    event schema, policy, enrollment and governance reference
```

## Contributing

The easiest first contribution is one app in the registry. See
[`CONTRIBUTING.md`](CONTRIBUTING.md) and [`registry/README.md`](registry/README.md).

## Security

Report issues to contact@saferouter.in — see [`SECURITY.md`](SECURITY.md).

## License

Apache-2.0. See [`LICENSE`](LICENSE) and [`NOTICE`](NOTICE).
