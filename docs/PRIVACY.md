# Privacy policy

*Shadow AI Monitor, a Chrome extension published by SafeRouter
(https://saferouter.in). Last updated 2026-12-19.*

## What the extension accesses

- Pages on the AI services listed in the [registry](../registry/registry.json).
  It runs only on those hosts.
- Text you paste (including files copied to the clipboard), and the files you
  drop or select, **at the moment of submission**, to count identifier classes
  and file sizes. File contents are read only in memory and only up to 5 MB per
  submission. Images are OCR'd on-device at the moment of submission — a
  Tesseract engine and English language data packaged inside the extension,
  running in an extension-owned offscreen document — and both the image and
  the recognized text are discarded after counting. The engine loads nothing
  from the network. Archives and other binaries are measured by size alone.

The text is processed in the page and discarded. It is never stored and never
sent anywhere. Ordinary typed text and voice input are not accessed or
inspected; native apps, IDE integrations and direct API traffic are outside the
extension's scope.

## What is stored on your device

- Your settings (policy, endpoint, token, remote policy URL).
- A random device id generated on first run.
- An enrollment credential for the configured destination, when device
  enrollment is used.

That is all. Uninstalling the extension removes it.

The token and the credential are stored encrypted at rest with a key that
lives in the extension's own storage origin, which the monitored pages
cannot reach; content scripts never receive them either (policy arrives
without tokens). This layer addresses content-script reads, not a
compromised browser renderer — see `src/secrets.js` for the exact scope.

## What is transmitted

Only if a governance endpoint is configured (by you or your organisation):
metadata events containing the site, app name, submission type, action taken,
per-class identifier **counts**, byte size, device id, agent version and
timestamp. At most once a day, when no event batch was delivered in the
previous day, the agent also sends a liveness ping: an empty batch carrying
only the device id, agent version and timestamp. It contains no counts and no
content, and a collector that does not understand it ignores it. No prompt,
file or matched text, and no browsing history (visit reporting is off by
default).

If no endpoint is configured, nothing leaves the device.

Although prompt and document contents stay local, the event stream can still
reveal employee behaviour: which AI services are used, when submissions occur,
and which categories of sensitive information were detected.

## What is not collected

- Prompt or file content, or the values that matched.
- Browsing history or activity outside the registry sites.
- Any data sent to a vendor-operated service by default. The extension does not
  contact a SafeRouter-operated server.

## External services

The extension does not contact a vendor-operated service by default. If an
organisation configures a governance endpoint, metadata events are sent to that
endpoint. The endpoint may be operated by the organisation or by a service
provider chosen by the organisation.

## Your choices

- Clear the endpoint to run in local-only mode (warnings on the device,
  nothing reported).
- Change or remove per-site and per-class rules in settings.
- Disable or uninstall the extension at any time.

## Contact

contact@saferouter.in

---

Maintained by [SafeRouter](https://saferouter.in).
