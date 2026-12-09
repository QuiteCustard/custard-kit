import { describe, expect, it } from 'vitest'
import { characterCount, firstCharacters } from './character-count.js'

describe('characterCount', () => {
  it('counts an emoji as one character', () => {
    expect(characterCount('gg 🎮')).toBe(4)
    expect(characterCount('')).toBe(0)
  })
})

describe('firstCharacters', () => {
  it('keeps whole emoji and leaves shorter text alone', () => {
    expect(firstCharacters('🎮🎮🎮', 2)).toBe('🎮🎮')
    expect(firstCharacters('gg', 5)).toBe('gg')
  })
})
