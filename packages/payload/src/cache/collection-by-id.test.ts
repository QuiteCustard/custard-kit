import { beforeEach, describe, expect, it, vi } from 'vitest'
import { siteConfigFixture } from '../payload.fixture.js'

const cacheTag = vi.fn()
const cacheLife = vi.fn()
const findByID = vi.fn()
const warn = vi.fn()

vi.mock('next/cache.js', () => ({ cacheTag, cacheLife }))
vi.mock('payload', () => ({ getPayload: async () => ({ findByID, logger: { warn } }) }))

const { setSiteConfig } = await import('./site-payload.js')
const { cachedCollectionByID, collectionByID } = await import('./collection-by-id.js')

setSiteConfig(Promise.resolve(siteConfigFixture))

describe('collectionByID', () => {
  beforeEach(() => {
    cacheTag.mockClear()
    warn.mockClear()
    findByID.mockReset()
  })

  it('reads at depth 1 and resolves a missing doc to null by default', async () => {
    findByID.mockResolvedValue(null)

    expect(await collectionByID({ collection: 'posts', id: 4 })).toBeNull()
    expect(findByID).toHaveBeenCalledWith(
      expect.objectContaining({ depth: 1, disableErrors: true }),
    )
    expect(warn).toHaveBeenCalledOnce()
  })

  it('passes disableErrors: false through so a missing doc throws', async () => {
    findByID.mockRejectedValue(new Error('Not Found'))

    await expect(
      collectionByID({ collection: 'posts', id: 4, disableErrors: false }),
    ).rejects.toThrow('Not Found')
    expect(findByID).toHaveBeenCalledWith(expect.objectContaining({ disableErrors: false }))
  })

  it('tags the cached read with the doc tag', async () => {
    findByID.mockResolvedValue({ id: 4 })

    await cachedCollectionByID({ collection: 'posts', id: 4 })

    expect(cacheTag.mock.calls).toEqual([['posts_4']])
  })
})
