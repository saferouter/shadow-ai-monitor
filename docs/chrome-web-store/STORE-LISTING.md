# Chrome Web Store listing draft

*Draft for review. Version 0.8.0. Nothing in this file has been submitted or
published. The published legal privacy policy is
<https://saferouter.in/privacy.html> — the URL to use for the store's
Privacy policy URL field; `docs/PRIVACY.md` in this repository is the
extension's in-product privacy documentation, not the legal policy. The
Chrome Web Store data-practices declarations still require completion and
founder/legal approval.*

## Short description

Warns before sensitive data is pasted or uploaded to supported AI sites;
local-only detection, optional metadata reporting.

## Full description

Shadow AI Monitor helps people and organisations see and control sensitive
information shared with browser-based AI applications. It runs on a curated
list of supported AI sites, inspects paste, drag-and-drop and file-selection
submissions on the device, counts configured identifier classes, and warns,
records or blocks according to the policy you or your administrator choose.

It works on its own: no account, server or configuration is required.
Install it and it warns on sensitive submissions on supported AI sites using a
recommended detection set for India and Global identifiers, with optional
profiles for the United States, Singapore and the European Union.

Key capabilities:

- **On-device inspection** of pasted/dropped text, text-like uploads, PDFs,
  Office documents and images (local OCR for images and scanned PDFs). Content
  and matched values are discarded after counting and are never transmitted.
- **Configurable detection scope** by region and profile (Recommended,
  Comprehensive or Custom), with plain-language identifier descriptions.
- **Policy actions** — allow, record silently (audit), warn, or block — with
  optional per-site and per-identifier overrides. Blocking is best-effort
  browser-side enforcement, not a network boundary.
- **Optional governance reporting** — metadata-only JSON events (site, app,
  submission type, action, per-class counts, sizes, timestamp, random device
  id, agent version) to any HTTPS collector you or your organisation configure,
  with optional remote policy and device enrollment. Reporting is off by
  default and can carry visit metadata only when an administrator enables it.
- **Administrator controls** via Chrome managed storage for policy and
  reporting destinations, with local settings remaining user-controlled for
  what to detect.

Shadow AI Monitor does not read typed text, capture keystrokes, monitor native
apps, IDEs or direct API traffic, or inspect AI sites outside the registry.
See the known limitations below.

## Single-purpose statement

Shadow AI Monitor helps people identify and control sensitive information
shared with supported browser-based AI applications by inspecting supported
submissions locally and applying user- or organisation-configured warnings and
policies.

## Permission justification

| Permission / access | Why it is justified |
|---|---|
| `storage` | Stores the user's detection configuration, policy overrides, random device identifier, optional governance tokens (sealed with AES-GCM), queued metadata events and local pipeline diagnostics. Administrator policy is read from `chrome.storage.managed`. |
| `alarms` | Manifest V3 service workers are suspended; alarms wake the worker to flush queued metadata, refresh remote policy, check for updates, send the optional daily liveness ping and close the idle OCR document. |
| `offscreen` | Owns the packaged on-device Tesseract/pdf.js OCR engine in an extension page. Created only for an image or scanned-PDF submission and closed after 10 idle minutes; loads no remote code and makes no network requests. |
| Host access on supported AI sites (`content_scripts` matches for the 28 registry apps and subdomains) | Required to observe paste, drop and file-selection submission events on those sites only. No standing host permissions and no access to other websites. |
| Optional host permissions `https://*/*`, `http://localhost/*`, `http://127.0.0.1/*` | Ceiling declarations so the user can grant access to **any** governance endpoint they configure (self-hosted or third-party collector, remote policy URL, enrollment URL). No optional host permission is granted at install; at runtime the extension requests only the specific configured origin(s), and revokes stale origins when the endpoint changes or reporting is disabled. Plain HTTP is accepted only for loopback development endpoints. |

No `tabs`, `webRequest`, `scripting`, clipboard-read or download permissions
are requested. Optional site access is denied safely: local detection and
warnings continue, and reporting falls back to ordinary CORS (limited mode),
which the popup displays.

## Privacy and data use

- **No sale or developer collection:** the extension contains no analytics,
  crash reporting, advertising or vendor telemetry. It does not send data to
  SafeRouter by default.
- **Local-only by default:** detection, warnings and blocking work with no
  server. Prompt text, uploaded file contents, OCR text and matched identifier
  values are processed in memory on the device and discarded; they are never
  stored or transmitted.
- **Optional metadata reporting:** only if a governance endpoint is configured
  does the extension transmit metadata events to that configured endpoint over
  HTTPS (or loopback HTTP for local development). Fields are site, app,
  submission type, action, per-class identifier counts (never values), byte
  size and scan coverage, identifiers, timestamp, random device id, agent
  version, and an administrator-assigned identity if configured. A daily
  liveness ping carries only device id, agent version and timestamp. Enrollment
  and remote-policy requests go only to their configured destinations.
- **Visit reporting off by default:** if an administrator enables
  `reportVisits`, one metadata-only visit event is sent per supported-site page
  load, with no identifier counts and no browsing history outside the registry
  sites.
- **Local storage and retention:** settings, random device id, sealed tokens /
  enrollment credential, queued events (up to 500), quarantine on destination
  change (up to 500) and latest diagnostics are stored locally; uninstalling
  removes this local data. Collector-side retention is controlled by the
  operator of the configured collector.
- **Disclosures:** the onboarding screen and settings explain what is scanned,
  what stays local, what can be reported and that blocking is best-effort.
  See the published legal privacy policy at
  <https://saferouter.in/privacy.html> (`docs/PRIVACY.md` is the extension's
  in-product privacy documentation, not the legal policy) and
  `docs/DATA-FLOW.md` for the technical data-flow reference.

