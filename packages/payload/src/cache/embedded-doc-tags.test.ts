import { describe, expect, it } from 'vitest'
import { embeddedDocTags } from './embedded-doc-tags.js'

describe('embeddedDocTags', () => {
  it('tags populated docs at a top-level path by id', () => {
    const docs = [{ team: { id: 4, slug: 'abc' } }, { team: { id: 7 } }]

    expect(embeddedDocTags(docs, { team: 'teams' })).toEqual(['teams_4', 'teams_7'])
  })

  it('steps through arrays, nested groups and join docs', () => {
    const docs = [
      {
        roster: [{ player: { id: 1 } }, { player: { id: 2 } }],
        hero: { image: { id: 'img-1' } },
        sets: { docs: [{ id: 9 }, { id: 10 }] },
      },
    ]

    expect(
      embeddedDocTags(docs, { 'roster.player': 'users', 'hero.image': 'media', sets: 'sets' }),
    ).toEqual(['users_1', 'users_2', 'media_img-1', 'sets_9', 'sets_10'])
  })

  it('gives a relation held as a bare id no tag', () => {
    expect(embeddedDocTags([{ team: 4 }, { team: null }, {}], { team: 'teams' })).toEqual([])
  })

  it('lists each tag once', () => {
    const docs = [{ team: { id: 4 } }, { team: { id: 4 } }]

    expect(embeddedDocTags(docs, { team: 'teams' })).toEqual(['teams_4'])
  })
})
