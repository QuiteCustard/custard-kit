import { describe, expect, it } from 'vitest'
import { isRecord } from '@quitecustard/core/utils/is-record'
import { requestFixture } from '../payload.fixture.js'
import { claimRedirectPath, upsertRedirect } from './upsert-redirect.js'

type Row = { id: number; from: string; to: unknown }

/** A redirects collection in memory, answering the four calls the module makes. */
const redirectsStore = (rows: Row[] = []) => {
  let nextId = Math.max(0, ...rows.map(({ id }) => id)) + 1
  const collections: string[] = []
  const paginated: boolean[] = []
  const fromOf = (where: unknown): unknown =>
    typeof where === 'object' && where !== null && 'from' in where ? where.from : undefined
  const equalsOf = (clause: unknown): unknown =>
    typeof clause === 'object' && clause !== null && 'equals' in clause ? clause.equals : undefined

  const payload = {
    find: async ({
      collection,
      pagination,
      where,
    }: {
      collection: string
      pagination?: boolean
      where: unknown
    }) => {
      collections.push(collection)
      paginated.push(pagination !== false)

      return { docs: rows.filter((row) => row.from === equalsOf(fromOf(where))) }
    },
    delete: async ({ collection, id }: { collection: string; id: number }) => {
      collections.push(collection)
      rows.splice(
        rows.findIndex((row) => row.id === id),
        1,
      )
    },
    // Payload's update writes only the keys `data` holds: a key of the `to` group left out keeps
    // its stored column, and an explicit null clears it.
    update: async ({ id, data }: { id: number; data: { from: string; to: unknown } }) => {
      const row = rows.find((r) => r.id === id)

      if (!row) return

      row.from = data.from
      row.to = isRecord(row.to) && isRecord(data.to) ? { ...row.to, ...data.to } : data.to
    },
    create: async ({ data }: { data: { from: string; to: unknown } }) => {
      rows.push({ id: nextId++, ...data })
    },
  }

  return { rows, collections, paginated, req: requestFixture({ payload }) }
}

const reference = (relationTo: string, value: unknown) => ({
  type: 'reference',
  reference: { relationTo, value },
  url: null,
})

