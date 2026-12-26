// Shadow AI Monitor - Cloudflare Worker collector (example).
//
// Speaks the v1 ingest contract: POST /events with a bearer token, and a
// 200 answer that is application/json carrying the acknowledgement object
// {accepted, duplicates, invalid, storageFailed, errors}. The agent treats
// anything else (an HTML 200, a redirect, a missing `accepted`) as a
// retryable failure and holds the batch.
//
// Optional secrets / bindings:
//   COLLECTOR_TOKEN   bearer the agent sends (REQUIRED: an unconfigured
//                     collector refuses to run open unless
//                     COLLECTOR_ALLOW_OPEN is set explicitly)
//   DEDUPE_KV         KV namespace for eventId dedupe (best effort)
//   LOG_INGEST_URL    durable sink (Better Stack / Axiom / Loki push)
//   LOG_INGEST_TOKEN  bearer for the sink
//   SLACK_WEBHOOK_URL alerts for blocked submissions (fire and forget)
//
// The worker never sees prompt or file content: events are metadata counts.
// The daily heartbeat batch (events: [], an optional `heartbeat` field) is a
// no-op here and is acknowledged like any other batch.

export default {
  async fetch(request, env, ctx) {
    const cors = {
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'POST, OPTIONS',
      'access-control-allow-headers': 'authorization, content-type',
    };
    const json = (status, body) => new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json', ...cors },
    });

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    const url = new URL(request.url);
    if (request.method === 'GET' && url.pathname === '/health') return json(200, { ok: true });
    if (request.method !== 'POST') return json(405, { error: 'POST only' });
    if (url.pathname !== '/events') return json(404, { error: 'not found' });

    const given = (/^bearer\s+(.+)$/i.exec(request.headers.get('authorization') || '') || [])[1] || '';
    // Explicit opt-in only: env vars are strings, so a truthy check would
    // let COLLECTOR_ALLOW_OPEN="false" — or any stray text — open the
    // ingest. Require a deliberate value.
    const allowOpen = env.COLLECTOR_ALLOW_OPEN === '1' || env.COLLECTOR_ALLOW_OPEN === 'true';
    if (!env.COLLECTOR_TOKEN && !allowOpen) {
      // Fail closed: an unconfigured deployment is a misconfiguration, not
      // an open endpoint. Set COLLECTOR_TOKEN, or set COLLECTOR_ALLOW_OPEN=1
      // explicitly to accept anonymous events.
      return json(503, { error: 'collector not configured: set COLLECTOR_TOKEN (or COLLECTOR_ALLOW_OPEN=1 to accept anonymous events)' });
    }
    if (env.COLLECTOR_TOKEN && given !== env.COLLECTOR_TOKEN) {
      return json(401, { error: 'unauthorized' });
    }

    let payload;
    try {
      payload = await request.json();
    } catch {
      return json(400, { error: 'invalid JSON' });
    }
    // Absent schemaVersion means 1 (the reporter predates the field).
    if (payload?.schemaVersion !== undefined && payload.schemaVersion !== 1) {
      return json(400, { error: 'unsupported schemaVersion' });
    }
    let events;
    if (Array.isArray(payload?.events)) events = payload.events;
    else if (payload && typeof payload === 'object' && !Array.isArray(payload)) events = [payload];
    else return json(400, { error: 'expected {schemaVersion, events: [...]} or a single event' });
    if (events.length > 500) return json(413, { error: 'batch exceeds 500 events' });

    // payload.heartbeat is liveness metadata, not an event: it never enters
    // the events array. A collector that understands it records last-seen;
    // this one ignores it and the empty batch stays a no-op.

    // Light shape check only: this is a collector, not the schema validator.
    const valid = [];
    let invalid = 0;
    for (const ev of events) {
      if (!ev || typeof ev !== 'object' || Array.isArray(ev) || typeof ev.eventId !== 'string') {
        invalid += 1;
        continue;
      }
      valid.push(ev);
    }

    // Dedupe is best effort: KV has no atomic set-if-absent, so two
    // concurrent retries of one batch can both pass. Good enough here.
    const fresh = [];
    let duplicates = 0;
    for (const ev of valid) {
      if (env.DEDUPE_KV && (await env.DEDUPE_KV.get(ev.eventId))) {
        duplicates += 1;
        continue;
      }
      fresh.push(ev);
    }

    // The durable sink, when configured, is the storage: a 200 means kept,
    // so it is awaited. A failure is reported as storageFailed (the agent
    // holds and retries) rather than as a false `accepted`.
    let storageFailed = 0;
    const errors = [];
    if (fresh.length && env.LOG_INGEST_URL) {
      try {
        const res = await fetch(env.LOG_INGEST_URL, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(env.LOG_INGEST_TOKEN ? { authorization: `Bearer ${env.LOG_INGEST_TOKEN}` } : {}),
          },
          body: JSON.stringify(fresh),
        });
        if (!res.ok) throw new Error(`log sink answered ${res.status}`);
      } catch (e) {
        storageFailed = fresh.length;
        errors.push({ eventId: null, error: String((e && e.message) || e), kind: 'storage' });
      }
    } else if (fresh.length) {
      // No sink configured: acking `accepted` would tell the agent to drop
      // events that were never kept. Say so instead.
      storageFailed = fresh.length;
      errors.push({ eventId: null, error: 'no storage configured: set LOG_INGEST_URL', kind: 'storage' });
    }

    // Mark deduped only after the sink kept them, so a failed batch retries.
    if (env.DEDUPE_KV && storageFailed === 0) {
      for (const ev of fresh) await env.DEDUPE_KV.put(ev.eventId, '1', { expirationTtl: 604800 });
    }

    // Alerts are off the response path: a slow Slack must not delay the ack
    // (the agent would time out and resend, duplicating the batch).
    if (env.SLACK_WEBHOOK_URL) {
      const alerts = fresh.filter((e) => e.type !== 'exception-request' && e.action === 'blocked');
      if (alerts.length) {
        const text = alerts.map((e) =>
          `Shadow AI BLOCKED on ${e.app || e.site} (${e.type}): ${JSON.stringify(e.classes || {})}`
        ).join('\n');
        const task = fetch(env.SLACK_WEBHOOK_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text }),
        }).catch(() => {});
        if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(task);
        else await task;
      }
    }

    return json(200, {
      accepted: storageFailed ? 0 : fresh.length,
      duplicates,
      invalid,
      storageFailed,
      errors,
    });
  },
};
