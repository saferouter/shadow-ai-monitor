/*
 * Shadow AI Monitor — batched reporter.
 *
 * Sends the metadata envelope to whatever governance endpoint is
 * configured, with a bearer token. No content, ever. Delivery is
 * best-effort: the queue is persisted by the caller, so events survive
 * service-worker restarts, and the queue cap bounds growth.
 *
 * Failure handling:
 *   - Rejections that judged the *payload* (400, 413, 422 …) drop the
 *     batch: the collector has seen these events and said it will never
 *     accept them; keeping them would block every event queued behind.
 *   - Rejections that judge the *configuration* (401, 403, 404) pause
 *     reporting instead: a token rotation in progress or a moved endpoint
 *     is not a reason to destroy compliance telemetry. The queue is kept,
 *     the popup shows why delivery stopped, a forced flush (popup's
 *     "Send now") retries immediately, and a scheduled retry self-heals
 *     hourly so a transient auth hiccup recovers without a person.
 *   - Retryable failures (network errors, 408, 429, 5xx) keep the batch
 *     and back off exponentially, honouring Retry-After when present
 *     (seconds or an HTTP-date). After maxAttempts tries the batch is
 *     dead-lettered too, so one stuck batch can never block the queue
 *     forever.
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
 * Durability contract (1c-4): the caller's `persist` callback may return a
 * promise, and the reporter WAITS for it at the points where an event's
 * survival depends on it — `enqueue` resolves only after the persist
 * settles, and a completed send or a dropped batch is persisted before the
 * result is returned. `save()` never throws and never rejects: it resolves
 * `{ durable: false, error }` on a persistence failure, and the callers
 * surface that (`enqueue` → `{ queued, durable }`) instead of quietly
 * promising durability the storage layer did not deliver.
 *
 * Destination changes: pending events are bound to the endpoint they were
 * queued for. When configure() moves reporting to a different origin, the
 * pending queue is handed back as a quarantine payload (never sent
 * anywhere by this module); see configure() below.
 */
