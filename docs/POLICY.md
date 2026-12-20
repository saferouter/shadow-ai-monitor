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
  "governance": { "endpoint": "", "token": "", "policyToken": "", "policyUrl": "", "refreshMinutes": 15 }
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
| `governance.endpoint` | any HTTPS collector; empty = local-only |
| `governance.token` | bearer token for the endpoint |
| `governance.policyToken` | optional separate token for the policy URL |
| `governance.policyUrl` | optional JSON policy document fetched every `refreshMinutes` |

## Precedence

Sources merge loosest to strictest:

1. defaults
2. local overrides (`chrome.storage.local.policyOverrides`, the options page)
3. managed policy (`chrome.storage.managed`, pushed by an administrator; when
   present the options page locks)
4. the remote policy document (may shape detection policy; its `governance`
   keys are ignored so it can never re-point reporting)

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
from the options page. With no administrative source, local overrides
apply as before.

## Resolution

1. Start from the site action (`perSite[host]` or `defaultAction`).
2. For each identifier class in the submission, a stricter `perClass` action
   replaces it (`allow < audit < warn < block`).
3. Uploads take the stricter of the site action and `uploadAction`.
4. **Local-only mode:** if no endpoint is configured and the result is
   `allow`, it becomes `warn`. The zero-config product always warns.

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

The last good remote document is cached in `chrome.storage.local`, so a
restarted service worker composes policy from it until the next fetch
resolves, instead of falling back to local overrides alone.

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
