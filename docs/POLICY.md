# Policy

Local policy is stored in `chrome.storage.local` under `policyOverrides`; an
optional remote policy is merged over it. The defaults:

```json
{
  "schemaVersion": 1,
  "defaultAction": "warn",
  "perSite": {},
  "perClass": {},
  "uploadAction": "warn",
  "reportVisits": false,
  "governance": { "endpoint": "", "token": "", "policyUrl": "", "refreshMinutes": 15 }
}
```

| Field | Values |
|---|---|
| `defaultAction` | `warn` · `block` · `audit` · `allow` |
| `perSite` | hostname → action (e.g. `{"chatgpt.com": "block"}`) |
| `perClass` | identifier class → action (e.g. `{"aadhaar": "block"}`) |
| `uploadAction` | action for file drops and file inputs |
| `reportVisits` | `true` sends one event per page load (default `false`) |
| `governance.endpoint` | any HTTPS collector; empty = local-only |
| `governance.token` | bearer token for the endpoint |
| `governance.policyUrl` | optional JSON policy document fetched every 15 min |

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
  "perClass": { "aadhaar": "block" },
  "governance": { "endpoint": "https://governance.example.com/ai/events" }
}
```

Merged over the local policy; the same resolution rules apply.
