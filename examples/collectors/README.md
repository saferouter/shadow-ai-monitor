# Collector examples

The agent speaks one neutral contract to whatever endpoint you configure:

- `POST` the JSON envelope from [`docs/EVENT-SCHEMA.md`](../../docs/EVENT-SCHEMA.md)
  to an endpoint (HTTPS anywhere; plain `http://` only on `localhost` /
  `127.0.0.1`, for local development);
- the endpoint answers `200`, `content-type: application/json`, and an
  acknowledgement object with at least `accepted` (`duplicates`, `invalid`,
  `storageFailed`, `errors` are the rest of the v1 shape).

A generic webhook that returns a plain `200` (or an HTML/SSO page) is **not**
a collector: the agent holds the batch and retries. These examples are small
collectors that answer correctly.

| Example | Best for | Storage / destination |
|---|---|---|
| [`local/`](local/) | Trying it on your machine in a couple of minutes | `events.ndjson` + the terminal |
| [`cloudflare-worker/`](cloudflare-worker/) | Zero-server HTTPS collector on the free tier | Any log ingest (Better Stack, Axiom, Loki) + optional Slack |
| [`n8n-workflow.json`](n8n-workflow.json) | No-code routing | Workflow static data (demo-grade store before ack; attach Sheets/DB nodes for real storage) |
| [`schema.sql`](schema.sql) | Rollups and appeals over what a collector stored | PostgreSQL, or DuckDB on the CSV export |

For a self-hosted, production-shaped deployment, use the reference
collector instead of building one: it already ships the dashboard, TLS via
Caddy, retention and the full acknowledgement contract
([`saferouter/shadow-ai-collector`](https://github.com/saferouter/shadow-ai-collector),
see its `QUICKSTART.md` and `deploy/`).

## Fastest path: run it locally

```bash
node examples/collectors/local/server.mjs
```

1. Load the extension unpacked (see the main README).
2. In its settings: **Event endpoint** `http://127.0.0.1:8787/events`,
   bearer token empty.
3. Open a site from the registry and paste something with an identifier.

The terminal prints each batch and appends the events to `events.ndjson`.
The local collector binds `127.0.0.1` only and is a development tool: no
retention, in-memory dedupe, envelope-level checks only. It answers the v1
acknowledgement, so the agent behaves exactly as it would against a real
backend.

## One thing to get right first: site access / CORS

The agent holds no standing host permissions. Its `POST` carries
`authorization` and `content-type`, which browsers preflight, so either:

- grant **site access** to the endpoint origin in the extension settings
  (the "Grant site access" button; full mode bypasses CORS), or
- make the collector answer `OPTIONS` with `access-control-allow-origin`
  (your origin or `*`), `access-control-allow-methods: POST, OPTIONS` and
  `access-control-allow-headers: authorization, content-type`.

The Cloudflare Worker below does the second. n8n generally does not, so grant
site access for n8n.

## The daily heartbeat is a no-op everywhere

Once a day (and only when no event batch was delivered in the previous day)
the agent posts a zero-event batch with an optional `heartbeat` field
(`deviceId`, `agentVersion`, `ts`). Every collector here accepts it:

- the Worker sees `events: []`, stores nothing, and answers
  `accepted: 0` (a collector that understands `heartbeat` can record it);
- n8n acks `accepted: 0` and splits zero events;
- the schema has no row for it, because it is not an event.

This is deliberate: a heartbeat must never be a new event type or a required
field, or older collectors would reject it.

## Cloudflare Worker

```bash
cd examples/collectors/cloudflare-worker
npx wrangler secret put COLLECTOR_TOKEN     # the bearer the agent will send (required:
                                            # without it the worker refuses to run open
                                            # unless COLLECTOR_ALLOW_OPEN=1 is set)
npx wrangler secret put LOG_INGEST_URL      # where events are kept
npx wrangler secret put LOG_INGEST_TOKEN
npx wrangler deploy
```

Then set the extension's endpoint to `https://<worker>.<subdomain>.workers.dev/events`
and its token to `COLLECTOR_TOKEN`.

The Worker acks `accepted` only when the log sink kept the batch. With no
`LOG_INGEST_URL` it answers `storageFailed` instead of pretending, so the
agent keeps the events. `DEDUPE_KV` (optional) dedupes retries by `eventId`;
KV has no atomic set-if-absent, so the dedupe is best effort. Slack alerts for
blocked submissions run off the response path via `ctx.waitUntil`.

## n8n

1. Import [`n8n-workflow.json`](n8n-workflow.json).
2. Open the **Webhook Receiver** node, set Header Auth
   (`Authorization: Bearer <token>`).
3. Activate, copy the production webhook URL, and use
   `https://<n8n>/webhook/shadow-ai-events` as the extension endpoint.
4. Grant site access for the n8n origin in the extension settings.
5. Attach your nodes to the **true** branch (appeals: a review sheet or
   ticket) and the **false** branch (enforcement events: Slack, Teams, a
   records table). The template acks first and routes after.

## Aggregating multi-event uploads

A file submission reports **one settled event** and, at most, **one addendum**
sharing `(deviceId, submissionId)`:

- the first event carries what the scan knew at the budget, `pagehide` or the
  scan's end;
- the addendum is sent only when a block-level match turned up *after* that
  report. It carries **delta** `classes` / `strongClasses`, **delta**
  `scannedBytes`, `unscannedFiles: 0`, and the **same** `bytes`.

So in [`schema.sql`](schema.sql):

- sum `totalIdentifiers`, `strongIdentifiers`, `scannedBytes` and per-class counts;
- take `MAX(bytes)` (it is the submission's file sizes, not a scan metric, and is identical on both events);
- treat `unscannedFiles` as an **upper bound** (the addendum never corrects it downwards);
- group by `(deviceId, submissionId)`, never by event order or the `blocked` action.

Single-event pastes have no `submissionId` and group by `eventId` instead,
which the rollup handles with `COALESCE(submission_id, event_id)`.

## A note on what these examples are not

They are templates, not hardened services: no schema validation beyond the
envelope, best-effort dedupe, and no retention. The metadata they carry is
still sensitive (who pasted what class where), so keep the endpoints and
bearer tokens private, terminate TLS, and read the reference collector's
threat model before running any of this for a real organisation.
