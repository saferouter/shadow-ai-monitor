# Threat model

What this agent is for, what it stops, what it does not, and how it can be
bypassed. Written to be read by a security reviewer at a buyer.

## The problem it addresses

An employee with access to customer PII, credentials or board material pastes
or uploads it into a public AI service — to summarise a contract, debug a
script, draft an email. The data leaves your perimeter to a third party with
terms you did not negotiate. This agent observes the submission at the page,
warns the employee, applies your policy (up to blocking), and reports
metadata so you can see the pattern.

## What it stops

- **Paste submissions** on the 28 registry AI services: synchronously
  prevented when policy says block *and* a governed identifier is detected
  (text blocking is content-conditional).
- **Drag-dropped files and pasted files**: an upload-wide block (`uploadAction`
  or the site action) prevents the submission synchronously, before content is
  known.
- **File-input uploads**: the selection is cleared and the site's change
  handler is stopped when policy blocks — reliably for sites that upload on
  form submit, best-effort for sites that upload the instant a file is
  selected (their handler may run before a capture-phase listener). A
  per-class scan can escalate a file input to block.
- **Nothing at the network level.** It is deliberately not a proxy: no traffic
  is rewritten, intercepted or held.

## What it does not stop (bypasses)

A determined or careless user with a managed device can:

- use an unregistered AI site — the registry gates injection; an admin can
  add a site action via `perSite`, but the manifest's match patterns are
  built at release time, so a brand-new domain needs a registry update;
- use another browser or a non-Chromium engine — only Chrome/Edge on managed
  devices run the agent;
- use mobile or desktop apps — out of scope entirely;
- type the content by hand — there is no keystroke monitoring, by design;
- copy via OS facilities outside the page (clipboard managers, screen
  capture to text);
- disable the extension if they have admin rights on the device — managed
  installs resist removal (`ExtensionInstallForcelist`), a user-installed
  one does not;
- upload inside a container/VM or from a different profile;
- use a JavaScript file picker (`showOpenFilePicker`) or a programmatic upload
  that never fires a browser-trusted paste/drop/change event, or use an input
  in a closed shadow root where `chrome.dom.openOrClosedShadowRoot` is
  unavailable (best-effort hooks);
- spoof telemetry with synthetic DOM events: the content script ignores
  `isTrusted: false` events, so page scripts cannot inject events or trigger
  blocks.

`docs/COVERAGE.md` spells out the same list from the coverage side, and its
*Surfaces beyond the browser* table maps each non-browser path to the
control that covers it instead.

Blocking is also **best-effort at the page layer**: a page's own event
listener can still read the clipboard event before or after ours. Treat the
agent as a control that raises cost and creates visibility, not a sandbox.
Network egress control (DNS/firewall/casb) remains necessary; this agent
covers what those miss — the content of a submission to an allowed site.

## Trust assumptions

- **The device is managed.** Every guarantee above assumes the administrator
  controls the browser via enterprise policy. `chrome.storage.local` is
  writable by the user and by any extension with the storage permission;
  tamper resistance starts at `chrome.storage.managed` (docs/POLICY.md).
- **The registry is trusted.** It decides where the agent activates. It is
  built into releases; changes ship through the same review.
- **The governance endpoint is trusted and must speak the v1 acknowledgement.**
  It receives metadata about employees' submissions, including device id and
  (if configured) identity. A non-JSON `200` (proxy login page, plain webhook)
  is treated as undelivered and retried, not accepted.
- **Administrative sources are authenticated by the browser.** Managed
  storage is the only source the monitored user cannot edit; under managed
  policy local `policyUrl`/`policyToken` are discarded, and an unreadable
  managed store fails closed with a `warn` floor. Without managed policy the
  local user can edit overrides, endpoint and cached remote policy (see
  `docs/POLICY.md`).
  Deploy it inside the perimeter, use TLS in front, rotate the token.

## Data handling

- Submission content (pasted text, file bytes) is read **in memory only**,
  to count identifier classes with the on-device engine, then discarded.
  There is no field for content in the event schema and none may be added
  (the schema is versioned and the collector rejects unknown fields).
- What leaves the device: site, event type, identifier-class counts, sizes,
  scan coverage numbers, timestamps, device id, agent version, and the
  optional administrator-set identity. That is the whole event — see
  docs/EVENT-SCHEMA.md.
- No browsing history is collected: visits are off by default and, when an
  admin enables `reportVisits`, only registry-site visits are reported.

## Residual risks

- A **compromised governance endpoint** sees which teams paste what classes
  of identifiers to which AI tools. That is sensitive; treat it as such.
- **False positives** erode trust quickly; audit mode first, and read the
  exception-request stream.
- The **engine is regex- and checksum-based**: obfuscated content ("send
  pan a b c d e 1 2 3 4 f") may evade counting. Strong/weak match reporting
  exists so downstream dashboards can weigh shape-only noise.
- **The collector** (if you run the reference one) holds the metadata
  database; patch it, back it up, and keep it off the public internet.

---

Maintained by [SafeRouter](https://saferouter.in).
