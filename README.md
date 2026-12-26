# Shadow AI Monitor

[![test](https://github.com/saferouter/shadow-ai-monitor/actions/workflows/test.yml/badge.svg)](https://github.com/saferouter/shadow-ai-monitor/actions/workflows/test.yml)
[![License](https://img.shields.io/github/license/saferouter/shadow-ai-monitor)](LICENSE)
[![Version](https://img.shields.io/github/package-json/v/saferouter/shadow-ai-monitor)](CHANGELOG.md)
[![Chrome Manifest V3](https://img.shields.io/badge/Chrome-Manifest%20V3-4285F4?logo=googlechrome&logoColor=white)](manifest.template.json)
[![Node.js 22+](https://img.shields.io/badge/Node.js-22%2B-339933?logo=nodejs&logoColor=white)](package.json)

An open-source browser sensor for AI governance. Maintained by
[SafeRouter](https://saferouter.in).

Shadow AI Monitor gives organisations visibility into supported paste,
drag-and-drop and file-upload activity on registered browser-based AI services.
It inspects supported content locally, warns employees, can apply browser-level
blocking policies, and can report activity metadata to an external governance
system. It does not inspect ordinary manually typed text, voice input, native
desktop apps, IDE integrations or direct API calls.

It runs locally in the browser, without requiring a central backend. You can
use it independently, connect it to your own event collector, or integrate it
with an AI governance platform.

> **Scope at a glance**
>
> - Chrome and Edge only.
> - Registered AI websites only.
> - Paste, drop and file-input events only.
> - No ordinary typed-text or voice-input capture.
> - No native apps, IDEs or direct API traffic.
> - Blocking is best-effort, not a network security boundary.

[Documentation](docs/) · [Installation](#quick-start) ·
[Architecture](#how-it-works) · [Coverage](docs/COVERAGE.md) ·
[Security](#security) · [Contributing](#contributing)

Apache-2.0 licensed.

---

## Why Shadow AI Monitor?

Employees increasingly use AI services outside the organisation's approved
technology stack. They may paste customer information into an AI assistant,
upload a financial statement for analysis, or share a document containing
personal information.

Traditional network monitoring can identify which services are accessed, but
it generally cannot determine what information an employee submits. Shadow AI
Monitor adds visibility at the browser submission point.

It is designed around three principles:

- **Visibility** — identify AI services and submission activity without
  collecting prompt or document contents.
- **Local-first inspection** — detect supported sensitive identifiers on the
  device, keeping the underlying content local.
- **Independent governance** — let organisations choose their own policies,
  event collectors and downstream governance systems.

## What it does

### 1. Detects AI usage

- Monitors paste, drag-and-drop (drop) and file-input submissions on the AI
  services in the [registry](registry/registry.json) — 28 apps at v0.7.
- The generated manifest matches each registered domain and its subdomains.
- Reports the application, submission type and relevant metadata.
- Can optionally report page visits for basic usage visibility (off by
  default).
- Ignores synthetic events: only browser-trusted submission events are
  inspected, so page scripts cannot inject telemetry or trigger blocks.

The registry is maintained separately from enforcement policy, so adding an
AI application does not automatically determine how employees can use it. See
[`registry/README.md`](registry/README.md).

### 2. Detects sensitive information on-device

Recognition runs on the browser-native recognizers from
[`@saferouter/pii-recognizers`](https://github.com/saferouter/pii-recognizers)
— pinned to an exact commit, bundled into the extension at build time and
executed entirely on-device. The Monitor enables the Indian identifier
classes plus the global email, payment-card and date-of-birth recognizers
(26 classes):

PAN · Aadhaar · GSTIN · Passport · Voter ID (EPIC) · driving licence · CIN ·
LLPIN · TAN · DIN · IEC · UTR · UPI IDs · IFSC codes · bank account numbers ·
payment card numbers · mobile and landline numbers · email addresses · ABHA
numbers and ABHA addresses · PIN codes · dates of birth · names · addresses

- Uses format and structural validation, and check-digit validation where a
  public algorithm exists (Verhoeff for Aadhaar, Luhn for cards, mod-36 for
  GSTIN). A shape that fails its check is rejected and can fall through to a
  broader class.
- Context-required classes (`din`, `iec`, `utr`, `landline`, `pincode`,
  `dob`, `name`, `address`) are reported only when a relevant keyword appears
  within a bounded window; shape-only candidates carrying an explicit non-PII
  label (`Order ID`, `"ts":`, `SKU`, CSV `order_id`/`utr` headers) are
  rejected.
- Detection results include match-quality information, distinguishing
  stronger check-digit- or context-vouched matches from weaker pattern
  matches.
- The underlying text and files are not transmitted to the governance system.
  Content is inspected locally and discarded after classification.

### 3. Inspects document and image uploads

Unlike simple browser monitors that report only file names and sizes, Shadow
AI Monitor attempts to inspect supported file contents.

| File type                                        | Inspection                                  |
| ------------------------------------------------ | ------------------------------------------- |
| Plain text and supported text-like files          | On-device text extraction                   |
| PDF                                              | Text extraction and OCR for supported scanned pages |
| DOCX / XLSX / PPTX                               | Document, spreadsheet and presentation text extraction |
| Images                                           | On-device OCR using the packaged Tesseract engine |
| Archives, legacy binary Office formats, UTF-16 text | Size-only reporting                       |

Bounded, local processing:

- The first 5 MB per submission is subject to the content scan budget.
- Office documents are unpacked under decompression limits.
- Image OCR runs in an extension-owned offscreen document under a pixel
  budget of its own.
- PDF OCR uses a bounded page-reading strategy (a stopping rule that never
  reads past five pages of one document).
- File-input scanning runs under one overall time budget of about ten seconds
  per submission.
- Files that cannot be inspected are reported as `unscanned` rather than
  silently treated as clean.

See [Coverage and known limitations](docs/COVERAGE.md).

### 4. Warns or blocks submissions

Organisations can configure policies at several levels: default organisation
policy, per-site policy, per-identifier-class policy and file-upload policy.

| Action | Behaviour                                            |
| ------ | ---------------------------------------------------- |
| `warn`  | Warn the employee when a submission matches policy   |
| `block` | Attempt to prevent the governed submission           |
| `audit` | Allow and report the submission                      |
| `allow` | Allow the submission                                 |

Enforcement is deliberately different for text and files:

- **Submitted text**: blocking is content-conditional. A submission is stopped
  when an identifier governed by a block rule is detected.
- **File uploads**: upload-wide blocking is decided before content inspection,
  because many websites start uploading immediately after file selection and
  a drop cannot be withdrawn. File-input scanning can additionally apply
  per-class blocking on a best-effort basis after the scan.

Blocking is a browser-level control, not a security sandbox. See
[What it does not do](#what-it-does-not-do).

### 5. Supports employee feedback

Employees can report a suspected false positive directly from the warning
interface. The resulting `exception-request` event contains metadata and a
reference to the original event, allowing a governance system to review the
case without collecting the underlying content.

### 6. Reports activity to your governance system

Events can be sent to any compatible HTTPS endpoint. The reporting system is
deliberately decoupled from the browser extension — use:

- the bundled [reference collectors](examples/collectors/),
- your own API or event ingestion service,
- an internal security platform,
- a SIEM or governance system with a compatible adapter.

The extension supports bearer-token authentication and optional device
enrollment with individually revocable device credentials
([`docs/ENROLLMENT.md`](docs/ENROLLMENT.md)). It also includes bounded event
queues, retry handling, delivery-acknowledgement validation, and delivery
health information in the extension popup. A daily liveness ping rides the
same envelope.

With no governance endpoint configured, the extension operates in local-only
mode: it warns on detected submissions and reports nothing. `allow` and
`audit` policies degrade to `warn` — the agent never silently allows.

---

## How it works

```text
Employee uses a registered AI website
                 |
                 v
       Browser extension detects
       paste / drop / file input
                 |
                 v
        Local content inspection
          (on the device)
                 |
        +--------+--------+
        |                 |
        v                 v
  PII classification   File / image
                       extraction
        |                 |
        +--------+--------+
                 |
                 v
         Policy evaluation
                 |
          +------+------+
          |      |      |
          v      v      v
         Warn   Block  Allow/Audit
          |      |      |
          +------+------+
                 |
                 v
        Metadata event creation
                 |
                 v
        Configured event endpoint
                 |
                 v
       External governance system
```

The extension does not proxy AI traffic, rewrite prompts or replace
identifiers. It observes supported browser submission events and applies
locally evaluated policy.

## Data flow and privacy

The extension is designed to minimise the information leaving the browser.

| Information                              | Leaves the browser?                          |
| ---------------------------------------- | -------------------------------------------- |
| Prompt or pasted text                     | No                                           |
| Uploaded document contents                | No                                           |
| Extracted OCR text                        | No                                           |
| Detected identifier values                | No                                           |
| Identifier class counts                   | Yes                                          |
| AI application and submission type        | Yes                                          |
| Submission size and scan metadata         | Yes                                          |
| Device identifier                         | Yes, when reporting is configured            |
| Administrator-assigned user identity      | Only when configured through administrative policy |
| Daily liveness ping (device id, version, time) | Yes, when reporting is configured       |

The event stream contains detection results and operational metadata, not the
original content. Even so, metadata can reveal employee behaviour: which AI
services are used, when submissions occur, and which categories of sensitive
information were detected. See [`docs/PRIVACY.md`](docs/PRIVACY.md) and the
[threat model](docs/THREAT-MODEL.md).

---

## Quick start

### Requirements

- Google Chrome or Microsoft Edge (Chromium).
- Node.js and npm for building and testing from source.

### 1. Get the source

```bash
git clone https://github.com/saferouter/shadow-ai-monitor.git
cd shadow-ai-monitor
```

### 2. Build and test

```bash
npm ci
npm run build
npm test
```

The build generates the extension manifest and AI application registry from
the source registry, and copies the recognizer bundle from the pinned
`@saferouter/pii-recognizers` dependency into `src/pii-recognizers.js`.
End-to-end browser tests: `npm run test:e2e`.

### 2a. The recognizer dependency

PII recognition comes from SafeRouter's canonical recognizer package,
[`saferouter/pii-recognizers`](https://github.com/saferouter/pii-recognizers),
consumed as a **Git dependency pinned to an exact commit** — it is not an
npm release and nothing is installed from or published to the npm registry
at recognition time.

- The pin lives in `package.json`
  (`@saferouter/pii-recognizers` → commit `26339893f1f1e9933c854cdee3c9dce077f65a07`)
  with `package-lock.json` recording the same resolution.
- `npm run build` copies the package's classic (IIFE) build into
  `src/pii-recognizers.js`, which the manifest, `src/offscreen.html` and the
  tests load as a **local extension file**. Recognition never fetches
  JavaScript from GitHub, a CDN or any other remote origin, and works
  offline after installation.
- `src/detection.js` is the single adapter: it lists the enabled classes
  (`SR.DETECTION_CLASSES` — the Indian classes plus the global email,
  payment-card and date-of-birth recognizers) and maps canonical package
  identifiers back to the Monitor's stable class names
  (`SR.CLASS_MAP`, e.g. `credit_card` → `creditcard`). Other regions
  (US, Singapore, EU) and other global classes (phone, IBAN) ship in the
  package but stay disabled until `SR.DETECTION_CLASSES` is widened
  deliberately.
- The copy is committed and guarded twice: `tests/wiring.test.mjs` and the
  CI "generated files are current" step rebuild from the pinned dependency
  and diff, so the bundle cannot drift from the pin.

**Updating the recognizer deliberately:** pick the upstream commit, update
the pinned SHA in `package.json`, run `npm install` (refreshing
`package-lock.json`), run `npm run build` (regenerating
`src/pii-recognizers.js`), run `npm test` (detection regression and noise
suites included), and commit the result together. Never point the pin at a
moving branch.

### 3. Load the extension

In Chrome or Edge:

1. Open `chrome://extensions` or `edge://extensions`.
2. Enable Developer mode.
3. Select **Load unpacked**.
4. Select this directory.

### 4. Configure

Open the extension and select **Open settings**. You can configure:

- Event endpoint and bearer token.
- Remote policy URL.
- Default action and file-upload action.
- Per-site and per-identifier overrides.

With no governance system configured, the agent never silently allows: an
`allow` or `audit` policy degrades to `warn`.

#### Site access (host permissions)

The manifest holds no standing host permissions. Saving the settings asks the
browser for site access to **only the origins you configured** (endpoint +
policy URL). The popup shows which delivery mode is in effect:

- **full** — access granted: the service worker's cross-origin requests
  bypass CORS entirely, so any collector works.
- **limited** — access declined: requests fall back to ordinary CORS. A
  collector that sends permissive CORS headers (like the reference collector)
  still works; one that does not will silently refuse — which is what the
  popup is there to tell you.

The **Grant site access** button works even when managed policy locks the
rest of the form: granting access to admin-pushed destinations is a browser
permission, not a policy change. Nothing is ever granted for any other site.

Policy reference: [`docs/POLICY.md`](docs/POLICY.md). Event envelope:
[`docs/EVENT-SCHEMA.md`](docs/EVENT-SCHEMA.md).

### 5. Try it locally with the reference collector

```bash
node examples/collectors/local/server.mjs
```

Configure the extension to report to `http://127.0.0.1:8787/events`. Plain
HTTP is permitted only for loopback development endpoints. See
[`examples/collectors/`](examples/collectors/) for additional collector
implementations.

---

## Integration with other systems

Shadow AI Monitor is not tied to a particular backend. It sends a versioned
JSON event envelope to a configured endpoint. A simplified example:

```json
{
  "schemaVersion": 1,
  "events": [
    {
      "schemaVersion": 1,
      "eventId": "event-id",
      "ts": "2026-12-19T10:00:00Z",
      "site": "chatgpt.com",
      "app": "ChatGPT",
      "type": "paste",
      "action": "warned",
      "classes": { "pan": 2 },
      "totalIdentifiers": 2,
      "bytes": 120,
      "deviceId": "device-id",
      "agentVersion": "0.7.0"
    }
  ]
}
```

This is illustrative; the complete contract defines additional fields and
event types. The endpoint must return the documented JSON acknowledgement —
an arbitrary HTTP 200 response is not sufficient. A batch whose endpoint
answers with anything else is held and retried, not treated as delivered.

Potential integration targets include custom event collectors, SIEM ingestion
pipelines, security analytics platforms, workflow automation systems, and AI
governance and policy platforms. The repository includes reference collector
examples using different deployment approaches (local Node, Cloudflare
Worker, n8n, SQL rollups).

See [`docs/EVENT-SCHEMA.md`](docs/EVENT-SCHEMA.md) and
[`docs/BACKENDS.md`](docs/BACKENDS.md).

---

## Policy and administration

Shadow AI Monitor supports local configuration and administrator-managed
policies. Administrative policies can be supplied through browser-managed
storage ([`managed-schema.json`](managed-schema.json)) or a remote policy
document.

The policy engine applies a strictness rule: administrative policy cannot be
weakened by a less restrictive local override — the strictest value wins per
field, and a local override cannot carve exceptions out of a managed block.

For managed deployments, administrators can also assign a user identity to
events through administrative policy. This enables organisations to associate
activity with managed users rather than relying exclusively on browser-profile
device identifiers.

See [`docs/POLICY.md`](docs/POLICY.md) and
[`docs/ENROLLMENT.md`](docs/ENROLLMENT.md).

---

## What it does not do

Shadow AI Monitor is deliberately a browser-level monitoring and control
component, not a complete enterprise DLP or endpoint security solution.

- **No keystroke or voice monitoring** — text entered by typing or voice input
  is never captured. Only supported submission events (paste, drop, file
  input) are inspected.
- **Browser only** — it does not monitor native desktop or mobile AI
  applications, embedded surfaces, the vendor's own browser extensions, or
  unmanaged devices.
- **No direct API monitoring** — SDK calls, scripts and direct API traffic
  are outside its scope.
- **No IDE interception** — AI activity inside native IDE integrations is not
  covered.
- **No server-side connector visibility** — data transferred by vendor-side
  integrations does not transit the monitored browser.
- **No network-level blocking** — it does not replace DNS, firewall or
  network egress controls.
- **No PII replacement** — it detects identifiers but does not rewrite or
  surrogate them.
- **No guaranteed blocking** — browser-level blocking is best-effort. A
  website may observe the event through its own listeners or use a submission
  mechanism outside the extension's coverage (for example a JavaScript file
  picker). Treat it as a control, not a security sandbox.
- **No universal file inspection** — unsupported, encrypted, oversized or
  otherwise unreadable files are reported as unscanned.
- **Chromium only** — Chrome and Edge are supported today. Firefox and Safari
  are not supported.

The registry determines which web applications are instrumented. Unregistered
sites are not monitored. Shadow-DOM file inputs are covered on a best-effort
basis; synthetic events are ignored.

These limitations are not incidental. They define where this component fits
in a broader AI governance architecture. For an application-by-application
coverage matrix, see [`docs/COVERAGE.md`](docs/COVERAGE.md).

---

## Project structure

```text
shadow-ai-monitor/
├── manifest.template.json   manifest source; npm run build fills matches from the registry
├── managed-schema.json      schema for browser-managed (admin-pushed) policy storage
├── registry/
│   ├── registry.json        the AI application catalogue (contribute here)
│   └── schema.json          registry entry schema
├── scripts/
│   ├── build.mjs            registry -> src/registry.js + manifest.json; bundles the recognizer dependency into src/pii-recognizers.js
│   ├── coverage.mjs         generates docs/COVERAGE.md from the registry
│   ├── noise.mjs            detector false-positive report over a seeded corpus (npm run noise)
│   └── chrome-pass.mjs      real-browser acceptance checks (Playwright)
├── src/
│   ├── background.js        config, device id, policy refresh, reporter, OCR routing
│   ├── content.js           paste / drop / file-input watcher
│   ├── detection.js         detection scope + result adapter for the recognizer package
│   ├── files.js             upload content extraction (text, PDF, Office)
│   ├── ocr.js               OCR client: pixel budget, image prep, transport
│   ├── ocr-host.js          OCR engine host (runs in the offscreen document)
│   ├── offscreen.html       the extension-owned page that owns the engine
│   ├── pdf-glue.mjs         pdf.js module bridge for the offscreen document
│   ├── pii-recognizers.js   generated from @saferouter/pii-recognizers — do not edit
│   ├── policy.js            policy model and merge rules
│   ├── events.js            metadata event envelope
│   ├── reporter.js          batched, bounded delivery
│   ├── registry.js          generated from registry/registry.json — do not edit
│   ├── options.html|js      settings
│   └── popup.html|js        status
├── vendor/ocr/              packaged Tesseract engine + English model + pdf.js (see vendor/ocr/VENDOR.md)
├── examples/collectors/     drop-in collector templates (local, Cloudflare Worker, n8n, SQL)
├── tests/                   node --test unit tests
├── test/
│   ├── e2e/                 Playwright end-to-end tests (npm run test:e2e)
│   └── fixtures/            scan fixtures (CCITT / JBIG2 PDFs)
├── docs/                    event schema, policy, enrollment, coverage, privacy, threat model
├── CHANGELOG.md
├── CONTRIBUTING.md
├── SECURITY.md
└── README.md
```

The registry is the source of truth for supported AI applications. The build
process generates the extension's site matches and the coverage matrix from
it.

---

## Contributing

Contributions are welcome. Useful areas include:

- Adding and maintaining AI applications in the registry.
- Improving PII detection and validation.
- Improving document and image inspection.
- Supporting additional event collectors and integrations.
- Improving browser compatibility.
- Improving test coverage and documentation.

The easiest first contribution is adding a supported AI application to the
registry. See [`CONTRIBUTING.md`](CONTRIBUTING.md) and
[`registry/README.md`](registry/README.md) for development and submission
guidelines.

---

## Security

Security issues should be reported privately rather than disclosed through
public issues.

Contact: contact@saferouter.in — see [`SECURITY.md`](SECURITY.md) for
reporting guidance.

## License

Apache License 2.0. See [`LICENSE`](LICENSE) and [`NOTICE`](NOTICE).

---

## Maintained by SafeRouter

Shadow AI Monitor is an independent open-source project maintained by
[SafeRouter](https://saferouter.in). It can be used, deployed and integrated
independently of SafeRouter's commercial products. The project is intended to
be useful as a standalone component in a broader open-source AI governance
ecosystem.
