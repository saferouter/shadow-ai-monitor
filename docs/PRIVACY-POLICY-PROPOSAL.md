# Privacy-policy update proposal (for founder / legal review)

**Status:** draft only — not published, not a legal opinion, and no website
file was changed. Reviewed against the extension behaviour in this repository
and the live policy at <https://saferouter.in/privacy.html> (effective
2026-12-25, last updated 2026-12-27) on 2026-12-29.

**Update 2026-12-30:** the contact-address inconsistency flagged below is
resolved — `docs/PRIVACY.md` now lists `privacy@saferouter.in` for privacy
matters and `contact@saferouter.in` for support and sales (publisher
direction) — and the extension's options page links the published policy
(commit `3ef7e7d`). The remaining items (the §4.1/§12 amendment blocks)
await a founder-approved policy amendment pass.

## What the live policy already gets right

The live policy's "Shadow AI Monitor (browser extension)" section (4.1)
correctly states that prompt text, uploaded file contents, OCR-extracted text
and detected identifier values are processed locally and are not transmitted to
SafeRouter; that connected deployments send metadata to the governance endpoint
the customer configures; and that the event format has no field for prompt or
file content. It also says extension update checks contact the Chrome Web
Store or the customer's distribution server, and that the extension contains no
vendor analytics/telemetry.

## Gaps to consider closing (factual, code-verifiable)

1. **Local storage is only partly described.** The live policy discusses data
   received and demo accounts, but does not list what the extension stores on
   the device: detection settings, policy overrides, a random per-profile
   device id, cached remote policy, optional governance tokens/enrollment
   credential (sealed with AES-GCM; plaintext fallback if sealing is
   unavailable), queued metadata events, quarantined events after a destination
   change, and local pipeline diagnostics.
2. **Event metadata list is incomplete.** The live list omits the random device
   id, agent version, event/submission identifiers, scan coverage fields
   (`scannedBytes`, `unscannedFiles`), the daily liveness ping (device id,
   agent version, timestamp; empty events array), enrollment requests to the
   enrollment URL (device id, platform, agent version), and optional
   administrator-set user identity (`subject`) already mentioned in the live
   text. It also does not mention that `reportVisits` is off by default and,
   if enabled by an administrator, sends one visit metadata event per registry
   page load with no identifier counts.
3. **Permissions and optional site access.** At install the extension declares
   content-script access only for the supported AI sites and their subdomains,
   not for arbitrary websites, and it holds no optional host permission. On
   saving governance destinations it asks for optional browser site access for
   those configured origins only; declining keeps local-only operation and
   ordinary CORS delivery (limited mode). Access for a previous destination is
   revoked when the destination changes or reporting is disabled.
4. **Retention and deletion wording.** The live policy does not state local
   retention: live queue up to 500 events, quarantine up to 500 events held
   after a destination change (discardable by the user in unmanaged
   deployments; retained and not discardable under managed policy), latest
   health status overwriting prior status, and uninstall removing extension
   storage/IndexedDB. Collector-side retention belongs to the customer's
   collector terms, not SafeRouter.
5. **Contact address consistency.** `docs/PRIVACY.md` in this repository lists
   `contact@saferouter.in` while the live policy lists `privacy@saferouter.in`.
   Pick one address (or explain both) so the extension, store listing and
   website agree. Confirm whether `contact@` is monitored for privacy requests.

## Proposed wording to consider (not final legal text)

The following additions are written from the implementation and should be
edited/approved by the founder and, if appropriate, counsel. Do not publish
until approved and the public policy URL is updated alongside the Chrome Web
Store privacy-practices form.

> **Shadow AI Monitor — local data and permissions.** The extension stores
> settings (including detection configuration and policy overrides), a random
> per-profile device id, cached remote policy, and local diagnostics on the
> device. Governance tokens and any per-device enrollment credential are sealed
> with AES-GCM using a key in the extension's own IndexedDB; if WebCrypto or
> IndexedDB sealing is unavailable, they fall back to extension local storage
> so credentials are not lost. Content scripts receive policy without tokens.
>
> When reporting is configured, metadata events are queued locally (up to 500)
> for the configured governance endpoint; if the destination changes, events
> queued for the previous destination (up to 500) are held in quarantine and
> never sent to the new endpoint. In local-only mode no events are queued or
> transmitted. Uninstalling the extension removes its local storage.
>
> **Metadata transmitted.** Configured deployments send: site, application,
> submission type, action, per-class identifier counts (never matched values),
> byte size, scan coverage numbers, event/submission identifiers, timestamp,
> random device id and agent version; where an administrator configured an
> identity, that user identity is attached. A daily liveness ping contains only
> device id, agent version and timestamp. Enrollment sends device id, platform
> and agent version to the enrollment URL. If an administrator enables visit
> reporting (off by default), one visit metadata event per registry page load
> is sent with no identifier counts.
>
> **Permissions.** The extension's manifest declares content-script access only
> for the supported AI sites and their subdomains, and requests no optional
> host permissions at installation. Saving or enabling governance destinations
> requests optional site access only for the configured origins; declining
> leaves local detection/warnings working and delivery dependent on the
> collector's CORS headers. Access for an old destination is removed when the
> destination changes or is cleared.

## Store-consent alignment items for the founder

- Decide the canonical public privacy-policy URL (the live page is
  `/privacy.html`; `/privacy` returned 404 during this audit) and use it in the
  Chrome Web Store listing and options-page link if desired.
- Confirm whether the safe claim for local-only mode is "nothing is
  transmitted" (true in code) and ensure no marketing copy says "100% DLP" or
  "guaranteed prevention"; blocking is best-effort and content scan coverage is
  bounded.
- Confirm the contact address (`contact@` vs `privacy@`) and whether the
  proposed retention language matches the operator's actual support process.
