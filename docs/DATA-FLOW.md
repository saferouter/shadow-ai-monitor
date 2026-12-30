# Data flow reference

This document maps what Shadow AI Monitor reads, where it is processed, what
is stored on the device, what can be transmitted, and when it is removed. It
describes the shipped extension (v0.8.0); see [`PRIVACY.md`](PRIVACY.md) for
the user-facing policy and [`EVENT-SCHEMA.md`](EVENT-SCHEMA.md) for the event
contract.

## Data categories

| Category | Processing location | Storage location | Transmission | Retention and deletion |
|---|---|---|---|---|
| Pasted or dragged text | Page content script (isolated world), in memory on the device | Not stored | Never transmitted as text; only derived class counts/sizes enter an event | Discarded immediately after counting; only the first 1 MiB of an oversize paste is scanned |
| Files dropped, pasted or selected (`<input type="file">`) | Page content script, in memory; text/PDF/Office extraction on-device under 5 MB per-submission and 256-file caps | Not stored | Never transmitted; only derived counts, byte sizes and scan coverage fields enter an event | Discarded after scanning; archives and unsupported binaries are size-only and counted as unscanned where applicable |
| Images and PDF raster (OCR) | Page content script prepares the image; the packaged Tesseract/pdf.js engine runs in an extension-owned offscreen document (`src/offscreen.html`), with no network access. Scanned PDF pages are rendered there page by page; a typed PDF page whose raster is more than decoration (a pasted scan, not a logo) is rendered and OCR'd there too | No image/text storage; the OCR engine and language data are static packaged assets | Never transmitted; only derived class counts and scan coverage fields enter an event | Image and recognized text are discarded after the job; raster classified as decoration is never rendered at all; the offscreen document is closed after 10 idle minutes |
| Detected identifier values | On-device recognizers (`@saferouter/pii-recognizers`, pinned and bundled) and policy engine in memory | Never stored | Never transmitted | Discarded with the inspected text/file; only class counts leave the scanner |
| Event metadata (site, app, type, action, per-class counts, strong counts, bytes, scan coverage, ids, timestamps, device id, agent version) | Built in the content script; managed by the service worker and reporter | `chrome.storage.local` (`eventQueue`, `eventQueue:quarantined`, `reporterMeta`) only when reporting is configured; local-only mode stores no events | Sent over HTTPS (or loopback HTTP for development) to the configured governance endpoint with a bearer credential, only when configured | Live queue capped at 500 (oldest overflow drops are counted); delivered batches are removed; destination-change quarantine capped at 500 and held until discarded (unmanaged) or removed with extension data (managed) |
| Administrator-assigned user identity (`subject.user`, `subject.email`) | Accepted only from managed policy or a fetched remote policy, attached to metadata events | Carried in the composed policy cache and queued/quarantined events when configured | Sent in metadata events to the configured governance endpoint when configured by an administrator | Follows the event queue/quarantine rules; never accepted from local overrides |
| Visit metadata (`type: "visit"`) | Content script creates one event per registry page load only when `reportVisits` is enabled (default off) | Same event queue/quarantine as submission metadata | Same configured governance endpoint as other metadata events; carries no identifier counts | Same queue/quarantine retention as other events |
| Daily liveness ping (device id, agent version, timestamp) | Service worker | `heartbeatHealth` status record locally | Empty-events batch with a `heartbeat` object to the configured event endpoint, at most about once a day when no batch was delivered | Status kept locally as latest result only; not queued |
| Device identifier | Generated randomly on first run in the service worker | `chrome.storage.local` (`deviceId`) | Sent in metadata events, heartbeats and enrollment requests | Removed with extension data on uninstall; no other device fingerprint is collected |
| Settings, policy, detection configuration and cached remote policy | Service worker / extension pages | `chrome.storage.local` (`policyOverrides`, `policySecrets`, `detectionConfig`, `policyCache`, `remotePolicyCache`, `lastPolicyAttempt`, `onboardedAt`, `deliveryMode`, health records, `quarantineStats`) | `policyOverrides`/settings are not transmitted; the service worker fetches the configured `policyUrl` (with optional `policyToken` bearer) | Settings persist until changed/reset; remote policy cache valid for 24 hours; reset removes policy overrides and sealed secrets; uninstall removes extension storage |
| Governance tokens and enrollment credential | Entered in the options page; sealed/unsealed by the service worker using WebCrypto AES-GCM | Ciphertext in `policySecrets` / `deviceCredential` in `chrome.storage.local`; AES key in extension-origin IndexedDB; plaintext fallback only if sealing is unavailable | Sent only as `Authorization: Bearer` to their respective configured endpoints (`token`/device credential to event endpoint, `enrollmentToken` only to enrollment URL, `policyToken` only to policy URL); never sent to content scripts or other hosts | Replaced on save/rotation; enrollment credential removed when the event destination changes; reset removes sealed secrets; uninstall clears storage and IndexedDB |
| Enrollment exchange | Service worker | Receives a per-profile credential and stores it sealed in `deviceCredential`; status in `enrollmentHealth` | `POST` to enrollment URL (`endpoint` origin + `/enroll` by default) carrying enrollment bearer, device id, platform and agent version | Credential discarded on destination change or expiry; refusal is not retried until token/destination changes |
| Pipeline diagnostics and logs | Service worker / popup | `reporterHealth`, `heartbeatHealth`, `enrollmentHealth`, `reporterMeta`, `deliveryMode`, `permissionHealth`, `quarantineStats` in local storage; popup displays them | Not transmitted; `console.warn` logs only a queue-persistence failure message without payload content | Latest status overwrites prior status; counters reset only when extension data is removed |

