# Event schema

Metadata only. There is deliberately no field for prompt, file or matched
text, and a change adding one would be rejected.

```json
{
  "schemaVersion": 1,
  "events": [
    {
      "schemaVersion": 1,
      "eventId": "m4x1a-2-k9x2ab",
      "ts": "2026-12-19T09:14:03.120Z",
      "site": "chatgpt.com",
      "app": "ChatGPT",
      "type": "paste",
      "action": "warned",
      "classes": { "pan": 2, "email": 1 },
      "totalIdentifiers": 3,
      "bytes": 184,
      "deviceId": "3f0c…",
      "agentVersion": "0.1.0"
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
| `deviceId` | Random id generated once per browser profile. |

## Delivery

- `POST` to the configured endpoint, `content-type: application/json`, optional
  `authorization: Bearer <token>`.
- Batches of up to 20 events, every minute while the queue is non-empty.
- Failures retry with the same batch, up to 5 attempts, then the batch is
  dropped; the queue is bounded at 500 events.
- Consumers should treat delivery as at-least-once: deduplicate on `eventId`.
