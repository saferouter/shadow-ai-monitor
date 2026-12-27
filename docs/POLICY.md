# Policy

Local policy is stored in `chrome.storage.local` under `policyOverrides`;
administrators can push policy via `chrome.storage.managed`, and an optional
remote policy document is merged on top. The defaults:

```json
{
  "schemaVersion": 1,
  "defaultAction": "warn",
  "perSite": {},
  "perClass": {},
  "uploadAction": "warn",
  "reportVisits": false,
  "governance": { "endpoint": "", "token": "", "enrollmentToken": "", "enrollmentUrl": "", "policyToken": "", "policyUrl": "", "refreshMinutes": 15 }
}
```

| Field | Values |
|---|---|
| `defaultAction` | `warn` · `block` · `audit` · `allow` |
| `perSite` | hostname → action (e.g. `{"chatgpt.com": "block"}`); rules cover subdomains |
| `perClass` | identifier class → action (e.g. `{"aadhaar": "block"}`) |
| `uploadAction` | action for file drops and file inputs |
| `uploadScan` | `true` (default) reads text-like files and PDFs at submission (first 5 MB per submission, on-device) to classify them like pastes; `false` reverts uploads to size-only. Covers dropped, selected and pasted files. |
| `reportVisits` | `true` sends one event per page load (default `false`) |
| `governance.endpoint` | any HTTPS collector; empty = local-only. Plain http is accepted only on a loopback host (`localhost`, `127.0.0.1`) for local development |
| `governance.token` | bearer token for the endpoint |
| `governance.enrollmentToken` | exchanged once for this browser profile's own device credential — never used as an event bearer (`docs/ENROLLMENT.md`) |
| `governance.enrollmentUrl` | optional; defaults to the endpoint origin + `/enroll` |
| `governance.policyToken` | optional separate token for the policy URL |
| `governance.policyUrl` | optional JSON policy document fetched every `refreshMinutes` |

## Identifier classes

`perClass` keys are the classes the on-device recognizer reports —
26 of them at this release:

```text
email creditcard aadhaar gstin iec pan abha_address upi landline mobile91
mobile abha ifsc passport voter_id driving_licence cin llpin tan din dob
address pincode name utr bank
```

Keys are case-sensitive lowercase class names. A key that names no class is
harmless but never matches: policy is resolved against the classes a
submission actually reports. Three classes carry a public check digit
(`aadhaar`, `creditcard`, `gstin`) and reject shapes that fail it; the rest
validate shape or plausible structure only. Eight classes are
context-required (`din`, `iec`, `utr`, `landline`, `pincode`, `dob`, `name`,
`address`) and produce no count at all without a relevant keyword nearby
(±40 characters), which keeps ordinary 8-digit runs, six-digit numbers,
dates and capitalised phrases from becoming policy matches. These class
names come from the recognizer dependency
(`@saferouter/pii-recognizers`, pinned to an exact commit — see the README's
"recognizer dependency" section); the canonical package's identifiers are
mapped onto them in `src/detection.js`. See that package's README for each
class's format, validation and over-matching behaviour.

## Precedence

Sources merge loosest to strictest:

1. defaults
2. local overrides (`chrome.storage.local.policyOverrides`, the options page)
3. managed policy (`chrome.storage.managed`, pushed by an administrator; when
   present the options page locks)
4. the remote policy document (may shape detection policy; its `governance`
   keys are ignored so it can never re-point reporting)

**Managed deployments own destinations and credentials.** When managed
policy is present, locally configured reporting settings — the event
endpoint, the shared token, the enrollment token and URL, and the policy
source — are ignored rather than merely outranked: they cannot fill a gap
the managed document left, because a monitored user with storage write
access could otherwise point an administrator-issued token at an address
of their choosing. A managed deployment without a managed endpoint simply
runs local-only (warns, reports nowhere) until the administrator supplies
one. Detection settings remain the user's choice.

with one hard rule on top (`SR.composePolicy`): **once an administrative
source exists — managed policy or a fetched remote document — it is the
authority for actions, and the strictest value wins.** Neither the remote
document over managed policy, nor a user override over an administrator's
floor, can loosen an action: a remote `defaultAction: allow` cannot undo a
managed `block`, and a local `perSite: allow` cannot carve an exception out
of a managed `defaultAction: block`. A remote entry for a site or class the
managed policy did not mention can only tighten it, never loosen what
managed policy alone would decide. Local `governance` keys still fill gaps
no administrative source set — small deployments bootstrap the endpoint
from the options page.

