# @quitecustard/core

Framework-free TypeScript helpers. No peer dependencies. One module per file — no barrels — so
imports name the exact module:

```ts
import { normaliseSlug } from '@quitecustard/core/format/normalise'
import { detectImageMimeType } from '@quitecustard/core/media/image-mime'
```

## Install

```
pnpm add @quitecustard/core
```

Every module is a subpath export, so TypeScript needs `moduleResolution` set to `bundler`,
`node16` or `nodenext` — the legacy `node` resolution can't see subpath exports at all.

## Contents

- `utils/` — sleep, is-record, read-json, one-of, numbers, safe-equal, form-data, slug-to-label,
  rgb-to-hex, cn, held, poll-loop, base64url, signed-token
- `utils/css-colour` — `cssColour(value)`: the value trimmed when it is exactly one hex,
  `rgb()`, `rgba()`, `hsl()`, `hsla()` or `oklch()` colour, else null, so an author-editable
  colour can't carry a second declaration into an inline `style`
- `format/` — normalise (transliteration/slug/IGN pipeline), get-initials, ordinal, sanitise-text,
  profanity
- `format/date` — isValidDate, dateRangeReversed, dateRangeNotAfter, and the `<input type="datetime-local">` ↔ ISO
  pair (dateInputToIso / isoToDateInput), plus formatDate over date-fns
- `format/amount` — `formatAmount(amount, symbol, intlLocale)`: locale-aware grouping with the
  caller's own currency symbol
- `media/` — image-mime, video-mime (magic-byte sniffing, including SVG and GIF)
- `media/upload-mime` — `detectUploadMimeType(bytes)`: JPEG, PNG, APNG, WebP, GIF, TIFF, AVIF,
  MP4, M4V, QuickTime or WebM, else null. Any type it returns is the one Payload's upload check
  (file-type 21) gives the same bytes, so a hook can refuse anything else in its own words before
  Payload's check runs. Each host picks which of the types it takes
- `media/png-chunks` — `pngChunks(bytes)`: a PNG's whole chunks in order, with their bounds, up
  to IEND
- `media/accent-colour` — pickAccentColour: the most saturated pixel near mid-lightness from raw
  RGB/RGBA bytes (the caller decodes), plus formatRgb / rgbToHex / parseRgb
- `url/stream-target` — Twitch/YouTube URL parsing
- `url/link-protocol` — validateLinkUrl / trimLinkUrl / isHttpUrl / sanitiseHttpUrl: a protocol
  allowlist for an author-editable href, so `javascript:` and `data:` can't reach an anchor
- `styles/container.css` — the `.ck-container` full-bleed grid: children sit in a centred
  column capped at `--ck-container-width`, a child with `col-span-full` runs edge to edge.
  Plain CSS, shipped as-is, not a module

## Notes

- `format/profanity` exports `createProfanityChecker({ allowedTerms, blockedTerms })` — word lists
  are constructor options, never baked into the module.
- `utils/cn` exports plain `cn` plus `createCn(config)` for a project whose `@theme` declares custom
  tokens tailwind-merge would otherwise misclassify.
- `utils/read-json` reads parsed JSON one step at a time — `field(field(body, 'team'), 'name')` —
  so a parser checks each value it reads instead of asserting the body's whole shape. From 0.6.0,
  `numberOrNull(value)` keeps a finite number, and `listOf(value, parse)` keeps the items a parser
  reads and leaves out the ones it gives null for.
- `utils/held` is an in-memory cache for one server process (`createHeld({ maxEntries, keep })`):
  values held for the seconds each caller asks, concurrent loads of a key shared, and nothing
  written to a platform data cache that bills per write. On serverless each instance holds its own.
- `utils/poll-loop` (`startPollLoop(poll, { intervalMs })`) needs a browser `document`: a hidden
  page polls at most every 5 s and stops after 10 minutes hidden, both options. `poll` may be async;
  a poll that throws or rejects is logged and the loop carries on.
- `format/sanitise-text`'s `sanitiseProfileText(value, maxLength)` strips controls, zero-width
  characters, every bidi control (isolates and U+061C included), the blank Hangul and braille
  fillers, the soft hyphen, the Khmer invisible vowels, the Mongolian vowel separator and U+FFF0 to
  U+FFF8. It keeps the combining grapheme joiner, variation selectors and tag characters, which
  carry spelling. ZWNJ and ZWJ stay only where they join: inside an emoji ZWJ sequence, between two letters
  of a script that spells with them, and a ZWJ after a Brahmic virama. From 0.6.1, `maxLength`
  counts UTF-16 units, as a Payload field's `maxLength` does, and the cut keeps whole graphemes. A
  name with nothing visible left comes back as `''`.
- `format/date`'s `formatDate` renders a value that isn't a date (an empty or malformed string, an
  invalid `Date`) as `''` rather than throwing mid-render.
- `utils/signed-token` (`signToken(value, expiresAt, secret)`, `readToken(token, { secret, now })`)
  signs state a client carries between server calls with HMAC-SHA256 on Web Crypto: readable by the
  client, never changeable by it, so nothing secret goes in. The same value, expiry and secret sign
  to the same token, so an expiry worked out from the value gives a cacheable address. The secret
  is at least 32 characters.
- `format/date` takes a date-fns `Locale` object directly rather than a locale string, so the kit
  never has to know which locales a project ships.
- `media/image-mime` verifies that `<svg` is the document's **root** element — an HTML page with an
  inline `<svg>` is rejected, since browsers execute script in anything served as `image/svg+xml`.
- `styles/container.css` works with its defaults as is. To change them, set
  `--ck-container-width` or `--ck-container-gap` on `:root` from any file or layer, or on
  one container element to affect only it; the fallbacks are 1400px and 1rem (2rem from 1280px). In
  a Tailwind v4 stylesheet, import it after `tailwindcss`: the class lives in the `components` layer
  so grid utilities on a child still win. `col-span-full` is defined inside the container too, so
  full bleed needs no Tailwind.

  ```css
  @import 'tailwindcss';
  @import '@quitecustard/core/styles/container.css';

  :root {
    --ck-container-width: 1120px;
  }
  ```

MIT licensed. Source: [custard-kit](https://github.com/QuiteCustard/custard-kit).
