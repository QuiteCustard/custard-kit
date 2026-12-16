import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import type { BasePayload } from 'payload'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { isRecord } from '@quitecustard/core/utils/is-record'
import { followsReferenceSql, redirectReference, redirectTarget } from './redirect-target.js'
import { resultRows } from '../db/sql-result.js'
import { databaseUrl, startTestPayload } from '../database.fixture.js'

const team = { relationTo: 'teams', value: 7 }

/** Every `to` shape the plugin's admin form and older writers leave, with the target it follows. */
const states: { name: string; to: Record<string, unknown>; follows: 'reference' | 'url' | null }[] =
  [
    { name: 'a reference row', to: { type: 'reference', reference: team }, follows: 'reference' },
    {
      name: 'a reference row keeping a hidden url',
      to: { type: 'reference', reference: team, url: '/sale' },
      follows: 'reference',
    },
    { name: 'a custom row', to: { type: 'custom', url: '/sale' }, follows: 'url' },
    {
      name: 'a custom row keeping a hidden reference',
      to: { type: 'custom', url: '/sale', reference: team },
      follows: 'url',
    },
    { name: 'an untyped row with a url', to: { url: '/sale', reference: team }, follows: 'url' },
    {
      name: 'an untyped row with an empty url',
      to: { url: '', reference: team },
      follows: 'reference',
    },
    { name: 'an untyped row with only a reference', to: { reference: team }, follows: 'reference' },
    {
      name: 'a row typed as an empty string',
      to: { type: '', url: null, reference: team },
      follows: 'reference',
    },
    { name: 'a custom row with no url', to: { type: 'custom', reference: team }, follows: null },
    {
      name: 'a reference row with no reference',
      to: { type: 'reference', url: '/x' },
      follows: null,
    },
    {
      name: 'a row of a type the plugin does not write',
      to: { type: 'archive', reference: team },
      follows: null,
    },
  ]

describe('redirectTarget', () => {
  it.each(states)('follows the target $name names', ({ to, follows }) => {
    const target = redirectTarget({ id: 1, from: '/old', to })

    expect(target?.kind ?? null).toBe(follows)

    if (follows === 'reference') expect(target).toEqual({ kind: 'reference', reference: team })

    if (follows === 'url') expect(target).toEqual({ kind: 'url', url: '/sale' })
  })

  it('reads a populated reference as it is stored', () => {
    const populated = { relationTo: 'teams', value: { id: 7, slug: 'new' } }

    expect(redirectTarget({ to: { type: 'reference', reference: populated } })).toEqual({
      kind: 'reference',
      reference: populated,
    })
  })

  it('finds no target on a row without a usable `to`', () => {
    for (const row of [null, undefined, 'row', {}, { to: null }, { to: 'x' }])
      expect(redirectTarget(row)).toBeNull()

    expect(redirectTarget({ to: { reference: { value: 7 } } })).toBeNull()
    expect(redirectTarget({ to: { reference: 'teams' } })).toBeNull()
  })
})

describe('redirectReference', () => {
  it.each(states)('returns the reference only when $name follows it', ({ to, follows }) => {
    expect(redirectReference({ to })).toEqual(follows === 'reference' ? team : null)
  })
})

describe('followsReferenceSql', () => {
  it('refuses an alias that is not a bare identifier', () => {
    expect(() => followsReferenceSql('r; DROP TABLE redirects')).toThrow('Not an SQL alias')
    expect(() => followsReferenceSql('')).toThrow('Not an SQL alias')
    expect(followsReferenceSql('redirect_row')).toContain('redirect_row.to_type')
  })
})

describe.skipIf(!databaseUrl)('followsReferenceSql on Postgres', () => {
  let payload: BasePayload

  // Names of this run only, so a parallel run against the same database never meets them.
  const suffix = randomUUID().replaceAll('-', '_')
  const toType = sql.raw(`"custard_kit_test_to_type_${suffix}"`)
  const redirects = sql.raw(`"custard_kit_test_redirects_${suffix}"`)

  const column = (value: unknown) => (typeof value === 'string' ? value : null)

  // The SQL form reads the columns only; the join to `redirects_rels` supplies the reference, so a
  // row whose type names a reference it lacks still matches here and drops out at the join.
  const followedIndexes = (rows: typeof states) =>
    rows.flatMap(({ to }, index) =>
      redirectReference({ to: { ...to, reference: team } }) ? [index] : [],
    )

  const ids = (result: unknown) => resultRows(result).map((row) => (isRecord(row) ? row.id : null))

  beforeAll(async () => {
    payload = await startTestPayload()
    // The plugin's `to.type` select is a Postgres enum, as Payload's schema builds it.
    await payload.db.drizzle.execute(sql`CREATE TYPE ${toType} AS ENUM ('reference', 'custom')`)
    await payload.db.drizzle.execute(
      sql`CREATE TABLE ${redirects} (id int PRIMARY KEY, to_type ${toType}, to_url varchar)`,
    )
  })

  afterAll(async () => {
    await payload.db.drizzle.execute(sql`DROP TABLE IF EXISTS ${redirects}`)
    await payload.db.drizzle.execute(sql`DROP TYPE IF EXISTS ${toType}`)
    await payload.destroy()
  })

  it('holds exactly for the rows redirectReference follows, on an enum `to_type`', async () => {
    // An enum column holds only the plugin's two types, or null.
    const enumStates = states.filter(({ to }) => to.type !== '' && to.type !== 'archive')
    const values = sql.join(
      enumStates.map(
        ({ to }, index) =>
          sql`(${index}::int, ${column(to.type)}::text::${toType}, ${column(to.url)}::varchar)`,
      ),
      sql`, `,
    )

    await payload.db.drizzle.execute(
      sql`INSERT INTO ${redirects} (id, to_type, to_url) VALUES ${values}`,
    )

    const result = await payload.db.drizzle.execute(
      sql`SELECT r.id FROM ${redirects} AS r WHERE ${sql.raw(followsReferenceSql('r'))} ORDER BY r.id`,
    )

    expect(ids(result)).toEqual(followedIndexes(enumStates))
  })

  it('holds exactly for the rows redirectReference follows, on a text `to_type`', async () => {
    const values = sql.join(
      states.map(
        ({ to }, index) => sql`(${index}::int, ${column(to.type)}::text, ${column(to.url)}::text)`,
      ),
      sql`, `,
    )
    const result = await payload.db.drizzle.execute(
      sql`SELECT r.id FROM (VALUES ${values}) AS r (id, to_type, to_url) WHERE ${sql.raw(followsReferenceSql('r'))} ORDER BY r.id`,
    )

    expect(ids(result)).toEqual(followedIndexes(states))
  })
})
