import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { CacheTagging } from './collection-by-where.js'
import { siteConfigFixture } from '../payload.fixture.js'

const cacheTag = vi.fn()
const cacheLife = vi.fn()
const find = vi.fn()

vi.mock('next/cache.js', () => ({ cacheTag, cacheLife }))
vi.mock('payload', () => ({ getPayload: async () => ({ find }) }))

const { setSiteConfig } = await import('./site-payload.js')
const { cachedCollectionByWhere, collectionByWhere, draftAwareCollectionByWhere } =
  await import('./collection-by-where.js')

setSiteConfig(Promise.resolve(siteConfigFixture))

const tagsSent = () => cacheTag.mock.calls.flat()

describe('collectionByWhere', () => {
  beforeEach(() => {
    cacheTag.mockClear()
    find.mockReset()
    find.mockResolvedValue({ docs: [] })
  })

  it('reads at depth 1 unless told otherwise', async () => {
    await collectionByWhere({ collection: 'posts' })
    await collectionByWhere({ collection: 'posts', depth: 0 })

    expect(find.mock.calls.map(([args]) => args.depth)).toEqual([1, 0])
  })

  it('attaches only the tags it is given', async () => {
    find.mockResolvedValue({ docs: [{ id: 1, team: { id: 3 } }] })

    await cachedCollectionByWhere({ collection: 'posts', tags: ['posts'] })

    expect(tagsSent()).toEqual(['posts'])
  })

  it('tags each returned doc by id or slug', async () => {
    find.mockResolvedValue({ docs: [{ id: 1, slug: 'one' }, { id: 2 }] })

    await cachedCollectionByWhere({ collection: 'posts', tagDocsBy: 'id' })
    expect(tagsSent()).toEqual(['posts_1', 'posts_2'])

    cacheTag.mockClear()
    await cachedCollectionByWhere({ collection: 'posts', tagDocsBy: 'slug' })
    expect(tagsSent()).toEqual(['posts_one'])
  })

  it('gives an empty per-doc read the bare collection tag unless emptyFallback is off', async () => {
    await cachedCollectionByWhere({ collection: 'posts', tagDocsBy: 'id' })
    expect(tagsSent()).toEqual(['posts'])

    cacheTag.mockClear()
    await cachedCollectionByWhere({ collection: 'posts', tagDocsBy: 'id', emptyFallback: false })
    expect(tagsSent()).toEqual([])
  })

  it('tags populated docs named by tagEmbedded', async () => {
    find.mockResolvedValue({ docs: [{ id: 1, team: { id: 3 } }] })

    await cachedCollectionByWhere({ collection: 'posts', tagEmbedded: { team: 'teams' } })

    expect(tagsSent()).toEqual(['teams_3'])
  })

  it('keeps the tagging options out of the Payload call on both draft branches', async () => {
    const tagging: CacheTagging = { tags: ['posts'], tagDocsBy: 'id', emptyFallback: false }

    await draftAwareCollectionByWhere({ collection: 'posts', draft: true, ...tagging })
    await draftAwareCollectionByWhere({ collection: 'posts', ...tagging })

    const [[live], [cached]] = find.mock.calls

    expect(live).toMatchObject({ draft: true })
    expect(cached.draft).toBeUndefined()

    for (const args of [live, cached])
      for (const key of ['tags', 'tagDocsBy', 'emptyFallback', 'tagEmbedded'])
        expect(args).not.toHaveProperty(key)
  })
})
