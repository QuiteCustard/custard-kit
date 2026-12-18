import { describe, expect, it } from 'vitest'
import { isStartggUrl, validateStartggTournamentUrl, validateStartggUrl } from './validate-url.js'

const eventMessage =
  'Enter a start.gg event link, such as https://www.start.gg/tournament/spring-cup/event/singles'
const tournamentMessage =
  'Enter a start.gg tournament link, such as https://www.start.gg/tournament/spring-cup'
const tooLongMessage = 'Enter a start.gg link of 500 characters or less'
const slugMessage =
  'Enter a start.gg link with only the letters a-z, numbers, hyphens and underscores in its path'

describe('validateStartggUrl', () => {
  it('parses an event URL into its two slugs', () => {
    expect(validateStartggUrl('https://start.gg/tournament/abc/event/singles')).toEqual({
      tournamentSlug: 'abc',
      eventSlug: 'tournament/abc/event/singles',
    })
  })

  it('accepts the www host', () => {
    expect(validateStartggUrl('https://www.start.gg/tournament/abc/event/singles')).toMatchObject({
      tournamentSlug: 'abc',
    })
  })

  it('ignores trailing path segments beyond the event', () => {
    expect(
      validateStartggUrl('https://start.gg/tournament/abc/event/singles/overview'),
    ).toMatchObject({ eventSlug: 'tournament/abc/event/singles' })
  })

  it('refuses another host', () => {
    expect(validateStartggUrl('https://evil.test/tournament/abc/event/singles')).toBe(eventMessage)
  })

  it('refuses a URL that is not an event', () => {
    expect(validateStartggUrl('https://start.gg/tournament/abc')).toBe(eventMessage)
    expect(validateStartggUrl('https://start.gg/user/xyz')).toBe(eventMessage)
  })

  it('refuses malformed input', () => {
    expect(validateStartggUrl('not a url')).toBe(eventMessage)
    expect(validateStartggUrl(`https://start.gg/${'a'.repeat(600)}`)).toBe(tooLongMessage)
  })

  // The slugs are interpolated into an API query, so anything outside [\w-] is refused.
  it('refuses slugs with characters outside the allowlist', () => {
    expect(validateStartggUrl('https://start.gg/tournament/a b/event/singles')).toBe(slugMessage)
  })

  // The message names the letters a-z: an accented letter is outside [\w-], a capital is not.
  it('refuses an accented letter and accepts a capital, as the message says', () => {
    expect(validateStartggUrl('https://start.gg/tournament/café/event/singles')).toBe(slugMessage)
    expect(validateStartggUrl('https://start.gg/tournament/Spring-Cup/event/Singles')).toEqual({
      tournamentSlug: 'Spring-Cup',
      eventSlug: 'tournament/Spring-Cup/event/Singles',
    })
  })

  it('applies a caller’s blocklist with a caller’s message', () => {
    const options = {
      blockedEventSlugs: new Set(['tournament/abc/event/singles']),
      blockedMessage: 'That event cannot be synced.',
    }

    expect(validateStartggUrl('https://start.gg/tournament/abc/event/singles', options)).toBe(
      'That event cannot be synced.',
    )
    expect(
      validateStartggUrl('https://start.gg/tournament/abc/event/doubles', options),
    ).toMatchObject({
      tournamentSlug: 'abc',
    })
  })

  it('refuses a blocked event with its own message when the caller gives none', () => {
    const options = { blockedEventSlugs: new Set(['tournament/abc/event/singles']) }

    expect(validateStartggUrl('https://start.gg/tournament/abc/event/singles', options)).toBe(
      "This event can't be synced",
    )
  })

  it('has no blocklist of its own', () => {
    expect(validateStartggUrl('https://start.gg/tournament/abc/event/singles')).toMatchObject({
      tournamentSlug: 'abc',
    })
  })
})

describe('validateStartggTournamentUrl', () => {
  it('parses a tournament URL into its slug', () => {
    expect(validateStartggTournamentUrl('https://start.gg/tournament/abc')).toEqual({
      tournamentSlug: 'abc',
    })
    expect(validateStartggTournamentUrl('https://www.start.gg/tournament/abc-2_x/')).toEqual({
      tournamentSlug: 'abc-2_x',
    })
  })

  it('reads any page beneath a tournament as that tournament', () => {
    expect(validateStartggTournamentUrl('https://start.gg/tournament/abc/details')).toEqual({
      tournamentSlug: 'abc',
    })
    expect(
      validateStartggTournamentUrl('https://start.gg/tournament/abc/event/singles/brackets/1/2'),
    ).toEqual({ tournamentSlug: 'abc' })
    expect(validateStartggTournamentUrl('https://start.gg/tournament/abc?tab=events#top')).toEqual({
      tournamentSlug: 'abc',
    })
  })

  // A URL that merely CONTAINS "start.gg/tournament/x" is not a start.gg URL: the host decides.
  it('refuses another host, however the path reads', () => {
    expect(validateStartggTournamentUrl('https://evil.test/start.gg/tournament/abc')).toBe(
      tournamentMessage,
    )
    expect(validateStartggTournamentUrl('https://start.gg.evil.test/tournament/abc')).toBe(
      tournamentMessage,
    )
  })

  it('refuses a URL that names no tournament', () => {
    expect(validateStartggTournamentUrl('https://start.gg/tournament')).toBe(tournamentMessage)
    expect(validateStartggTournamentUrl('https://start.gg/user/xyz')).toBe(tournamentMessage)
    expect(validateStartggTournamentUrl('https://start.gg/')).toBe(tournamentMessage)
  })

  it('refuses malformed input', () => {
    expect(validateStartggTournamentUrl('not a url')).toBe(tournamentMessage)
    expect(validateStartggTournamentUrl(`https://start.gg/tournament/${'a'.repeat(600)}`)).toBe(
      tooLongMessage,
    )
  })

  // The slug is interpolated into an API query, so anything outside [\w-] is refused.
  it('refuses a slug with characters outside the allowlist', () => {
    expect(validateStartggTournamentUrl('https://start.gg/tournament/a b')).toBe(slugMessage)
    expect(validateStartggTournamentUrl('https://start.gg/tournament/café')).toBe(slugMessage)
  })
})

describe('isStartggUrl', () => {
  it('recognises a start.gg URL of any shape', () => {
    expect(isStartggUrl('https://start.gg/tournament/abc')).toBe(true)
    expect(isStartggUrl('https://www.start.gg/user/abc')).toBe(true)
    expect(isStartggUrl('HTTP://START.GG/')).toBe(true)
  })

  it('is false for another site, a lookalike host, or a bare host', () => {
    expect(isStartggUrl('https://example.test/start.gg/')).toBe(false)
    expect(isStartggUrl('https://start.gg.example.test/')).toBe(false)
    expect(isStartggUrl('https://notstart.gg/')).toBe(false)
    expect(isStartggUrl('start.gg/tournament/abc')).toBe(false)
    expect(isStartggUrl('')).toBe(false)
  })
})
