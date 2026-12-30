/* Shadow AI Monitor — popup: mode, summary, and pipeline diagnostics. */
(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);

  // Detection status in plain language: which regions/profiles are active.
  // Read from the same stored configuration every other surface uses, so
  // the popup cannot disagree with what the content scripts enforce.
  function renderDetection() {
    return new Promise((resolve) => {
      chrome.storage.local.get('detectionConfig', ({ detectionConfig } = {}) => {
        const el = $('scope');
        try {
          // The same normalization the scanner applies, so the popup can
          // never disagree with what is enforced.
          const resolved = window.SR.resolveDetectionConfig(
            window.SR.normalizeDetectionConfig(detectionConfig) || window.SR.legacyDetectionConfig()
          );
          const parts = resolved.regions.map((r) => window.SR.REGION_LABELS[r] || r);
          if (resolved.profiles.global) parts.push('Global');
          const names = parts.length ? parts.join(', ') : 'nothing selected';
          const n = resolved.classes.length;
          el.textContent = `${n} class${n === 1 ? '' : 'es'} · ${names}`;
          el.title = resolved.regions.length || resolved.profiles.global
            ? `What to detect: ${resolved.regions.map((r) => `${window.SR.REGION_LABELS[r] || r} (${resolved.profiles[r]})`).join(', ')}` +
              (resolved.profiles.global ? `, Global (${resolved.profiles.global})` : '') +
              '. Change it in settings — "What to detect".'
            : 'No detection configured — nothing is scanned. Choose regions in settings.';
          el.className = names === 'nothing selected' ? 'bad' : '';
        } catch (e) {
          el.textContent = '—';
        }
        resolve();
      });
    });
  }

  function render() {
    renderDetection();
    // The effective policy comes from the service worker (defaults + local
    // + managed + remote), so the popup reflects what is actually enforced.
    chrome.runtime.sendMessage({ type: 'sam:policy-request' }, (resp) => {
      const p = resp && resp.policy
        ? window.SR.mergePolicy(window.SR.defaultPolicy(), resp.policy)
        : window.SR.defaultPolicy();
      const governed = window.SR.isGoverned(p);
      const managedDeployment = Boolean(resp && resp.managed);
      const mode = $('mode');
      mode.textContent = governed ? 'governed' : 'local';
      mode.className = 'mode ' + (governed ? 'governed' : 'local');
      $('summary').textContent = governed
        ? `Reporting to ${p.governance.endpoint}. Default action: ${p.defaultAction}.`
        : `No governance system configured: warnings stay on this device. Default action: ${p.defaultAction}.`;
      // Reporting state in plain words: on (where to) or off (local-only).
      const reporting = $('reporting');
      if (governed) {
        reporting.textContent = 'on';
        reporting.className = 'ok';
        reporting.title = `Metadata events are delivered to ${p.governance.endpoint}. Contents never are — see the privacy note in settings.`;
      } else {
        reporting.textContent = 'off (local-only)';
        reporting.className = '';
        reporting.title = 'Nothing leaves this device. Detection, warnings and blocking all work without it; configure a governance endpoint in settings to switch reporting on.';
      }

      // Remote-policy staleness (1c-8): a governed deployment whose
      // administrator document expired or stopped fetching has fallen
      // back to local + managed posture — visible, not silent.
      const remoteRow = $('remoteRow');
      const remoteEl = $('remote');
      const rp = resp && resp.remotePolicy;
      if (rp && rp.state === 'stale') {
        remoteRow.style.display = 'flex';
        remoteEl.className = 'bad';
        const age = rp.at ? ` (last accepted ${Math.round((Date.now() - rp.at) / 60000)} min ago)` : '';
        remoteEl.textContent = 'stale' + age;
        remoteEl.title = rp.error
          ? `The administrator policy document is not in effect (${rp.error}). Posture fell back to local + managed settings.`
          : 'The administrator policy document is older than 24h and is no longer trusted. Posture fell back to local + managed settings.';
      } else if (rp && rp.state === 'current') {
        remoteRow.style.display = 'flex';
        remoteEl.className = 'ok';
        remoteEl.textContent = 'current';
        remoteEl.title = rp.error
          ? `The administrator policy document is in effect, but refreshing it is failing (${rp.error}).`
          : 'The administrator policy document is in effect.';
      } else {
        remoteRow.style.display = 'none';
      }

      // Device enrollment: a queue held while this profile has no credential
      // must say why. Shows the state only; the credential never leaves the
      // service worker.
      const enrollRow = $('enrollRow');
      const enrollment = resp && resp.enrollment;
      if (enrollment && enrollment.configured) {
        enrollRow.style.display = 'flex';
        const el = $('enroll');
        if (enrollment.state === 'enrolled') {
          el.textContent = 'enrolled';
          el.className = 'ok';
          el.title = 'This browser profile holds its own device credential.';
        } else if (enrollment.state === 'refused') {
          el.textContent = 'refused';
          el.className = 'bad';
          el.title = 'The enrollment token was refused. The same token is not retried; rotate it to re-enroll.';
        } else {
          el.textContent = 'waiting';
          el.className = 'bad';
          el.title = enrollment.error
            ? `Waiting for a device credential: ${enrollment.error}`
            : 'Waiting for a device credential before events are sent.';
        }
      } else {
        enrollRow.style.display = 'none';
      }

      // Diagnostics: the persisted queue is the source of truth for depth
      // (it survives worker restarts); health comes from the last flush.
      // Quarantined events were queued for a previous reporting destination
      // and are held — never sent — until a person discards them here.
      chrome.storage.local.get(
        ['eventQueue', 'reporterHealth', 'eventQueue:quarantined', 'quarantineStats', 'deliveryMode', 'heartbeatHealth', 'permissionHealth'],
        ({ eventQueue, reporterHealth, 'eventQueue:quarantined': quarantine, quarantineStats, deliveryMode, heartbeatHealth, permissionHealth }) => {
          const depth = (eventQueue || []).length;
          if (governed) {
            $('queue').textContent = depth
              ? `${depth} event${depth === 1 ? '' : 's'} waiting`
              : 'empty';
          } else {
            $('queue').textContent = '— (local-only)';
          }

          // Stranded events from a previous destination: visible, with an
          // explicit discard — nothing is sent or deleted silently.
          const held = quarantine && Array.isArray(quarantine.events) ? quarantine.events.length : 0;
          const box = $('quarantine');
          if (held > 0) {
            box.style.display = 'block';
            const where = quarantine.destination || 'the previous destination';
            $('quarantineText').textContent =
              `${held} event${held === 1 ? '' : 's'} held back`;
            $('quarantineDetail').textContent = managedDeployment
              ? `Queued for ${where} before the reporting destination changed. They were never sent; a managed deployment retains them (discard is disabled).`
              : `Queued for ${where} before the reporting destination changed. They were never sent; discard them when you are done reviewing.`;
            $('discardBtn').style.display = managedDeployment ? 'none' : '';
          } else {
            box.style.display = 'none';
          }

          // Events the collector refused outright (bad auth, too large) are
          // dead-lettered; surface the count so the loss is never silent.
          const droppedTotal = (reporterHealth && reporterHealth.droppedTotal) || 0;
          $('droppedRow').style.display = droppedTotal > 0 ? 'flex' : 'none';
          $('dropped').textContent = String(droppedTotal);

          // Held events discarded by decision (via the quarantine banner).
          const discardedTotal = (quarantineStats && quarantineStats.discardedTotal) || 0;
          $('discardedRow').style.display = discardedTotal > 0 ? 'flex' : 'none';
          $('discarded').textContent = String(discardedTotal);

          // Quarantined events lost to the 500-event capacity: the cap
          // keeps the newest, so the oldest stranded records were removed.
          // Shown like the discarded row — a loss by capacity is still a
          // loss someone should see.
          const overflowTotal = (quarantineStats && quarantineStats.overflowTotal) || 0;
          $('overflowRow').style.display = overflowTotal > 0 ? 'flex' : 'none';
          $('overflow').textContent = String(overflowTotal);

          // Events the collector refused per-event on a 200 (contract
          // mismatch): delivered in the transport sense, never stored by
          // the collector. A refusal must be as visible as a loss.
          const rejectedTotal = (reporterHealth && reporterHealth.rejectedTotal) || 0;
          $('rejectedRow').style.display = rejectedTotal > 0 ? 'flex' : 'none';
          $('rejected').textContent = String(rejectedTotal);

          // Delivery mode: full = host permission granted for the collector
          // (CORS-independent); limited = relying on the collector's CORS
          // headers. Visible so a delivery problem is never a mystery.
          const dm = (deliveryMode && deliveryMode.mode) || 'none';
          if (governed && dm !== 'none') {
            $('accessRow').style.display = 'flex';
            const el = $('access');
            if (dm === 'full') {
              el.textContent = 'full';
              el.className = 'ok';
              el.title = 'Site access granted for the configured collector: delivery works regardless of its CORS configuration.';
            } else {
              el.textContent = 'limited';
              el.className = 'bad';
              el.title = 'No site access granted: delivery relies on the collector sending permissive CORS headers. Grant access in settings for full reliability.';
            }
          } else {
            $('accessRow').style.display = 'none';
          }

          // Stale-origin cleanup failures (Chrome refused remove() or the
          // permissions API errored): surfaced so a lingering grant is not
          // mistaken for a successful revocation.
          if (permissionHealth && permissionHealth.ok === false) {
            $('permissionRow').style.display = 'flex';
            $('permission').textContent = 'failed';
            $('permission').className = 'bad';
            const failed = Array.isArray(permissionHealth.failed) && permissionHealth.failed.length
              ? ` (${permissionHealth.failed.join(', ')})`
              : '';
            $('permission').title = `${permissionHealth.error || 'site access cleanup failed'}${failed}`;
          } else {
            $('permissionRow').style.display = 'none';
          }

          // Daily liveness ping: a failed one means the collector (or the
      // network) is not hearing from this profile even when nothing is
      // being pasted. Shown only in governed mode.
      const heartbeatRow = $('heartbeatRow');
      if (governed) {
        heartbeatRow.style.display = 'flex';
        const el = $('heartbeat');
        if (!heartbeatHealth) {
          el.textContent = 'not yet';
          el.className = '';
          el.title = 'The first liveness ping runs shortly after installation, then daily.';
        } else if (heartbeatHealth.ok) {
          el.textContent = `ok · ${new Date(heartbeatHealth.at).toLocaleTimeString()}`;
          el.className = 'ok';
          el.title = 'The collector answered the last liveness ping.';
        } else {
          el.textContent = 'failed';
          el.className = 'bad';
          el.title = heartbeatHealth.error || 'The last liveness ping got no usable answer.';
        }
      } else {
        heartbeatRow.style.display = 'none';
      }

      const flush = $('flush');
          if (reporterHealth && reporterHealth.lastFlushAt) {
            const when = new Date(reporterHealth.lastFlushAt);
            const paused = reporterHealth.paused;
            const partial = reporterHealth.lastFlushOk && (reporterHealth.lastRejected || 0) > 0;
            flush.textContent = paused
              ? `PAUSED · ${when.toLocaleTimeString()}`
              : partial
                ? `PARTIAL · ${when.toLocaleTimeString()}`
                : `${reporterHealth.lastFlushOk ? 'ok' : 'FAILED'} · ${when.toLocaleTimeString()}`;
            flush.className = reporterHealth.lastFlushOk && !paused && !partial ? 'ok' : 'bad';
            if (paused || (!reporterHealth.lastFlushOk && reporterHealth.lastError)) {
              flush.title = paused
                ? reporterHealth.lastError || 'Reporting paused — delivery is stopped, the queue is kept.'
                : reporterHealth.lastError;
            } else if (partial) {
              flush.title = `Delivered, but the collector refused ${reporterHealth.lastRejected} event(s) per-event (schema mismatch). See the rejected count below.`;
            }
          } else {
            flush.textContent = governed ? 'not yet' : '—';
            flush.className = '';
          }
          $('version').textContent = `v${window.SR.VERSION}`;
          $('flushBtn').style.display = governed ? 'block' : 'none';
        }
      );
    });
  }

  $('flushBtn').addEventListener('click', () => {
    $('flushBtn').disabled = true;
    chrome.runtime.sendMessage({ type: 'sam:flush' }, () => {
      $('flushBtn').disabled = false;
      render();
    });
  });

  $('discardBtn').addEventListener('click', () => {
    if (!window.confirm('Discard the held events? This permanently deletes them; they can never be sent.')) return;
    $('discardBtn').disabled = true;
    chrome.runtime.sendMessage({ type: 'sam:discard-quarantine' }, () => {
      $('discardBtn').disabled = false;
      render();
    });
  });

  $('open').addEventListener('click', () => chrome.runtime.openOptionsPage());
  render();
})();
