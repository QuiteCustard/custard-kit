import { describe, expect, it } from 'vitest'
import { validateTwitchChannel } from './channel.js'

const nameOnly = 'Enter only the channel name: 3-25 of the letters a-z, numbers or underscores'

describe('validateTwitchChannel', () => {
  it('accepts a bare login', () => {
    expect(validateTwitchChannel('examplestreamer')).toBe(true)
    expect(validateTwitchChannel('abc')).toBe(true)
    expect(validateTwitchChannel('a_b_1')).toBe(true)
    expect(validateTwitchChannel('a'.repeat(25))).toBe(true)
  })

  // The field holds a login, not a link - a pasted URL would be sent to Helix as a channel name and
  // silently match nothing.
  it('refuses a URL rather than accepting the whole thing as a name', () => {
    expect(validateTwitchChannel('https://twitch.tv/abc')).toBe(nameOnly)
    expect(validateTwitchChannel('twitch.tv/abc')).toBe(nameOnly)
  })

  it('refuses names outside Twitch’s own length limits', () => {
    expect(validateTwitchChannel('ab')).toBe(nameOnly)
    expect(validateTwitchChannel('a'.repeat(26))).toBe(nameOnly)
  })

  it('refuses characters a Twitch login cannot contain', () => {
    expect(validateTwitchChannel('a-b')).toBe(nameOnly)
    expect(validateTwitchChannel('a b')).toBe(nameOnly)
    expect(validateTwitchChannel('a.b')).toBe(nameOnly)
    expect(validateTwitchChannel('@abc')).toBe(nameOnly)
    expect(validateTwitchChannel('café')).toBe(nameOnly)
  })

  it('asks for a value when there is none', () => {
    expect(validateTwitchChannel('')).toBe('Enter a Twitch channel name')
    expect(validateTwitchChannel(null)).toBe('Enter a Twitch channel name')
    expect(validateTwitchChannel(undefined)).toBe('Enter a Twitch channel name')
    expect(validateTwitchChannel('   ')).toBe('Enter a Twitch channel name')
    expect(validateTwitchChannel('\t\n')).toBe('Enter a Twitch channel name')
  })

  // The field stores the value as typed, and the name goes into a Helix query and a player URL
  // as it is, so a space around it would look up a channel that doesn't exist.
  it('refuses a name with spaces around it, naming the spaces', () => {
    expect(validateTwitchChannel(' abc')).toBe('Remove the spaces around the channel name')
    expect(validateTwitchChannel('abc ')).toBe('Remove the spaces around the channel name')
    expect(validateTwitchChannel(' rematchesports ')).toBe(
      'Remove the spaces around the channel name',
    )
    expect(validateTwitchChannel('\tabc\n')).toBe('Remove the spaces around the channel name')
  })

  // The spaces message only stands alone when removing them leaves a valid name.
  it('names the login rules when the name inside the spaces is not a login either', () => {
    expect(validateTwitchChannel(' a b ')).toBe(nameOnly)
    expect(validateTwitchChannel(' ab ')).toBe(nameOnly)
    expect(validateTwitchChannel(' https://twitch.tv/abc ')).toBe(nameOnly)
  })
})