## Processing location

All content inspection happens on the user's device: the content script scans
paste/drop/upload text in memory, the recognizer package and policy engine run
locally, and the OCR/PDF engine runs in a packaged extension offscreen document
with no remote code or model fetches. No raw prompt, file, image, OCR text or
matched identifier value is sent to any server, including SafeRouter.

## Storage location

Local state lives in `chrome.storage.local` and, for the AES-GCM key that seals
governance tokens and the enrollment credential, in the extension origin's
IndexedDB. Content scripts receive a policy projection with tokens stripped
(`publicPolicy()`); the sealed records stay in extension storage. On browsers
where WebCrypto or IndexedDB is unavailable, the extension keeps secrets in
extension local storage rather than discarding them.

## Transmission

Transmission is off by default (local-only mode). When a governance endpoint is
configured by the user or an administrator, only metadata described in
[`EVENT-SCHEMA.md`](EVENT-SCHEMA.md) and the daily liveness ping are sent to
that configured destination. Enrollment requests go only to the configured or
derived enrollment URL and remote policy fetches only to the configured policy
URL. Optional host access is requested per configured origin and the extension
falls back to ordinary CORS when that permission is not granted. Installing or
updating the extension uses the browser's standard extension update mechanism;
the extension itself contains no analytics, telemetry or vendor phone-home.

## Retention and deletion

- The live event queue is capped at 500 events; overflow drops the oldest
  waiting event and increments a visible loss counter. Events are removed once
  acknowledged as stored by the collector (or permanently refused).
- Events stranded by a reporting-destination change move to a 500-event
  quarantine and are never sent to the new destination. In an unmanaged
  deployment the popup offers explicit discard, which records the discarded
  count; under managed policy the popup disables discard and the worker refuses
  it, so held events remain until extension data is removed.
- Settings, policy overrides and sealed secrets can be cleared from the options
  page (Reset) or by changing the fields; Reset also removes stale optional host
  permissions.
- Uninstalling the extension removes its storage, including IndexedDB.
  Retention on the governance collector is controlled by that collector's
  operator, not by the extension.