describe('upsertRedirect', () => {
  it('points the old address at the document by reference', async () => {
    const { rows, req } = redirectsStore()

    await upsertRedirect({
      from: '/teams/old',
      current: '/teams/new',
      to: { relationTo: 'teams', value: 7 },
      req,
    })

    expect(rows).toEqual([{ id: 1, from: '/teams/old', to: reference('teams', 7) }])
  })

  // A paginated find also runs a count query, which no lookup here reads.
  it('looks rows up without pagination', async () => {
    const { paginated, req } = redirectsStore([
      { id: 4, from: '/teams/old', to: reference('teams', 2) },
    ])

    await upsertRedirect({
      from: '/teams/old',
      current: '/teams/new',
      to: { relationTo: 'teams', value: 7 },
      req,
    })
    await upsertRedirect({
      from: '/teams/new',
      current: '/teams/new',
      to: { relationTo: 'teams', value: 7 },
      req,
    })

    expect(paginated).toEqual([false, false, false])
  })

  it('repoints a row already at the old address instead of adding another', async () => {
    const { rows, req } = redirectsStore([{ id: 4, from: '/teams/old', to: reference('teams', 2) }])

    await upsertRedirect({
      from: '/teams/old',
      current: '/teams/new',
      to: { relationTo: 'teams', value: 7 },
      req,
    })

    expect(rows).toEqual([{ id: 4, from: '/teams/old', to: reference('teams', 7) }])
  })

  // The update keeps a `to` key it is not handed. A site that follows `url` whenever one is set
  // would go on sending visitors to the editor's old custom address.
  it('clears the custom url of a row it repoints at the document', async () => {
    const { rows, req } = redirectsStore([
      { id: 4, from: '/teams/old', to: { type: 'custom', url: '/sale' } },
    ])

    await upsertRedirect({
      from: '/teams/old',
      current: '/teams/new',
      to: { relationTo: 'teams', value: 7 },
      req,
    })

    expect(rows).toEqual([{ id: 4, from: '/teams/old', to: reference('teams', 7) }])
  })

  // Renaming back to an earlier slug: the old row still redirects away from the address the page
  // is about to answer on, which would send the page to itself.
  it('clears redirects out of the address the document moves into', async () => {
    const { rows, req } = redirectsStore([
      { id: 1, from: '/teams/new', to: reference('teams', 7) },
      { id: 2, from: '/teams/new', to: { type: 'custom', url: '/elsewhere' } },
    ])

    await upsertRedirect({
      from: '/teams/old',
      current: '/teams/new',
      to: { relationTo: 'teams', value: 7 },
      req,
    })

    expect(rows.map(({ from }) => from)).toEqual(['/teams/old'])
  })

  // An autosave arrives with the slug unchanged: writing a row would redirect the page to itself.
  it('writes nothing when the document has not moved, and clears rows pointing back at it', async () => {
    const { rows, req } = redirectsStore([
      { id: 1, from: '/teams/same', to: reference('teams', 7) },
      { id: 2, from: '/teams/same', to: reference('teams', { id: 7, slug: 'same' }) },
    ])

    await upsertRedirect({
      from: '/teams/same',
      current: '/teams/same',
      to: { relationTo: 'teams', value: 7 },
      req,
    })

    expect(rows).toEqual([])
  })

  // A row from a live address to somewhere else is an editor's override; a routine save keeps it.
  it('keeps a row at an unmoved address that points elsewhere', async () => {
    const kept = [
      { id: 1, from: '/teams/same', to: reference('teams', 8) },
      { id: 2, from: '/teams/same', to: reference('organisations', 7) },
      { id: 3, from: '/teams/same', to: { type: 'custom', url: '/sale' } },
    ]
    const { rows, req } = redirectsStore([...kept])

    await upsertRedirect({
      from: '/teams/same',
      current: '/teams/same',
      to: { relationTo: 'teams', value: 7 },
      req,
    })

    expect(rows).toEqual(kept)
  })

  // A row's target is the one `to.type` names; a reference left behind on a custom row, or on a
  // row with no type but a url, is not where it sends anyone.
  it('reads a row’s target from its type, falling back to the url only without one', async () => {
    const stale = { relationTo: 'teams', value: 7 }
    const kept = [
      { id: 1, from: '/teams/same', to: { type: 'custom', url: '/sale', reference: stale } },
      { id: 2, from: '/teams/same', to: { url: '/promo', reference: stale } },
      { id: 3, from: '/teams/same', to: { type: 'reference', reference: stale, url: '/x' } },
      { id: 4, from: '/teams/same', to: { reference: stale } },
    ]
    const { rows, req } = redirectsStore([...kept])

    await upsertRedirect({
      from: '/teams/same',
      current: '/teams/same',
      to: { relationTo: 'teams', value: 7 },
      req,
    })

    expect(rows.map(({ id }) => id)).toEqual([1, 2])
  })

  it('uses the redirects collection it is given', async () => {
    const { collections, req } = redirectsStore()

    await upsertRedirect({
      from: '/a',
      current: '/b',
      to: { relationTo: 'teams', value: 1 },
      req,
      redirects: 'site-redirects',
    })

    expect(new Set(collections)).toEqual(new Set(['site-redirects']))
  })
})

describe('claimRedirectPath', () => {
  it('deletes every redirect out of the path, whatever it points at', async () => {
    const { rows, req } = redirectsStore([
      { id: 1, from: '/live', to: reference('teams', 1) },
      { id: 2, from: '/live', to: { type: 'custom', url: '/x' } },
      { id: 3, from: '/other', to: reference('teams', 1) },
    ])

    await claimRedirectPath('/live', req)

    expect(rows.map(({ id }) => id)).toEqual([3])
  })
})
