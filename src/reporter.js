/*
 * Shadow AI Monitor — batched reporter.
 *
 * Sends the metadata envelope to whatever governance endpoint is
 * configured, with a bearer token. No content, ever. Delivery is
 * best-effort: the queue is persisted by the caller, so events survive
 * service-worker restarts, and the queue cap bounds growth.
 *
 * Failure handling:
 *   - Permanent rejections (any 4xx but 408/429) drop the batch. The
 *     collector has said it will never accept these events; keeping them
 *     would block every event queued behind them.
 *   - Retryable failures (network errors, 408, 429, 5xx) keep the batch
 *     and back off exponentially, honouring Retry-After when present.
 *     After maxAttempts tries the batch is dead-lettered too, so one
 *     stuck batch can never block the queue forever.
 *   - While backing off, flush() defers — the alarm keeps firing every
 *     minute but no request is made. A forced flush (the popup's
 *     "Send now") cuts through the backoff.
 *   - Being offline defers without counting an attempt: a laptop asleep
 *     on a train must not dead-letter its queue.
 *
 * The queue AND the retry state (backoff deadline, attempt count, dropped
 * total) are persisted by the caller: Chrome stops an idle service worker
 * without warning, and state that lived only in memory would reset the
 * backoff to every-minute retries and zero the dropped counter.
 *
 * Destination changes: pending events are bound to the endpoint they were
 * queued for. When configure() moves reporting to a different origin, the
 * pending queue is handed back as a quarantine payload (never sent
 * anywhere by this module); see configure() below.
 */
