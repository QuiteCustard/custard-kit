import { describe, expect, it } from 'vitest'
import { isHttpUrl, sanitiseHttpUrl, trimLinkUrl, validateLinkUrl } from './link-protocol.js'

const defaultMessage = 'Enter a link starting with https://, mailto:, tel:, a /path or a #anchor'
const offSiteMessage = 'Enter a path on this site, such as /about'

describe('validateLinkUrl', () => {
  it('allows the protocols an href may carry', () => {
    expect(validateLinkUrl('https://example.test/x')).toBe(true)
    expect(validateLinkUrl('http://example.test')).toBe(true)
    expect(validateLinkUrl('mailto:someone@example.test')).toBe(true)
    expect(validateLinkUrl('tel:+441234567890')).toBe(true)
  })

  it('allows root-relative paths and anchors', () => {
    expect(validateLinkUrl('/about')).toBe(true)
    expect(validateLinkUrl('/blog/2026/post?a=1#x')).toBe(true)
    expect(validateLinkUrl('#section')).toBe(true)
  })

  it('treats an empty value as somebody else’s problem', () => {
    expect(validateLinkUrl('')).toBe(true)
    expect(validateLinkUrl(null)).toBe(true)
    expect(validateLinkUrl(undefined)).toBe(true)
  })

  it('refuses executable protocols', () => {
    expect(typeof validateLinkUrl('javascript:alert(1)')).toBe('string')
    expect(typeof validateLinkUrl('data:text/html,<script>alert(1)</script>')).toBe('string')
    expect(typeof validateLinkUrl('vbscript:msgbox(1)')).toBe('string')
  })

  // A root-relative value that a browser resolves to another ORIGIN is an open redirect, and every
  // one of these has shipped in real applications behind a `startsWith('//')` check.
  it.each([
    ['scheme-relative', '//evil.test'],
    ['backslash', '/\\evil.test'],
    ['double backslash', '/\\\\evil.test'],
    ['tab smuggled', '/\t/evil.test'],
    ['newline smuggled', '/\n/evil.test'],
    ['backslash then slash', '/\\/evil.test'],
    ['leading space before scheme-relative', ' //evil.test'],
  ])('refuses an off-origin redirect: %s', (_label, value) => {
    expect(validateLinkUrl(value)).toBe(offSiteMessage)
  })

  it('honours a caller’s protocol allowlist', () => {
    expect(validateLinkUrl('mailto:a@b.test', ['https:'])).not.toBe(true)
    expect(validateLinkUrl('https://a.test', ['https:'])).toBe(true)
  })

  it('tells the editor which links it takes', () => {
    expect(validateLinkUrl('javascript:alert(1)')).toBe(defaultMessage)
    expect(validateLinkUrl('not a link')).toBe(defaultMessage)
    expect(validateLinkUrl('ftp://a.test', ['http:', 'https:'])).toBe(
      'Enter a link starting with https://, a /path or a #anchor',
    )
    expect(validateLinkUrl('https://a.test', [])).toBe('Enter a /path or a #anchor')
  })

  // The message names only the http(s) spelling the allowlist takes, so following it never leads to
  // a value the same check refuses.
  it('names the http spelling the allowlist takes', () => {
    expect(validateLinkUrl('https://a.test', ['http:'])).toBe(
      'Enter a link starting with http://, a /path or a #anchor',
    )
    expect(validateLinkUrl('http://a.test', ['https:'])).toBe(
      'Enter a link starting with https://, a /path or a #anchor',
    )
    expect(validateLinkUrl('ftp://a.test', ['https:', 'http:'])).toBe(
      'Enter a link starting with https://, a /path or a #anchor',
    )
    expect(validateLinkUrl('http://a.test', ['http:'])).toBe(true)
  })

  it('reads a protocol given without its colon, or in capitals, as that protocol', () => {
    expect(validateLinkUrl('ftp://a.test', ['tel', 'HTTPS:'])).toBe(
      'Enter a link starting with tel:, https://, a /path or a #anchor',
    )
    expect(validateLinkUrl('tel:+441234567890', ['tel'])).toBe(true)
    expect(validateLinkUrl('https://a.test', ['HTTPS:'])).toBe(true)
  })

  it('judges a value as a browser reads an href, with its surrounding spaces stripped', () => {
    expect(validateLinkUrl(' /about')).toBe(true)
    expect(validateLinkUrl('/about \n')).toBe(true)
    expect(validateLinkUrl('\t#section')).toBe(true)
    expect(validateLinkUrl(' https://a.test ')).toBe(true)
    expect(validateLinkUrl(' javascript:alert(1)')).toBe(defaultMessage)
  })

  // A browser strips only C0 controls and spaces from an href. A no-break space stays, so a value
  // behind one resolves as a relative path to a page that doesn't exist.
  it('refuses a link behind a space a browser keeps', () => {
    const noBreak = String.fromCodePoint(0xa0)

    expect(validateLinkUrl(`${noBreak}/about`)).toBe(defaultMessage)
    expect(validateLinkUrl(`${noBreak}https://a.test`)).toBe(defaultMessage)
  })

  it('treats a value of spaces alone as empty', () => {
    expect(validateLinkUrl('   ')).toBe(true)
  })
})

describe('trimLinkUrl', () => {
  it('strips the C0 controls and spaces a browser strips from an href, and nothing else', () => {
    const noBreak = String.fromCodePoint(0xa0)

    expect(trimLinkUrl(' /about \n')).toBe('/about')
    expect(trimLinkUrl(`${String.fromCodePoint(0)}${String.fromCodePoint(0x1f)}/a`)).toBe('/a')
    expect(trimLinkUrl(`${noBreak}/about`)).toBe(`${noBreak}/about`)
    expect(trimLinkUrl('/a b')).toBe('/a b')
    expect(trimLinkUrl('  ')).toBe('')
  })
})

describe('isHttpUrl', () => {
  it('accepts only absolute http(s)', () => {
    expect(isHttpUrl('https://example.test')).toBe(true)
    expect(isHttpUrl('http://example.test')).toBe(true)
    expect(isHttpUrl('/about')).toBe(false)
    expect(isHttpUrl('mailto:a@b.test')).toBe(false)
    expect(isHttpUrl('javascript:alert(1)')).toBe(false)
    expect(isHttpUrl('not a url')).toBe(false)
  })
})

describe('sanitiseHttpUrl', () => {
  it('keeps an http(s) URL and collapses everything else', () => {
    expect(sanitiseHttpUrl('https://example.test/x')).toBe('https://example.test/x')
    expect(sanitiseHttpUrl('javascript:alert(1)')).toBe('')
    expect(sanitiseHttpUrl('@handle')).toBe('')
    expect(sanitiseHttpUrl(null)).toBe('')
    expect(sanitiseHttpUrl(undefined)).toBe('')
  })
})
