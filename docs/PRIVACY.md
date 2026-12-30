# Privacy policy

*Shadow AI Monitor, a Chrome extension published by SafeRouter
(https://saferouter.in). Last updated 2026-12-29.*

## What the extension accesses

- Pages on the AI services listed in the [registry](../registry/registry.json).
  It runs only on those hosts and their subdomains.
- Text you paste (including files copied to the clipboard), and the files you
  drop or select, **at the moment of submission**, to count identifier classes
  and file sizes. File contents are read only in memory and only up to 5 MB per
  submission (up to 256 files). Images are OCR'd on-device at the moment of
  submission — a Tesseract engine and English language data packaged inside the
  extension, running in an extension-owned offscreen document — and PDFs are
  read in that same document: typed text is extracted on-device, scanned pages
  are rendered and OCR'd there, and a typed page carrying more than a
  decoration-sized raster (a pasted scan rather than a letterhead logo) is
  rendered and OCR'd too. Both the image/PDF and the
  recognized text are discarded after counting. The engine loads nothing from
  the network. Archives and other binaries are measured by size alone.

The text is processed in the page and discarded. It is never stored and never
sent anywhere. Ordinary typed text and voice input are not accessed or
inspected; native apps, IDE integrations and direct API traffic are outside the
extension's scope. Blocking is best-effort browser-side enforcement, not a
network security boundary.

## What is stored on your device

- Your settings: detection configuration, policy overrides, cached remote
  policy, onboarding state, and the random device id generated on first run.
- Governance tokens and the enrollment credential, if you configure them.
  In normal Chrome these are sealed with AES-GCM using a key held in the
  extension origin's IndexedDB, which monitored pages cannot reach; content
  scripts are not sent the tokens through policy messages. If WebCrypto or
  IndexedDB sealing is unavailable, the extension falls back to storing the
  value in extension local storage (which content scripts can read in that
  failure mode) so the credential is not lost. That layer addresses
  content-script reads and storage at rest, not a compromised browser renderer — see
  `src/secrets.js` for the exact scope.
- When reporting is configured: queued metadata events (up to 500) awaiting
  delivery, metadata events held in quarantine (up to 500) after a reporting
  destination changes, and reporter/enrollment/heartbeat health diagnostics
  (the last error or status, queue counts, delivery mode and counters). Queued
  and held events contain the same metadata described under "What is
  transmitted" below — including the device id and, if your administrator set
  one, the administrator-assigned user identity — never prompt, file or
  matched text.

In local-only mode (no governance endpoint), events are not queued or stored.

Uninstalling the extension removes its local storage. In an unmanaged
deployment the popup can also discard held (quarantined) events explicitly;
under managed policy held events are retained and discard is disabled.

## What is transmitted

Only if a governance endpoint is configured (by you or your organisation):
metadata events containing the site, app name, submission type, action taken,
per-class identifier **counts**, byte size, scan coverage fields
(`scannedBytes`, `unscannedFiles`), identifiers (`eventId`, `submissionId`,
`relatedEventId` where applicable), timestamp, device id and agent version. If
an administrator configured an identity, events also carry that user/email as
`subject`; local overrides cannot set it. At most once a day, when no event
batch was delivered in the previous day, the agent also sends a liveness ping:
an empty batch carrying only the device id, agent version and timestamp. It
contains no counts and no content, and a collector that does not understand it
ignores it. Device enrollment, when configured, sends device id, platform and
agent version to the enrollment URL and receives a per-profile credential.

No prompt, file or matched text is ever transmitted. Visit reporting
(`reportVisits`) is off by default; if an administrator enables it, the agent
sends one `visit` metadata event per registry page load (site, app, type,
timestamp, device id and agent version, with no identifier counts and no
browsing history outside the registry sites).

If no endpoint is configured, nothing leaves the device.

At installation the manifest declares content-script access only for the
supported AI sites and their subdomains; it requests no access to arbitrary
websites. Saving governance destinations additionally asks for optional
browser site access only for those configured origins; declining keeps
local-only detection and warnings working and leaves delivery on ordinary
CORS (limited mode, shown in the popup). Access for an old destination is
removed when the destination changes or reporting is disabled.

Although prompt and document contents stay local, the event stream can still
reveal employee behaviour: which AI services are used, when submissions occur,
and which categories of sensitive information were detected.

## What is not collected

- Prompt or file content, or the values that matched.
- Browsing history or activity outside the registry sites.
- Any data sent to a vendor-operated service by default. The extension does not
  contact a SafeRouter-operated server unless you configure one as your
  endpoint.

## External services

The extension does not contact a vendor-operated service by default. If an
organisation configures a governance endpoint, metadata events are sent to that
endpoint. The endpoint may be operated by the organisation or by a service
provider chosen by the organisation. Installing or updating the extension uses
the browser's normal extension update mechanism.

## Your choices

- Clear the endpoint to run in local-only mode (warnings on the device,
  nothing reported).
- Change or remove per-site and per-class rules, and choose what to detect, in
  settings.
- Revoke optional site access for configured destinations in the browser's
  extension details, or clear the endpoint and save.
- Disable or uninstall the extension at any time.

## Contact

Contact: privacy@saferouter.in for privacy matters; contact@saferouter.in for support and sales.

---

Maintained by [SafeRouter](https://saferouter.in).
