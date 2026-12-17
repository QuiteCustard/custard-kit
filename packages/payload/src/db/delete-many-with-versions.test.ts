import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import type { BasePayload, PayloadRequest, SanitizedConfig } from 'payload'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { isRecord } from '@quitecustard/core/utils/is-record'
import { deleteManyWithVersions } from './delete-many-with-versions.js'
import { resultRows } from './sql-result.js'
import { transactionDb } from './transaction-db.js'
import { withTransaction } from './transaction.js'
import {
  databaseUrl,
  startTestPayload,
  testConfig,
} from '@quitecustard/payload/database.fixture.js'
import {
  answerSavepoint,
  fakeDrizzle,
  payloadFixture,
  requestFixture,
} from '@quitecustard/payload/payload.fixture.js'

let config: SanitizedConfig

beforeAll(async () => {
  config = await testConfig()
})

/** Whether `code` is on the error or on any `cause` it wraps, as drizzle wraps a driver error. */
const hasCode =
  (code: string) =>
  (error: unknown): boolean =>
    isRecord(error) && (error.code === code || hasCode(code)(error.cause))

type DeleteCall = {
  kind: 'versions' | 'rows'
  where: unknown
  req: unknown
  transactionID: unknown
}

/**
 * A Payload whose `deleteVersions` and `deleteMany` record what they were handed. With
 * `transactions`, a fake drizzle whose `transaction` records how each one ended; without, an
 * adapter with no drizzle.
 */
const fakePayload = ({
  versioned = true,
  failOnRows = false,
  transactions = false,
}: { versioned?: boolean; failOnRows?: boolean; transactions?: boolean } = {}) => {
  const calls: DeleteCall[] = []
  const ended: string[] = []
  const session = fakeDrizzle([])

  const record =
    (kind: DeleteCall['kind'], fails: boolean) =>
    async ({ where, req }: { where: unknown; req?: Partial<PayloadRequest> }) => {
      calls.push({ kind, where, req, transactionID: await req?.transactionID })

      if (fails) throw new Error('rows failed')
    }

  const transaction = async <T>(
    work: (tx: { execute: typeof session.drizzle.execute }) => Promise<T>,
  ): Promise<T> => {
    try {
      const result = await work({ execute: answerSavepoint(session.drizzle.execute) })

      ended.push('commit')

      return result
    } catch (error) {
      ended.push('rollback')

      throw error
    }
  }

  const payload = payloadFixture({
    config,
    collections: { pages: { config: { versions: versioned ? { drafts: true } : false } } },
    db: {
      deleteVersions: record('versions', false),
      deleteMany: record('rows', failOnRows),
      ...(transactions ? { name: 'postgres', drizzle: { transaction }, sessions: {} } : {}),
    },
  })

  return { calls, ended, payload }
}

/**
 * A Payload on an adapter with Payload's own transactions and no drizzle, as MongoDB's: each
 * transaction it begins, commits or rolls back is logged by id.
 */
const sessionPayload = (options: { failOnRows?: boolean } = {}) => {
  const fake = fakePayload(options)
  const log: string[] = []
  const sessions: Record<string, object> = { caller: {} }
  let opened = 0

  const end = (verb: string) => (id: unknown) => {
    log.push(`${verb} ${String(id)}`)

    if (typeof id === 'string') delete sessions[id]

    return Promise.resolve()
  }

  Object.assign(fake.payload.db, {
    name: 'mongoose',
    sessions,
    // Resolves a macrotask later, as a driver does, so concurrent calls interleave.
    beginTransaction: async () => {
      const id = `session-${++opened}`

      log.push(`begin ${id}`)
      sessions[id] = {}
      await new Promise((resolve) => setTimeout(resolve, 1))

      return id
    },
    commitTransaction: end('commit'),
    rollbackTransaction: end('rollback'),
  })

  return { ...fake, log }
}

