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
| `type` | `paste` · `drop` · `upload` · `visit` (visit only when enabled) |
| `action` | `allowed` · `audited` · `warned` · `blocked` |
| `classes` | Count per identifier class. Never the matched values. |
| `totalIdentifiers` | Sum of `classes`. |
| `bytes` | Length of the pasted text or total size of the files. |
| `scannedBytes` | Uploads only: how many bytes the on-device scan read. Absent for pastes. Less than `bytes` when the scan cap (5 MB per submission) or an unscannable type (images, archives) left part of the upload unscanned. |
| `deviceId` | Random id generated once per browser profile. |

## Delivery

- `POST` to the configured endpoint, `content-type: application/json`, optional
  `authorization: Bearer <token>`.
- Batches of up to 20 events, every minute while the queue is non-empty.
- Failed deliveries stay queued and are retried; the queue is bounded at 500
  events (the oldest are dropped first). Nothing is dropped for failing to
  send.
- The queue is persisted in `chrome.storage.local`, so events survive service
  worker restarts.
- Consumers should treat delivery as at-least-once: deduplicate on `eventId`
  (a UUID).