(function () {
  'use strict';
  const SR = (globalThis.SR = globalThis.SR || {});

  // Statuses meaning "try again later"; every other 4xx is permanent.
  const RETRYABLE_STATUS = new Set([408, 429]);

  // A destination's identity is its origin: https://gov.example/events and
  // https://gov.example/other are one collector; a different origin is a
  // different organization. Unparseable endpoints (never produced by the
  // sanitizer) compare as opaque strings.
  function originOf(url) {
    try { return new URL(url).origin; } catch (e) { return url || ''; }
  }

  SR.createReporter = function (opts) {
    const maxBatch = opts.maxBatch || 20;
    const maxQueue = opts.maxQueue || 500;
    const maxAttempts = opts.maxAttempts || 8;
    // One backoff step with the default base: 2, 4, 8 … capped at an hour.
    // An explicit 0 (tests) means no delay; the || idiom would read it as
    // "unset" and silently restore the default.
    const rawBase = Number(opts.baseDelayMs);
    const baseDelayMs = opts.baseDelayMs === undefined || Number.isNaN(rawBase)
      ? 60000
      : Math.max(0, rawBase);
    const fetchImpl = opts.fetchImpl || ((...a) => fetch(...a));
    const persist = opts.persist || (() => {});
    let endpoint = opts.endpoint || '';
    let token = opts.token || '';
    let queue = (opts.restore || []).slice();
    let inFlight = false;
    let headAttempts = 0; // consecutive failures of the current head batch
    let nextAttemptAt = 0; // epoch ms; flush defers until then
    let dropped = 0; // events dead-lettered (never accepted, never resent)
    let droppedOverflow = 0; // events lost to the queue cap

    function save() {
      try {
        persist(queue.slice(), {
          nextAttemptAt,
          headAttempts,
          dropped,
        });
      } catch (e) { /* persistence is best-effort */ }
    }

    // The cap bounds storage; dropping the oldest is the only choice left,
    // but it is accounted like every other loss — a compliance popup that
    // under-reports lost events is worse than none.
    function trim() {
      while (queue.length > maxQueue) {
        queue.shift();
        droppedOverflow += 1;
      }
    }

    // Update the destination (the service worker may reload whenever policy
    // changes). Events are queued *for a destination*: when the endpoint
    // moves to another origin, pending events belong to the old collector
    // and must never be delivered to the new one (two organizations must
    // not read each other's telemetry). Those events are returned here as
    // a quarantine payload — the caller decides their fate; the queue
    // restarts empty. A token change on the same endpoint is a rotation,
    // not a destination change, and keeps the queue. The first
    // configuration of a worker life adopts the restored queue: it was
    // persisted under that same destination.
    function configure(next) {
      if (!next) return null;
      let quarantine = null;
      if (typeof next.endpoint === 'string') {
        const previous = endpoint;
        const previousOrigin = originOf(previous);
        endpoint = next.endpoint;
        if (previousOrigin && queue.length && originOf(endpoint) !== previousOrigin) {
          quarantine = { destination: previous, events: queue };
          queue = [];
          headAttempts = 0; // retry state belongs to the old destination too
          nextAttemptAt = 0;
          save();
        }
      }
      if (typeof next.token === 'string') token = next.token;
      return quarantine;
    }

    // Pull in what a previous worker life persisted: its queue (deduped by
    // id, so a race between in-memory and stored queues cannot double-send)
    // and its retry state — without the latter, a restarted worker would
    // hammer a failing endpoint every minute and report zero dropped.
    function mergeStored(stored) {
      if (!stored) return;
      const events = Array.isArray(stored) ? stored : stored.eventQueue;
      const meta = !Array.isArray(stored) ? stored.reporterMeta : null;
      if (meta) {
        if (Number.isFinite(meta.nextAttemptAt)) nextAttemptAt = meta.nextAttemptAt;
        if (Number.isFinite(meta.headAttempts)) headAttempts = Math.max(0, meta.headAttempts | 0);
        if (Number.isFinite(meta.dropped)) dropped = Math.max(0, meta.dropped | 0);
      }
      if (!Array.isArray(events)) return;
      const seen = new Set(queue.map((e) => e && e.eventId));
      let changed = false;
      for (const e of events) {
        if (e && e.eventId && !seen.has(e.eventId)) {
          queue.push(e);
          seen.add(e.eventId);
          changed = true;
        }
      }
      if (changed) {
        trim();
        save();
      }
    }

    function scheduleRetry(extraMs) {
      headAttempts += 1;
      const waitMs = Math.max(Math.min(2 ** headAttempts, 60) * baseDelayMs, extraMs || 0);
      nextAttemptAt = Date.now() + waitMs;
      save(); // persist the backoff: a worker suspended here must resume it
      return Math.round(waitMs / 60000);
    }

    function dropBatch(batch, why) {
      dropped += batch.length;
      queue = queue.slice(batch.length);
      headAttempts = 0;
      nextAttemptAt = 0;
      save();
      return { sent: 0, dropped: batch.length, error: why };
    }

    // Retry-After is seconds (an HTTP-date is ignored; the backoff covers
    // it), capped at an hour.
    function retryAfterMs(res) {
      const value = res && res.headers && typeof res.headers.get === 'function'
        ? Number(res.headers.get('retry-after'))
        : NaN;
      if (Number.isNaN(value) || value <= 0) return 0;
      return Math.min(value * 1000, 60 * 60000);
    }

    async function flush(opts) {
      if (inFlight || queue.length === 0 || !endpoint) return { sent: 0 };
      // Offline is not a failure: no request is attempted and no attempt
      // counted, so a long offline stretch cannot dead-letter the queue.
      // (navigator is absent in tests; the guard keeps them unaffected.)
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        return { sent: 0, deferred: true, offline: true };
      }
      if (!(opts && opts.force) && Date.now() < nextAttemptAt) {
        return { sent: 0, deferred: true, error: 'backing off before the next retry' };
      }
      inFlight = true;
      const batch = queue.slice(0, maxBatch);
      try {
        const res = await fetchImpl(endpoint, {
          method: 'POST',
          headers: Object.assign(
            { 'content-type': 'application/json' },
            token ? { authorization: `Bearer ${token}` } : {}
          ),
          body: JSON.stringify({ schemaVersion: 1, events: batch }),
        });
        if (!res.ok) {
          const status = res.status;
          if (status >= 400 && status < 500 && !RETRYABLE_STATUS.has(status)) {
            return dropBatch(
              batch,
              `governance endpoint ${status}: these events will never be accepted, dropped ${batch.length}`
            );
          }
          if (headAttempts + 1 >= maxAttempts) {
            return dropBatch(
              batch,
              `governance endpoint ${status}: ${maxAttempts} attempts failed, dropped ${batch.length}`
            );
          }
          const minutes = scheduleRetry(retryAfterMs(res));
          return { sent: 0, error: `governance endpoint ${status} (retry ${headAttempts} in ~${minutes}m)` };
        }
        queue = queue.slice(batch.length);
        headAttempts = 0;
        nextAttemptAt = 0;
        save();
        return { sent: batch.length };
      } catch (e) {
        if (headAttempts + 1 >= maxAttempts) {
          return dropBatch(batch, `${e}: ${maxAttempts} attempts failed, dropped ${batch.length}`);
        }
        const minutes = scheduleRetry(0);
        return { sent: 0, error: `${e} (retry ${headAttempts} in ~${minutes}m)` };
      } finally {
        inFlight = false;
      }
    }

    function enqueue(event) {
      if (!endpoint) return false;
      queue.push(event);
      trim();
      save();
      return true;
    }

    return {
      configure,
      mergeStored,
      enqueue,
      flush,
      size: () => queue.length,
      droppedTotal: () => dropped + droppedOverflow,
      droppedOverflow: () => droppedOverflow,
    };
  };
})();
