import { beforeEach, describe, expect, it, vi } from 'vitest'

const cacheTag = vi.fn()

vi.mock('next/cache.js', () => ({ cacheTag }))

const { tagCache } = await import('./tag-cache.js')

describe('tagCache', () => {
  beforeEach(() => cacheTag.mockClear())

  it('sends a short list in one call, without repeats', () => {
    tagCache(['a', 'b', 'a'])

    expect(cacheTag.mock.calls).toEqual([['a', 'b']])
  })

  it('splits a long list into calls of 128', () => {
    tagCache(Array.from({ length: 300 }, (_, index) => `t${index}`))

    expect(cacheTag.mock.calls.map((call) => call.length)).toEqual([128, 128, 44])
  })

  it('sends nothing for an empty list', () => {
    tagCache([])

    expect(cacheTag).not.toHaveBeenCalled()
  })
})