describe('deleteManyWithVersions', () => {
  it('does nothing at all for an empty id list', async () => {
    const { calls, ended, payload } = fakePayload({ transactions: true })

    await deleteManyWithVersions({ payload, collection: 'pages', ids: [] })

    expect(calls).toEqual([])
    expect(ended).toEqual([])
  })

  // Versions carry an FK to the parent that is ON DELETE SET NULL, so deleting rows first leaves
  // orphaned snapshots behind rather than removing them.
  it('deletes the versions before the rows', async () => {
    const { calls, payload } = fakePayload()

    await deleteManyWithVersions({ payload, collection: 'pages', ids: [1, 2] })

    expect(calls.map((call) => call.kind)).toEqual(['versions', 'rows'])
    expect(calls[0]?.where).toEqual({ parent: { in: [1, 2] } })
    expect(calls[1]?.where).toEqual({ id: { in: [1, 2] } })
  })

  it('skips the version purge on a collection that has none', async () => {
    const { calls, payload } = fakePayload({ versioned: false })

    await deleteManyWithVersions({ payload, collection: 'pages', ids: [1] })

    expect(calls.map((call) => call.kind)).toEqual(['rows'])
  })

  it('takes uuid ids as readily as numeric ones', async () => {
    const { calls, payload } = fakePayload()

    await deleteManyWithVersions({ payload, collection: 'pages', ids: ['a1b2', 'c3d4'] })

    expect(calls[1]?.where).toEqual({ id: { in: ['a1b2', 'c3d4'] } })
  })

  // Both deletes have to land or neither: rows gone with versions left behind is exactly the
  // orphaned state this helper exists to avoid.
  it('runs both deletes in one transaction of its own and commits it, given no request', async () => {
    const { calls, ended, payload } = fakePayload({ transactions: true })

    await deleteManyWithVersions({ payload, collection: 'pages', ids: [1] })

    expect(calls.map((call) => call.transactionID)).toEqual([
      expect.any(String),
      calls[0]?.transactionID,
    ])
    expect(ended).toEqual(['commit'])
  })

  it('rolls its own transaction back and rethrows when a delete fails', async () => {
    const { ended, payload } = fakePayload({ transactions: true, failOnRows: true })

    await expect(
      deleteManyWithVersions({ payload, collection: 'pages', ids: [1] }),
    ).rejects.toThrow('rows failed')
    expect(ended).toEqual(['rollback'])
  })

  // A caller's transaction is the caller's to finish - committing it here would land their earlier
  // writes early, and killing it would discard them.
  it('joins a caller’s open transaction without opening or ending one', async () => {
    const { calls, ended, payload } = fakePayload({ transactions: true })

    await withTransaction(payload, async (req) => {
      await deleteManyWithVersions({ payload, collection: 'pages', ids: [1], req })

      expect(calls.every((call) => call.req === req)).toBe(true)
      expect(ended).toEqual([])
    })

    expect(ended).toEqual(['commit'])
  })

  it('leaves a caller’s transaction to the caller when a delete fails', async () => {
    const { ended, payload } = fakePayload({ transactions: true, failOnRows: true })

    const outcome = withTransaction(payload, async (req) => {
      await expect(
        deleteManyWithVersions({ payload, collection: 'pages', ids: [1], req }),
      ).rejects.toThrow('rows failed')
      expect(ended).toEqual([])
    })

    await expect(outcome).resolves.toBeUndefined()
  })

  // A cascade hook's request on a site with transactions off can hold `{}` in place of an id.
  it('opens its own transaction for a caller request holding {} as its id', async () => {
    const { calls, ended, payload } = fakePayload({ transactions: true })

    await deleteManyWithVersions({
      payload,
      collection: 'pages',
      ids: [1],
      req: requestFixture({ transactionID: {} }),
    })

    expect(calls.map((call) => call.transactionID)).toEqual([
      expect.any(String),
      calls[0]?.transactionID,
    ])
    expect(ended).toEqual(['commit'])
  })

  // A request whose transaction has gone would otherwise fall back to the pool and autocommit.
  it('refuses a caller request whose transaction has ended', async () => {
    const { calls, payload } = fakePayload({ transactions: true })

    await expect(
      deleteManyWithVersions({
        payload,
        collection: 'pages',
        ids: [1],
        req: requestFixture({ transactionID: 'gone' }),
      }),
    ).rejects.toMatchObject({ status: 503 })
    expect(calls).toEqual([])
  })

  // Both deletes have to land or neither, on MongoDB as on Postgres.
  it('runs both deletes in a transaction of Payload’s own on an adapter without drizzle', async () => {
    const { calls, log, payload } = sessionPayload()

    await deleteManyWithVersions({ payload, collection: 'pages', ids: [1] })

    expect(calls.map((call) => call.transactionID)).toEqual(['session-1', 'session-1'])
    expect(log).toEqual(['begin session-1', 'commit session-1'])
  })

  it('rolls Payload’s transaction back and rethrows when a delete fails', async () => {
    const { calls, log, payload } = sessionPayload({ failOnRows: true })

    await expect(
      deleteManyWithVersions({ payload, collection: 'pages', ids: [1] }),
    ).rejects.toThrow('rows failed')
    expect(calls.map((call) => call.kind)).toEqual(['versions', 'rows'])
    expect(log).toEqual(['begin session-1', 'rollback session-1'])
  })

  it('leaves a caller’s Payload transaction to the caller, on success and on failure', async () => {
    const succeeding = sessionPayload()
    const failing = sessionPayload({ failOnRows: true })
    const req = requestFixture({ transactionID: 'caller' })

    await deleteManyWithVersions({
      payload: succeeding.payload,
      collection: 'pages',
      ids: [1],
      req,
    })
    await expect(
      deleteManyWithVersions({ payload: failing.payload, collection: 'pages', ids: [1], req }),
    ).rejects.toThrow('rows failed')

    expect(succeeding.calls.map((call) => call.transactionID)).toEqual(['caller', 'caller'])
    expect([succeeding.log, failing.log]).toEqual([[], []])
    expect(req.transactionID).toBe('caller')
  })

  it('opens Payload’s transaction for a caller request holding none', async () => {
    const { calls, log, payload } = sessionPayload()

    await deleteManyWithVersions({
      payload,
      collection: 'pages',
      ids: [1],
      req: requestFixture({ context: { quiet: true } }),
    })

    expect(calls.map((call) => call.transactionID)).toEqual(['session-1', 'session-1'])
    expect(log).toEqual(['begin session-1', 'commit session-1'])
  })

  it('runs both deletes in the caller’s transaction when the adapter has no drizzle transactions', async () => {
    const { calls, payload } = fakePayload()
    const user = { id: 3, collection: 'users' }
    const req = requestFixture({ transactionID: 7, user })

    Object.assign(payload.db, { sessions: { 7: {} } })

    await deleteManyWithVersions({ payload, collection: 'pages', ids: [1], req })

    expect(calls.map((call) => call.transactionID)).toEqual([7, 7])
    expect(calls.map((call) => Reflect.get(Object(call.req), 'user'))).toEqual([user, user])
    expect(calls.every((call) => call.req !== req)).toBe(true)
  })

  // Payload's population loader leaves `{}` where a promise id was; it is no transaction, and
  // initTransaction would take any truthy id for the caller's and commit nothing.
  it('opens Payload’s transaction for a caller request holding {} as its id', async () => {
    const { calls, log, payload } = sessionPayload()

    await deleteManyWithVersions({
      payload,
      collection: 'pages',
      ids: [1],
      req: requestFixture({ transactionID: {} }),
    })

    expect(calls.map((call) => call.transactionID)).toEqual(['session-1', 'session-1'])
    expect(log).toEqual(['begin session-1', 'commit session-1'])
  })

  // Payload's createLocalReq hands back the caller's own request, and initTransaction writes its
  // pending id there, where a concurrent call sharing the request would take it for the caller's.
  it('keeps concurrent calls sharing one caller request in transactions of their own', async () => {
    const { calls, log, payload } = sessionPayload()
    const req = requestFixture({ context: { quiet: true } })
    const { deleteMany, deleteVersions } = payload.db

    // Each delete takes a few milliseconds, as a database round trip does.
    const slow =
      <Args>(write: (args: Args) => Promise<unknown>) =>
      async (args: Args) => {
        await write(args)
        await new Promise((resolve) => setTimeout(resolve, 5))
      }

    Object.assign(payload.db, {
      deleteMany: slow(deleteMany),
      deleteVersions: slow(deleteVersions),
    })

    await Promise.all([
      deleteManyWithVersions({ payload, collection: 'pages', ids: [1], req }),
      deleteManyWithVersions({ payload, collection: 'pages', ids: [2], req }),
    ])

    const idsIn = (transactionID: string) =>
      calls
        .filter((call) => call.transactionID === transactionID)
        .map((call) => JSON.stringify(call.where))
    const [first, second] = [idsIn('session-1'), idsIn('session-2')]

    expect(first).toHaveLength(2)
    expect(second).toHaveLength(2)
    expect(
      first.every((where) => where.includes('[1]')) ||
        first.every((where) => where.includes('[2]')),
    ).toBe(true)
    expect([...log].sort()).toEqual([
      'begin session-1',
      'begin session-2',
      'commit session-1',
      'commit session-2',
    ])
    expect(req.transactionID).toBeUndefined()
  })

  it('leaves the caller’s request as it was', async () => {
    const { payload } = sessionPayload()
    const req = requestFixture({ transactionID: {}, context: { quiet: true } })

    await deleteManyWithVersions({ payload, collection: 'pages', ids: [1], req })

    expect(req.transactionID).toEqual({})
  })

  it('refuses a caller request naming a Payload transaction that has ended', async () => {
    const { calls, log, payload } = sessionPayload()

    await expect(
      deleteManyWithVersions({
        payload,
        collection: 'pages',
        ids: [1],
        req: requestFixture({ transactionID: 'ended' }),
      }),
    ).rejects.toMatchObject({ status: 503 })
    expect(calls).toEqual([])
    expect(log).toEqual([])
  })
})

