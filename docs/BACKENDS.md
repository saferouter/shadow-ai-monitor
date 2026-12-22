# Reporting backends

The project is meant for anyone, not one customer profile: individuals,
small firms, enterprises, researchers, MSPs. The design rule follows from
that:

> **The extension emits one neutral envelope over HTTPS. The collector is
> the adapter hub. Every vendor integration is optional.**

A browser extension must not carry vendor SDKs, remote code or syslog/UDP.
It should be reviewable in an afternoon.

## Audiences and what they need

| Audience | Default backend |
|---|---|
| Individual / privacy-minded user | Local-only warnings; optional Slack/Teams or file export |
| Small firm | Slack/Teams + a small collector with a dashboard |
| Enterprise security team | SIEM via OCSF / ECS / Splunk HEC / Sentinel |
| Regulated firm | SIEM + retention + exports; governance API |
| Researcher / air-gapped | NDJSON to file or stdout |
| MSP / multi-tenant operator | Collector with tenant scoping and per-tenant export |

## Formats

| Format | Shape | Why |
|---|---|---|
| JSON envelope | `{schemaVersion, events: [...]}` | The native contract (`docs/EVENT-SCHEMA.md`) |
| OCSF | Security event JSON | One mapping covers Splunk, Sentinel, Elastic, Panther, Sumo, QRadar |
| ECS | Elastic Common Schema JSON | Elastic / OpenSearch |
| OTLP/HTTP | OpenTelemetry logs | Datadog, Grafana, Honeycomb, any OTel pipeline |
| NDJSON | One event per line | Files, pipes, notebooks, air-gapped review |
| CEF / LEEF | Syslog strings | Legacy SIEM, emitted by the collector only |
| Splunk HEC | JSON over HTTP | `Authorization: Splunk <token>` |

## Transports

| Transport | Where it lives |
|---|---|
| HTTPS webhook with bearer token | Extension (today) — dual path: in **limited mode** (no site access) the collector must send CORS headers permitting the extension origin (`Origin: chrome-extension://<id>`); with **site access granted** (full mode, optional permission accepted by the user) the service worker fetches regardless of the collector's CORS configuration. The popup shows which mode is active. |
| Slack / Teams incoming webhook | Extension (P0) |
| OTLP/HTTP | Collector (or extension, P0) |
| Syslog / UDP | Collector only |
| Kafka / Kinesis / Pub/Sub / S3 | Collector only |
| SMTP digest | Collector only |

### Delivery failure semantics

The reporter distinguishes event-level failures from configuration-level
rejections — a collector that refuses the configuration must not destroy the
telemetry it was supposed to receive:

- **401 / 403 / 404** — the endpoint judged the *configuration*, not the events.
  Reporting **pauses** (popup shows `PAUSED` with the reason), the queue is kept,
  and an hourly self-heal attempt runs. A token rotation clears the pause
  immediately; so does a successful force-flush. `Retry-After` (seconds or
  HTTP-date) is honoured, capped at an hour.
- **Transient failures (5xx, network)** — exponential backoff, queue kept;
  after repeated failures the batch is dead-lettered and counted (`dropped` in
  the popup), never silently lost.
- **Non-acknowledgement 200 (non-JSON/HTML body, redirect)** — not delivery.
  Captive portals, SSO login pages and plain webhooks that return `200` with
  an arbitrary body are held and retried with backoff. A governed collector
  must answer `200` with `content-type: application/json` and the
  acknowledgement object (`accepted`, `duplicates`, `invalid`,
  `storageFailed`, `errors`), and must not redirect.
- **4xx (non-retryable)** — the batch is dead-lettered and counted.
- **Destination change (different origin)** — events queued for the old
  destination are quarantined and never delivered to the new one; in an
  unmanaged deployment the popup offers an explicit discard, while a managed
  deployment hides and refuses it (held telemetry is retained). See
  `EVENT-SCHEMA.md`.

## Priority

- **P0:** JSON webhook (done) · OCSF · OTLP/HTTP · NDJSON · Slack/Teams ·
  reference collector with SQLite + dashboard.
- **P1:** Splunk HEC · Elastic ECS · Sentinel DCR · Datadog · Sumo HTTP ·
  email digest.
- **P2:** syslog/CEF/LEEF · Kafka · Kinesis · Pub/Sub · S3 · ServiceNow/Jira.

## The reference collector

The default backend for someone with no governance system should be a small,
self-hostable service, not a cloud account:

- receives the envelope, stores events in SQLite;
- serves a simple dashboard (events by site, action, class, person/device);
- optional device enrollment: mints per-device credentials, lists the fleet
  and revokes one device without touching the others (`docs/ENROLLMENT.md`);
- records governance decisions for exception requests (three states, owner,
  review date, derived expiry) and links an accepted exception to the policy
  change that enforces it (`docs/GOVERNANCE.md`);
- exports OCSF / NDJSON;
- forwards to a configured sink (SIEM, queue, file);
- optional multi-tenant mode for MSPs;
- retention setting; no content by construction.

## Extensibility

Detection classes load as packs (`indian-pii-recognizers` is one). Sinks use
one interface: `send(batch) -> ok | retry | drop`. Adding a backend should
not require touching the extension.

Drop-in collector templates (Cloudflare Worker, n8n, SQL rollups) live in
[`examples/collectors/`](../examples/collectors/); they all answer the v1
acknowledgement and treat the daily heartbeat batch as a no-op.

---

Maintained by [SafeRouter](https://saferouter.in).
