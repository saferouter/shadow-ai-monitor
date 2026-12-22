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
 *     (seconds or an HTTP-date). After maxAttempts tries reporting
 *     pauses with the queue intact (hourly self-heal): a rate limit or
 *     a transient server failure never dead-letters events — only
 *     permanent payload rejections do.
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

  // A stable opaque fingerprint lets a restarted worker detect a token
  // rotation (which must clear an auth pause immediately) without copying
  // the token itself into reporter metadata.
  function fingerprintToken(token) {
    const s = String(token || '');
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return `${h.toString(16)}:${s.length}`;
  }

  // The worker binds a device credential to a destination identity and to
  // the enrollment token that minted it. Both comparisons must use exactly
  // the normalisation the event queue uses, so they are shared rather than
  // re-implemented there (docs/ENROLLMENT.md).
  SR.destinationOf = destinationOf;
  SR.fingerprintToken = fingerprintToken;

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
    const fetchTimeoutMs = opts.fetchTimeoutMs === undefined
      ? 30000
      : Math.max(1, Number(opts.fetchTimeoutMs) || 30000);
    const persist = opts.persist || (() => {});
    let endpoint = opts.endpoint || '';
    let token = opts.token || '';
    let queue = (opts.restore || []).slice();
    let inFlight = false;
    let inFlightBatch = null; // the events currently on the wire (never overflow-trimmed)
    let flushDone = null; // resolves when the in-flight request settles; configure() awaits it
    let reconfiguring = null; // gate held while configure() awaits quarantine
    let configureTail = Promise.resolve();
    let headAttempts = 0; // consecutive failures of the current head batch
    let nextAttemptAt = 0; // epoch ms; flush defers until then
    let paused = null; // 'auth' | 'config' | 'ack' | 'network' | 'server' | 'quarantine'
    let dropped = 0; // events dead-lettered (never accepted, never resent)
    let droppedOverflow = 0; // events lost to the queue cap
    let rejected = 0; // events the collector refused per-event on a 200 (contract mismatch)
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
    // The token fingerprint persisted with the restored queue, if any:
    // consumed by the first configure() to tell a token rotation that
    // happened while the worker was asleep from a plain restart.
    let restoredTokenFp = null;

    // Persistence never throws or rejects: the promise is settled into a
    // status so every caller can await durability without a try/catch and
    // without unhandled rejections on the fire-and-forget paths
    // (scheduleRetry, configure, mergeStored).
    //
    // Writes are serialized (2026-12-20 review, P1-1): a save captures its
    // snapshot synchronously — the state at the moment it was requested —
    // and, when another write is in flight, issues only after the previous
    // write settles, so the persist target sees one write at a time, in
    // issue order. Without the chain, a target that does not serialize
    // internally could complete an older, slower write after a newer one
    // and leave the OLDEST snapshot stored; with it, the last-issued write
    // always carries — and lands — the newest state. (Chrome's own
    // storage.local serializes, but persist is an interface: the agent port
    // and any future target do not have to.) An uncontended save still
    // issues synchronously, exactly as before — no caller-visible timing
    // change when writes do not overlap.
    let lastWrite = null; // the in-flight (unsettled) write, if any
    function save() {
      const snapshot = {
        events: queue.slice(),
        meta: {
          nextAttemptAt,
          headAttempts,
          paused: paused || '',
          dropped,
          droppedOverflow,
          rejected,
          destination: endpoint,
          tokenFingerprint: token ? fingerprintToken(token) : '',
        },
      };
      const run = () => {
        try {
          return Promise.resolve(persist(snapshot.events, snapshot.meta)).then(
            () => ({ durable: true }),
            (e) => ({ durable: false, error: String((e && e.message) || e) })
          );
        } catch (e) {
          return Promise.resolve({ durable: false, error: String((e && e.message) || e) });
        }
      };
      const write = lastWrite ? lastWrite.then(run) : run();
      lastWrite = write;
      // Clear the in-flight marker when this write settles, so the next
      // uncontended save issues synchronously again.
      write.then(() => { if (lastWrite === write) lastWrite = null; });
      return write;
    }

    // The cap bounds storage; dropping the oldest is the only choice left,
    // but it is accounted like every other loss — a compliance popup that
    // under-reports lost events is worse than none.
    function trim() {
      // Never evict a batch that is on the wire: if the response succeeds
      // the event was delivered, and if it fails it belongs to the retry
      // path — either way it is not an overflow loss. Evict the oldest
      // *waiting* event; if every queued event is in flight, the newest
      // arrival is the one that cannot be retained.
      while (queue.length > maxQueue) {
        const inFlightSet = inFlightBatch ? new Set(inFlightBatch) : null;
        const idx = inFlightSet
          ? queue.findIndex((e) => !inFlightSet.has(e))
          : 0;
        if (idx === -1) {
          queue.pop();
        } else {
          queue.splice(idx, 1);
        }
        droppedOverflow += 1;
      }
    }

    // Remove a settled batch by identity rather than by position: enqueue,
    // overflow trimming, and reconfiguration may have changed the queue
    // while the request was in flight. Match eventId when present (the
    // contract's dedupe key), falling back to object identity for bare
    // test events.
    function removeBatch(batch) {
      const ids = new Map();
      for (const e of batch) {
        if (e && e.eventId) ids.set(e.eventId, (ids.get(e.eventId) || 0) + 1);
      }
      if (ids.size === 0) {
        const refs = new Set(batch);
        queue = queue.filter((e) => !refs.has(e));
        return;
      }
      queue = queue.filter((e) => {
        if (!e || !e.eventId) return true;
        const n = ids.get(e.eventId) || 0;
        if (n <= 0) return true;
        ids.set(e.eventId, n - 1);
        return false;
      });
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
    async function configureInner(next) {
      if (!next) return { quarantined: null, quarantineError: null };
      let quarantined = null;
      let quarantineError = null;
      // Let an already-started request finish before deciding what belongs
      // to the old destination. New enqueues/flushes wait on the gate set
      // by configure(), so the queue cannot change underneath the handoff.
      if (flushDone) { try { await flushDone; } catch (e) { /* flush settles itself */ } }
      if (typeof next.endpoint === 'string') {
        const previous = endpoint;
        const previousIdentity = destinationOf(previous);
        const pendingRestore = restored; // a failed quarantine must not consume
        const nextIdentity = destinationOf(next.endpoint);
        let adopt = true;
        let adoptFrom = previous;
        if (restored !== null) {
          // First configuration of this worker life: decide the restored
          // queue's fate by its recorded destination. An empty identity
          // means the events were queued while no endpoint existed —
          // nothing prior to leak from, so they are adopted.
          adopt = restored.identity === '' || restored.identity === nextIdentity;
          adoptFrom = previous || restored.identity || 'unknown (queue persisted without a destination)';
        } else if (previousIdentity && nextIdentity !== previousIdentity) {
          // Mid-life re-point: the queue was built under the old identity.
          adopt = false;
        }
        const midLifeMoved = restored === null && Boolean(previousIdentity) && nextIdentity !== previousIdentity;
        if (!adopt && queue.length) {
          if (typeof next.quarantine === 'function') {
            // The events leave the queue only once their quarantine copy is
            // durably stored (2026-12-20 review, P1-2): a failed write must
            // not silently lose them — the live queue was about to be
            // cleared and its emptiness persisted, which would strand the
            // events in no store at all. On failure the pre-configure state
            // is rolled back (the queue keeps its own destination), reporting
            // pauses so nothing is delivered anywhere, and the failure is
            // returned for the popup; the next configure() retries the
            // quarantine from that truthful base.
            let stored = true;
            try {
              stored = (await next.quarantine({ destination: adoptFrom, events: queue.slice() })) !== false;
            } catch (e) {
              stored = false;
              quarantineError = String((e && e.message) || e);
            }
            if (!stored) {
              restored = pendingRestore;
              paused = 'quarantine';
              if (!quarantineError) quarantineError = 'quarantine write failed';
              const failedSave = await save();
              return {
                quarantined: null,
                quarantineError,
                durable: failedSave.durable,
                persistError: failedSave.error,
              };
            }
          }
          const parked = queue.slice();
          quarantined = { destination: adoptFrom, events: parked };
          removeBatch(parked); // remove only the events actually quarantined
          headAttempts = 0; // retry state belongs to the old destination too
          nextAttemptAt = 0;
          // The quarantine blocker is resolved — only ever unblock our own
          // pause; an auth pause is resolved by a token rotation.
          if (paused === 'quarantine') paused = null;
        } else if (paused === 'quarantine') {
          // Nothing needs parking for this destination (the endpoint moved
          // back to the queue's own destination, or the queue is empty):
          // the failed-parking pause no longer applies. Without this a
          // persisted quarantine pause could block reporting forever even
          // though the queue and endpoint agree again.
          paused = null;
        }
        if (midLifeMoved && (paused === 'config' || paused === 'ack' || paused === 'network' || paused === 'server')) {
          // The endpoint itself changed, so a pause that judged the old
          // endpoint's response no longer applies.
          paused = null;
          headAttempts = 0;
          nextAttemptAt = 0;
        }
        // The handoff succeeded: commit the new destination and consume the
        // restored-queue decision atomically after the quarantine write.
        restored = null;
        endpoint = next.endpoint;
      }
      if (typeof next.token === 'string') {
        const hadConfiguredToken = token !== '';
        const changed = next.token !== token;
        const nextFp = fingerprintToken(next.token);
        // A token change while the worker was asleep is still a rotation:
        // the persisted fingerprint proves the configured token differs from
        // the one the restored auth pause was recorded under.
        const rotatedWhileAsleep = restoredTokenFp !== null && restoredTokenFp !== nextFp;
        token = next.token;
        // A real rotation (from a previously configured token, or any
        // restored token change) resolves a pause and resets backoff. The
        // first configure() of a worker life starts from '' and must not
        // wipe restored retry state when the token did NOT change (P1-4).
        if ((hadConfiguredToken && changed) || rotatedWhileAsleep) {
          paused = null;
          headAttempts = 0;
          nextAttemptAt = 0;
        }
        restoredTokenFp = null;
      }
      // Persist the queue/destination/token state and settle the write: a
      // worker suspended right after a handoff must not resurrect a
      // quarantined queue and park it twice.
      const saved = await save();
      return { quarantined, quarantineError, durable: saved.durable, persistError: saved.error };
    }

    function configure(next) {
      if (!next) return Promise.resolve({ quarantined: null, quarantineError: null });
      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      reconfiguring = gate;
      const job = configureTail.then(() => configureInner(next));
      configureTail = job.then(() => {}, () => {});
      return job.finally(() => {
        if (reconfiguring === gate) reconfiguring = null;
        release();
      });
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
        if (meta.paused === 'auth' || meta.paused === 'config' || meta.paused === 'quarantine' || meta.paused === 'ack' || meta.paused === 'network' || meta.paused === 'server') {
          paused = meta.paused;
        }
        if (typeof meta.tokenFingerprint === 'string' && meta.tokenFingerprint) {
          restoredTokenFp = meta.tokenFingerprint;
        }
        if (Number.isFinite(meta.dropped)) dropped = Math.max(0, meta.dropped | 0);
        if (Number.isFinite(meta.droppedOverflow)) droppedOverflow = Math.max(0, meta.droppedOverflow | 0);
        if (Number.isFinite(meta.rejected)) rejected = Math.max(0, meta.rejected | 0);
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
      // Persist the backoff: a worker suspended here must resume it. The
      // caller awaits the returned promise so durability is reported.
      return {
        minutes: Math.round(waitMs / 60000),
        saved: save(),
      };
    }

    async function dropBatch(batch, why) {
      dropped += batch.length;
      removeBatch(batch);
      headAttempts = 0;
      nextAttemptAt = 0;
      // A dropped batch must be persisted as dropped before the result
      // returns: a restart that restores the old queue would re-send
      // events the collector already judged unacceptable.
      const saved = await save();
      return {
        sent: 0,
        dropped: batch.length,
        durable: saved.durable,
        persistError: saved.error,
        error: why,
      };
    }

    function pausedMessage() {
      if (paused === 'quarantine') {
        return 'reporting paused: events for the previous destination could not be parked in quarantine storage — the queue is kept and the parking retried on the next policy refresh';
      }
      if (paused === 'ack') {
        return 'reporting paused: the governance endpoint is not returning the collector JSON acknowledgement — check the endpoint configuration';
      }
      if (paused === 'network') {
        return 'reporting paused: the governance endpoint is unreachable or redirecting (network or captive portal) — the queue is kept and retried hourly';
      }
      if (paused === 'server') {
        return 'reporting paused: the governance endpoint is rate-limiting or erroring (429/5xx) — the queue is kept and retried hourly';
      }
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

    // A governed collector acknowledges with the v1 JSON contract:
    // {accepted, duplicates, invalid, storageFailed, errors}. A 200 from a
    // captive portal, SSO login page, or arbitrary webhook is not delivery.
    function ackProblem(body) {
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return 'acknowledgement is not a JSON object';
      }
      const intAtLeastZero = (v) => typeof v === 'number' && Number.isInteger(v) && v >= 0;
      if (!intAtLeastZero(body.accepted)) return 'acknowledgement is missing accepted';
      for (const k of ['duplicates', 'invalid', 'storageFailed']) {
        if (body[k] !== undefined && !intAtLeastZero(body[k])) return `acknowledgement has invalid ${k}`;
      }
      if (body.errors !== undefined && !Array.isArray(body.errors)) {
        return 'acknowledgement errors is not an array';
      }
      return '';
    }

    function fetchWithTimeout(url, init) {
      if (typeof AbortController === 'undefined') return fetchImpl(url, init);
      const controller = new AbortController();
      let timer;
      const timeout = new Promise((resolve, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error(`governance request timed out after ${fetchTimeoutMs}ms`));
        }, fetchTimeoutMs);
      });
      return Promise.race([
        fetchImpl(url, Object.assign({}, init, { signal: controller.signal })),
        timeout,
      ]).finally(() => clearTimeout(timer));
    }

    async function retryOrDrop(batch, why, extraMs, opts) {
      // An endpoint that answers 200 with something that is not the collector
      // acknowledgement (captive portal, SSO page, plain webhook) is a
      // configuration/interception problem, not bad events: after the retry
      // budget it pauses and keeps the batch rather than destroying
      // compliance telemetry a few hours into a portal outage. A forced
      // retry while already paused that fails again stays hourly-paused.
      if (opts && opts.pauseAtLimit && paused === (opts.pause || 'ack')) {
        headAttempts = 0;
        nextAttemptAt = Date.now() + PAUSE_RETRY_MS;
        const saved = await save();
        return {
          sent: 0,
          deferred: true,
          paused,
          error: pausedMessage(),
          durable: saved.durable,
          persistError: saved.error,
        };
      }
      if (headAttempts + 1 >= maxAttempts) {
        if (opts && opts.pauseAtLimit) {
          paused = opts.pause || 'ack';
          headAttempts = 0;
          nextAttemptAt = Date.now() + PAUSE_RETRY_MS;
          const saved = await save();
          return {
            sent: 0,
            deferred: true,
            paused,
            error: pausedMessage(),
            durable: saved.durable,
            persistError: saved.error,
          };
        }
        return await dropBatch(
          batch,
          `${why}: ${maxAttempts} attempts failed, dropped ${batch.length}`
        );
      }
      const retry = scheduleRetry(extraMs || 0);
      const saved = await retry.saved;
      return {
        sent: 0,
        ...(paused ? { paused } : {}),
        deferred: Boolean(paused) || undefined,
        error: `${why} (retry ${headAttempts} in ~${retry.minutes}m)`,
        durable: saved.durable,
        persistError: saved.error,
      };
    }

    async function flush(opts) {
      // A reconfiguration holds enqueues and flushes until the endpoint,
      // token and quarantine handoff are committed atomically (P1-2).
      while (reconfiguring) await reconfiguring;
      if (inFlight || queue.length === 0 || !endpoint) return { sent: 0 };
      // An unresolved quarantine holds EVERYTHING: the queued events belong
      // to the previous destination and were never safely parked, so not
      // even a forced flush ("Send now") may deliver anywhere — the next
      // configure() retries the parking, and only its success unpauses.
      if (paused === 'quarantine') {
        return { sent: 0, deferred: true, paused, error: pausedMessage() };
      }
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
      inFlightBatch = batch;
      let releaseFlushDone;
      flushDone = new Promise((resolve) => { releaseFlushDone = resolve; });
      try {
        const res = await fetchWithTimeout(endpoint, {
          method: 'POST',
          redirect: 'error',
          headers: Object.assign(
            { 'content-type': 'application/json' },
            token ? { authorization: `Bearer ${token}` } : {}
          ),
          body: JSON.stringify({ schemaVersion: 1, events: batch }),
        });
        if (!res.ok) {
          const status = res.status;
          if (status >= 300 && status < 400) {
            // Redirects/captive portals are not delivery; keep the queue and
            // pause after the retry budget instead of dead-lettering events.
            return await retryOrDrop(
              batch,
              `governance endpoint ${status}: redirect not followed`,
              retryAfterMs(res),
              { pauseAtLimit: true, pause: 'network' }
            );
          }
          if (PAUSE_STATUS.has(status)) {
            // The collector judged the configuration, not the events: the
            // queue is kept and reporting pauses. The hourly schedule
            // self-heals a transient credential problem; a person (or a
            // reconfiguration) can force it sooner. Persist the pause so a
            // worker restart does not reset it (P1-5).
            paused = status === 404 ? 'config' : 'auth';
            headAttempts = 0;
            nextAttemptAt = Date.now() + PAUSE_RETRY_MS;
            const saved = await save();
            return {
              sent: 0,
              deferred: true,
              paused,
              error: pausedMessage(),
              durable: saved.durable,
              persistError: saved.error,
            };
          }
          if (status >= 400 && status < 500 && !RETRYABLE_STATUS.has(status)) {
            return await dropBatch(
              batch,
              `governance endpoint ${status}: these events will never be accepted, dropped ${batch.length}`
            );
          }
          // 408/429/5xx: the endpoint is reachable and refuses for now —
          // a rate limit or a transient failure (full disk, locked
          // database). The events are fine; keep them, back off honouring
          // Retry-After, and pause with the queue intact at the budget
          // rather than dead-lettering an outage's worth of telemetry.
          return await retryOrDrop(batch, `governance endpoint ${status}`, retryAfterMs(res), { pauseAtLimit: true, pause: 'server' });
        }
        // The contract requires the collector JSON acknowledgement: a 200
        // with an HTML login/captive-portal body (or no JSON content type)
        // is not delivery. Hold the batch and retry; after maxAttempts pause
        // instead of dropping so an outage cannot destroy the queue.
        const contentType = res.headers && typeof res.headers.get === 'function'
          ? String(res.headers.get('content-type') || '')
          : '';
        if (!/^\s*application\/json(?:\s*;|$)/i.test(contentType)) {
          return await retryOrDrop(
            batch,
            `governance endpoint 200: content-type is not JSON (${contentType || 'missing'})`,
            0,
            { pauseAtLimit: true, pause: 'ack' }
          );
        }
        let body;
        try {
          body = await res.json();
        } catch (e) {
          return await retryOrDrop(
            batch,
            'governance endpoint 200: response is not JSON',
            0,
            { pauseAtLimit: true, pause: 'ack' }
          );
        }
        const problem = ackProblem(body);
        if (problem) {
          return await retryOrDrop(
            batch,
            `governance endpoint 200: ${problem}`,
            0,
            { pauseAtLimit: true, pause: 'ack' }
          );
        }
        headAttempts = 0;
        nextAttemptAt = 0;
        paused = null; // the destination accepts us again
        // The 200 body is part of the contract (2026-12-20 review,
        // §1-ter-3): accepted events were stored; `invalid` ones were
        // refused per-event — a contract mismatch, not a transport
        // failure. They will never be accepted by this collector, so
        // keeping them would resend forever; they leave the queue, but
        // the refusal is counted and named — a rejection must never be
        // silent the way it was before this parse (the only trace used
        // to be a dashboard footer total). `storageFailed` ones are the
        // opposite (review follow-up 1): a disk-full or locked database
        // is retryable, so the batch is held whole and resent — accepted
        // members come back as duplicates the collector dedupes by
        // eventId. Held whole rather than matched against the reported
        // errors because that array is capped at 20 and would silently
        // miss the rest of a large batch.
        let rejectedNow = 0;
        let rejectedWhy = '';
        let retryQueued = 0;
        let sent = batch.length;
        let heldWhy = '';
        const n = Number(body.invalid);
        if (Number.isFinite(n) && n > 0) {
          rejectedNow = Math.min(n, batch.length);
          rejected += rejectedNow;
          const first = body.errors && body.errors[0];
          rejectedWhy = first && first.error
            ? `collector rejected ${rejectedNow} event(s), first: ${first.eventId || '?'}: ${first.error}`
            : `collector rejected ${rejectedNow} event(s)`;
        }
        const s = Number(body.storageFailed);
        if (Number.isFinite(s) && s > 0) {
          // Not sliced: the batch stays queued for the next flush.
          // A permanent refusal inside a storage-failing batch is held
          // too — reclassifying it here would drop an event on a guess,
          // which is exactly what this parse exists to prevent. The
          // collector dedupes on redelivery.
          retryQueued = batch.length;
          sent = Math.max(0, Math.min(Number(body.accepted) || 0, batch.length));
          heldWhy = `collector storage failure: ${s} event(s) held for retry`;
        }
        if (retryQueued === 0) removeBatch(batch);
        // Persist the queue (and the counters) before returning: a worker
        // death here must not resurrect a batch the collector already
        // judged, nor lose one it told us to hold.
        const saved = await save();
        return {
          // Held batch: `sent` is what this request actually stored (the
          // held remainder rides again). Normal path: the batch minus the
          // per-event refusals, as before.
          sent: retryQueued > 0 ? sent : batch.length - rejectedNow,
          rejected: rejectedNow,
          rejectedReason: rejectedWhy || undefined,
          retryQueued,
          // Per-event schema refusals on an acknowledged 200 are a partial
          // success, not a transport failure: no `error` so health does not
          // show the whole flush as FAILED (P2-4 / P3-12).
          error: heldWhy || undefined,
          durable: saved.durable,
          persistError: saved.error,
        };
      } catch (e) {
        // Network failures, redirects rejected by fetch (redirect: 'error'),
        // DNS/TLS/captive-portal interception and timeouts are not bad
        // events: retry with backoff and, at the budget, pause with the
        // queue intact rather than dropping compliance telemetry.
        return await retryOrDrop(
          batch,
          String((e && e.message) || e),
          0,
          { pauseAtLimit: true, pause: 'network' }
        );
      } finally {
        inFlight = false;
        inFlightBatch = null;
        if (flushDone) {
          const release = releaseFlushDone;
          flushDone = null;
          if (release) release();
        }
      }
    }

    // Durability-critical: resolves only after the persist settles. A
    // caller awaiting this knows the event survived a worker death when
    // (and only when) `durable` is true. On a persistence failure the
    // event stays queued in memory (the next save may still land it), but
    // the caller is told — the old fire-and-forget claimed a durability
    // the storage layer may not have delivered.
    async function enqueue(event) {
      // An event arriving during a destination handoff waits for the
      // committed endpoint, so it is queued for the new organisation and
      // never swept into the old queue's quarantine.
      while (reconfiguring) await reconfiguring;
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
      rejectedTotal: () => rejected,
      paused: () => paused,
    };
  };
})();
