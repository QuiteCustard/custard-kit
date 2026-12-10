import { describe, expect, it } from 'vitest'
import { compareSnowflakes, isSnowflake, newestSnowflake, oldestSnowflake } from './snowflake.js'

describe('isSnowflake', () => {
  it('accepts a string of up to 20 digits, and nothing else', () => {
    expect(isSnowflake('80351110224678912')).toBe(true)
    expect(isSnowflake('')).toBe(false)
    expect(isSnowflake('123456789012345678901')).toBe(false)
    expect(isSnowflake('12a')).toBe(false)
    expect(isSnowflake(80351110224678912)).toBe(false)
  })
})

describe('compareSnowflakes', () => {
  // These differ only past 2^53, where both read as the same number.
  it('orders IDs that a number would read as equal', () => {
    const older = '1152921504606846976'
    const newer = '1152921504606846977'

    expect(Number(older)).toBe(Number(newer))
    expect(compareSnowflakes(older, newer)).toBe(-1)
    expect(compareSnowflakes(newer, older)).toBe(1)
    expect(compareSnowflakes(older, older)).toBe(0)
    expect(['30', '4', '200'].sort(compareSnowflakes)).toEqual(['4', '30', '200'])
  })
})

describe('newestSnowflake and oldestSnowflake', () => {
  it('pick by value, not by string order', () => {
    expect(newestSnowflake(['9', '10', '2'])).toBe('10')
    expect(oldestSnowflake(['9', '10', '2'])).toBe('2')
  })

  it('throw on an empty list', () => {
    expect(() => newestSnowflake([])).toThrow()
    expect(() => oldestSnowflake([])).toThrow()
  })
})