(function () {
  'use strict';
  const SR = (globalThis.SR = globalThis.SR || {});

  // Statuses meaning "try again later"; other 4xx judge the payload.
  const RETRYABLE_STATUS = new Set([408, 429]);
  // Statuses judging the *configuration*, not the events: pause, don't drop.
  const PAUSE_STATUS = new Set([401, 403, 404]);
  const PAUSE_RETRY_MS = 60 * 60000; // hourly self-heal attempt

  // A destination's identity is its origin AND path: two tenants sharing
  // one collector host are two organizations (https://col.example/tenant-a
  // and /tenant-b must never read each other's queue). Query and fragment
  // are not identity — a changed search parameter or a trailing slash is
  // the same endpoint. Unparseable endpoints (never produced by the
  // sanitizer) compare as opaque strings.
  function destinationOf(url) {
    try {
      const u = new URL(url);
      let path = u.pathname;
      if (path.length > 1 && path.endsWith('/')) path = path.replace(/\/+$/, '');
      return u.origin + path;
    } catch (e) { return url || ''; }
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
    let paused = null; // 'auth' | 'config' while a 401/403/404 is unresolved
    let dropped = 0; // events dead-lettered (never accepted, never resent)
    let droppedOverflow = 0; // events lost to the queue cap
    // The destination the RESTORED queue was persisted under, awaiting the
    // worker's first configure():
    //   { identity: '<origin><path>' } — persisted with the queue (1c-1)
    //   { identity: '' }               — queued while no endpoint existed;
    //                                    no prior destination to leak from
    //   { identity: null }             — persisted by a pre-identity build
    //                                    (or without meta): cannot prove
    //                                    the same destination, so the queue
    //                                    is quarantined, never delivered
    // null = no restored queue pending a decision (in-life queue only).
    let restored = null;

    // Persistence never throws or rejects: the promise is settled into a
    // status so every caller can await durability without a try/catch and
    // without unhandled rejections on the fire-and-forget paths
    // (scheduleRetry, configure, mergeStored).
    function save() {
      let attempt;
      try {
        attempt = Promise.resolve(persist(queue.slice(), {
          nextAttemptAt,
          headAttempts,
          dropped,
          droppedOverflow,
          destination: endpoint,
        }));
      } catch (e) {
        attempt = Promise.reject(e);
      }
      return attempt.then(
        () => ({ durable: true }),
        (e) => ({ durable: false, error: String((e && e.message) || e) })
      );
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
    // moves to another destination identity, pending events belong to the
    // old collector and must never be delivered to the new one (two
    // organizations — even two tenants of one collector host — must not
    // read each other's telemetry). Those events are returned here as a
    // quarantine payload — the caller decides their fate; the queue
    // restarts empty. A token change on the same endpoint is a rotation,
    // not a destination change, and keeps the queue.
    //
    // A restored queue is decided by what was persisted with it
    // (meta.destination): the same identity is adopted; a different one is
    // quarantined; no identity (queue persisted while no endpoint was set)
    // is adopted — nothing prior existed to leak to; no recorded
    // destination at all (a pre-identity build's queue) is quarantined —
    // unprovable provenance is never delivered, and the caller's
    // quarantine store keeps the events rather than destroying them.
    function configure(next) {
      if (!next) return null;
      let quarantine = null;
      if (typeof next.endpoint === 'string') {
        const previous = endpoint;
        const previousIdentity = destinationOf(previous);
        endpoint = next.endpoint;
        const nextIdentity = destinationOf(endpoint);
        (globalThis.__dbg = globalThis.__dbg || []).push(`configure prev=${previous || '(unset)'} next=${next.endpoint} queue=${queue.length} prevIdentity=${previousIdentity || '(none)'}`);
        let adopt = true;
        let adoptFrom = previous;
        if (restored !== null) {
          // First configuration of this worker life: decide the restored
          // queue's fate by its recorded destination. An empty identity
          // means the events were queued while no endpoint existed —
          // nothing prior to leak from, so they are adopted.
          adopt = restored.identity === '' || restored.identity === nextIdentity;
          adoptFrom = previous || restored.identity || 'unknown (queue persisted without a destination)';
          restored = null;
        } else if (previousIdentity && nextIdentity !== previousIdentity) {
          // Mid-life re-point: the queue was built under the old identity.
          adopt = false;
        }
        if (!adopt && queue.length) {
          quarantine = { destination: adoptFrom, events: queue };
          queue = [];
          headAttempts = 0; // retry state belongs to the old destination too
          nextAttemptAt = 0;
        }
        // Persist the queue's destination so the next restart can make
        // this same decision instead of guessing.
        save();
      }
      if (typeof next.token === 'string' && next.token !== token) {
        token = next.token;
        // A new token is the resolution of a 401/403 pause (rotation);
        // let the next flush try immediately.
        paused = null;
        headAttempts = 0;
        nextAttemptAt = 0;
      }
      return quarantine;
    }

    // Pull in what a previous worker life persisted: its queue (deduped by
    // id, so a race between in-memory and stored queues cannot double-send)
    // and its retry state — without the latter, a restarted worker would
    // hammer a failing endpoint every minute and report zero dropped. The
    // queue's destination is recorded with it (1c-1): the first configure()
    // of this life adopts the queue only when the identity matches — a
    // queue from a pre-identity build (no recorded destination) is never
    // delivered on guesswork; configure() quarantines it instead.
    function mergeStored(stored) {
      if (!stored) return;
      const events = Array.isArray(stored) ? stored : stored.eventQueue;
      const meta = !Array.isArray(stored) ? stored.reporterMeta : null;
      if (meta) {
        if (Number.isFinite(meta.nextAttemptAt)) nextAttemptAt = meta.nextAttemptAt;
        if (Number.isFinite(meta.headAttempts)) headAttempts = Math.max(0, meta.headAttempts | 0);
        if (Number.isFinite(meta.dropped)) dropped = Math.max(0, meta.dropped | 0);
        if (Number.isFinite(meta.droppedOverflow)) droppedOverflow = Math.max(0, meta.droppedOverflow | 0);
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
        // Record where the restored events were headed. Meta with no
        // destination key (a pre-identity build) is the unprovable case;
        // destination === '' means the old life had no endpoint at all.
        restored = {
          identity: meta
            ? (typeof meta.destination === 'string' ? destinationOf(meta.destination) : null)
            : null,
        };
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

    async function dropBatch(batch, why) {
      dropped += batch.length;
      queue = queue.slice(batch.length);
      headAttempts = 0;
      nextAttemptAt = 0;
      // A dropped batch must be persisted as dropped before the result
      // returns: a restart that restores the old queue would re-send
      // events the collector already judged unacceptable.
      const saved = await save();
      return { sent: 0, dropped: batch.length, durable: saved.durable, error: why };
    }

    function pausedMessage() {
      return paused === 'config'
        ? 'reporting paused: governance endpoint not found (404) — check the endpoint configuration'
        : 'reporting paused: authentication rejected — check the bearer token';
    }

    // Retry-After: seconds or an HTTP-date, capped at an hour.
    function retryAfterMs(res) {
      const raw = res && res.headers && typeof res.headers.get === 'function'
        ? res.headers.get('retry-after')
        : null;
      if (raw == null) return 0;
      const seconds = Number(raw);
      if (!Number.isNaN(seconds)) {
        if (seconds <= 0) return 0;
        return Math.min(seconds * 1000, 60 * 60000);
      }
      const when = Date.parse(raw);
      if (Number.isNaN(when)) return 0;
      return Math.max(0, Math.min(when - Date.now(), 60 * 60000));
    }

    async function flush(opts) {
      (globalThis.__dbg = globalThis.__dbg || []).push(`flush enter force=${!!(opts && opts.force)} queue=${queue.length} ep=${endpoint}`);
      if (inFlight || queue.length === 0 || !endpoint) return { sent: 0 };
      // Offline is not a failure: no request is attempted and no attempt
      // counted, so a long offline stretch cannot dead-letter the queue.
      // (navigator is absent in tests; the guard keeps them unaffected.)
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        return { sent: 0, deferred: true, offline: true };
      }
      if (!(opts && opts.force) && Date.now() < nextAttemptAt) {
        if (paused) {
          return { sent: 0, deferred: true, paused, error: pausedMessage() };
        }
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
          if (PAUSE_STATUS.has(status)) {
            // The collector judged the configuration, not the events: the
            // queue is kept and reporting pauses. The hourly schedule
            // self-heals a transient credential problem; a person (or a
            // reconfiguration) can force it sooner.
            paused = status === 404 ? 'config' : 'auth';
            headAttempts = 0;
            nextAttemptAt = Date.now() + PAUSE_RETRY_MS;
            return { sent: 0, deferred: true, paused, error: pausedMessage() };
          }
          if (status >= 400 && status < 500 && !RETRYABLE_STATUS.has(status)) {
            return await dropBatch(
              batch,
              `governance endpoint ${status}: these events will never be accepted, dropped ${batch.length}`
            );
          }
          if (headAttempts + 1 >= maxAttempts) {
            return await dropBatch(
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
        paused = null; // the destination accepts us again
        // The send succeeded; persist the trimmed queue before returning,
        // so a worker death right after this line cannot resurrect the
        // accepted batch (the collector would dedupe it, but the queue
        // depth and retry state the popup reads would be stale).
        const saved = await save();
        (globalThis.__dbg = globalThis.__dbg || []).push(`flush sent=${batch.length} status=${res.status}`);
        return { sent: batch.length, durable: saved.durable };
      } catch (e) {
        if (headAttempts + 1 >= maxAttempts) {
          return await dropBatch(batch, `${e}: ${maxAttempts} attempts failed, dropped ${batch.length}`);
        }
        const minutes = scheduleRetry(0);
        return { sent: 0, error: `${e} (retry ${headAttempts} in ~${minutes}m)` };
      } finally {
        inFlight = false;
      }
    }

    // Durability-critical: resolves only after the persist settles. A
    // caller awaiting this knows the event survived a worker death when
    // (and only when) `durable` is true. On a persistence failure the
    // event stays queued in memory (the next save may still land it), but
    // the caller is told — the old fire-and-forget claimed a durability
    // the storage layer may not have delivered.
    async function enqueue(event) {
      if (!endpoint) return { queued: false, durable: false };
      queue.push(event);
      trim();
      const saved = await save();
      return saved.durable
        ? { queued: true, durable: true }
        : { queued: true, durable: false, error: saved.error };
    }

    return {
      configure,
      mergeStored,
      enqueue,
      flush,
      size: () => queue.length,
      droppedTotal: () => dropped + droppedOverflow,
      droppedOverflow: () => droppedOverflow,
      paused: () => paused,
    };
  };
})();
