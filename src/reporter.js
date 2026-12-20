/*
 * Shadow AI Monitor — batched reporter.
 *
 * Sends the metadata envelope to whatever governance endpoint is
 * configured, with a bearer token. No content, ever. Delivery is
 * best-effort: the queue is persisted by the caller, so events survive
 * service-worker restarts, and the queue cap bounds growth — events are
 * never dropped for failing to send.
 */
(function () {
  'use strict';
  const SR = (globalThis.SR = globalThis.SR || {});

  SR.createReporter = function (opts) {
    const maxBatch = opts.maxBatch || 20;
    const maxQueue = opts.maxQueue || 500;
    const fetchImpl = opts.fetchImpl || ((...a) => fetch(...a));
    const persist = opts.persist || (() => {});
    let endpoint = opts.endpoint || '';
    let token = opts.token || '';
    let queue = (opts.restore || []).slice();
    let inFlight = false;

    function save() {
      try {
        persist(queue.slice());
      } catch (e) { /* persistence is best-effort */ }
    }

    function trim() {
      while (queue.length > maxQueue) queue.shift();
    }

    // Update the destination without losing the queue (the service worker
    // may reload whenever policy changes).
    function configure(next) {
      if (!next) return;
      if (typeof next.endpoint === 'string') endpoint = next.endpoint;
      if (typeof next.token === 'string') token = next.token;
    }

    // Pull in events persisted by a previous worker life; dedupe by id so
    // a race between in-memory and stored queues cannot double-send.
    function mergeStored(stored) {
      if (!Array.isArray(stored)) return;
      const seen = new Set(queue.map((e) => e && e.eventId));
      let changed = false;
      for (const e of stored) {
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

    async function flush() {
      if (inFlight || queue.length === 0 || !endpoint) return { sent: 0 };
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
        if (!res.ok) throw new Error(`governance endpoint ${res.status}`);
        queue = queue.slice(batch.length);
        save();
        return { sent: batch.length };
      } catch (e) {
        // Keep the events for a retry; the queue cap bounds growth.
        return { sent: 0, error: String(e) };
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
      hasEndpoint: Boolean(endpoint),
    };
  };
})();
