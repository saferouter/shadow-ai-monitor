# Shadow AI Monitor

[![test](https://github.com/saferouter/shadow-ai-monitor/actions/workflows/test.yml/badge.svg)](https://github.com/saferouter/shadow-ai-monitor/actions/workflows/test.yml)
[![License](https://img.shields.io/github/license/saferouter/shadow-ai-monitor)](LICENSE)
[![Version](https://img.shields.io/github/package-json/v/saferouter/shadow-ai-monitor)](CHANGELOG.md)
[![Chrome Manifest V3](https://img.shields.io/badge/Chrome-Manifest%20V3-4285F4?logo=googlechrome&logoColor=white)](manifest.template.json)
[![Node.js 22+](https://img.shields.io/badge/Node.js-22%2B-339933?logo=nodejs&logoColor=white)](package.json)

A browser agent for AI governance. Shadow AI Monitor watches what is
submitted to supported AI websites, counts sensitive personal information
on the device before it goes out, warns the person — and can block the
submission. It works entirely on its own: no server, no account, no
configuration required. Organisations can optionally connect it to a
governance system. Maintained by [SafeRouter](https://saferouter.in).

> **At a glance**
>
> - Chrome and Edge (Chromium) only.
> - Registered AI websites only — paste, drag-and-drop and file-input
>   submissions.
> - Inspection happens on your device; contents are never sent anywhere.
> - Works standalone: detection, warnings and blocking need no backend.
> - Reporting to a governance system is optional and metadata-only.
> - Blocking is best-effort browser-side enforcement, not a network
>   security boundary.

## Who it is for

Anyone who uses browser-based AI services with real-world data: employees
pasting customer information into an AI assistant, consultants uploading a
financial statement, individuals who want to see what they are about to
share. Organisations can push policy and receive event metadata; a single
person can just install it and get the warnings.

## What it monitors — and what it does not

| | Monitored | Not monitored |
|---|---|---|
| **Where** | The AI websites in the [registry](registry/registry.json) (28 applications at v0.8, including their subdomains) | Other websites; native or mobile apps; IDE integrations; direct API traffic; other browser extensions |
| **What** | **Paste**, **drag-and-drop** and **file-input** submissions (browser-trusted events only) | Text **typed by hand** (no keystrokes are ever observed); voice input; clipboard-read APIs; synthetic/scripted events |
| **How** | Supported content is inspected locally, counted per identifier class, then discarded | Nothing is stored; nothing is sent unless you configure reporting |

Blocking is best-effort: it can stop a submission at the page level before
it happens, but a browser extension is a guardrail at the submission point,
never a guarantee that data cannot leave the organisation. See the
[threat model](docs/THREAT-MODEL.md).

## What it looks for

Sensitive identifiers are detected by the browser-native recognizers from
[`@saferouter/pii-recognizers`](https://github.com/saferouter/pii-recognizers)
(pinned to an exact commit and bundled into the extension — see
[For developers](#for-developers)). Everything is classified on the device,
including text extracted from uploads and OCR'd images.

**Choose your regions and how deeply to look in each one** — in the
extension settings, no code involved:

| Region | Example identifiers |
|---|---|
| **Global** (available alongside any region) | Email addresses · payment card numbers · dates of birth |
| **India** | Aadhaar · PAN · UPI IDs · IFSC codes · bank accounts · passport, voter ID and driving-licence numbers · GSTIN · ABHA · mobile numbers · and more |
| **United States** | Social Security Numbers · passports · driver's licences · bank accounts · routing numbers · phone numbers |
| **Singapore** | NRIC / FIN · passports · bank accounts · phone numbers |
| **European Union** | National identifiers per country — Netherlands (BSN), Italy (Codice Fiscale), Spain (DNI/NIE), Finland (HETU), Belgium, France (NIR), Sweden (personnummer), Poland (PESEL), Portugal (NIF), Germany (Steuer-ID) |

Several regions can be on at once, and each selected region gets its own
detection profile:

- **Recommended** — a sensible, high-confidence set of commonly encountered
  identifiers. The default.
- **Comprehensive** — every identifier the region supports. Broader, but
  more likely to flag ordinary numbers and words (false positives).
- **Custom** — pick individual identifiers from a plain-language list
  (each shows what it detects and its region).

Out of the box a fresh install starts with **India + Global
(Recommended)** — written at install time from the same model the settings
page displays, so what you see is what the scanner enforces. An
installation upgrading from an earlier version keeps its previous scope
(the full Indian set plus global email, payment-card and date-of-birth
identifiers) until you change it; a saved configuration is never
overwritten.

Classes the profiles enable always come from the recognizer registry —
enabling a region never silently enables recognizers that do not belong to
it, and global classes are detected once, no matter how many regions you
combine.

## What happens when something is detected

Detection and response are separate decisions:

- **Detection** (above) is what the extension looks for.
- **Policy** is what happens when it finds it: **warn and record**
  (default), **block the submission**, **record silently**, or **allow** —
  globally, per site, or per identifier class. File drops and uploads have
  their own action, applied before any content is read.

In standalone use a warning is a local toast with an escape hatch — you can
send the submission anyway. With no governance endpoint configured nothing
is recorded anywhere except in memory; the extension never silently allows
or silently audits in that mode (both degrade to warn, so a sensitive
submission is never ignored without you knowing).

See [`docs/POLICY.md`](docs/POLICY.md) for the full policy reference.

## Install

> Nothing is published yet — installation below is for manually
> distributed release packages. Store distribution is planned and pending
> approval; this section will point at the Chrome Web Store listing when
> one exists.

**Requirements:** Google Chrome or Microsoft Edge, version 120 or newer.
No developer tools, Node.js or account needed.

1. Download the release package for your version — the
   `shadow-ai-monitor-<version>.zip` attached to the release (or build it
   yourself from source, see [For developers](#for-developers)).
2. Unzip it to a folder you will keep (the browser loads the extension
   from that folder).
3. Open `chrome://extensions` (or `edge://extensions`).
4. Turn on **Developer mode** (top right).
5. Click **Load unpacked** and select the unzipped folder.

The extension starts in local-only mode: it warns on sensitive submissions
on the registered AI sites and reports nothing anywhere. A first-run screen
explains what it watches; "Choose regions & identifiers" takes you straight
to the relevant setting.

**Updates:** download a newer release package, unzip it over the same
folder (or into a new folder and point the installed extension at it), and
reload the extension on the `chrome://extensions` page. Your configuration
— detection regions, policies, endpoint — is preserved across updates.

## Configure

Open the extension's **Open settings** (from the popup):

- **What to detect** — pick regions (India, United States, Singapore,
  European Union, Global) and a Recommended / Comprehensive / Custom
  profile for each; Custom shows every identifier with a plain-language
  explanation. Changes apply immediately — no reload, no reinstall.
- **What happens when something is detected** — the default action, the
  upload action, per-site and per-identifier overrides, and whether file
  uploads are scanned on-device.
- **Governance system (optional)** — leave empty to stay local-only. If
  your organisation runs a collector or SafeRouter backend, enter its
  endpoint (and token/enrollment details from your administrator). Saving
  asks for site access to only those origins; without a grant, delivery
  falls back to ordinary CORS (the popup shows which mode is in effect).

The popup shows the current state at a glance: how many identifier classes
are active and for which regions, whether reporting is on or off, and the
delivery pipeline's health (queue, pauses, anything the collector refused).

Administrators can push policy via
[browser-managed storage](docs/ENROLLMENT.md) — when that is present the
policy section is locked and says so; what to detect remains the user's
choice.

## What stays on your device — and what leaves

| Information | Leaves the browser? |
|---|---|
| Pasted text / prompt contents | No |
| Uploaded document contents | No |
| OCR text extracted from images | No |
| Detected identifier values | No |
| Per-class identifier counts, submission type and size | Only if you configure reporting |
| Device identifier and (admin-assigned) user identity | Only if you configure reporting, and identity only via administrative policy |
| Daily liveness ping (device id, version, time) | Only if reporting is configured |

Detection, validation, file text extraction and OCR all run locally — the
recognizer code and the OCR engine are bundled inside the extension, and no
recognizer or engine JavaScript is ever fetched from the network. Event
reporting, when enabled, carries the metadata above and nothing else; the
[event schema](docs/EVENT-SCHEMA.md) has no field for content. See
[`docs/PRIVACY.md`](docs/PRIVACY.md) and the [threat model](docs/THREAT-MODEL.md).

## Known limitations

Stated plainly, verified in code (see
[`docs/COVERAGE.md`](docs/COVERAGE.md) for the full matrix):

- **Typed text is not captured — by design.** Only paste, drop and
  file-input moments are observed; watching keystrokes is a line this
  agent does not cross.
- **Registry-only sites.** Unregistered AI websites are not instrumented
  at all. The registry is a curated catalogue — additions are welcome and
  verified, not bulk-added to inflate the count.
- **Blocking is best-effort.** Sites that upload the instant a file is
  selected may already have transmitted it before the on-device scan
  finishes; the upload-wide block (decided before any content is read) is
  the reliable path, and it is still a browser-side control.
- **File inspection is bounded and partial by design.** The first 5 MB per
  submission is scanned, PDFs stop at the first two consecutive
  identifier-free pages, the OCR engine reads at most five pages of one
  document however deep they sit, OCR runs under a pixel budget, and files
  that cannot be inspected are reported as *unscanned* — never silently
  treated as clean. Mixed typed+scanned PDFs are read in layers: typed
  text is extracted, scanned pages are OCR'd, and a typed page carrying
  more than a decoration-sized raster is OCR'd too, so a pasted scan is
  not skipped behind its text layer; raster the host detected but could
  not inspect keeps the file unscanned with the reason recorded. A
  document that was only partly readable (a scanned page when OCR is
  unavailable or the stopping rule never reached it, an Office part over
  the decompression cap) is also reported as not fully scanned, with the
  reason recorded.
- **Detection is statistical, not verification.** A check digit confirms
  the number is self-consistent, not that it was issued; heuristic classes
  (addresses, names) need nearby context keywords.
- **Chromium only.** Chrome and Edge; Firefox/Safari are not supported.

## Documentation

- [Coverage matrix](docs/COVERAGE.md) — what the extension sees, per app and per path
- [Policy reference](docs/POLICY.md) — sources, precedence, managed deployments
- [Event schema](docs/EVENT-SCHEMA.md) — the metadata envelope for collectors
- [Privacy](docs/PRIVACY.md) · [Data flow reference](docs/DATA-FLOW.md) · [Threat model](docs/THREAT-MODEL.md) · [Security policy](SECURITY.md)
- [Chrome permissions audit](docs/PERMISSIONS.md)
- [Enrollment](docs/ENROLLMENT.md) · [Deployment](docs/DEPLOYMENT.md) · [Backends](docs/BACKENDS.md)
- [Chrome Web Store listing draft](docs/chrome-web-store/STORE-LISTING.md) · [Reviewer guide](docs/chrome-web-store/REVIEWER-GUIDE.md)
- [Privacy-policy update proposal](docs/PRIVACY-POLICY-PROPOSAL.md) (draft for founder/legal review)
- [Application registry](registry/README.md) — how apps are catalogued
- [Change log](CHANGELOG.md)

## Reporting problems and contributing

Bugs, privacy concerns and false positives: open a
[GitHub issue](https://github.com/saferouter/shadow-ai-monitor/issues).
Security issues: see [`SECURITY.md`](SECURITY.md) for the disclosure
process — please do not open a public issue.

Contributions are welcome — especially registry additions (add an AI
application with its domains), detection improvements, and documentation.
See [`CONTRIBUTING.md`](CONTRIBUTING.md).

## For developers

```bash
git clone https://github.com/saferouter/shadow-ai-monitor.git
cd shadow-ai-monitor
npm ci
npm run build        # generates manifest.json, src/registry.js, src/pii-recognizers.js, docs/COVERAGE.md
npm test             # full unit suite (build runs first)
npm run package      # dist/shadow-ai-monitor-<version>.zip — the distributable
npm run test:e2e     # real-browser end-to-end suite (Playwright, needs the collector checkout)
npm run noise        # detector false-positive report
```

### Recognizer dependency

PII recognition comes from SafeRouter's canonical recognizer package,
[`saferouter/pii-recognizers`](https://github.com/saferouter/pii-recognizers),
consumed as a **Git dependency pinned to an exact commit** (`be3ffc43f8aa24a0ca04ed4d69bffb55fd4ee626`)
— not an npm release. `npm run build` copies the package's classic build
into `src/pii-recognizers.js`, which the manifest, the offscreen OCR
document and the settings page load as a local extension file: recognition
never fetches code from the network and works offline.

- `src/detection.js` is the single adapter: it derives the user-facing
  catalogue from the package registry (`SR.detectionCatalogue()`), resolves
  stored configuration into the effective class set
  (`SR.resolveDetectionConfig`), and maps canonical ids to the Monitor's
  stable class names (`credit_card` → `creditcard`) so event and policy
  contracts stay unchanged.
- User configuration lives in `chrome.storage.local` under
  `detectionConfig` (a separate key from policy) and is applied live in
  every surface — content scripts, file inspection and the OCR host — via
  the storage change listener.
- The generated bundle is committed and drift-guarded twice:
  `tests/wiring.test.mjs` and the CI "generated files are current" step
  rebuild from the pinned dependency and diff.
- Updating deliberately: pick the upstream commit, update the pin in
  `package.json`, `npm install`, `npm run build`, `npm test`, commit
  together. Never point the pin at a moving branch.
- Metadata gap (upstream proposal): the registry lacks human-readable
  display names and examples; the Monitor derives titles from registry
  descriptions. A small upstream addition (`displayName`/`example` fields
  on recognizer specs) would let both be shipped from the canonical
  source.

### CI

Every push runs the unit suite, verifies the generated files are current,
diffs the event schema against the pinned collector, and runs the
real-browser e2e and acceptance suites (Playwright Chromium; the acceptance
pass runs headed under Xvfb). A store submission would additionally need
store-specific review assets; none are bundled.

---

Apache-2.0 licensed.

Maintained by [SafeRouter](https://saferouter.in) — practical tools for AI
governance.
