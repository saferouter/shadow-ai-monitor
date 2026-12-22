# Deployment guide

Shadow AI Monitor is a Chrome/Edge (Chromium) extension for managed devices.
This is the shortest path from zero to a monitored pilot, in audit mode first.

## 1. Roll out in audit mode first

Start with the default policy (`warn` on every submission, no blocking) and an
endpoint that receives events. For two to four weeks, look at the reports
before turning anything into a block: the false-positive rate you see in
audit mode is the resistance you will meet when you start blocking.

## 2. Force-install

**Google Workspace:**

1. Upload the extension (a packed `.crx` or via the Chrome Web Store) and note
   its ID.
2. Admin console → Chrome → Apps & extensions → Users & browsers → add the
   extension by ID, installation policy **Force installed**.
3. Scope it to the OU that needs monitoring. Unmanaged devices and other
   browsers are out of scope by construction — see the threat model.

**Microsoft Intune / Edge:**

1. Intune → Devices → Configuration profiles → New → Windows 10+ →
   Templates → Administrative templates → Microsoft Edge → Extensions.
2. Set `ExtensionInstallForcelist` to
   `extension-id;https://update.url/manifest.xml` (or the Web Store form)
   for the target groups.

**Self-hosted (no Web Store):** the update URL above serves a CRX; admins
familiar with `ExtensionInstallForcelist` can pin a private build. The ID is
derived from the signing key, so keep the key stable across releases. See
[7. Pack and host a self-hosted build](#7-pack-and-host-a-self-hosted-build).

## 3. Push managed policy

`chrome.storage.managed` is the administrative source. With Google Workspace:
Admin console → Chrome → Settings → Users & browsers → **Managed browser
settings** (policy JSON), scoped to the same OU. With Intune: the ADMX-backed
`ManagedSettings`/custom OMA-URI path for the extension key.

Minimal observe-everything policy with your own collector:

```json
{
  "governance": {
    "endpoint": "https://collector.corp.example/events",
    "token": "rotate-me-regularly"
  }
}
```

Everything else stays at its default (`warn` on submissions, uploads scanned
on-device, no blocking). A stricter example:

```json
{
  "defaultAction": "warn",
  "perClass": { "aadhaar": "block", "creditcard": "block" },
  "uploadAction": "warn",
  "governance": {
    "endpoint": "https://collector.corp.example/events",
    "token": "…"
  },
  "subject": { "user": "priya.sharma", "email": "priya@corp.example" }
}
```

Notes:

- `subject` is per-OU: set the OU's value so events map to people, not just
  device ids. It cannot be set by the user (see docs/POLICY.md).
- Policy changes take effect without a restart; the agent re-reads them and
  re-fetches a remote document (if `governance.policyUrl` is set) on its
  `refreshMinutes` cadence. Under managed policy the local `policyUrl` and
  `policyToken` fields are ignored (the managed policy is the administrative
  provenance); put `policyUrl` in managed policy if you need a remote policy
  document.
- Events queued for a previous destination are quarantined, never sent. In a
  managed deployment the popup does not offer discard and the background
  refuses it, so a monitored user cannot erase held telemetry.
- Enrollment is optional: pushing `governance.enrollmentToken` (and, if the
  service is not at the endpoint origin, `governance.enrollmentUrl`) exchanges
  the token once for this browser profile's own revocable credential. The
  shared `governance.token` keeps working until enrollment succeeds. See
  `docs/ENROLLMENT.md`; the collector must implement the server half.
- The full key reference is `managed-schema.json` and docs/POLICY.md.

## 4. Run a collector

The events are metadata only (no content), but they are useless in a pile.
The reference collector — a zero-dependency Node service with SQLite and a
dashboard — is the `saferouter/shadow-ai-collector` repository; the same repo carries
the v1 ingest contract (`spec/`) and a black-box conformance suite any
collector implementation can be certified with. If you run nothing yet, any
endpoint that stores the batches will do:

```bash
SAM_TOKEN=change-me node server.js   # http://localhost:8787
```

Point `governance.endpoint` at `https://<collector-host>/events` (put real
TLS in front — a reverse proxy is enough). The extension refuses an
`http://` endpoint except on loopback (`localhost`, `127.0.0.1`), which is
accepted for local development only.

The endpoint must speak the v1 ingest contract: accept
`POST { schemaVersion, events: [...] }` with a bearer token and answer `200`
with `content-type: application/json` and the acknowledgement object
(`accepted`, `duplicates`, `invalid`, `storageFailed`, `errors`). A plain
webhook that returns an empty/HTML 200 (or any non-JSON body, such as a
captive portal or SSO login page) is **not** a valid governed collector: the
agent holds the batch and retries with backoff, and redirects are rejected.
The format is documented in docs/EVENT-SCHEMA.md and the collector's `spec/`,
and OCSF-shaped export is available from the collector.

## 5. Verify

1. Open a monitored site (any in the [registry](../registry/registry.json)).
2. Paste text containing a test identifier (e.g. a known-valid PAN).
3. Expect the in-page warning toast, and an event in the collector dashboard
   within about a minute (the flush alarm) — or use the popup's "Send now".
4. Turn a class to `block` in test policy, paste again, expect the
   submission to be stopped and a red toast.

## 6. Communicate

Monitoring software works only when people know it exists. The toast message
is plain about it ("this AI service is monitored by your organisation"), the
popup shows what was reported, and the "Not sensitive? Report a false
positive" link gives employees a channel — read those contests; they are the
cheapest signal for tuning policy.

## 7. Pack and host a self-hosted build

If you are not distributing through the Chrome Web Store, you host a
`.crx` and an update manifest yourself. The steps below are for the
Chromium build; Firefox is not supported (see [Browser support](#browser-support)).

**Pack once, pin the key forever.**

1. Build the extension directory (`npm run build`), then in
   `chrome://extensions` → Developer mode → **Pack extension**, select the
   repo root, leave the private key blank the first time. Chrome writes a
   `.crx` and a `.pem`.
2. **The `.pem` is the signing key.** Store it in a password manager or
   secret manager. Losing it changes the extension ID and forces a full
   redeployment. Never commit it.
3. Derive the extension ID and the manifest `key` value from the `.pem`:

   ```bash
   # the 32-character extension id
   openssl rsa -in shadow-ai-monitor.pem -pubout -outform DER 2>/dev/null \
     | shasum -a 256 | cut -c1-32 | tr '0-9a-f' 'a-p'
   # the manifest "key" value
   openssl rsa -in shadow-ai-monitor.pem -pubout -outform DER 2>/dev/null \
     | openssl base64 -A
   ```

4. Add the `key` value as a top-level `"key"` in `manifest.template.json`
   and rebuild, then pack again with the `.pem`. Pinning the key keeps the
   ID stable across dev loads and repacks.

**Host the artifacts.**

- Upload the versioned `.crx` (for example `shadow-ai-monitor-0.6.1.crx`)
  and an `updates.xml` to HTTPS:

  ```xml
  <?xml version='1.0' encoding='UTF-8'?>
  <gupdate xmlns='http://www.google.com/update2/response' protocol='2.0'>
    <app appid='YOUR_EXTENSION_ID'>
      <updatecheck codebase='https://extensions.example.com/shadow-ai-monitor-0.6.1.crx'
                   version='0.6.1' />
    </app>
  </gupdate>
  ```

- Serve the `.crx` as `application/x-chrome-extension`. An S3 bucket works;
  grant public read on the objects (a wildcard bucket policy, not per-object
  ACLs, or every new release starts private).
- Verify both URLs return 200 before pushing policy.

**Push policy that actually updates.** `ExtensionInstallForcelist` installs
the extension but, on its own, does not reliably make the browser poll your
`updates.xml` again. Add an `ExtensionSettings` entry with
`override_update_url` pointing at the same manifest:

```json
{
  "YOUR_EXTENSION_ID": {
    "installation_mode": "force_installed",
    "update_url": "https://extensions.example.com/updates.xml"
  }
}
```

The extension also calls `chrome.runtime.requestUpdateCheck()` on a daily
alarm, so a running browser asks for its update within a day of a release
instead of waiting for a restart.

## 8. Roll back a release

Keep the previous `.crx` in the bucket. To roll back, re-point `updates.xml`
at it with its version number and re-push policy if the version is pinned.
The extension is stateless across versions except for `chrome.storage.local`
(settings, the event queue and its retry state, the quarantine), and every
schema change is additive, so a rollback does not lose queued events.

## 9. Verify the deployment

1. `chrome://policy` on a target machine shows the managed values once the
   extension is installed (it lists only keys the installed version's
   `managed-schema.json` declares).
2. `chrome://extensions` shows the expected ID and version, **enabled** and
   **forced**.
3. The extension popup shows `governed`, the endpoint, and a delivery mode
   (`full` if site access was granted, `limited` otherwise).
4. Paste a test identifier on a registry site: expect the toast and an event
   in the collector within a minute.
5. With `defaultAction: block`, the same paste is stopped.

## Browser support

Chromium (Chrome, Edge) only, today. Firefox and Safari are not supported:
the manifest, the MV3 service-worker model and the offscreen OCR document
are Chromium-specific. A Firefox port needs at least the
`globalThis.browser ?? globalThis.chrome` namespace shim, a gecko id with a
Firefox managed-storage payload, AMO signing for distribution, and a
replacement for `chrome.offscreen` before OCR works there. Safari needs a
different extension model entirely. Standardize the fleet on Chrome or Edge
for now (see `docs/COVERAGE.md`, "Surfaces beyond the browser").

---

Maintained by [SafeRouter](https://saferouter.in).
