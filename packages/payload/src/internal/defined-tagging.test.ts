import { describe, expect, it } from 'vitest'
import { definedTagging } from './defined-tagging.js'

describe('definedTagging', () => {
  // The trap: a key passed as `undefined` still forms part of a `'use cache'` key, so a caller that
  // omits `tags` would get a different cache entry from one built without the key at all.
  it('leaves out every option the caller did not set', () => {
    const tagging = definedTagging({
      tags: undefined,
      tagDocsBy: undefined,
      emptyFallback: undefined,
      tagEmbedded: undefined,
    })

    expect(Object.keys(tagging)).toEqual([])
  })

  it('keeps every option the caller set, falsy ones included', () => {
    const tagging = definedTagging({
      tags: [],
      tagDocsBy: 'id',
      emptyFallback: false,
      tagEmbedded: { team: 'teams' },
    })

    expect(tagging).toStrictEqual({
      tags: [],
      tagDocsBy: 'id',
      emptyFallback: false,
      tagEmbedded: { team: 'teams' },
    })
  })
})