describe.skipIf(!databaseUrl)('deleteManyWithVersions on Postgres', () => {
  let payload: BasePayload

  // Tables of this run only, so a parallel run against the same database never meets them.
  const suffix = randomUUID().replaceAll('-', '_')
  const parents = sql.raw(`"custard_kit_test_parent_${suffix}"`)
  const children = sql.raw(`"custard_kit_test_child_${suffix}"`)

  const parentIds = async () =>
    resultRows(await payload.db.drizzle.execute(sql`SELECT id FROM ${parents} ORDER BY id`)).map(
      (row) => (isRecord(row) ? row.id : null),
    )

  /** `deleteMany` as raw SQL on the request's transaction, after `before` runs on it. */
  const deleteParentsOn = (before?: (req: Partial<PayloadRequest>) => Promise<unknown>) =>
    vi
      .spyOn(payload.db, 'deleteMany')
      .mockImplementation(async ({ req }: { req?: Partial<PayloadRequest> }) => {
        if (req) await before?.(req)

        await transactionDb(payload, await req?.transactionID).execute(
          sql`DELETE FROM ${parents} WHERE id IN (1, 2)`,
        )
      })

  beforeAll(async () => {
    payload = await startTestPayload()
    await payload.db.drizzle.execute(sql`CREATE TABLE ${parents} (id int PRIMARY KEY)`)
    await payload.db.drizzle.execute(
      sql`CREATE TABLE ${children} (parent_id int REFERENCES ${parents} (id) DEFERRABLE INITIALLY DEFERRED)`,
    )
  })

  afterAll(async () => {
    await payload.db.drizzle.execute(sql`DROP TABLE IF EXISTS ${children}`)
    await payload.db.drizzle.execute(sql`DROP TABLE IF EXISTS ${parents}`)
    await payload.destroy()
  })

  beforeEach(async () => {
    await payload.db.drizzle.execute(sql`DELETE FROM ${children}`)
    await payload.db.drizzle.execute(sql`DELETE FROM ${parents}`)
    await payload.db.drizzle.execute(sql`INSERT INTO ${parents} (id) VALUES (1), (2), (3)`)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('commits the delete', async () => {
    deleteParentsOn()

    await deleteManyWithVersions({ payload, collection: 'pages', ids: [1, 2] })

    expect(await parentIds()).toEqual([3])
  })

  // A deferred foreign key is checked at COMMIT, so the COMMIT itself fails and rolls back.
  it('throws a failed COMMIT, leaving every row', async () => {
    await payload.db.drizzle.execute(sql`INSERT INTO ${children} (parent_id) VALUES (1)`)
    deleteParentsOn()

    await expect(
      deleteManyWithVersions({ payload, collection: 'pages', ids: [1, 2] }),
    ).rejects.toSatisfy(hasCode('23503'))
    expect(await parentIds()).toEqual([1, 2, 3])
  })

  it('throws, deleting nothing, when a statement failed and the adapter caught it', async () => {
    deleteParentsOn(async (req) =>
      transactionDb(payload, await req.transactionID)
        .execute(sql`SELECT 1 / 0`)
        .catch(() => null),
    )

    await expect(
      deleteManyWithVersions({ payload, collection: 'pages', ids: [1, 2] }),
    ).rejects.toSatisfy(hasCode('25P02'))
    expect(await parentIds()).toEqual([1, 2, 3])
  })

  it('rolls back with the caller’s transaction', async () => {
    deleteParentsOn()

    const failure = new Error('caller failed')
    const outcome = withTransaction(payload, async (req) => {
      await deleteManyWithVersions({ payload, collection: 'pages', ids: [1, 2], req })

      throw failure
    })

    await expect(outcome).rejects.toBe(failure)
    expect(await parentIds()).toEqual([1, 2, 3])
  })
})
