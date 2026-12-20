/*
 * Shadow AI Monitor — batched reporter.
 *
 * Sends the metadata envelope to whatever governance endpoint is
 * configured, with a bearer token. No content, ever. Delivery is
 * best-effort: failures back off and the queue stays bounded.
 */
(function () {
  'use strict';
  const SR = (globalThis.SR = globalThis.SR || {});

  SR.createReporter = function (opts) {
    const endpoint = opts.endpoint;
    const token = opts.token || '';
    const fetchImpl = opts.fetchImpl || ((...a) => fetch(...a));
    const maxBatch = opts.maxBatch || 20;
    const maxQueue = opts.maxQueue || 500;
    const maxAttempts = opts.maxAttempts || 5;
    let queue = [];
    let attempts = 0;
    let inFlight = false;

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
        attempts = 0;
        return { sent: batch.length };
      } catch (e) {
        attempts += 1;
        // Keep the events for a retry, but never grow without bound.
        if (attempts >= maxAttempts) {
          queue = queue.slice(batch.length);
          attempts = 0;
        }
        return { sent: 0, error: String(e) };
      } finally {
        inFlight = false;
      }
    }

    function enqueue(event) {
      if (!endpoint) return false;
      queue.push(event);
      while (queue.length > maxQueue) queue.shift();
      return true;
    }

    return { enqueue, flush, size: () => queue.length, hasEndpoint: Boolean(endpoint) };
  };
})();
