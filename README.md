# Shadow AI Monitor

A browser agent that watches AI websites on managed devices and tells you when
sensitive information is being pasted or uploaded into them. It warns the
employee, optionally blocks the submission, and reports metadata to whatever
governance system you run. If you run none, it still warns.

Apache-2.0. Built by [SafeRouter](https://saferouter.in).

## What it does

- **Detects** paste, file drop and file-input submissions on the AI services in
  the [registry](registry/registry.json) (28 apps at v0.1).
- **Counts Indian identifiers on-device** (PAN, Aadhaar, GSTIN, UPI IDs, mobile
  numbers, ABHA, IFSC, bank accounts, emails, cards) with check-digit validation
  where one exists. The content never leaves the page.
- **Scans uploads, not just sizes**: text-like files, PDFs and Office documents
  you drop or select are read on-device (first 5 MB per submission) and
  classified like pastes. DOCX/XLSX/PPTX are unpacked (the document's text
  parts are inflated under a decompression cap and scanned); images, archives,
  legacy binary Office formats (.doc/.xls/.ppt) and UTF-16 text stay
  size-only, and a PDF with no extractable text or an Office container with no
  readable parts is reported as unscanned rather than silently covered.
  Contents are discarded after counting.
- **Reports match quality**: events carry a strong-match count next to the
  totals, so a dashboard can tell a vouched account number from a stray
  10-digit blob.
- **Lets employees contest a flag**: one click on the warning reports a
  suspected false positive to the same governance stream (metadata only).
- **Treats administrator policy as a floor**: once managed or remote policy
  exists, nothing can loosen it — the strictest value wins per field, and a
  local override cannot carve exceptions out of a managed block.
- **Warns** the employee in-page. **Blocks** the submission when policy says
  so — synchronously for pastes and drops; for file inputs, best-effort
  after a per-class scan (sites that upload the moment a file is selected
  may act before the agent can stop them).
- **Reports** a metadata event to any HTTPS endpoint you configure, with a
  bearer token. No governance endpoint configured = local-only mode.
- **Never reports silently broken**: site access (optional host permissions
  for the configured origins only), delivery mode, queue depth, dropped and
  held-event counts are all visible in the popup. See "Site access" below.
- **Stays out of the request path**: it does not rewrite prompts, replace
  identifiers or proxy AI traffic. It observes submissions and applies policy.

## What it does not do

- It does not rewrite or surrogate PII (that is a separate, proprietary engine).
- It cannot block a whole AI site at the network level (use DNS/firewall for
  that); it blocks submissions in the page.
- It does not cover mobile apps, desktop apps or unmanaged devices.
- It does not store or transmit prompt or file content; contents are read in
  memory only to count identifiers, then discarded.
- **It runs on Chrome and Edge (Chromium) today.** Firefox and Safari are not
  supported — the manifest and MV3 service-worker model are Chromium-specific.
- **Blocking is best-effort.** It stops the default insertion, but a page's own
  listener can still read the clipboard event. Treat it as a control, not a
  security sandbox.

## Install (development)

```bash
npm run build     # registry -> src/registry.js + manifest.json
npm test
```

Then in Chrome: `chrome://extensions` → Developer mode → *Load unpacked* →
this directory.

## Configure

Click the extension → **Open settings**:

- **Event endpoint** and **bearer token** (optional). Empty endpoint =
  local-only: warnings on the device, nothing reported.
- **Remote policy URL** (optional): a JSON policy merged over local settings.
- **Default action**: warn (default), block, audit or allow.
- **Upload action** for file drops and file inputs.
- **Per-site / per-identifier overrides**.

With no governance system configured, the agent never silently allows: an
`allow` policy degrades to `warn`.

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

Anything that accepts that envelope works: a collector, a SIEM webhook, an
internal API. There is no SafeRouter dependency in this repo.

## Layout

```
manifest.template.json   manifest source; npm run build fills matches from the registry
scripts/build.mjs        registry -> src/registry.js + manifest.json
src/pii-classes.js       identifier classes + validators (on-device)
src/policy.js            policy model and merge rules
src/events.js            metadata event envelope
src/reporter.js          batched, bounded delivery
src/content.js           paste / drop / file-input watcher
src/background.js        config, device id, policy refresh, reporter
src/options.html|js      settings
src/popup.html|js        status
registry/                the AI application catalogue (contribute here)
tests/                   node --test
docs/                    event schema and policy reference
```

## Contributing

The easiest first contribution is one app in the registry. See
[`CONTRIBUTING.md`](CONTRIBUTING.md) and [`registry/README.md`](registry/README.md).

## Security

Report issues to contact@saferouter.in — see [`SECURITY.md`](SECURITY.md).

## License

Apache-2.0. See [`LICENSE`](LICENSE) and [`NOTICE`](NOTICE).
