#!/usr/bin/env node
// Local collector for trying Shadow AI Monitor in a couple of minutes.
// Node 22+, no dependencies, loopback only.
//
//   node examples/collectors/local/server.mjs
//
// Then in the extension settings:
//   Event endpoint: http://127.0.0.1:8787/events
//   Bearer token:   (empty, unless LOCAL_TOKEN is set)
// Open a registry AI site, paste something with an identifier, and watch the
// terminal. Events are appended to events.ndjson.
//
// This is a development collector: in-memory dedupe, no retention, no
// validation beyond the envelope. It answers the v1 acknowledgement, so the
// agent behaves exactly as it would against a real backend.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const MAX_BODY = 1024 * 1024; // the contract's 1 MiB batch ceiling
const MAX_EVENTS = 500;

export function createLocalCollector({ token = '', out = 'events.ndjson', log = console.log } = {}) {
  const seen = new Set();
  const stats = { batches: 0, accepted: 0, duplicates: 0, invalid: 0, storageFailed: 0 };

  const cors = {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'POST, OPTIONS',
    'access-control-allow-headers': 'authorization, content-type',
  };
  const json = (res, status, body) => {
    const text = JSON.stringify(body);
    res.writeHead(status, {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(text),
      ...cors,
    });
    res.end(text);
  };
  const readBody = (req) => new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        const err = new Error('payload too large');
        err.statusCode = 413;
        reject(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors);
      res.end();
      return;
    }
    if (req.method === 'GET' && url.pathname === '/health') return json(res, 200, { ok: true });
    if (req.method !== 'POST' || url.pathname !== '/events') {
      return json(res, 404, { error: 'not found: POST /events' });
    }

    const given = (/^bearer\s+(.+)$/i.exec(req.headers.authorization || '') || [])[1] || '';
    if (token && given !== token) return json(res, 401, { error: 'unauthorized' });

    let raw;
    try {
      raw = await readBody(req);
    } catch (e) {
      if (e.statusCode === 413) {
        res.writeHead(413, { ...cors, 'content-type': 'application/json', connection: 'close' });
        res.end(JSON.stringify({ error: 'batch exceeds 1 MB' }), () => req.destroy());
        return;
      }
      return json(res, 400, { error: 'could not read the request' });
    }
    let payload;
    try {
      payload = JSON.parse(raw);
    } catch {
      return json(res, 400, { error: 'invalid JSON' });
    }

    const events = Array.isArray(payload?.events)
      ? payload.events
      : payload && typeof payload === 'object' && !Array.isArray(payload)
        ? [payload]
        : null;
    if (!events) return json(res, 400, { error: 'expected {schemaVersion, events: [...]} or a single event' });
    if (events.length > MAX_EVENTS) return json(res, 413, { error: `batch exceeds ${MAX_EVENTS} events` });

    let accepted = 0;
    let duplicates = 0;
    let invalid = 0;
    const lines = [];
    for (const ev of events) {
      if (!ev || typeof ev !== 'object' || Array.isArray(ev) || typeof ev.eventId !== 'string') {
        invalid += 1;
        continue;
      }
      if (seen.has(ev.eventId)) {
        duplicates += 1;
        continue;
      }
      seen.add(ev.eventId);
      accepted += 1;
      lines.push(JSON.stringify({ ...ev, receivedAt: new Date().toISOString() }));
    }

    let storageFailed = 0;
    try {
      if (lines.length) fs.appendFileSync(out, `${lines.join('\n')}\n`);
    } catch (e) {
      storageFailed = lines.length;
      log(`[local collector] write failed: ${e.message}`);
    }

    stats.batches += 1;
    stats.accepted += accepted;
    stats.duplicates += duplicates;
    stats.invalid += invalid;
    stats.storageFailed += storageFailed;

    // The liveness batch: events is empty and an optional heartbeat rides the
    // envelope. Nothing to store; say who is alive.
    const heartbeat = payload && typeof payload === 'object' ? payload.heartbeat : null;
    if (events.length === 0 && heartbeat) {
      log(`[local collector] heartbeat from ${heartbeat.deviceId || 'unknown'} (${heartbeat.agentVersion || '?'})`);
    } else if (events.length > 0) {
      log(`[local collector] batch: ${accepted} accepted, ${duplicates} duplicate(s), ${invalid} invalid, ${storageFailed} not stored -> ${out}`);
    }

    return json(res, 200, {
      accepted: storageFailed ? 0 : accepted,
      duplicates,
      invalid,
      storageFailed,
      errors: [],
    });
  });

  return { server, stats };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT) || 8787;
  const token = process.env.LOCAL_TOKEN || '';
  const out = process.env.LOCAL_OUT || path.resolve('events.ndjson');
  const { server } = createLocalCollector({ token, out });
  server.listen(port, '127.0.0.1', () => {
    console.log(`[local collector] listening on http://127.0.0.1:${port}`);
    console.log(`  endpoint: http://127.0.0.1:${port}/events`);
    console.log(`  token:    ${token ? 'LOCAL_TOKEN is set' : '(none)'}`);
    console.log(`  writing:  ${out}`);
  });
}
