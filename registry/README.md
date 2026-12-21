# AI Application Registry

The catalogue of AI surfaces the Shadow AI Monitor watches: places where a
person can paste sensitive text or upload a document. One JSON file is the
source of truth; `npm run build` turns it into the extension's site matches.

## The shape

```json
{
  "domain": "gemini.google.com",
  "name": "Google Gemini",
  "tier": 1,
  "type": "general-chat",
  "capabilities": ["text", "file-upload", "image-upload"],
  "surfaces": ["web", "mobile"]
}
```

| Field | Meaning |
|---|---|
| `domain` | Exact hostname. The generated manifest matches the domain and its subdomains. |
| `name` | Display name. |
| `tier` | 1 mainstream chat · 2 other chat/research · 3 AI-enabled workplace apps. |
| `type` | general-chat · document-ai · research-ai · coding-ai · developer-ai · productivity-ai. |
| `capabilities` | text · file-upload · image-upload · voice · connectors. |
| `surfaces` | web · desktop · mobile · extension · ide · api · office-embedded · whatsapp-embedded. |
| `paths` | Optional path scope (e.g. `/chat*`). Omitted = whole host. |

The registry is a catalogue of sites only — it carries no enforcement policy. Whether a site warns or blocks is administrator-configured (see [`docs/POLICY.md`](../docs/POLICY.md)). The full JSON Schema is in [`schema.json`](schema.json).

## Adding an app

1. Add one entry to `apps` in `registry.json` (keep it alphabetical by domain).
2. Run `npm run build` and `npm test`.
3. Open a PR with the app's public URL and why it belongs (paste or upload of
   documents is possible there).

## Review checklist

- The domain is the exact hostname users type, not a marketing URL.
- The app accepts pasted text or file uploads (otherwise there is nothing to
  monitor).
- `paths` is set when only part of a host is an AI surface (e.g. a chat path on
  a broader platform). Host-only matching over-governs.
- No personal data, credentials or internal URLs in the entry.

## Privacy

The registry is a public list of services. Events are metadata only: site,
submission type, identifier class counts, bytes and action. Never content.
