# Contributing

Thanks for helping. The most useful contributions are registry entries,
detection rules, reporting integrations and docs.

## Setup

```bash
npm run build   # registry -> src/registry.js + manifest.json
npm test
```

Load the extension from `chrome://extensions` (Developer mode → Load unpacked).

## Good first issues

1. **Add an AI app** to `registry/registry.json` (one entry, alphabetical by
   domain), run `npm run build && npm test`, and open a PR with the app's URL.
2. **Report a false positive**: which class, the shape that matched, and (if
   you can) a synthetic example that reproduces it.
3. **Improve docs**: anything unclear in `README.md` or `docs/`.

## Ground rules

- Never submit real client data, credentials or personal information in an
  issue, test or PR. Use synthetic identifiers.
- The event schema is metadata-only. A change that adds content fields will
  be rejected.
- Detection changes need a test vector (positive and negative).
- Keep the extension dependency-free at runtime; no remote code.

## Developer Certificate of Origin

By submitting a PR you certify the [DCO](https://developercertificate.org/):
you wrote the contribution (or have the right to submit it) and it may be
distributed under the project's license. Sign commits with `git commit -s`.

## Security

Do not open a public issue for a vulnerability. See [SECURITY.md](SECURITY.md).
