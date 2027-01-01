# Changelog

Format roughly follows Keep a Changelog; dates are the commit dates.

## 0.8.0 — 2027-01-02

### Fixed

- **Secrets survive storage and crypto hiccups.** The token migration now
  strips plaintext from the readable overrides only after the sealed
  record is durably saved (a sealing failure keeps the plaintext — the
  stated fallback is real), and a sealed record that fails to open stays
  on disk for a later retry instead of being deleted (a transient
  IndexedDB error no longer destroys the secrets). The worker just runs
  without them meanwhile.
- **Reset clears the sealed tokens too.** The options page's Reset
  removes `policySecrets` alongside `policyOverrides` — previously the
  old tokens reappeared in the form and could authenticate the next
  endpoint the user saved.
- **A fully typed PDF with embedded rasters is not reported as partly
  read.** Stream dictionaries are checked before the coverage decision:
  raster XObjects (JPEG and friends) and metadata streams are not page
  content and were never going to yield text, so only genuinely unread
  page content counts.
- **An early paste can no longer pass under the wrong detection scope.**
  The cold-start harmless-paste path now waits for the detection
  settings to load (`SR.detectionReady()`): before them, a paste judged
  under the upgrade default could silently pass an off-default identifier
  (an SSN under a US-only scope). Everything fails closed until the
  settings arrive, then the queued submission is judged under the real
  scope.
- **A rotated token applies immediately.** The worker's storage listener
  rebuilds on `policySecrets` changes, not only on `policyOverrides` —
  previously a rotated token waited for the next worker restart.
- **The embedded-editor host attribution reads `ancestorOrigins` in the
  documented order.** Verified empirically (Chromium orders ancestors
  parent → top): the creator origin is the first candidate, so a nested
  editor can no longer be attributed to another site's rules.
- The managed-policy reporting suppression is documented: under managed
  policy, locally configured destinations and credentials are ignored
  (not merely outranked), so a managed deployment without an
  administrator-supplied endpoint runs local-only until one is pushed.
- **The recognizer bundle cannot silently drift from its pin.** The
  committed `src/pii-recognizers.js` is now checksum-pinned (the expected
  bundle SHA-256 is asserted in the wiring test and CI regenerates and
  diffs against the pinned dependency), so a stale or swapped installed
  copy fails the build instead of passing a comparison against itself.
  One commit in this series briefly carried a bundle generated from an
  uncommitted recognizer working tree; it is reverted here to the pinned
  revision's content.

- **Saving the options page no longer erases settings the form does not
  manage.** The save merges over the stored overrides instead of
  rebuilding them: `policyToken`, `refreshMinutes`, `reportVisits` and
  any other stored field survive, legacy plaintext tokens ride the merge
  into the sealed record, and a cleared token field clears the stored
  secret.
- **A harmless paste during the cold start is no longer cancelled.**
  Blocking is content-conditional, so a paste whose scan finds no
  identifier (and that is not oversize) can never need a policy decision:
  it now flows during the cold-start window instead of being stopped and
  recorded as blocked. Anything that could need enforcement (identifiers,
  oversize text, files) still fails closed with the retry notice.
- **Only trusted surfaces can discard held telemetry.** The
  `sam:discard-quarantine` message refuses senders with a tab (content
  scripts); the popup remains the only discard path.
- **The Cloudflare example collector refuses to run open.** Without
  `COLLECTOR_TOKEN` it answers 503 with configuration guidance, unless
  `COLLECTOR_ALLOW_OPEN=1` (or `true`) is set explicitly — a deliberate
  value, not any truthy string: env vars are strings, so `="false"` must
  not open the ingest.
- Removed the unused `unescapePdfString` helper from `files.js`.

- **Editors embedded in origin-less frames are monitored.** The manifest now
  carries `match_about_blank` and `match_origin_as_fallback`, and the content
  script attributes such frames to their creator origin (from
  `location.ancestorOrigins`) instead of a blank host. Verified end to end
  for `srcdoc` editors; script-populated `about:blank` frames depend on the
  Chromium injection window and are documented as such.
- **Padding a paste past the 1 MiB scan window is no longer a bypass.** The
  first 1 MiB is scanned (P3-5 stands), but an oversize submission is never
  silently allowed or audited: it is recorded and shown as **warned**
  whatever the policy says, the toast says only the first 1 MiB was
  checked, and the event's `bytes` describe the whole submission (they used
  to describe the truncated window).
