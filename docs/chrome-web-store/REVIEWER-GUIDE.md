# Reviewer test guide

*For Chrome Web Store reviewers and release testers. Use **synthetic test
data only** — never real personal, customer or confidential information. The
identifiers below are dummy test values designed for this purpose.*

## 1. Load the extension from the release artifact (unpacked)

The store artifact is `dist/shadow-ai-monitor-0.8.0.zip` (built with
`npm ci && npm run build && npm run package`; `manifest.json` is at the ZIP
root, no build step is needed on the reviewer's machine).

1. Unzip the artifact into an empty folder.
2. Open `chrome://extensions` in Chrome/Edge 120+.
3. Turn on **Developer mode**, click **Load unpacked**, and select the
   unzipped folder.
4. Confirm the extension card shows **Shadow AI Monitor 0.8.0**, no errors, and
   the details page lists permissions only as described in
   `docs/PERMISSIONS.md` / `STORE-LISTING.md`: `storage`, `alarms`, `offscreen`,
   content-script site access for the 28 registered AI sites, and optional host
   permissions (not granted at install).
5. Open the extension. The plain-language onboarding page opens once; confirm
   it explains what is watched, on-device processing, what can leave, and
   best-effort blocking. Click **Get started**.

## 2. Fresh-install detection profile and popup

1. Open the toolbar popup. Confirm the mode is **local** and reporting is
   **off (local-only)**; the scope should show **India + Global (Recommended)**
   with the expected number of identifier classes.
2. Open **Open settings** and confirm the detection UI shows India selected
   with **Recommended**, Global checked, and no governance endpoint configured.
3. Optional: change a region/profile, save, and confirm the popup scope updates
   immediately without reloading the extension. Reset it afterwards.

## 3. Local-only detection (no network)

With no governance endpoint configured, the extension must never send
anything. You can confirm this in the extension service worker DevTools
network panel or a proxy: there should be no reporting requests.

1. Open a supported AI site, for example `https://chatgpt.com/` in a test
   profile (no real account or data needed; a test chat composer is enough).
2. Paste synthetic text containing test identifiers, for example:
   `Test customer PAN ABCDE1234F, Aadhaar 2345 6789 0124 and email
   reviewer@example.com`.
3. Expect an in-page Shadow AI Monitor warning toast on submission; the
   default action is **warn** (and record only if reporting is configured).
4. Open the popup: queue should show local-only / nothing transmitted.
   No prompt text or matched values should appear anywhere in extension
   storage or messages — only per-class counts would exist when reporting is
   configured.

### Blocking (content-conditional paste)

1. In settings, set **Default action** to **Block the submission** (or add a
   per-class block for `pan`), then Save.
2. Paste the same synthetic text into the composer. The paste should be
   prevented and a red block toast shown.
3. Return the action to **Warn and record** afterwards. Blocking is best-effort
   browser-side enforcement, not a network boundary.

## 4. File upload and drag-delivery

Create a dummy text file (for example `synthetic-review.txt`) containing only
synthetic data such as `PAN ABCDE1234F` and `reviewer@example.com`.

1. **File upload:** use the AI site's file input / attachment picker to select
   the dummy file. Expect an upload warning toast (default `uploadAction` is
   warn) and, when reporting is later configured, an `upload` event with
   per-class counts and sizes; the file content is never stored or transmitted.
2. **Drag-and-drop:** drag the dummy file from the desktop onto the page's
   drop zone/composer. Expect a `drop` warning event/toast.
3. Optional enforcement check: set **File drop / upload** to **Block the
   upload** and repeat. The upload is stopped before content is read — this is
   the reliable upload-wide path. Per-class upload blocks are best-effort
   because scanning happens after selection; a site that uploads instantly may
   already hold the file (the extension reports that as warned, never
   blocked).
4. Optional image check: upload a synthetic image containing dummy text (no
   real data). The packaged Tesseract OCR engine runs in the offscreen document
   and warns on synthetic identifiers; confirm DevTools shows no network
   requests for OCR assets.

## 5. Optional collector reporting and permission behaviour

Reporting is optional and metadata-only. You can use any HTTPS test endpoint
or a local HTTPS stub. A minimal stub must answer `POST` with `200`,
`Content-Type: application/json`, and the acknowledgement body
`{"accepted":1,"duplicates":0,"invalid":0,"storageFailed":0,"errors":[]}`
(for preflight, allow CORS headers if testing limited mode).

1. Start a local HTTPS stub on `https://localhost:8443/events` (self-signed
   certificate; launch the test browser with `--ignore-certificate-errors` or
   trust it in the test profile). Ensure its CORS headers are permissive if
   you want to test limited mode; also test a version that sends **no** CORS
   headers for full mode.
2. Open **Settings → Governance system (optional)**, enter the event endpoint
   `https://localhost:8443/events`, optionally a bearer token, and click
   **Save policy & governance**.
3. Chrome prompts for site access. Confirm the prompt is for the configured
   destination only (`localhost:8443`), not blanket access.
   - **Deny the permission:** the save still succeeds; local detection and
     warnings keep working. The popup shows **Site access: limited** and
     delivery still works against the CORS-permissive stub (ordinary CORS
     fallback). Confirm the extension does not break local-only behaviour.
   - Click **Grant site access** and allow the prompt: the popup shows **Site
     access: full**. Delivery now works even against the stub that sends no
     CORS headers.
4. Paste synthetic identifiers on the supported site. Open the popup, click
   **Send queued events now** if needed, and inspect the stub body. Confirm the
   event contains only metadata: `schemaVersion`, `eventId`, `ts`, `site`,
   `app`, `type`, `action`, `classes` (counts such as `{"pan":1,"aadhaar":1,
   "email":1}`), total/strong counts, `bytes`, optional scan coverage fields,
   `submissionId`/`relatedEventId` where applicable, `deviceId`,
   `agentVersion` — and **no prompt, file contents, OCR text or matched
   values**.
5. **Stale-permission revocation:** change the endpoint to a different origin
   (for example `https://localhost:8444/events`) and Save/Grant. Confirm via
   `chrome://extensions` → Details → Site access (or the worker's
   `chrome.permissions.getAll()`) that the old origin is no longer granted.
   Clear the endpoint and Save: the popup returns to local-only, nothing is
   transmitted, and optional collector access is revoked. Revoking permission
   manually in extension details downgrades the popup to **limited** without
   stopping local detection. If Chrome refuses a stale-origin revocation, the
   settings status and the popup's **Site access cleanup** row report the
   failure rather than claiming success; required AI-site content-script
   access and AI-site warnings keep working throughout.

## 6. Privacy spot checks

- Inspect `chrome.storage.local` from the service worker console
  (`chrome.storage.local.get(null)`): confirm no prompt/file/matched text is
  present; tokens/credentials are sealed objects (`{v:1, iv, ct}`), not
  plaintext, on a normal Chrome profile.
- Change the reporting destination while an event is stranded in the queue:
  the old event must be held in quarantine (popup shows **Held events**) and
  never delivered to the new destination. **Discard held events** clears it in
  an unmanaged profile.
- Enable `reportVisits: true` only via managed/remote policy if testing that
  path; confirm a visit event carries no identifier counts.
- Uninstall the extension and confirm local storage is removed.

## Reporting issues

Use synthetic data only in any report. Security issues: see `SECURITY.md`;
do not include real customer data in public issues.
