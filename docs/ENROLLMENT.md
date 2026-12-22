# Device enrollment

*Status: v1 contract, 2026-12-22. Implemented by the browser agent in this
repo and by the reference collector.*

By default a deployment reports with one shared bearer token and a random
per-profile `deviceId`. That attributes events but cannot revoke one device:
a leaked token works everywhere, and a copied device id is indistinguishable
from a real one. Enrollment replaces the shared token with a credential
minted for one browser profile, which an administrator can revoke.

Enrollment is optional and additive. A deployment that configures no
enrollment token behaves exactly as before.

## Configuration

Two policy keys, managed or local (a remote policy document can never set
governance keys):

| Key | Meaning |
|---|---|
| `governance.enrollmentToken` | An enrollment credential. It is only ever sent to the enrollment URL. It is **never** used as the event bearer. |
| `governance.enrollmentUrl` | Optional. Defaults to the event endpoint's origin + `/enroll`. Set it explicitly when the enrollment service is not at the origin root. |

If `governance.token` is also set, it keeps working as the event bearer until
enrollment succeeds (the migration path). If only an enrollment token is set,
events queue until the device is enrolled; nothing is sent unauthenticated.

## Handshake

The extension sends, once per browser profile (and again after a destination
change, a token rotation, or credential expiry):

```http
POST /enroll
authorization: Bearer <enrollment token>
content-type: application/json

{
  "schemaVersion": 1,
  "platform": "browser",
  "deviceId": "0b0f…-uuid",
  "agentVersion": "0.6.1"
}
```

A successful answer is `200` with `content-type: application/json`:

```json
{
  "schemaVersion": 1,
  "credential": "<opaque bearer credential>",
  "expiresAt": "2027-01-01T00:00:00Z"
}
```

`credential` is required and non-empty. `expiresAt` is optional; without it
the credential is valid until revoked. Any other field is ignored.

Events then carry the credential:

```http
POST /events
authorization: Bearer <credential>
content-type: application/json
```

The enrollment response is read under a 16 KiB cap; the request times out
after 15 seconds and redirects are refused, like the policy fetch.

## Credential lifecycle

The credential is stored in `chrome.storage.local` (`deviceCredential`) with
the metadata the rules below need:

```json
{
  "credential": "…",
  "destination": "https://collector.example/events",
  "enrollmentFingerprint": "…",
  "obtainedAt": "2026-12-22T…",
  "expiresAt": "2027-01-01T00:00:00Z"
}
```

It never enters the composed policy cache and is never sent to a content
script.

- **Bound to a destination.** `destination` is the event endpoint's origin
  plus path (the same identity the reporter uses for its queue: query and
  fragment do not count, a trailing slash does not matter). When the endpoint
  moves, the credential is discarded and the queued events are quarantined in
  the same rebuild. A credential minted for one organization is never sent to
  another.
- **Bound to the token generation.** `enrollmentFingerprint` is a stable
  opaque fingerprint of the enrollment token (never the token itself). A
  changed token means a rotation: the extension re-enrolls while the existing
  credential keeps working until the new one is obtained.
- **Revocation sticks.** A `401`/`403` from the enrollment endpoint is final
  for that token and destination: the extension does not retry the same
  token. Rotating the token is how an accidental revocation is undone. A
  `401`/`403` on event delivery is an auth pause: the queue is kept, and the
  same rule applies (no silent re-enroll).
- **Expiry.** A credential past `expiresAt` is treated as absent and
  re-enrollment starts.
- **Restart.** The credential is adopted across service-worker restarts; the
  device does not re-enroll on every wake.

## Failure semantics

| Enrollment answer | State | What happens |
|---|---|---|
| `200` + JSON credential | enrolled | events use it; the popup shows `enrolled` |
| `401`, `403`, other `4xx` (except below) | refused | no retry until the token or destination changes |
| `408`, `429`, `5xx`, network, timeout | failed | retried on the policy alarm, at most every 10 minutes |
| `200` with a malformed body | failed | retried (a broken server is not a credential) |
| redirect | failed | refused by `redirect: 'error'` |

While the state is `refused` or `failed` and no shared token exists, the
queue is kept and the popup shows `waiting` with the reason. Enforcement is
unaffected: warnings and blocks still happen in the page whether or not
reporting works.

## What the collector must do

- Validate an enrollment token, mint an opaque credential, and store a device
  row (platform `browser`, the device id, created / last seen).
- Refuse a revoked device's credential at ingest (`401`) and its serial at
  enroll until an administrator allows re-enrollment or the token rotates.
- Offer admin list / revoke / allow-reenrollment operations, and never return
  token material in a listing.
- Never accept an enrollment token as an ingest bearer.
- Return `503` (not `200`) when a batch could not be stored, so the extension
  can tell *sent* from *kept*.

The collector half of this contract is implemented by the reference
collector (`POST /enroll`, admin fleet and decision endpoints; see its
README). A deployment that configures no enrollment token behaves exactly
as before, and the shared token keeps events flowing during a migration.

---

Maintained by [SafeRouter](https://saferouter.in).
