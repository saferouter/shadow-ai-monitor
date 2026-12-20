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
