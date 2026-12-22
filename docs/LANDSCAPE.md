# Landscape

*Status: v1, 2026-12-22. A comparison with two other OSS projects working the
same problem, and what this repo should take from them.*

## Scope

Two comparable open-source projects were read end to end for this note:

- **[Onefend](https://github.com/emir38/Onefend-Anti-ShadowAI)** (Apache-2.0) —
  a full platform: NestJS backend, Next.js dashboard, a Chrome/Firefox MV3
  extension, a Tauri desktop agent, and optional Google Cloud DLP/AI
  analysis.
- **[Shadow AI Guard](https://github.com/AmanSK5/shadow-ai-guard)**
  (Apache-2.0) — a full platform too: a browser extension, endpoint
  collectors for macOS/Windows/Linux, cloud scanners, a FastAPI receiver, a
  portal, and Grafana dashboards, all driven by one registry.

Neither is the same shape as this repo, which is deliberately one browser
agent plus a neutral event contract. The useful comparison is the part they
share with us: the in-page agent, the event/finding schema, the registry, the
policy model, delivery, and deployment. Platform-wide features (dashboards,
multi-surface scanners, cloud connectors) are out of scope here and are only
mentioned where they change a design decision.

## Where the three sit

| | This repo | Onefend | Shadow AI Guard |
|---|---|---|---|
| Shape | Browser agent + contract | Full platform | Full platform |
| Extension host access | Registry domains only, no standing host permissions | `<all_urls>` | Per-site list in the manifest |
| Detection | On-device recognizers with check digits | Regex on-device, then backend DLP/AI | On-device paste guard + account resolvers |
| Content handling | Never leaves the page; counts only | Locally pre-redacted, then sent to the backend for analysis | Detector ids only; pasted text stays in the page |
| Registry | Compiled at build time from `registry/registry.json` | Dashboard-managed platform configs | One YAML compiled for every consumer, served at runtime |
| Policy source | Defaults + local + managed + optional remote, strictest wins | Per-app/per-group policies in the backend | Managed storage + portal/receiver decisions |
| Device identity | Random per-profile `deviceId`, shared ingest token | Enrollment tokens, device rows | Enrollment token exchanged for a per-device credential |
| Browsers | Chromium only | Chrome + Firefox | Chrome + Firefox |

## What the comparison confirms

- **One neutral envelope is the right contract.** Shadow AI Guard's whole
  platform is built on one finding shape: *"if a change makes the receiver
  need to know about a specific source, something has gone wrong"*
  (`docs/architecture.md` there). That is the same rule as `BACKENDS.md`
  here: the collector is the adapter hub.
- **Metadata-only is the norm, not a compromise.** Both projects keep content
  out of their findings; Shadow AI Guard's paste guard sends detector ids,
  never the pasted text. Our schema goes one step further and has no field
  for content at all.
- **Registry changes are human-gated.** Shadow AI Guard's discovery job
  queues candidates for review: *"nothing is detected until a person
  decides."* Our PR-reviewed registry is the same principle with a
  different channel.
- **Honest limits build trust.** Shadow AI Guard's README says *"treat
  findings as leads to follow up, not verdicts"* and documents exclusions
  next to its detector table. That is the register `COVERAGE.md` and
  `THREAT-MODEL.md` already aim for.

## Lessons worth adopting

### 1. Per-device credentials, not one shared ingest token

**What they do.** Shadow AI Guard puts an enrollment token in managed
policy; each browser profile exchanges it once at `/enroll` for its own
credential stored locally. Devices are listed in the portal's fleet view and
can be revoked one at a time. The details are the value:

- one profile is one device row: the serial is the MDM device id plus a
  per-profile install id, because one machine legitimately runs Chrome and
  Edge and two Chrome profiles;
- a revoked profile re-enrolls **only** when policy carries a *different*
  enrollment token, so revocation sticks until rotation;
- re-enrolling the same serial reissues in place (the reimaged laptop) and
  is refused with 409 if the device was seen within the hour;
- the shared token keeps working alongside, as the migration path.

Onefend has the same shape with enrollment tokens, device rows and
invitations.

**Why it matters here.** Our `deviceId` is a random per-profile id next to a
shared bearer token. That is enough for attribution but not for
revocation: one leaked token works everywhere, and the collector cannot
tell a real device from a copied id. It also pairs with what we already do
well: events are bound to a destination and quarantined on change, but the
credential that proves the device belongs to that organization is missing.

**Move.** Define an optional v1 enrollment handshake in the contract, let
`governance.enrollmentToken` (managed or local) trigger it, store the
credential with the destination it belongs to, and keep the shared token
working. The collector side is a separate repo.

### 2. Governance decisions are a separate layer with expiry

**What they do.** Shadow AI Guard separates the registry (*what is this
tool*) from governance (*what did we decide about it*), with three states
(`approved`, `not_approved`, `reviewing`), an owner, a reason and a
`review_due`. `review_due` is required on approvals, not refusals: *"An
approval with no expiry is the one that outlives the person who made it."*
Expiry is derived when the page is rendered and the stored record is never
rewritten: *"a clock ticking over is not a decision."* Approval never
changes finding severity: a personal account on an approved tool is still a
warn.

**Why it matters here.** Our `exception-request` event is the appeal; there
is no model yet for the answer. An exception granted after a false-positive
report should have an owner and a review date, and should expire back to
review without losing the history of who decided what.

**Move.** When the reference collector grows a review queue, use this
three-state model with derived expiry, and keep approval out of the
extension entirely.

### 3. Registry fields that separate presence from use

**What they do.** Shadow AI Guard's registry carries `inference_domains`
(the subset of domains only reached when a model is invoked),
`form: ide` (for editors that bundle AI, presence proves an editor is
installed, not that anyone sent code to a model), `license_group`, `env_vars`
and per-surface identifiers (browser/IDE extension ids, CLI config paths,
MCP config paths per OS). Paths are relative-only by schema, so collectors
never trust traversal.

**Why it matters here.** Our registry is intentionally small and drives only
match patterns and the coverage doc. But the presence-vs-use distinction is
directly relevant to `reportVisits`: a visit is presence, not use. Encoding
that distinction as data (rather than prose) keeps downstream dashboards
honest.

**Move.** Keep the schema small; add a field only when a consumer reads it.
If visit reporting grows, label it as presence.

### 4. Detector hygiene: measure noise, document exclusions

**What they do.** Shadow AI Guard's `guard.js` lists the detectors it
deliberately does **not** ship and why (UK sort codes collide with dd-mm-yy
dates, dates of birth, passport numbers, a single email), because *"the
false-positive rate would train people to ignore the overlay."* A card
regex change is documented with its measurement: over 50,000 generated
samples of SVG path data, phone numbers, timestamps and reference numbers,
false positives fell from 5.97% to 0% while every real card format still
matched. Classification markings come from managed config, and bare
`CONFIDENTIAL` matches only in caps so disclaimer footers stay silent.

**Why it matters here.** We already report strong vs shape-only matches,
which is a better primitive than either project has. What we lack is a
measured false-positive number per class and explicit notes on what each
class deliberately does not match.

**Move.** Build a small generated corpus per noisy class (`mobile`, `bank`)
and record the measured rate next to the rules.

### 5. Delivery: "sent" is not "kept", and dedupe starts on landing

**What they do.** Shadow AI Guard's receiver answers 503 when a finding
could not be stored, so a caller can tell *sent* from *kept*. A flag's
dedupe window opens when the report lands, not when it was attempted, so a
refused report is retried instead of being silenced. Paste findings cannot
be re-derived, so refused ones go to a bounded queue (100 events, seven
days) retried oldest-first. Protection works whether or not reporting does.

**Why it matters here.** Our ack contract and quarantine already go further
than either project. Two ideas are still worth taking: dedupe windows must
start at acknowledgement, and every doc should say plainly that enforcement
does not depend on delivery.

### 6. Warn mode can still intercept, and the override is a signal

**What they do.** Their paste guard calls `preventDefault()` in both warn and
block mode; warn then offers "Paste anyway", re-inserts the text, and reports
`overridden`. Their rollout advice is to watch false positives and the
override count, *"which is a policy conversation, not a config value."*

**Why it matters here.** We warn and let the paste proceed, and we have the
`exception-request` channel instead. Those measure different things:
override means *proceeded despite the warning*; exception means *the user
actively contested the flag*. Whether to add an override count is a UX
decision, not a default change.

### 7. Typed text can be covered at submit time without keylogging

**What they do.** Onefend intercepts Enter and Send clicks, reads the
composer's full value at that moment, locally redacts known pattern matches,
and sends the rest to the backend for DLP/AI analysis. It is submission-time
reading, not keystroke logging. The cost is visible: ~1.6k lines of
per-site selectors, shadow-DOM traversal and a plausibility scorer, plus a
`PlatformConfig` table so selectors can be fixed remotely.

**Why it matters here.** Hand-typed prompts are our biggest documented gap.
A local-only version is possible (read at submit, count on-device, send
nothing). But it would import the DOM-fragility we deliberately avoided:
our paste/drop/change listeners are site-agnostic. This is a product
decision to make explicitly: either add optional per-registry composer hints
and read-only-at-submit counting, or keep the gap and say so (as we do
today).

### 8. Enterprise extension release engineering

**What they do.** Shadow AI Guard's extension README covers pinned manifest
keys (the extension id survives repacks; the `.pem` is the signing key and
losing it forces a redeployment), self-hosted `.crx` plus `updates.xml`,
`ExtensionSettings` with `override_update_url` (*without it browsers install
from the forcelist and then never reliably update*), a daily
`requestUpdateCheck()` heartbeat, rollback by re-pointing the update manifest
at the previous `.crx`, MDM/GPO payloads for managed storage, and Firefox's
AMO self-distribution signing.

**Why it matters here.** `DEPLOYMENT.md` covers force-install and managed
policy but stops before packing, update hosting, rollback and verification.
That is a documentation gap we can close, and the update heartbeat is a
small code addition.

### 9. Health signals that distinguish "clean" from "broken"

**What they do.** Their portal's Sources page says which sources are
reporting, set up but silent, or not enabled: *"a source that reports
nothing might be clean or might be broken; those look identical in a log
stream."* The receiver exposes `/healthz` and `/metrics`, and the extension
sends a daily heartbeat.

**Why it matters here.** We show delivery health in the popup, but a
collector cannot tell "no submissions" from "extension broken". A daily
metadata heartbeat is small and closes that.

### 10. Documentation as a trust artifact

Both projects ship troubleshooting, testing, privacy/DPIA and evidence docs
beyond a policy page. Shadow AI Guard's line, *"this is workplace monitoring
in most jurisdictions and usually warrants a DPIA"*, is worth linking from
`PRIVACY.md` and `DEPLOYMENT.md`. Copyright/NOTICE/trademark files matter
once a project has a community, not before.

## Deliberately not copying

- **`<all_urls>` host access and a MAIN-world fetch/XHR interceptor.**
  Onefend patches the page's network APIs to inspect (and sometimes modify)
  request bodies. It catches programmatic uploads that DOM events miss, but
  it sees every request body and needs broad access. Our event-only,
  registry-scoped design is the deliberate trade-off.
- **Sending prompt text to a backend for classification.** Onefend
  pre-redacts known patterns locally, but the remaining text still leaves the
  browser. Our content-never-leaves-the-page rule is stricter; keep it.
- **Per-site DOM selectors as the primary discovery mechanism.** It is the
  source of most of Onefend's extension complexity and needs constant
  maintenance as vendors rename things.
- **Full-platform scope.** Backend, portal, scanners and collectors are
  separate repos for a reason; this repo's value is a reviewable agent with
  a stable contract.
- **Retry-and-drop queues.** Onefend's queue drops after three retries and
  drops oldest on overflow. Our reporter already does better.
- **Compiling governance approval into detector artifacts.** Shadow AI
  Guard explicitly removed this because detectors never read it.

## Priority for this repo

1. **Enrollment / per-device credentials** in the event contract (collector
   side lives in the collector repo).
2. **Governance decisions with owner, review date and derived expiry** for
   exception requests.
3. **Deployment guide completion**: packing, pinned key, update hosting,
   `override_update_url`, rollback, verification, update heartbeat.
4. **Detector hygiene pass**: measured false-positive rates and documented
   exclusions per noisy class.
5. **Heartbeat event** so silence is distinguishable from clean.
6. ~~**Decide** on warn-mode override counting and submit-time typed-text
   capture.~~ *Declined 2026-12-22: no warn-mode override mechanism and no
   typed-text checking.*
7. ~~**Firefox portability**, blocked mainly on a non-`offscreen` OCR path.~~
   *Declined 2026-12-22: not planned for now.*

Status 2026-12-22: items 1-5 landed; 6-7 declined (see `CHANGELOG.md`).

## What is already ahead

Worth keeping, and not to be regressed by any of the above: no standing host
permissions; content never leaves the page; ack-validated delivery with
destination quarantine and durable retry state; managed policy as a floor
that local overrides cannot loosen; policy provenance rules; a generated
coverage matrix; the `submissionId`/delta-addendum contract for uploads.

---

Maintained by [SafeRouter](https://saferouter.in).
