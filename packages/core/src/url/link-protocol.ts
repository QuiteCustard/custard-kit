const defaultAllowedProtocols = ['http:', 'https:', 'mailto:', 'tel:']

// A root-relative value is resolved against a placeholder origin and required to still point at it,
// rather than being pattern-matched. A `startsWith('//')` test is not enough: a browser reads
// `/\evil.test` as scheme-relative too, and resolves it to `https://evil.test/`.
const placeholderOrigin = 'https://root-relative.invalid'

const staysOnSameOrigin = (value: string): boolean => {
  try {
    return new URL(value, placeholderOrigin).origin === placeholderOrigin
  } catch {
    return false
  }
}

const offSiteMessage = 'Enter a path on this site, such as /about'

// The characters the URL parser strips from both ends of an href: C0 controls and the space.
const isStrippedEdge = (code: number): boolean => code <= 0x20

/**
 * `value` with the characters a browser strips from both ends of an href removed: C0 controls and
 * spaces, but not a no-break space or other Unicode whitespace, which a browser keeps. This is the
 * value `validateLinkUrl` judges, so store it in place of the raw input.
 */
export const trimLinkUrl = (value: string): string => {
  let start = 0
  let end = value.length

  while (start < end && isStrippedEdge(value.charCodeAt(start))) start++
  while (end > start && isStrippedEdge(value.charCodeAt(end - 1))) end--

  return value.slice(start, end)
}

// `new URL().protocol` is lowercase and ends in a colon, so the allowlist is read the same way.
const asProtocol = (protocol: string): string => {
  const lower = protocol.toLowerCase()

  return lower.endsWith(':') ? lower : `${lower}:`
}

// http: and https: are named by the one the allowlist takes, as "https://" when it takes both;
// other protocols keep their own spelling ("mailto:").
const linkMessage = (protocols: readonly string[]): string => {
  const starts = [
    ...new Set(
      protocols.map((protocol) => {
        if (protocol === 'https:') return 'https://'
        if (protocol === 'http:') return protocols.includes('https:') ? 'https://' : 'http://'

        return protocol
      }),
    ),
  ]
  const choices = [...starts, 'a /path', 'a #anchor']
  const last = choices.pop()
  const list = `${choices.join(', ')} or ${last}`

  return starts.length ? `Enter a link starting with ${list}` : `Enter ${list}`
}

/**
 * Protocol allowlist for an author-editable URL that renders into an href: root-relative paths,
 * in-page anchors, and the given protocols (default http(s)/mailto:/tel: - never
 * javascript:/data:/vbscript: etc). A protocol may be given with or without its colon, in any
 * case. Empty values pass; presence is each field's own concern.
 *
 * The value is judged as a browser reads an href: with the C0 controls and spaces around it
 * stripped (see `trimLinkUrl`), so ` /about` passes and a value of spaces alone counts as empty.
 *
 * The refusal names what the field takes, from `allowedProtocols`: by default "Enter a link
 * starting with https://, mailto:, tel:, a /path or a #anchor". A root-relative value that leaves
 * the site (`//host`, `/\host`) gets "Enter a path on this site, such as /about".
 *
 * ```ts
 * validate: (value) => (!trimLinkUrl(value ?? '') ? 'Enter a link' : validateLinkUrl(value))
 * ```
 */
export const validateLinkUrl = (
  value: string | null | undefined,
  allowedProtocols: readonly string[] = defaultAllowedProtocols,
): true | string => {
  const trimmed = trimLinkUrl(value ?? '')

  if (!trimmed || trimmed.startsWith('#')) return true
  if (trimmed.startsWith('/')) return staysOnSameOrigin(trimmed) ? true : offSiteMessage

  const protocols = allowedProtocols.map(asProtocol)
  const message = linkMessage(protocols)

  try {
    return protocols.includes(new URL(trimmed).protocol) ? true : message
  } catch {
    return message
  }
}

/**
 * Whether a raw string is an absolute http(s) URL - stricter than `validateLinkUrl`: no relative
 * paths or anchors. For render-side guards on values that came from outside a validated field.
 */
export const isHttpUrl = (raw: string): boolean => {
  try {
    const parsed = new URL(raw)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

/**
 * Import-side sanitiser for the same class of value: keep an http(s) URL as-is, collapse anything
 * else (javascript:, bare handles, garbage) to `''`.
 */
export const sanitiseHttpUrl = (value: string | null | undefined): string =>
  value && isHttpUrl(value) ? value : ''