- **The n8n example collector stores before it acknowledges.** A demo Code
  node appends each batch to the workflow's persistent static data ahead of
  the response node, so an acknowledged batch is never simply dropped; the
  acknowledgement reports the stored count.
- **Tokens and the device credential are sealed at rest.**
  `chrome.storage.local` is readable from content scripts, so the
  user-entered governance tokens and the device credential are now stored
  encrypted (AES-GCM, key in the extension origin's IndexedDB — an origin
  content scripts cannot reach), with a one-time migration for existing
  installs and a plaintext fallback when WebCrypto/IndexedDB is
  unavailable. "Tokens never leave the worker" is now precise: they never
  ride messages, and they never sit in readable plaintext at rest — the
  layer targets content-script reads; a compromised renderer remains
  outside it (documented in `src/secrets.js` and `docs/PRIVACY.md`).

- **Fresh installs now start on the scope the onboarding page promises.**
  The install hook writes the default configuration — India + Global,
  Recommended — from the same `SR.defaultDetectionConfig` model the
  settings page resolves with, only when no configuration exists, so a
  saved (or an upgrading user's implicit) scope is never overwritten.
  Previously a fresh install silently ran the pre-configuration full scope
  while onboarding claimed Recommended. Covered by an explicit
  install-vs-upgrade matrix in the service-worker tests and an e2e test
  that scans with the Recommended scope on a fresh profile.
- **Recommended profiles validate scope membership** exactly like Custom
  selections (existence and region ownership in the recognizer registry),
  so a curated list that drifts upstream is reported and dropped, never
  mis-scoped. Regions are now **derived from the recognizer registry**
  (`SR.knownRegions()`), so a region added upstream appears without a
  Monitor change; only display labels are local, with a code-fallback
  (`SR.regionLabel`) for unlabelled regions, and a region without a
  curated Recommended list falls back to the registry's high-sensitivity
  classes instead of silently detecting nothing.

### Added

- **User-configurable detection: choose regions and how deeply to look in
  each one** — the settings page gains a "What to detect" section derived
  entirely from the canonical recognizer registry. Regions (India, United
  States, Singapore, European Union, Global) can be combined freely, each
  with its own profile: **Recommended** (a high-confidence subset),
  **Comprehensive** (every class the region supports, with a
  false-positive caveat) or **Custom** (individual classes with
  plain-language names and descriptions). The effective scope is the union
  of the selected regions and Global classes, stored in
  `chrome.storage.local` as a separate `detectionConfig` key, applied live
  in content scripts, file inspection and OCR without a restart, and
  validated against the registry so unknown or foreign selections degrade
  gracefully instead of breaking detection. The upgrade default (and the
  fallback for a missing or malformed configuration) is the original full
  scope — Indian classes plus global email, payment card and date of
  birth — so an upgrade changes nothing until the user chooses.
- **First-run onboarding** — a plain-language screen on install: what is
  watched (paste, drag-and-drop and file uploads on registered AI sites),
  what is looked for, what happens on a detection, what stays local, that
  nothing is transmitted by default, that blocking is best-effort, and
  what the extension cannot see (typed text, voice, native apps, IDEs,
  APIs). Opens once, guarded by a storage flag.
- **Standalone clarity** — the popup now shows the active detection scope
  (classes and regions) and whether reporting is on or off, alongside the
  existing pipeline health; the settings page separates "What to detect"
  from "What happens when something is detected", explains the actions in
  plain words, and states that everything works without a backend.
- **Release packaging** — `npm run package` builds a reproducible,
  dependency-free zip (`dist/shadow-ai-monitor-<version>.zip`) containing
  exactly the files the extension needs to run; a non-developer can load
  it unpacked with no Node.js or build step. The manifest's referenced
  files are verified against the package list.

### Changed

- **Recognizer dependency refreshed to `be3ffc43f8aa24a0ca04ed4d69bffb55fd4ee626`**
  — closes the two detection gaps the previous pin documented: a card
  behind a *short* preceding number is found (short runs open mid-run
  candidate starts when the run cannot itself be a card — longer than 19
  digits, or led by a single-digit group — so `2 4111 1111 1111 1111`
  reports the card, while the legacy ABHA run keeps prefix-only
  candidates and a coincidental Luhn span cannot steal it), and an
  Aadhaar beside a phone word is reported whole regardless of which
  digit the run starts with (the enclosing run bounds, not the matched
  substring, drive the decline). The NANP phone shape now declines a
  bank-context run that holds more digits than the phone, matching the
  Indian mobile claims, so a US phone scope no longer splits an account
  run. Regression tests cover the cases through the Monitor's adapter;
  the bundle checksum was recomputed for the new pin.
- **Recognizer dependency refreshed to the `v0.5.0` release
  (`7e35b01e7de7a7bb75681ff7eeaf1d0a888900e2`)** — test and evaluation
  material only; the engine bundle is unchanged from the previous pin,
  so the checksum asserted below still applies.

### Fixed

- **An input-only site can no longer receive files ahead of a block.** The
  browser fires `input` before `change` for a file selection; only
  `change` was intercepted, so a page reading files in an `input` handler
  received them even under `uploadAction: block`. Both events are now
  intercepted with one handler and deduplicated by the selected File
  objects, and the paired event meets the same decision. Covered by unit
  tests and an end-to-end test with an `input`-only page.
- **Per-class upload escalation is recorded honestly.** When a
  block-level class turns up after the site already received the file
  (site action warn, per-class block), the input clearing is best-effort —
  the File objects may already be held — so the event and the toast now
  say **warned** with wording that says so, never "blocked". The
  synchronous upload-wide stop is unaffected and still records blocked.
  The delta addendum event's action changes from `blocked` to `warned`
  (no schema change; the action values are unchanged).
- **The OCR host is no longer stuck on the upgrade default.** An offscreen
  document has no `chrome.storage`, so its detection adapter could never
  read the user's configuration — a US/Singapore/EU user's scanned pages
  counted as clean and the PDF job stopped early, unread. The worker now
  hands the effective scope (canonical class ids) to the host with the
  job, and the host applies it before judging pages.
- **Partly read files no longer pose as fully scanned.** A PDF whose text
  was found but which also carries image-only or unreadable streams (a
  typed cover page over a scanned ID), and an Office document with a part
  skipped over the decompression cap (a large worksheet or shared-strings
  table), now count as not fully scanned (`unscannedFiles`) with the
  reason recorded in `skipped`. The text-extraction stream scanner also
  no longer mis-slices every stream after the first (`endstream`
  containment bug), so multi-stream PDFs are read completely.
- **A managed deployment's destinations and credentials are
  administrative.** Under managed policy a locally entered endpoint,
  shared token, enrollment token or enrollment URL can no longer fill a
  gap the managed document left — previously a monitored user with
  storage write access could point an administrator-issued enrollment
  token at an address of their choosing.
- **Recognizer dependency: the on-device engine is now consumed from
  `@saferouter/pii-recognizers`** — SafeRouter's canonical recognizer
  repository — **pinned to commit
  `26339893f1f1e9933c854cdee3c9dce077f65a07`** as a build-time Git
  dependency in `package.json`/`package-lock.json` (not an npm release).
  The vendored copy (`src/pii-classes.js`) and its sync script
  (`scripts/sync-pii.mjs`) are removed; `scripts/build.mjs` now copies the
  package's classic build into the generated `src/pii-recognizers.js`,
  which the manifest, the offscreen OCR document and the tests load as a
  local extension file. Recognition stays fully on-device and offline:
  no recognizer JavaScript is fetched at runtime. The CI vendoring diff is
  replaced by a generated-file currency check against the pinned commit.
- **Detection scope is explicit** (`src/detection.js`): the Monitor
  enables the Indian identifier classes plus the package's global email,
  payment-card and date-of-birth recognizers — the same 26 classes as
  before. Other regions (US, Singapore, EU) and the generic phone and IBAN
  recognizers ship in the package but stay disabled until widened
  deliberately. The adapter maps the package's renamed identifiers back to
  the Monitor's stable class names (`credit_card` → `creditcard`), so the
  event `classes` keys, `perClass` policy keys and the Collector contract
  are unchanged; DOB recognition now runs through the package's global DOB
  recognizer with the same class key (`dob`) and calendar validation.
  The count API the extension consumes is `SR.scanPII` (same return shape
  as the old `SR.countMatches`); span-level detection, strength semantics,
  context-required classes, negative-context disqualification and the
  Verhoeff/Luhn/mod-36 filters all come from the canonical package, whose
  own suite and noise corpora (imported from the pinned dependency, no
  longer vendored as a fixture) confirm identical detection parity.
- **Detector expanded to `pii-recognizers` `4cb4dd4`** (then vendored). The
  on-device engine grows from 14 to 26 identifier classes: it now also
  counts Passport, Voter ID (EPIC), driving licence, CIN, LLPIN, TAN, DIN,
  IEC, UTR, landline, ABHA address, PIN code, date of birth and heuristic
  names and addresses, alongside the existing PAN, Aadhaar, GSTIN, IFSC,
  UPI, mobile, ABHA, email, card and bank classes. They flow through the
  unchanged count-based `SR.countMatches` API into the existing event
  envelope and `perClass` policy, with no new fields sent off-device.
- **Fewer shape-only false positives.** Eight classes are context-required
  (`din`, `iec`, `utr`, `landline`, `pincode`, `dob`, `name`, `address`) and
  emit no count without a relevant keyword nearby; explicit non-PII labels
  (`Order ID`, `"ts":`, `SKU`, CSV headers) disqualify bank/mobile/IFSC/ABHA
  shapes, and a checksum-failing Aadhaar or card shape under its own label
  is no longer reinterpreted as a bank account. Strength now reflects
  context for the expanded classes; the count-oriented API, its return
  shape and all enforcement semantics are unchanged.
- Public `SR.REGEX` and `SR.RECOGNIZERS[*].regex` properties return fresh
  regex clones, so a consumer mutating `lastIndex` cannot affect detection.
  The span-level `SR.detect`/`SR.redact` and metadata registry from the
  library are vendored with it; the extension still uses counts only and
  never retains matched content.
- README reorganised for a public audience: what it monitors and does not,
  regional detection configuration, install/update without developer
  tools, standalone operation, privacy boundaries and known limitations;
  developer content is consolidated in its own section.
- The options page's per-class policy hint now points at the class names
  shown in the detection editor instead of duplicating the list.
- **Docs and settings list the full class set.** README and `docs/POLICY.md`
  describe the 26 classes and their validation/context rules, and the
  per-identifier override hint in the options page enumerates the accepted
  class keys.

## 0.7.0 — 2026-12-22

Recheck (2026-12-21) of the OCR feature branch (`686118d`): the upload
path and the OCR pipeline now report and enforce without unbounded waits.
A submission produces exactly one settled report — plus, only when a
block-level match is found after that report went out, one final addendum
carrying the delta counts (see below).

### Added

- **Scanned (image-only) PDFs are read on-device, page by page.** A PDF
  from which no text can be extracted is no longer given up as unscanned:
  the offscreen document renders its pages with the vendored pdf.js and
  OCRs them with the same engine images use, under a stopping rule that
  reads pages in order and stops at the first two consecutive pages with
  no identifiers, never past five pages of one document. A one-page
  scanned ID — the common case — is always read whole, and at least two
  pages of a multi-page document are read, so identifiers hidden behind a
  clean cover page are found. Each finished page is streamed to the
  content script the moment it is read — counted there and surfaced
  through the upload's progress callback, so a block-level identifier on
  page 1 is enforced while later pages are still being read, not when the
  job ends — and a job that dies mid-document (its liveness timeout, a
  tab closing) keeps the identifiers of every
  page actually read; the final reply only settles coverage bookkeeping,
  and pages the rule never reached keep the file counted in
  `unscannedFiles` with `scannedBytes` scaled to the fraction actually
  read. Encrypted PDFs remain unrenderable and unscanned. pdf.js 6.5.438
  is vendored with checksums (`vendor/ocr/VENDOR.md`), including its wasm
  image decoders (`jbig2.wasm` — CCITT-fax and JBIG2 — and `openjpeg.wasm`
  — JPEG-2000), the codecs office scanners emit; without them such pages
  rendered blank, which read as a clean scan. Nothing is fetched at
  runtime.

### Fixed

- **Events carry the shipped version.** `SR.VERSION` still said 0.6.0
  after the 0.6.1 bump, so every event's `agentVersion` — and the popup's
  version line — reported the wrong build. The version drift guard now
  covers all four declarations: `package.json` (authoritative), both
  manifests, and `SR.VERSION`.
- **Uploads are not held hostage by their scan.** The scan reads files one
  at a time and an image's OCR pass can run for tens of seconds, which
  used to delay the whole event and its warning. The site-level
  warn/block decision shows immediately, each upload runs under one
  overall scan budget of about ten seconds (`SR.UPLOAD_SCAN_BUDGET_MS`),
  whatever the scan has counted by the deadline is reported with the
  files it never reached counted `unscannedFiles`, and a page that closes
  earlier (`pagehide`) settles the same way at once — so a blocked upload
  is recorded even when the tab dies mid-scan.
- **Block rules apply to whatever the upload scan has found, as soon as
  it is found (recheck item 4).** Per-class block rules used to be judged
  only when the scan settled: a CSV beside a slow image escaped its block
  rule whenever the overall budget fired first. The scan's progress
  callback now applies the block to the counts found so far — the input
  is cleared the moment a block-level class appears — and the escalation
  gate no longer depends on how the report was settled (the budget and
  `pagehide` settle with the same rule). The report itself still goes out
  once, at the budget or earlier; the scan keeps running past it, and a
  block-level match found after the report still clears the input and is
  recorded as a **second and final event for that submission**, carrying
  only what the scan found after the first report: delta per-class
  counts, delta `scannedBytes` (the bytes scanned after the report — the
  first event already carried the bytes read by then), and
  `unscannedFiles` 0, because every file the scan had not reached by the
  report was already claimed by it (pending files are counted
  conservatively as unscanned, and a file's outcome never changes back) —
  so a collector summing events across one submission never double-counts
  identifiers, bytes, or files — except that `unscannedFiles` sums to an
  upper bound, not an exact total: a file the settled report counted
  unscanned because its scan was still running can finish scanned
  afterwards, and the addendum never corrects the count downwards.
  That is deliberate — under-coverage must stay visible, and
  over-counting unscanned work is the safe direction. The event carries
  the same `bytes` (the
  submission's file sizes, not a scan metric) and action
  `blocked`, and both events carry the same `submissionId` — minted when
  the submission began, next to each event's own `eventId` — so
  collectors aggregate, dedupe and correlate by
  `(deviceId, submissionId)` instead of ordering, which is fragile when
  uploads happen concurrently. Collectors: expect at most two `upload`
  events per submission, and treat the second one as an addendum to the
  first, not a second submission. The reference collector (pinned at
  `e63fc92`) validates, stores and indexes the field — a partial index
  on `(deviceId, submission_id)` — and carries it in `/api/events` and
  the CSV export; older collectors keep working (unknown fields are
  dropped, not rejected), and a stricter collector that rejects unknown
  fields can still ingest these events because every field the reporter
  emits is a named property of the contract schema (pinned by test).
- **The false-positive link can no longer be lost to a slow scan.** The
  decision toast is completed in place once the event exists (final
  counts and the contest link), but a scan longer than the toast's
  eight-second hide timer used to retire the toast before the update
  arrived, leaving the submission without its escape hatch. A toast
  retired by its own hide timer now comes back exactly once as this
  submission's completion — never as a bare re-warning, and never over
  another submission's toast (an escalation to block still always shows).
- **OCR jobs queue in the offscreen document (recheck item 2).** All tabs
  share one engine, but the content-script queue covers a single frame, so
  two tabs' jobs raced into the engine at once, a job's wait behind another
  tab counted against both the client (20 s) and host (30 s) limits, and a
  timed-out job's teardown disposed the shared engine under jobs that were
  still running or queued — whose own later timeouts then killed the
  replacement engine. The offscreen host now runs jobs one at a time in
  arrival order, each job's deadline is armed when the job starts (not when
  it was sent), and a failure disposes only the engine instance that job
  used.
- **The OCR idle alarm cannot fire mid-job (recheck item 3).** The
  ten-minute idle alarm was re-armed by whichever job finished last, so an
  alarm armed by an earlier job could close the offscreen document under a
  running one. A job start now clears the pending alarm and it is re-armed
  only when the last job finishes; the alarm handler also refuses to close
  while a job is running.
- **Vendored OCR assets document SHA-256 checksums** in
  `vendor/ocr/VENDOR.md`, so a refresh can be checked against what was
  reviewed.

Landscape review (2026-12-22, `docs/LANDSCAPE.md`), comparing this agent with
the two other OSS projects solving the same problem:

- **Optional device enrollment.** `governance.enrollmentToken` (managed or
  local) is exchanged once at `/enroll` for this browser profile's own
  device credential, which replaces the shared bearer token for events. The
  credential is bound to the event destination and the token generation:
  a destination change discards it (the old queue is quarantined as before),
  a revoked device is not silently re-enrolled under the same token, and a
  shared `governance.token` keeps working until enrollment succeeds. The
  enrollment token is never used as an event bearer and never enters the
  content-script policy cache. Contract: `docs/ENROLLMENT.md`; the
  reference collector implements the server half.
- **Daily update check.** A `sam-update-check` alarm calls
  `chrome.runtime.requestUpdateCheck()` so a running browser picks up a
  self-hosted release within a day instead of waiting for a restart.
- **Daily liveness heartbeat.** Once a day, and only when no event batch was
  delivered in the last 25 hours, the agent posts a zero-event batch with an
  optional `heartbeat` envelope field (device id, agent version, timestamp).
  It is not an event: every v1 collector already accepts an empty batch as a
  no-op and ignores unknown envelope fields, so it works against any backend;
  one that knows the field records last-seen even when nothing is pasted. The
  popup shows the last ping's outcome.
- **Drop-in collector examples** (`examples/collectors/`): a Cloudflare
  Worker that answers the v1 acknowledgement (and reports `storageFailed`
  rather than a false `accepted` when no sink is configured), an n8n workflow
  template, and PostgreSQL/DuckDB schema and rollup queries that aggregate a
  submission's delta addendum without double-counting `bytes`. All accept the
  heartbeat batch as a no-op.
- **Loopback http endpoints for local development.** The agent still refuses
  cleartext `http://` anywhere else, but `http://localhost` and
  `http://127.0.0.1` are accepted so the bundled local collector can be tried
  with one command. The rule is shared by the worker and the settings page
  (`SR.isEndpointUrl`), and the manifest asks for host access to those two
  origins only as an optional permission.
- **Deployment guide completed** with packing a self-hosted build (pinned
  key, stable id), hosting `updates.xml`, the `override_update_url` policy
  gotcha, rollback, end-to-end verification and browser support.
- **`docs/GOVERNANCE.md`**: the three-state decision model for
  exception requests (owner, review date, derived expiry, approval is not
  safety) that the collector and portal implement.
- **`docs/LANDSCAPE.md`**: what the two comparable projects do differently,
  what is worth adopting, what is deliberately not, and what is already
  ahead here.
- **Detector hygiene measured and documented**, with the corpus and the
  annotations living upstream in `pii-recognizers` (this repo vendors
  both via `scripts/sync-pii.mjs`). A seeded corpus, an `npm run noise`
  report and `tests/noise.test.mjs` pin the false-positive rates written next
  to the regexes in `src/pii-classes.js`, with per-class notes on what each
  rule deliberately does not match. The short version: `bank` claims every
  date-time and most 9+ digit runs but is always weak; `mobile` matches
  only 6-9-led 10-digit runs; `pan` is shape-only with a minority vouched
  strong; the card, Aadhaar and GSTIN check digits cut random shapes to
  ~10%, ~10% and ~3%. Prose, SVG path data, money amounts and IP addresses
  match nothing, and positive controls keep real identifiers detected.

## 0.6.1 — 2026-12-21

Full review follow-up: 1 high/medium batch of correctness, privacy and
delivery fixes across the extension, plus a coordinated contract update in
the reference collector (renamed `saferouter/shadow-ai-collector`).

### Changed

- **Delivery requires the collector JSON acknowledgement.** A `200` counts as
  delivery only with `content-type: application/json` and the ack object
  (`accepted`, `duplicates`, `invalid`, `storageFailed`, `errors`); redirects
  are rejected and HTML/empty/captive-portal 200s hold the batch and back off.
  After the retry budget a non-acknowledging endpoint pauses reporting (`ack`)
  and keeps the queue instead of dead-lettering events during an outage;
  network failures and redirects pause (`network`) the same way.
  `storageFailed` holds the batch for retry; `invalid` is a counted partial
  rejection. Collector `spec/` (README, OpenAPI, conformance suite) updated
  and pinned in CI alongside the E2E checkout.
- **Rate limits and server errors never dead-letter:** the collector's
  ingest token is fleet-wide, so a 429 (or a 5xx — a full disk surfacing
  as 500) is a transient endpoint state, not a verdict on the events:
  the batch is kept, retried after `Retry-After`, and reporting pauses
  with the queue intact at the retry budget (`server`) instead of being
  dropped. Only permanent payload rejections still dead-letter.
- **Block semantics documented and unified:** text blocking is
  content-conditional (detected identifier required); file blocking is
  upload-wide (`uploadAction`/site decision before content), with per-class
  escalation for file inputs. Local-only `audit` now degrades to `warn` like
  `allow`.
- **Registry is catalogue-only:** the unused `policy` field was removed from
  entries and schema; generated manifest patterns now include subdomains.
- **Managed-deployment provenance:** under managed policy, local
  `policyUrl`/`policyToken` are discarded; a managed-storage read failure
  fails closed with a `warn` floor; quarantine discard is hidden and refused.
- **File scanning:** line-aware PDF extraction (Flate content streams, TJ
  kerning; glyph-only extraction reported unscanned), OOXML shared-string
  index resolution and cell separation, scan-budget charging for files that
  yield no text.
- **Content script:** ignores synthetic (`isTrusted: false`) events; window
  capture listeners with immediate propagation stop; last composed policy
  cached for content scripts and hydrated at page load, with the rare
  still-earlier submission stopped, reported `blocked`, and answered with a
  visible retry message (never silently lost or mislabeled `warned`); 1 MiB
  paste scan cap; toast host recreated when removed; shadow-DOM file inputs
  hooked best-effort, including roots attached after their host and content
  added to a hooked root later (periodic sweep plus per-root observer).
- **Reporter/background:** endpoint-change handoff is atomic (no old queue to
  a new endpoint, no lost enqueues), identity-based batch removal,
  persisted auth/config pause, durability failures surfaced in health,
  single `mergeStored` on cold start, remote-policy URL+TTL freshness with
  attempts throttled per URL (a changed URL fetches immediately),
  incremental response caps, fetch timeouts, superseded-refresh discard,
  `refreshMinutes` honoured, serialized quarantine mutations with idempotent
  parking, stale remote errors cleared, options URL validation and stale
  host-permission revocation.
- **Docs** updated for the collector rename, delivery ack, block semantics,
  managed provenance, and coverage gaps (shadow DOM, `showOpenFilePicker`,
  PDF/Office extraction limits, synthetic events).

### Fixed

- **Recheck fixes (2026-12-21):** self-closing empty XLSX cells no longer
  swallow the following text cell; PDF text positioned piecewise on one
  baseline is joined instead of split; a failed quarantine pause clears once
  the destination matches the queue again; a token rotation while the worker
  was asleep clears the persisted auth pause via a stored token
  fingerprint; the reporter now actually enforces the JSON `content-type`
  acknowledgement.
- **Recheck follow-up (2026-12-21):** network failures and redirects (captive
  portals/SSO interceptions) retry and then pause with the queue kept instead
  of being dead-lettered; PDFs are scanned in both joined and
  column-separated variants with the higher per-class count kept, so table
  columns neither hide a PAN/email nor split piecewise-positioned glyphs;
  the shadow-root sweep is throttled to idle 10-second passes and prunes
  disconnected roots; startup stops no longer offer the false-positive
  contest link (distinguishing them by reason needs a collector schema
  field).
- **Recheck follow-up 2 (2026-12-21):** neighbouring number columns in PDFs
  can no longer fuse into one number (each positioned piece is its own scan
  unit, and the joined variant only glues pieces within about one font size
  of each other, so `98765` + `43210` in separate columns is not a mobile
  while numbers placed one digit at a time still match); late-attached
  shadow roots are discovered when the user clicks through them
  (`composedPath()`), so the upload control is hooked before a file can be
  picked without shortening the sweep interval.
- **Recheck follow-up 3 (2026-12-21):** PDF gap-rule refinements: a run of
  pieces shown without a positioning operator between them accumulates its
  estimated width (a later move is not judged against only the last piece),
  the gap counts in both directions, so right-to-left columns split like
  left-to-right ones, and consecutive moves with no text between them
  measure the total displacement from the last text, so two moves in a row
  still split columns.

## 0.6.0 — 2026-12-20

Two development lines merged: the v0.4.0/v0.5.0 roadmap work (combined-paste
scanning, Office documents, identity, e2e suite) and a same-day independent
security review of v0.3.1 with a real-Chrome acceptance pass
(`scripts/chrome-pass.mjs`, 19/19 automated checks) that found four more
defects no unit suite could see.

### Security

- **Optional per-origin site access** — the manifest carries no standing host
  permissions; the user grants access for the configured collector/policy
  origins at save time. Without a grant, delivery falls back to the collector's
  CORS headers (limited mode); with one, cross-origin delivery works against any
  collector (full mode). The popup shows which mode is active.
- **Cross-tenant queue isolation** — when the reporting destination moves to a
  different origin, events queued for the old destination are quarantined and
  never delivered to the new one; the popup offers an explicit discard, which is
  recorded. A token rotation on the same endpoint keeps the queue flowing.
- **Auth failures pause instead of destroying telemetry** — 401/403/404 pause
  reporting (popup shows `PAUSED` with the reason), keep the queue, and self-heal
  hourly. A token rotation clears the pause immediately. `Retry-After` (seconds
  or HTTP-date) is honoured, capped at an hour.
- **Queue-cap overflow is counted** — events dropped at the cap surface in the
  popup's dropped counter like every other loss.
- `optional_host_permissions` are https-only, matching the endpoint contract
  (http endpoints were never configurable).

### Fixed

- `managed-schema.json` no longer uses `additionalProperties` in any form —
  Chrome's schema validator rejected the boolean form (v0.5.0 fixed that part)
  and **also the schema-object form**; the attribute is gone entirely and a
  wiring test pins it. Found by loading the extension in a real browser: every
  release before this would have failed to install.
- A fresh site-access grant upgrades the recorded delivery mode immediately
  (`permissions.onAdded` was not wired).
- A failed enqueue-time delivery is recorded in the reporter health immediately —
  previously the popup could show nothing wrong for up to a minute.
- Exception-request events carry `relatedEventId` pointing at the contested
  event (introduced in 0.5.0; kept, with the appeal-link governance gating).

### Added in 0.5.0 (kept verbatim)

- DOCX/XLSX/PPTX upload scanning: minimal zip reader, central-directory walk,
  inflate under a decompression cap, text-node extraction (`w:t`, `v`, `a:t`)
  with XML entity decoding and space-joined adjacent nodes. Legacy .doc/.xls/.ppt
  stay size-only, honestly reported via `unscannedFiles`.
- Identity (`subject: {user, email}`) stamped onto every event from managed
  policy or the remote document — never from local overrides; caps 200/254.
- E2E suite (`test/e2e`, Playwright, 4 tests) running in CI as a second job.
- `docs/DEPLOYMENT.md` (force-install, managed policy examples, audit rollout)
  and `docs/THREAT-MODEL.md`.

### Added in 0.4.0 (kept verbatim)

- Combined pastes: a clipboard carrying files **and** text scans both — the
  text keeps its own policy decision. Drops stay files-or-text (a file drag
  exposes the local path as text; scanning it would report a filename).
- Honest scan coverage: `scannedBytes` is what the scan actually read;
  `unscannedFiles` counts text/PDF files that yielded nothing.
- Durable reporter state: the retry state (backoff deadline, attempt count,
  dropped total) persists with the queue; being offline defers without
  counting an attempt.
- The last good remote policy document is cached and composed from on restart.
- Vendored engine updated to library v0.3.0: interval-index span claiming
  (a 1.1 MB dense CSV went from ~29 s to ~130 ms) and lowercase IFSC is no
  longer counted strong.

## 0.3.1 — 2026-12-20

Cold-start races, queue wedging, a policy floor (independent policy sources
cannot loosen the managed-policy floor), and a quadratic email local-part scan
bound.

## 0.3.0 — 2026-12-19

Drag-text scanning, strength tiers, popup diagnostics, the exception-request
path; vendored PII implementation updated.

## 0.2.0 — 2026-12-19

On-device upload content scanning, including PDFs (contents are never
transmitted; only identifier counts are).

## 0.1.1 — 2026-12-19

Queue persistence across worker restarts, policy precedence, managed mode,
hardening.

## 0.1.0 — 2026-12-19

Initial release.
