# Event schema

Metadata only. There is deliberately no field for prompt, file or matched
text, and a change adding one would be rejected.

```json
{
  "schemaVersion": 1,
  "events": [
    {
      "schemaVersion": 1,
      "eventId": "0e6d9c1e-6a5e-4c2e-9b1d-3f4a5b6c7d8e",
      "ts": "2026-12-19T09:14:03.120Z",
      "site": "chatgpt.com",
      "app": "ChatGPT",
      "type": "upload",
      "action": "blocked",
      "classes": { "pan": 2, "email": 1 },
      "totalIdentifiers": 3,
      "strongIdentifiers": 3,
      "bytes": 184320,
      "scannedBytes": 184320,
      "deviceId": "3f0c…",
      "agentVersion": "0.2.0"
    }
  ]
}
```

| Field | Meaning |
|---|---|
| `type` | `paste` · `drop` · `upload` · `visit` (visit only when enabled) · `exception-request` (an employee contested a flag; see below) |
| `action` | `allowed` · `audited` · `warned` · `blocked` |
| `classes` | Count per identifier class. Never the matched values. |
| `totalIdentifiers` | Sum of `classes`. |
| `strongIdentifiers` | Optional. How many of the matches are *strong* — check-digit valid, a specific shape, or vouched by nearby context (an `account`/`phone`/`PAN` keyword). The rest are shape-only matches away from context (a bare 10-digit number, say). Collectors can use it to triage noise; enforcement counts all matches either way. |
| `bytes` | Length of the pasted text or total size of the files. |
| `scannedBytes` | Uploads only: how many bytes the on-device scan read. Absent for pastes. Less than `bytes` when the scan cap (5 MB per submission) or an unscannable type (images, archives) left part of the upload unscanned. |
| `deviceId` | Random id generated once per browser profile. |

## Exception requests

A `type: "exception-request"` event is one employee click on the warning's
"Report a false positive" link. It carries the contested `action`, the
`classes` and `bytes` of the flagged submission, and nothing else — no free
text, by construction. A compliance lead reviews it against the original
event (match on `site` + `deviceId` + close timestamps) and answers with
policy: a `perSite` or `perClass` exception via managed or remote policy.

## Delivery

- `POST` to the configured endpoint, `content-type: application/json`, optional
  `authorization: Bearer <token>`.
- Batches of up to 20 events, every minute while the queue is non-empty.
- Failed deliveries stay queued and are retried with backoff (Retry-After is
  honoured); the queue is bounded at 500 events (the oldest are dropped
  first). A batch the collector rejects permanently (any 4xx but 408/429) is
  dead-lettered immediately — it would block every event queued behind it —
  and the dropped count is surfaced in the popup's health panel.
- The queue is persisted in `chrome.storage.local`, so events survive service
  worker restarts.
- Consumers should treat delivery as at-least-once: deduplicate on `eventId`
  (a UUID).
