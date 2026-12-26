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
      "strongClasses": { "pan": 2, "email": 1 },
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
| `strongIdentifiers` | Optional. How many of the matches are *strong* — check-digit valid, a specific shape, or vouched by nearby context (an `account`/`phone`/`PAN` keyword). The rest are shape-only matches away from context (a bare 10-digit number, say). Collectors can use it to triage noise; enforcement counts all matches either way. "Strong" is a detection-tier label, not verification: check-digit valid means the digits are self-consistent, not that any number was issued (see the recognizers' README, "Match strength"). |
| `strongClasses` | Optional. Per-class split of `strongIdentifiers` (`strongClasses[k] ≤ classes[k]`, keys a subset of `classes`; the sum equals `strongIdentifiers`). Without it, a collector can only guess which class a strong match belonged to — and would double-count multi-class events in per-class aggregates. |
| `bytes` | Length of the pasted text or total size of the files. |
| `scannedBytes` | File submissions (upload and drop) only: how many bytes the on-device scan actually read. Absent for pastes and visits. Less than `bytes` when the scan cap (5 MB per submission), the file cap (`SR.MAX_SCAN_FILES`), or an unscannable type (archives, legacy binary Office formats, UTF-16 text) left part of the submission unscanned. An image the OCR processed reports its full size, whether or not any text was found; the OCR never consumes the 5 MB text budget — it runs under a pixel budget of its own (scaled to at most 1600 px on the long side; images whose header reports more than 16 megapixels are refused before any decoding happens). |
| `unscannedFiles` | File submissions (upload and drop) only: how many files were expected to be scannable but were not scanned — binary noise on decode, a PDF with no extractable text that the OCR could not process either (encrypted, or a page that would not render), an image the on-device OCR could not process (an undecodable format such as HEIC, an image over the pixel budget, or the engine unavailable), an Office container with no readable text parts, a scannable file over the scan cap, a file over the per-submission file cap (`SR.MAX_SCAN_FILES`), a scannable file left when the byte budget ran out, a scannable file still unscanned when the upload's overall scan budget expired or the page closed mid-scan, or a scanned PDF whose stopping rule (stop at two consecutive identifier-free pages, cap five) stopped before its last page (the file stays counted here with `scannedBytes` scaled to the pages actually read). Zero or absent when everything offered was scanned; pair it with `scannedBytes` to see under-coverage rather than infer it. The figure is an upper bound as of its report: a file still being scanned when the budget expired or the page closed is counted unscanned and is **not** corrected downwards if it finishes scanned afterwards (the addendum event never revises the count — over-counting unscanned work is the safe direction; per-class counts and `scannedBytes` are exact). |
| `submissionId` | File submissions (upload and drop) only: identifies the *submission*, not the event. Minted once when the submission begins and identical on every event the submission produces — at most two (the settled report and, when a block-level match was found only after it, the delta addendum; see Per-type semantics). Collectors aggregate, dedupe and correlate by `(deviceId, submissionId)` instead of ordering; every event keeps its own `eventId`. Absent on pastes and visits, which are one-event submissions. |
| `deviceId` | Random id generated once per browser profile. |
| `subject` | Only when an administrator set an identity via managed policy or the remote document: `{ "user": "...", "email": "..." }`, truncated to 200/254 characters. Absent otherwise — a local override can never set it, and local-only mode never carries an identity. |

## Heartbeat (optional envelope field)

An agent that is alive but has nothing to report sends a zero-event batch
once a day:

```json
{ "schemaVersion": 1, "events": [],
  "heartbeat": { "deviceId": "3f0c…", "agentVersion": "0.6.1", "ts": "2026-12-22T09:00:00Z" } }
```

It is not an event. It never appears in `events`, carries no identifier
counts, and is never stored as one. A collector that knows the field records
liveness (device id, version, time); one that does not ignores the unknown
field and answers the normal acknowledgement for an empty batch, which the
v1 contract already defines as a valid no-op. That is the compatibility
rule: a heartbeat must never be a new event type, a required field, or
something a collector can reject.

The agent skips the ping when an event batch was delivered in the last day
(that already proved liveness), sends nothing in local-only mode, and holds
it while waiting for an enrollment credential.

## Per-type semantics

The envelope is one shape for five event kinds; what each kind means is
pinned by the reference collector's validator (and mirrored by the Rust
collector), so contract drift is rejected at ingest instead of silently
aggregating into wrong numbers. The rules encode what this extension's
emitters already do:

- **`exception-request` requires `relatedEventId`** — an appeal that does
  not name the event it contests cannot be correlated, so it is rejected
  rather than stored unlinked.
- **`visit` carries no identifier counts** — a visit observes navigation
  only; its class sum is 0 by construction. Identifier counts on a visit
  are drift and are rejected.
- **`scannedBytes`/`unscannedFiles` ride file submissions only** — the
  on-device content scan runs for `upload` and `drop` (the types that
  carry files); the fields are drift on `paste`, `visit`, and
  `exception-request`, and are rejected there.
