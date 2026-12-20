/*
 * Shadow AI Monitor — the event envelope.
 *
 * Metadata only, by construction: there is no field for prompt or file
 * content, and none may be added. `classes` carries per-class counts, never
 * the matched text.
 */
(function () {
  'use strict';
  const SR = (globalThis.SR = globalThis.SR || {});
  let seq = 0;

  SR.buildEvent = function (input) {
    const classes = input.classes || {};
    const total = Object.keys(classes).reduce((n, k) => n + Number(classes[k] || 0), 0);
    // UUIDs let collectors dedupe; the compact form is the fallback for
    // contexts without crypto.randomUUID.
    const eventId = globalThis.crypto && crypto.randomUUID
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${(seq++).toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    return {
      schemaVersion: 1,
      eventId,
      ts: new Date().toISOString(),
      site: String(input.site || ''),
      app: String(input.app || input.site || ''),
      type: input.type, // paste | drop | upload | visit | exception-request
      action: input.action, // allowed | audited | warned | blocked
      classes,
      totalIdentifiers: total,
      // Matches whose strength is "strong" (check-digit valid, specific
      // shape, or context-vouched). `classes`/`totalIdentifiers` remain
      // the full counts; collectors use this to triage shape-only noise.
      ...(input.strongIdentifiers === undefined
        ? {}
        : { strongIdentifiers: Number(input.strongIdentifiers) || 0 }),
      bytes: Number(input.bytes) || 0,
      // Uploads only: how many of `bytes` the on-device scan actually read
      // (a cap or an unscannable file leaves the rest unscanned).
      ...(input.scannedBytes === undefined ? {} : { scannedBytes: Number(input.scannedBytes) || 0 }),
      // Uploads only: text/PDF files expected to be scannable that yielded
      // nothing — makes under-coverage visible instead of silent.
      ...(input.unscannedFiles === undefined ? {} : { unscannedFiles: Number(input.unscannedFiles) || 0 }),
      // Exception requests only: the eventId of the event being contested.
      ...(input.relatedEventId === undefined ? {} : { relatedEventId: String(input.relatedEventId || '') }),
      // Only when an administrator set an identity (managed policy or the
      // remote document): maps events to people or teams instead of just
      // device ids. Never accepted from local overrides — see composePolicy.
      ...(input.subject === undefined ? {} : (() => {
        const user = String((input.subject && input.subject.user) || '').slice(0, 200);
        const email = String((input.subject && input.subject.email) || '').slice(0, 254);
        return user || email ? { subject: { user, email } } : {};
      })()),
      deviceId: input.deviceId || null,
      agentVersion: SR.VERSION || '0.1.0',
    };
  };

  // One-line human summary for the popup or a governance dashboard.
  SR.eventSummary = function (e) {
    const ids = e.totalIdentifiers ? ` · ${e.totalIdentifiers} identifier${e.totalIdentifiers === 1 ? '' : 's'} (${Object.keys(e.classes).join(', ')})` : '';
    return `${e.action} · ${e.type} · ${e.site}${ids}`;
  };
})();
