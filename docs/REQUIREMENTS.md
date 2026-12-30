# Requirements

*Status: v0.1, 2026-12-19. Scope: the public Shadow AI Monitor (browser agent).*

## 1. Purpose

Give a person or a firm a working, privacy-preserving way to see when AI
services are being used to submit sensitive information, warn at the moment of
submission, optionally stop it, and report metadata to whatever governance
system they already run.

## 2. Users

| User | Need |
|---|---|
| Employee at a firm | A clear warning before sending client data to an AI site |
| Firm owner / compliance lead | Evidence of where AI is used, by site, without capturing content |
| Platform admin | A policy they can enforce, and an endpoint their system can consume |

## 3. Functional requirements

| ID | Requirement |
|---|---|
| FR-1 | The agent runs only on the AI services listed in the registry. |
| FR-2 | It acts on **submissions** (paste, file drop, file input), never on mere visits. |
| FR-3 | Pasted text is scanned on-device for the supported identifier classes; counts are per class, never the text. |
| FR-4 | A match produces an in-page warning. Policy may instead block, audit or allow. |
| FR-5 | Blocking prevents the submission (`preventDefault`, file input cleared). For text, `block` is content-conditional (applies when a governed identifier class is detected); for files, `uploadAction`/site block is upload-wide (decided before content, since drops cannot be withdrawn and selection may start an upload). A file input can additionally be escalated by per-class scan results. |
| FR-6 | Every handled submission produces one metadata event: site, app, type, action, class counts (with a strong-match subset), byte size, scanned-byte size for uploads, device id, agent version, timestamp. |
| FR-7 | Uploads are content-scanned on-device like pastes: text-like files, Office documents (DOCX/XLSX/PPTX) and best-effort PDF text up to 5 MB per submission (configurable off via `uploadScan`); other types stay size-only. PDF extraction handles FlateDecode content-stream text; an image-only/scanned PDF — or the pages without a text layer in a mixed typed+scanned PDF, without counting extracted typed pages twice (an identifier the OCR re-reads merges with its typed occurrence by identifier identity, one-to-one, and the strongest evidence of the two layers is kept — a weak extraction read promotes when the OCR saw context, and strength marks shape-plus-context confidence, never verification or proof of authenticity) — is rendered with the vendored pdf.js in the offscreen document and OCR'd page by page under a stopping rule — pages are read in order and the scan stops at the first two consecutive identifier-free OCR pages; the engine reads at most five pages of one document, a budget on engine-read pages rather than a position cap, so a typed report forty pages long can still have its one scanned page inspected (a one-page scan is read whole; at least two pages of a multi-page document are read, so identifiers behind a clean cover page are found) — and pages the rule never reached are reported (the file stays in `unscannedFiles`, `scannedBytes` scales to the pages read). A typed page is not read as fully covered just because its text layer extracted: the page's raster is classified from the operator list against the visible page rect (the crop box a viewer displays), and only a provably decoration-sized raster — small in drawn area and bitmap size alike, measurable, clipped to the page, with overlaps counted once and non-finite geometry failing toward content — lets the text layer stand. A pasted scan on a typed page is OCR'd like any scanned page; raster that cannot be measured fails toward OCR; skipped decoration logos are counted in the scan's skipped reasons, never silent. Raster the host detected but could not inspect (the engine budget spent on it, or the post-stop coverage walk stopped at content) is likewise recorded in the skipped reasons and keeps the file in `unscannedFiles` rather than riding home on a clean verdict. Each finished page is streamed back to the content script as it is read and surfaced through the upload's progress callback, so a scan cut short keeps the identifiers of every page actually read and a block-level match on an early page is enforced while later pages are still being read. The pdf.js wasm image decoders (CCITT fax, JBIG2, JPEG-2000) are vendored: without them scanned pages render blank and read as clean. Encrypted or glyph-only PDFs yield nothing and are reported via `unscannedFiles`/`scannedBytes` rather than claimed as scanned. Files pasted from the clipboard follow the drop rules. A drop or paste cannot be withdrawn after the fact, so its block decision is size-only and its scan only enriches the report; a file input is blocked on the per-class decision wherever it is judged — mid-scan as soon as a block-level class is found (per page for a scanned PDF), or at the budget/`pagehide` settlement with what is known, and if a block-level match only turns up after the submission was reported, the input is still cleared and a second, final event records the newly found identifiers (delta per-class counts and delta `scannedBytes`, `unscannedFiles` 0 since the first event already claimed the files it could not scan, action `blocked`, same `bytes`; at most two `upload` events per submission, both carrying the same `submissionId` minted when the submission began, each with its own `eventId`). The site-level warn/block decision is shown and the event's overall scan is bounded (about ten seconds per submission): files the scan never reached — the budget expired, or the page closed mid-scan — are counted `unscannedFiles`, never left unreported; the figure is an upper bound as of its report and is never corrected downwards if a still-running file finishes scanned afterwards (over-counting unscanned work is the safe direction; per-class counts and `scannedBytes` are exact). |
| FR-8 | If a governance endpoint is configured, events are batched and delivered with a bearer token and bounded retry. Delivery requires the collector's JSON acknowledgement (`content-type: application/json` with `accepted` and the ack fields); redirects are rejected and a non-JSON/HTML 200 is held and retried, not treated as delivered. |
| FR-9 | If no governance endpoint is configured, the agent is local-only and must never silently allow or silently audit a sensitive submission: `allow` and `audit` degrade to `warn`. |
| FR-10 | Policy is configurable locally (default, upload, per-site, per-class, upload scan) and can be merged from managed policy or an optional remote policy URL. Under managed policy, local `policyUrl`/`policyToken` are not accepted as a policy source (provenance); an unreadable managed source fails closed with a warn floor. |
| FR-11 | The strictest applicable rule wins between site, class and default. |
| FR-12 | A PII-rewrite hook may be attached by a downstream build; the public build ships no rewriting. |
| FR-13 | The registry is data: `npm run build` generates the extension's matches from it. |
| FR-14 | A warned or blocked employee can contest the flag with one click ("Report a false positive"); the request is a metadata-only `exception-request` event in the same stream. |
| FR-15 | Managed and remote policy are a floor: once an administrative source exists, nothing above it can loosen an action — the strictest value wins per field, and local overrides cannot carve exceptions. A managed-deployment read failure keeps the last known managed policy or imposes a warn floor, and quarantine discard is refused under managed policy. |

## 4. Non-functional requirements

| ID | Requirement |
|---|---|
| NF-1 | No prompt, file or matched text is stored or transmitted. There is no field for it in the event schema. |
| NF-2 | No third-party services. Only the configured governance endpoint receives data. |
| NF-3 | Detection stays on-device and under 10 ms for a typical paste (regex + check digit). |
| NF-4 | MV3, Chrome 120+, no remote code. |
| NF-5 | The agent never breaks the host page; all page interactions are wrapped. |
| NF-6 | Local-only mode works with zero configuration. |
| NF-7 | The registry is schema-validated and reviewed per app. |

## 5. Acceptance criteria (v0.1)

- Pasting a Verhoeff-valid Aadhaar on a registry site shows a warning and records
  one `warned` event.
- With `defaultAction: block`, the paste is prevented and the event says
  `blocked`.
- With no endpoint configured, the warning still appears.
- Events posted to a test endpoint match `docs/EVENT-SCHEMA.md`.
- `npm run build` regenerates `manifest.json` and `src/registry.js` from the
  registry, and `npm test` passes.

---

Maintained by [SafeRouter](https://saferouter.in).
