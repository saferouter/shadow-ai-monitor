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
derived from the signing key, so keep the key stable across releases.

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
TLS in front — a reverse proxy is enough). The extension only ever speaks
HTTPS to the collector; it will refuse an `http://` endpoint.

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

---

Maintained by [SafeRouter](https://saferouter.in).