**Managed-deployment provenance:** when `chrome.storage.managed` carries any
policy, the local `governance.policyUrl` and `governance.policyToken` are
discarded before composition. A managed deployment's remote policy source is
administrative, so a locally entered policy URL must not become the remote
document (or supply an administrative `subject`) just because managed policy
set only its endpoint. A locally configured endpoint still works when managed
policy has none; with no managed policy at all, local `policyUrl`/`policyToken`
work as before.

**Managed read failures fail closed.** `chrome.storage.managed` being
unavailable is not treated as "no administrator": the worker keeps the last
known managed policy for that worker life, and on a cold start with none known
imposes a `warn` floor on `defaultAction` and `uploadAction` (with upload
scanning on). Local overrides therefore cannot loosen policy while the
administrative source cannot be read. The popup/policy lockout treats the
deployment as managed in that state, including the quarantine-discard
lockout below.

## Resolution

1. Start from the site action (`perSite[host]` or `defaultAction`).
2. For each identifier class in the submission, a stricter `perClass` action
   replaces it (`allow < audit < warn < block`).
3. Uploads take the stricter of the site action and `uploadAction`.
4. **Local-only mode:** if no endpoint is configured and the result is
   `allow` *or* `audit`, it becomes `warn` (there is no collector to record
   an audit, so a silent audit would be a silent allow). The zero-config
   product always warns.

## Block semantics

Blocking is **content-conditional for submitted text** and **upload-wide for
files**:

- **Text (paste, dragged text)** is classified synchronously before the page
  sees it. A `block` rule calls `preventDefault()` only when a recognized
  identifier of a class governed by `block` is present; text with nothing
  detected passes through. This keeps `block` usable as a data-loss rule
  rather than an upload ban.
- **Files (file drop, pasted file, file input)** take their synchronous
  decision from `uploadDecision` (the stricter of the site action and
  `uploadAction`) *before* the content is known — a drop cannot be withdrawn
  once handled, and many sites start uploading the moment a file is selected.
  So `uploadAction: block` (or a site/`defaultAction` block) blocks every
  file selection regardless of content. For a file input, the on-device scan
  can additionally escalate per-class rules and clears the input if the final
  action is `block`; for drops and pasted files the scan only enriches the
  report (the submission is already in flight).

Warn toasts on blocks are best-effort against the page: the extension stops
the default action and remaining listeners in the page, but a page that
captures the event before page load or uses a non-DOM upload path can evade
it. See `docs/COVERAGE.md` for the per-path limits.

## Remote policy

```json
{
  "defaultAction": "block",
  "perClass": { "aadhaar": "block" }
}
```

Merged over the effective base policy; the same resolution rules apply. The
remote document cannot set `governance` keys: a hijacked policy URL cannot
re-point the event stream. The policy URL is fetched with
`governance.policyToken` when configured — the event token is never sent to
a second host.

The last good remote document is cached in `chrome.storage.local` with its
source URL and fetch time, so a restarted service worker composes policy from
it only while the URL still matches and the cache is within its 24-hour TTL;
a removed or changed policy URL, an expired cache, or a failed refresh stops
using the old document immediately. `refreshMinutes` is honoured: startup does
not refetch while a matching cache (or a recent failed attempt) is fresher
than the period; the policy alarm and URL changes force a refresh. Fetches
time out after 30 seconds, reject redirects, bound the response body size
incrementally, and discard superseded responses so an older document cannot
overwrite a newer one. A failed refresh is surfaced as a stale/error policy
state in the popup rather than silently continuing.

## Identity (`subject`)

An administrator can stamp an identity onto every event so reports map to
people or teams, not just device ids:

```json
{
  "subject": { "user": "priya.sharma", "email": "priya@corp.example" }
}
```

Accepted from **managed policy or the remote document only**. A local override
setting `subject` is ignored — the monitored user must not be able to relabel
their own events — and local-only mode never carries an identity. Values are
truncated to 200 (user) and 254 (email) characters. Set it per-OU in Google
Workspace or Intune so the value is correct for each user without any
per-device work.

**Tamper resistance requires managed policy.** Everything in
`chrome.storage.local` — the options-page overrides, the cached remote
document, the endpoint — is writable by the local user (and by any extension
with the storage permission). Without `chrome.storage.managed`, a monitored
user can change the policy URL, the endpoint and the overrides themselves;
the floor semantics above only bind once an administrative source that the
user cannot edit is present.

**Quarantine discard is locked down under managed policy.** Events parked in
quarantine (from a reporting-destination change) are never sent and never
auto-deleted. An unmanaged user can discard them explicitly from the popup
after a confirmation prompt, and the discard is counted. In a managed
deployment the popup hides discard and the background refuses the request —
a monitored user must not be able to erase held telemetry (a local
administrator with storage access can still clear extension storage; this
lockout is about the user-facing control, not a defence against device
admin).

---

Maintained by [SafeRouter](https://saferouter.in).
