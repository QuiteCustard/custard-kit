import { describe, expect, it } from 'vitest'
import { initTransaction, type PayloadRequest } from 'payload'
import { appendUserSession } from './sessions.js'
import { withTransaction } from './transaction.js'
import { testConfig } from '@quitecustard/payload/database.fixture.js'
import {
  fakeDrizzle,
  payloadFixture,
  requestFixture,
} from '@quitecustard/payload/payload.fixture.js'

const createdAt = new Date('2026-08-21T10:00:00.000Z')
const expiresAt = new Date('2026-09-21T10:00:00.000Z')

const run = async (
  over: { userId?: number | string; table?: string; req?: PayloadRequest } = {},
) => {
  const fake = fakeDrizzle([{ rows: [] }])
  const sessionHandle = fakeDrizzle([{ rows: [] }])

  const payload = payloadFixture({
    db: { drizzle: fake.drizzle, sessions: { 7: { db: sessionHandle.drizzle } } },
  })

  await appendUserSession({
    payload,
    userId: over.userId ?? 1,
    sid: 'sid-1',
    createdAt,
    expiresAt,
    ...(over.table ? { table: over.table } : {}),
    ...(over.req === undefined ? {} : { req: over.req }),
  })

  return { root: fake, session: sessionHandle }
}

describe('appendUserSession', () => {
  it('issues one statement against the default sessions table', async () => {
    const { root } = await run()

    expect(root.calls()).toBe(1)
    expect(root.statements.join(' ')).toContain('users_sessions')
  })

  // One statement, one round trip: a data-modifying CTE always runs to completion whether or not
  // the outer query reads it, so the prune and the insert share a snapshot.
  it('prunes expired rows and inserts in the same statement', async () => {
    const { root } = await run()
    const sql = root.statements.join(' ')

    expect(sql).toContain('DELETE FROM')
    expect(sql).toContain('INSERT INTO')
    expect(sql).toContain('expires_at <= now()')
  })

  it('targets a custom table for a non-users auth collection', async () => {
    const { root } = await run({ table: 'members_sessions' })

    expect(root.statements.join(' ')).toContain('members_sessions')
    expect(root.statements.join(' ')).not.toContain('users_sessions')
  })

  it('takes a uuid user id as readily as a numeric one', async () => {
    await expect(run({ userId: 'a1b2c3d4' })).resolves.toBeDefined()
  })

  // Without the request the INSERT runs on the pooled root handle - a different connection, which
  // cannot see the uncommitted parent row and can deadlock against the outer transaction.
  it('runs on the transaction’s own handle when a request carries one', async () => {
    const { root, session } = await run({ req: requestFixture({ transactionID: 7 }) })

    expect(session.calls()).toBe(1)
    expect(root.calls()).toBe(0)
  })

  // Payload leaves transactionID as a PROMISE while the transaction is still being opened, so it
  // has to be awaited or the session lookup misses and silently falls back to the root handle.
  it('awaits a transaction id that is still a promise', async () => {
    const { root, session } = await run({
      req: requestFixture({ transactionID: Promise.resolve(7) }),
    })

    expect(session.calls()).toBe(1)
    expect(root.calls()).toBe(0)
  })

  it('uses the root handle when the request has no transaction', async () => {
    const { root, session } = await run({ req: requestFixture({}) })

    expect(root.calls()).toBe(1)
    expect(session.calls()).toBe(0)
  })

  // With transactions off, Payload's population loader leaves `{}` as the request's id: no
  // transaction, not one that has ended.
  it('uses the root handle when the request holds {} in place of an id', async () => {
    const { root, session } = await run({ req: requestFixture({ transactionID: {} }) })

    expect(root.calls()).toBe(1)
    expect(session.calls()).toBe(0)
  })

  // Where `{}` comes from: on an adapter with transactions off, beginTransaction resolves null, so
  // initTransaction leaves a promise of null on the request for good, and the population loader,
  // whose cache keys are JSON, writes that back as `{}`. No transaction exists to stay inside.
  it('uses the root handle for the `{}` a transactions-off adapter leaves', async () => {
    const fake = fakeDrizzle([{ rows: [] }, { rows: [] }])
    const payload = payloadFixture({
      db: { drizzle: fake.drizzle, sessions: {}, beginTransaction: () => Promise.resolve(null) },
    })
    const req = requestFixture({ payload })

    await expect(initTransaction(req)).resolves.toBe(false)

    const pending: unknown = req.transactionID

    expect(pending).toBeInstanceOf(Promise)
    await expect(pending).resolves.toBeNull()

    const writtenBack: unknown = JSON.parse(JSON.stringify({ id: pending })).id

    expect(writtenBack).toEqual({})

    const insert = (on: PayloadRequest) =>
      appendUserSession({ payload, userId: 1, sid: 'sid-1', createdAt, expiresAt, req: on })

    await insert(req)
    await insert(requestFixture({ payload, transactionID: {} }))

    expect(fake.calls()).toBe(2)
  })

  // The trap: falling back to the root handle here would autocommit the INSERT on another
  // connection, outside the caller's transaction and whatever row lock it is holding.
  it('throws when the request names a transaction with no live session', async () => {
    await expect(run({ req: requestFixture({ transactionID: 99 }) })).rejects.toThrow(
      /requires an active transaction/,
    )
  })

  // Payload's rollbackTransaction on a transaction withTransaction owns leaves its entry registered
  // but ended, so the plain id still finds an entry.
  it('throws when the request names a transaction Payload tried to end under its owner', async () => {
    const root = fakeDrizzle([])
    const payload = payloadFixture({
      config: await testConfig(),
      db: { name: 'postgres', drizzle: root.drizzle, sessions: {} },
    })

    const outcome = withTransaction(payload, async (req) => {
      const id = await req.transactionID

      if (id == null) throw new Error('the request holds no transaction')

      const entry = payload.db.sessions?.[id]

      delete payload.db.sessions?.[id]
      await entry?.reject().catch(() => null)

      await expect(
        appendUserSession({
          payload,
          userId: 1,
          sid: 'sid-1',
          createdAt,
          expiresAt,
          req: requestFixture({ transactionID: id }),
        }),
      ).rejects.toThrow(/requires an active transaction/)
    })

    await expect(outcome).rejects.toMatchObject({ status: 503 })
    expect(root.calls()).toBe(0)
  })
})