The Chrome Web Store data-practices form must still be completed to match
these statements and the published legal policy at
<https://saferouter.in/privacy.html>; completing it, and founder/legal
sign-off on the declarations, are required before submission.

## Supported AI applications

The extension injects only on these 28 registry applications and their
subdomains (v0.8 registry):

- ChatGPT (`chatgpt.com`)
- Google Gemini (`gemini.google.com`)
- Claude (`claude.ai`)
- Microsoft Copilot (`copilot.microsoft.com`)
- Perplexity (`www.perplexity.ai`)
- DeepSeek (`chat.deepseek.com`)
- Grok (`grok.com`)
- Meta AI (`www.meta.ai`)
- Mistral Le Chat (`chat.mistral.ai`)
- Poe (`poe.com`)
- Kimi (`www.kimi.com`)
- Qwen Chat (`chat.qwen.ai`)
- Z.ai / GLM (`chat.z.ai`)
- You.com (`you.com`)
- HuggingChat (`huggingface.co`)
- Duck.ai (`duck.ai`)
- Character.AI (`character.ai`)
- ChatPDF (`www.chatpdf.com`)
- NotebookLM (`notebooklm.google.com`)
- Google AI Studio (`aistudio.google.com`)
- Notion AI (`www.notion.so`)
- Canva AI (`www.canva.com`)
- Gamma (`gamma.app`)
- Blackbox AI (`www.blackbox.ai`)
- Cursor (`www.cursor.com`)
- Replit (`replit.com`)
- Writesonic (`writesonic.com`)
- Grammarly (`app.grammarly.com`)

## Known limitations

- **Typed text is not captured by design.** Only browser-trusted paste, drop
  and file-selection events are inspected; no keystrokes or input-field
  listeners are used. Voice input, native desktop/mobile apps, IDE
  integrations, server-side connectors and direct API calls are not covered.
- **Registry-only.** AI sites not on the list are not instrumented. A site
  can be added through a reviewed registry update.
- **Blocking is best-effort.** A page's own listener can still read an event;
  sites that upload immediately on file selection may already hold the file
  before an on-device scan finishes. There is no network-level blocking.
- **Bounded inspection.** Text scan cap is 1 MiB per paste; file scan cap is
  5 MB per submission and 256 files; OCR uses a pixel budget (max 1600 px
  long side, 16 MP guard); PDF/Office extraction is best-effort and unscanned
  or partially read files are reported via coverage fields, never silently
  called clean.
- **Detection is statistical.** Recognizers are pattern/checksum/context
  based and can produce false positives or false negatives; they are not
  complete endpoint DLP.
- **Visit reporting** is once per content-script load, off by default, and
  does not follow single-page-app route changes.
- **Chromium only.** Chrome and Edge (Chromium) 120+; Firefox and Safari are
  not supported.
- **Custom JavaScript file pickers / programmatic uploads** and some
  closed-shadow-root inputs are not observed.

## Installation and first run

1. Install from the Chrome Web Store (or load the unpacked release zip from
   `dist/shadow-ai-monitor-0.8.0.zip` for review/testing).
2. A first-run onboarding page explains what is watched, what is stored
   locally, what can be reported, and that blocking is best-effort. Click
   **Get started** or **Choose regions & identifiers**.
3. Fresh installs start local-only with **India + Global (Recommended)**.
   Nothing leaves the browser until a governance endpoint is configured.
4. Open the toolbar popup to see active detection scope, reporting state and
   queue/site-access diagnostics. Open **Settings** to change regions,
   per-site/class actions, upload scanning, or optional governance endpoints.
5. To enable reporting, configure an event endpoint (HTTPS, or HTTP on
   loopback for development) and optional token/enrollment/remote-policy
   fields, then Save. The browser asks for site access only to those configured
   origins; declining keeps local detection working in limited CORS mode.

## Reviewer test instructions

Use synthetic test data only (for example the test PAN `ABCDE1234F`, a
synthetic valid Aadhaar such as `2345 6789 0124`, and `test@example.com`).
Detailed steps are in `docs/chrome-web-store/REVIEWER-GUIDE.md`; the short
version:

1. Build/load the unpacked extension from the release zip (or this repository)
   in a clean Chromium profile; verify the onboarding page appears once.
2. Open a supported AI site (for example chatgpt.com in a test profile),
   confirm the popup shows detection scope and **local-only** reporting.
3. Paste synthetic identifiers into a supported composer and confirm the
   warning toast appears. Configure a block action and confirm the paste is
   prevented. Test a synthetic file upload and drag-and-drop upload, and
   confirm warnings/blocks.
4. With no endpoint configured, confirm no network requests originate from the
   extension service worker.
5. Optionally configure a local HTTPS collector endpoint; confirm the
   permission prompt is for that origin only, accept the full-mode prompt or
   deny it, and confirm the popup reports `full` or `limited` respectively and
   that a synthetic event reaches the collector with counts only (no content).
   Revoke/change the endpoint and confirm stale site access is removed.
6. Confirm local-only detection continues after denying permission.

## Release notes

Version 0.8.0 (unreleased; version unchanged by this release audit):

- Preserves local-only detection/warnings and metadata-only event contract.
- Hardened secrets handling (sealed tokens/credential at rest, non-destructive
  fallback on sealing/open failure, reset clears sealed tokens).
- Origin-specific optional host permission flow: requests only configured
  governance origins, revokes stale origins on destination change or disable,
  and degrades safely to limited CORS/local-only mode on denial.
- Release packaging hygiene: no Markdown docs or source maps in the store zip;
  bundle checksum and recognizer pin checks in the release test suite.
- Documentation: data-flow reference, permission audit, store listing and
  reviewer guide, and proposed privacy-policy update for review.