- **A submission reports at most two `upload` events** — the settled
  report (budget, `pagehide`, or scan end), plus, only when a block-level
  match was found after that report went out, one final addendum with
  action `warned` (the submission was not stopped; clearing the input is
  best-effort — a per-identifier decision cannot un-send what the site
  already received), the same `bytes` (the submission's file sizes, not a
  scan metric), and **delta amounts**: delta per-class counts, delta
  `scannedBytes` (bytes scanned after the first report), and
  `unscannedFiles` 0 — every file the first event could not scan was
  already claimed by it (pending files are counted conservatively as
  unscanned), so nothing can become newly unscanned afterwards. A
  collector summing per-class counts or `scannedBytes` across the two
  events of a submission therefore gets the right totals without
  double-counting. `unscannedFiles` sums to an **upper bound**, not an
  exact total: a file the settled report counted unscanned because its
  scan was still running can finish scanned afterwards, and the addendum
  never corrects the count downwards. That is deliberate — under-coverage
  must stay visible, and over-counting unscanned work is the safe
  direction. Both events carry the same
  `submissionId` (minted when the submission began) next to their
  distinct `eventId`s: group by `(deviceId, submissionId)` — do not rely
  on ordering or the `blocked` action, which are fragile when uploads
  happen concurrently.
- Identity strings (`relatedEventId`, `deviceId`, `agentVersion`) must be
  non-empty when present — an empty link or id is no identity (empty `app`
  stays exempt: it falls back to the site).

## Exception requests

A `type: "exception-request"` event is one employee click on the warning's
"Report a false positive" link (the link appears only when a governance
endpoint is configured — in local-only mode there is nothing to report to).
It carries the contested `action`, the `classes` and `bytes` of the flagged
submission, a `relatedEventId` pointing at the event it contests, and
nothing else — no free text, by construction. A compliance lead reviews it
against that original event and answers with policy: a `perSite` or
`perClass` exception via managed or remote policy.

**Contract note:** the `action` on an appeal is the *contested* action,
carried for context — it does not mean the submission was actually blocked.
Collectors (the reference collector included) exclude `exception-request`
events from enforcement aggregates (blocked totals, webhook alerts) and
export them at informational severity; the event itself is never dropped.

## Delivery

- `POST` to the configured endpoint, `content-type: application/json`, optional
  `authorization: Bearer <token>` (a shared token, or this device's credential
  when the deployment enrolls devices — see `docs/ENROLLMENT.md`).
- Batches of up to 20 events, every minute while the queue is non-empty.
- **A `200` is delivery only if it is the collector's JSON acknowledgement**
  (`content-type: application/json`, an object with a non-negative integer
  `accepted` and optional `duplicates`/`invalid`/`storageFailed`/`errors`).
  Redirects are rejected (`redirect: 'error'`). A wrong/missing
  `content-type`, a non-JSON body (HTML captive portal, SSO login page, empty
  body) or a JSON object lacking the ack shape is a retryable failure: the
  batch stays queued and backs off, and after the retry budget reporting
  pauses (`ack`) with the queue intact rather than dropping events. Network
  failures, timeouts and redirects rejected by `fetch` behave the same way
  and pause as `network`. Plain webhooks that merely return `200` are not
  valid governed collectors.
- A `storageFailed` count in an acknowledged response holds the batch for
  retry (accepted members come back as duplicates and are deduped by
  `eventId` on redelivery); `invalid` events are permanent per-event refusals,
  counted and named in the popup rather than shown as a transport failure.
- Failed deliveries stay queued and are retried with backoff (Retry-After is
  honoured); the queue is bounded at 500 events (the oldest are dropped
  first). `401`/`403` pause reporting (auth) and `404` pauses (configuration):
  the queue is kept, the pause is persisted across worker restarts, and an
  hourly retry self-heals. Other permanent 4xx responses (anything but
  408/429) dead-letter the batch immediately — it would block every event
  queued behind it — and the dropped count is surfaced in the popup's health
  panel. Being offline defers without counting an attempt, so a long offline
  stretch cannot dead-letter the queue.
- The queue and the retry state (backoff deadline, attempt count, dropped
  total) are persisted in `chrome.storage.local`, so events and retry
  behaviour survive service worker restarts — a suspended worker does not
  forget that it is backing off, and the dropped counter does not reset.
  The persist write is **awaited, not fire-and-forget**: an event is only
  acknowledged as queued after the storage write settles, a completed send
  or dropped batch is persisted before its result is returned, and a
  persistence failure is surfaced (`durable: false`) rather than silently
  promising durability the storage layer did not deliver.
- Events are queued **for a destination**: if the reporting endpoint moves to
  a different origin (re-enrollment, admin push), the pending events are
  quarantined in `chrome.storage.local` (`eventQueue:quarantined`) and never
  sent anywhere — a new organization must not receive the previous one's
  telemetry. The popup shows the held count and offers an explicit discard,
  which is recorded. A token rotation on the same endpoint is not a
  destination change and keeps the queue flowing.
- Consumers should treat delivery as at-least-once: deduplicate on `eventId`
  (a UUID).

---

Maintained by [SafeRouter](https://saferouter.in).
