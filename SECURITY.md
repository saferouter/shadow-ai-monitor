# Security policy

## Reporting

Email **contact@saferouter.in** with a description, reproduction steps and the
affected version. Please do not open a public issue.

We aim to acknowledge within 3 business days and to ship a fix or mitigation
within 30 days for confirmed issues.

## In scope

- The extension (`src/`, `manifest.json`): detection bypasses, content leakage
  through the event path, permission issues, XSS in the options/popup pages.
- The reporter: events that carry more than the documented metadata.
- The registry: an entry that would cause the agent to run somewhere it should
  not.

## Out of scope

- Sites not in the registry.
- The limits stated in the README (no network-level blocking, no mobile or
  desktop apps, no protection on unmanaged devices).
- Social engineering of the user.

## Known limitations

- Governance tokens and the device credential are sealed at rest with AES-GCM
  using a key in the extension origin's IndexedDB. This protects against
  content-script reads of `chrome.storage.local` and storage inspection; it is
  not protection against a compromised browser renderer. If WebCrypto or
  IndexedDB sealing is unavailable, the value is kept in extension local
  storage rather than destroyed. Use credentials scoped to the endpoint.
- Blocking is advisory: a page listener can still read a prevented event.

## Design commitments

- Metadata only: no prompt, file or matched text is stored or transmitted.
- No third-party services: only the governance endpoint the operator sets.
- Local-only mode always warns; it never silently allows.
