import { randomUUID } from 'node:crypto'
import { sql, type SQL } from 'drizzle-orm'
import { pgTable, text } from 'drizzle-orm/pg-core'
import {
  APIError,
  type BasePayload,
  initTransaction,
  killTransaction,
  type PayloadRequest,
  type SanitizedConfig,
} from 'payload'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { isRecord } from '@quitecustard/core/utils/is-record'
import { resultRows } from './sql-result.js'
import { type SessionDb, transactionDb } from './transaction-db.js'
import {
  hasDrizzleTransactions,
  type TransactionSettings,
  withTransaction,
  withTransactionSettings,
} from './transaction.js'
import {
  databaseUrl,
  startTestPayload,
  testConfig,
} from '@quitecustard/payload/database.fixture.js'
import {
  answerSavepoint,
  drizzleOnFakeClient,
  drizzleOn,
  drizzleOnFakePool,
  startedRow,
  fakeDrizzle,
  payloadFixture,
  requestFixture,
} from '@quitecustard/payload/payload.fixture.js'

let config: SanitizedConfig

beforeAll(async () => {
  config = await testConfig()
})

afterEach(() => {
  vi.useRealTimers()
})

/** A session's drizzle transaction, without the root handle its type also admits. */
type OpenTransactionDb = Extract<SessionDb, { rollback: unknown }>

/**
 * Runs `statement` in a nested transaction (a savepoint) on `db`. The session type's `transaction`
 * is a union of Postgres and SQLite signatures that TypeScript cannot call.
 */
const inSavepoint = async (db: object, statement: SQL): Promise<unknown> => {
  const transaction: unknown = Reflect.get(db, 'transaction')

  if (typeof transaction !== 'function') throw new Error('the handle has no nested transactions')

  return await Reflect.apply(transaction, db, [
    (nested: { execute: (query: SQL) => Promise<unknown> }) => nested.execute(statement),
  ])
}

type Settled = Promise<PromiseSettledResult<unknown>[]>

/** Starts `pending` and settles it, so its rejection counts as handled while the test waits. */
const settle = (pending: () => PromiseLike<unknown>): Settled =>
  Promise.allSettled([(async () => await pending())()])

const pgError = (code: string) => Object.assign(new Error(`postgres ${code}`), { code })

/** A statement's text, nested fragments included, with `$` where a value is bound. */
const statementText = (query: unknown): string =>
  isRecord(query) && Array.isArray(query.queryChunks)
    ? query.queryChunks
        .map((chunk) => {
          if (isRecord(chunk) && Array.isArray(chunk.value)) return chunk.value.join('')
          if (isRecord(chunk) && Array.isArray(chunk.queryChunks)) return statementText(chunk)

          return '$'
        })
        .join('')
    : ''

/** The values a statement binds, nested fragments included. */
const statementParams = (query: unknown): unknown[] =>
  isRecord(query) && Array.isArray(query.queryChunks)
    ? query.queryChunks.flatMap((chunk) => {
        if (isRecord(chunk) && Array.isArray(chunk.value)) return []
        if (isRecord(chunk) && Array.isArray(chunk.queryChunks)) return statementParams(chunk)

        return [chunk]
      })
    : []

const settingsStatement = `SET LOCAL "lock_timeout" = E'200ms'; SET LOCAL "idle_in_transaction_session_timeout" = E'60s'`

/**
 * A stand-in for drizzle on Postgres, for the logic around it: `WRITE <row>` is buffered and kept
 * only on COMMIT, `FAIL <code>` throws and aborts the transaction, and every statement after that
 * throws 25P02, as Postgres does. COMMIT on an aborted transaction rolls back without an error,
 * as Postgres answers it. `LOCKED` throws 55P03 wrapped in a `cause`, as drizzle wraps a driver
 * error, while `locked` is above zero. `commitFails` fails a COMMIT with 40001, every one or those
 * it answers true for.
 */
const fakePostgres = (
  options: { locked?: number; commitFails?: boolean | (() => boolean) } = {},
) => {
  const log: string[] = []
  const rows: string[] = []
  let locked = options.locked ?? 0

  const transaction = async <T>(
    work: (tx: { execute: (query: unknown) => Promise<unknown> }) => Promise<T>,
  ): Promise<T> => {
    const pending: string[] = []
    let aborted = false

    const execute = async (query: unknown) => {
      const text = statementText(query)

      log.push(text)

      if (aborted) throw pgError('25P02')

      const failure = /FAIL (\w+)/.exec(text)?.[1]
      const write = /WRITE (\w+)/.exec(text)?.[1]

      if (failure) {
        aborted = true

        throw pgError(failure)
      }

      if (text.includes('LOCKED') && locked > 0) {
        locked--
        aborted = true

        throw new Error('Failed query', { cause: pgError('55P03') })
      }

      if (write) pending.push(write)

      return { rows: [] }
    }

    log.push('BEGIN')

    let result: T

    try {
      result = await work({ execute: answerSavepoint(execute) })
    } catch (error) {
      log.push('ROLLBACK')

      throw error
    }

    const commitFails =
      typeof options.commitFails === 'function' ? options.commitFails() : options.commitFails

    if (commitFails) {
      log.push('COMMIT failed')

      throw pgError('40001')
    }

    log.push(aborted ? 'COMMIT rolled back' : 'COMMIT')

    if (!aborted) rows.push(...pending)

    return result
  }

  return { log, rows, drizzle: { transaction } }
}

/** Whether `code` is on the error or on any `cause` it wraps, as drizzle wraps a driver error. */
const hasCode =
  (code: string) =>
  (error: unknown): boolean =>
    isRecord(error) && (error.code === code || hasCode(code)(error.cause))

/** Whether `error`, or any `cause` under it, carries the HTTP status `status`. */
const hasStatus =
  (status: number) =>
  (error: unknown): boolean =>
    isRecord(error) && (error.status === status || hasStatus(status)(error.cause))

const fakePayload = (fake: ReturnType<typeof fakePostgres>) =>
  payloadFixture({ config, db: { name: 'postgres', drizzle: fake.drizzle, sessions: {} } })

/** The request's transaction id, refusing a request without one. */
const openID = async (req: Partial<PayloadRequest>) => {
  const id = await req.transactionID

  if (id == null) throw new Error('the request holds no transaction')

  return id
}

/** The adapter's registry entry for the request's transaction. */
const sessionOf = async (payload: BasePayload, req: Partial<PayloadRequest>) =>
  payload.db.sessions?.[await openID(req)]

const run = (payload: BasePayload, req: Partial<PayloadRequest>, statement: string) =>
  runSql(payload, req, sql.raw(statement))

const runSql = async (payload: BasePayload, req: Partial<PayloadRequest>, statement: SQL) =>
  await transactionDb(payload, await req.transactionID).execute(statement)

/** `target[method]` called on `target` with `args`. */
const call = (target: Record<string, unknown>, method: string, ...args: unknown[]): unknown => {
  const callee: unknown = target[method]

  if (typeof callee !== 'function') throw new Error(`no ${method} to call`)

  return Reflect.apply(callee, target, args)
}

describe('withTransaction', () => {
  it('commits what work wrote and returns its result, on a full request', async () => {
    const fake = fakePostgres()
    const payload = fakePayload(fake)

    const result = await withTransaction(payload, async (req) => {
      await run(payload, req, 'WRITE a')

      expect(req.payload).toBe(payload)
      expect(req.payloadDataLoader).toBeDefined()
      expect(await sessionOf(payload, req)).toBeDefined()

      return 'done'
    })

    expect(result).toBe('done')
    expect(fake.rows).toEqual(['a'])
    expect(fake.log).toEqual(['BEGIN', 'WRITE a', 'COMMIT'])
    expect(payload.db.sessions).toEqual({})
  })

  // Payload's search plugin, among others, catches a failed statement and carries on. Postgres then
  // answers COMMIT with ROLLBACK and no error, so without the check the helper reports success with
  // nothing saved.
  it('throws and commits nothing when a statement failed and work caught it', async () => {
    const fake = fakePostgres()
    const payload = fakePayload(fake)

    const outcome = withTransaction(payload, async (req) => {
      await run(payload, req, 'WRITE a')
      await run(payload, req, 'FAIL 23505').catch(() => null)

      return 'done'
    })

    await expect(outcome).rejects.toMatchObject({ code: '25P02' })
    expect(fake.rows).toEqual([])
    expect(fake.log.at(-1)).toBe('ROLLBACK')
  })

  it('rolls back and rethrows when work throws', async () => {
    const fake = fakePostgres()
    const payload = fakePayload(fake)
    const failure = new Error('work failed')

    const outcome = withTransaction(payload, async (req) => {
      await run(payload, req, 'WRITE a')

      throw failure
    })

    await expect(outcome).rejects.toBe(failure)
    expect(fake.rows).toEqual([])
    expect(payload.db.sessions).toEqual({})
  })

  it('throws a failed COMMIT', async () => {
    const payload = fakePayload(fakePostgres({ commitFails: true }))

    await expect(withTransaction(payload, () => Promise.resolve('done'))).rejects.toMatchObject({
      code: '40001',
    })
  })

  // The adapter's getTransaction falls back to the pool once the session is gone, so a write
  // still holding the request after the end would autocommit. Every await of the id throws instead,
  // Payload's own initTransaction included, which each Local API operation awaits first.
  it('throws from every await of the request’s transaction once it has ended', async () => {
    const fake = fakePostgres()
    const payload = fakePayload(fake)
    let held: PayloadRequest | undefined

    await withTransaction(payload, async (req) => {
      held = req
    })

    if (!held) throw new Error('work did not run')

    const late = held

    await expect(run(payload, late, 'WRITE late')).rejects.toBeInstanceOf(APIError)
    await expect(initTransaction(late)).rejects.toMatchObject({ status: 503 })
    await expect(Promise.resolve(late.transactionID)).rejects.toBeInstanceOf(APIError)
    expect(fake.log).not.toContain('WRITE late')
  })

  // Payload's commitTransaction and rollbackTransaction drop the registry entry first. Whatever
  // work wrote before that is still in the transaction, and whatever it tried after was refused,
  // so committing would save half of it.
  it('throws and commits nothing when the transaction’s entry went while work ran', async () => {
    const fake = fakePostgres()
    const payload = fakePayload(fake)

    const outcome = withTransaction(payload, async (req) => {
      await run(payload, req, 'WRITE a')
      const id = await openID(req)

      delete payload.db.sessions?.[id]
      await run(payload, req, 'WRITE b').catch(() => null)
    })

    await expect(outcome).rejects.toMatchObject({ status: 503 })
    expect(fake.rows).toEqual([])
    expect(fake.log).not.toContain('WRITE b')
  })

  // Payload's commitTransaction and rollbackTransaction remove the registry entry, then call these.
  // With the entry gone, a lookup of the plain id would fall back to the pool and autocommit.
  it('refuses a commit or rollback from anywhere else, ending the transaction but keeping its entry', async () => {
    const fake = fakePostgres()
    const payload = fakePayload(fake)

    const outcome = withTransaction(payload, async (req) => {
      const id = await openID(req)
      const session = payload.db.sessions?.[id]

      delete payload.db.sessions?.[id]
      await expect(session?.resolve()).rejects.toThrow(/owns this transaction/)
      await expect(session?.reject()).rejects.toThrow(/owns this transaction/)
      expect(payload.db.sessions?.[id]).toBe(session)
      await expect(run(payload, req, 'WRITE late')).rejects.toMatchObject({ status: 503 })
      await expect(
        withTransaction(payload, () => Promise.resolve('joined'), {
          req: requestFixture({ transactionID: id }),
        }),
      ).rejects.toMatchObject({ status: 503 })
    })

    await expect(outcome).rejects.toMatchObject({ status: 503 })
    expect(payload.db.sessions).toEqual({})
    expect(fake.log).not.toContain('WRITE late')
    expect(fake.rows).toEqual([])
  })

  // A Promise id is how Payload tells a caller-owned transaction from its own: initTransaction
  // joins it instead of opening another, and killTransaction leaves it alone.
  it('hands work an id Payload treats as its caller’s', async () => {
    const fake = fakePostgres()
    const payload = fakePayload(fake)

    await withTransaction(payload, async (req) => {
      expect(req.transactionID).toBeInstanceOf(Promise)
      await expect(initTransaction(req)).resolves.toBe(false)
      await killTransaction(req)
      await run(payload, req, 'WRITE a')
    })

    expect(fake.rows).toEqual(['a'])
  })

  // Payload's population loader puts the id in JSON cache keys and writes the parsed string back
  // onto the request.
  it('serialises the id for the population loader and accepts it written back', async () => {
    const payload = fakePayload(fakePostgres())

    await withTransaction(payload, async (req) => {
      const id = await req.transactionID

      expect(JSON.stringify([req.transactionID])).toBe(JSON.stringify([id]))

      req.transactionID = id

      expect(req.transactionID).toBeInstanceOf(Promise)
      expect(() => {
        req.transactionID = 'another'
      }).toThrow(/was replaced/)
    })
  })

  it('runs work in the caller’s open transaction, leaving the end to its owner', async () => {
    const fake = fakePostgres()
    const payload = fakePayload(fake)

    await withTransaction(payload, async (outer) => {
      await withTransaction(
        payload,
        async (inner) => {
          expect(inner).toBe(outer)
          await run(payload, inner, 'WRITE inner')
        },
        { req: outer, retryTransient: true },
      )

      expect(fake.log.filter((line) => line === 'BEGIN')).toHaveLength(1)
      expect(fake.rows).toEqual([])
    })

    expect(fake.rows).toEqual(['inner'])
  })

  it('refuses a caller request whose transaction has ended', async () => {
    const payload = fakePayload(fakePostgres())
    const work = vi.fn(() => Promise.resolve('done'))
    let held: PayloadRequest | undefined

    await withTransaction(payload, async (req) => {
      held = req
    })

    await expect(withTransaction(payload, work, { req: held })).rejects.toMatchObject({
      status: 503,
    })
    await expect(
      withTransaction(payload, work, { req: requestFixture({ transactionID: 'gone' }) }),
    ).rejects.toMatchObject({ status: 503 })
    expect(work).not.toHaveBeenCalled()
  })

  // With transactions off, Payload's population loader writes `{}` back as the id; a `!= null`
  // check reads that as a caller transaction that has ended and refuses the work.
  it.each([
    ['{}', {}],
    ['a promise of null', Promise.resolve(null)],
  ] as const)(
    'opens its own transaction when the caller request holds %s, keeping its other fields',
    async (_name, transactionID) => {
      const fake = fakePostgres()
      const payload = fakePayload(fake)
      const caller = requestFixture({
        transactionID,
        user: { id: 3, collection: 'users' },
        context: { quiet: true },
      })

      await withTransaction(
        payload,
        async (req) => {
          expect(req.user).toEqual({ id: 3, collection: 'users' })
          expect(req.context).toEqual({ quiet: true })
          await expect(req.transactionID).resolves.toEqual(expect.any(String))
          await run(payload, req, 'WRITE a')
        },
        { req: caller },
      )

      expect(fake.log).toEqual(['BEGIN', 'WRITE a', 'COMMIT'])
      expect(fake.rows).toEqual(['a'])
    },
  )

  // A caller's population loader is bound to the caller's request and would write this
  // transaction's id onto it.
  it('copies a caller request without a transaction, leaving the caller’s untouched', async () => {
    const payload = fakePayload(fakePostgres())
    const callerLoader = { load: () => null }
    const caller: Partial<PayloadRequest> = {
      ...requestFixture({ user: { id: 3, collection: 'users' }, context: { quiet: true } }),
    }

    Object.assign(caller, { payloadDataLoader: callerLoader })

    await withTransaction(
      payload,
      async (req) => {
        expect(req).not.toBe(caller)
        expect(req.user).toEqual({ id: 3, collection: 'users' })
        expect(req.context).toEqual({ quiet: true })
        expect(req.payloadDataLoader).not.toBe(callerLoader)
        await expect(req.transactionID).resolves.toEqual(expect.any(String))
      },
      { req: caller },
    )

    expect(caller.transactionID).toBeUndefined()
    expect(caller.payloadDataLoader).toBe(callerLoader)
  })

  // Hooks and Payload's operations write, define and delete fields on the request they are handed.
  it('keeps every change work makes to its request off the caller’s', async () => {
    const payload = fakePayload(fakePostgres())
    const caller = requestFixture({ user: { id: 3, collection: 'users' }, query: { depth: 1 } })
    const callerBefore = { ...caller }

    await withTransaction(
      payload,
      async (req) => {
        req.locale = 'fr'
        Object.defineProperty(req, 'routeParams', { value: { id: 9 }, enumerable: true })
        expect(Reflect.deleteProperty(req, 'query')).toBe(true)
        expect(req.locale).toBe('fr')
        expect(req.routeParams).toEqual({ id: 9 })
        expect(req.query).toBeUndefined()
        expect('query' in req).toBe(false)
        expect('user' in req).toBe(true)
        expect(Object.keys(req)).not.toContain('query')
        expect(Object.getOwnPropertyDescriptor(req, 'query')).toBeUndefined()
        expect(Object.getOwnPropertyDescriptor(req, 'user')?.value).toBe(caller.user)
        expect({ ...req }).toMatchObject({
          locale: 'fr',
          routeParams: { id: 9 },
          user: caller.user,
        })
        expect(Reflect.deleteProperty(req, 'transactionID')).toBe(false)
        await expect(req.transactionID).resolves.toEqual(expect.any(String))

        req.query = { depth: 2 }

        expect(req.query).toEqual({ depth: 2 })
        expect(Object.getOwnPropertyDescriptor(req, 'query')).toMatchObject({ value: { depth: 2 } })
      },
      { req: caller },
    )

    expect(caller).toEqual(callerBefore)
    expect(Reflect.ownKeys(caller)).toEqual(Reflect.ownKeys(callerBefore))
  })

  it('refuses an adapter without drizzle transactions', async () => {
    const payload = payloadFixture({ config, db: {} })

    await expect(withTransaction(payload, () => Promise.resolve(1))).rejects.toThrow(
      /needs a Postgres adapter/,
    )
  })

  // Payload's SQLite adapter has a drizzle with `transaction` and a session registry too, but the
  // settings, the closing check and the advisory locks are Postgres.
  it('refuses a drizzle adapter that is not Postgres', async () => {
    const fake = fakePostgres()
    const payload = payloadFixture({
      config,
      db: { name: 'sqlite', drizzle: fake.drizzle, sessions: {} },
    })

    expect(hasDrizzleTransactions(payload)).toBe(false)
    expect(hasDrizzleTransactions(fakePayload(fake))).toBe(true)
    await expect(withTransaction(payload, () => Promise.resolve(1))).rejects.toThrow(
      /needs a Postgres adapter/,
    )
    expect(fake.log).toEqual([])
  })
})

const stubLabels = pgTable('labels', { label: text('label').notNull() })

const openSavepoint = expect.stringMatching(/^SAVEPOINT ck_[0-9a-f]{32}; SELECT [^;]+ AS started$/)
const releaseSavepoint = expect.stringMatching(
  /^RELEASE SAVEPOINT ck_[0-9a-f]{32}; SELECT [^;]+ AS started$/,
)
const rollbackToSavepoint = expect.stringMatching(
  /^ROLLBACK TO SAVEPOINT ck_[0-9a-f]{32}; SELECT [^;]+ AS started$/,
)

/**
 * Postgres on drizzleOnFakeClient, or drizzleOnFakePool with `pool`: `DEADLOCK` throws 40P01 while `deadlocks` last and aborts the
 * transaction, after which every statement throws 25P02 until a rollback, to a savepoint or of the
 * whole transaction. `COMMIT` ends the block, after which `withTransaction`'s savepoint is gone
 * (3B001). Each block's start, which withTransaction reads with its savepoint statements, is a
 * counter.
 */
const postgresClient = ({ deadlocks = 0 } = {}) => {
  let aborted = false
  let left = deadlocks
  let savepoint: string | null = null
  let blocks = 0

  const started = () => ({ rows: [{ started: String(blocks) }] })

  return drizzleOnFakePool(
    (text) => {
      const check = /^(RELEASE|ROLLBACK TO) SAVEPOINT (ck_\w+);/.exec(text)
      const opening = check ? undefined : /SAVEPOINT (ck_\w+);/.exec(text)?.[1]

      if (text.startsWith('begin')) {
        aborted = false
        blocks++

        return undefined
      }

      if (text === 'ROLLBACK' || text === 'COMMIT') {
        aborted = false
        savepoint = null

        return undefined
      }

      if (opening !== undefined) {
        savepoint = opening

        return started()
      }

      if (check && check[2] !== savepoint) throw pgError('3B001')

      if (check?.[1] === 'ROLLBACK TO' || text.startsWith('rollback to')) {
        aborted = false

        return started()
      }

      if (aborted) throw pgError('25P02')

      if (text === 'DEADLOCK' && left > 0) {
        left--
        aborted = true

        throw pgError('40P01')
      }

      return check ? started() : undefined
    },
    { stubLabels },
  )
}

describe('withTransaction on drizzle', () => {
  const labels = stubLabels

  const drizzlePayload = (client: { drizzle: object }) =>
    payloadFixture({ config, db: { name: 'postgres', drizzle: client.drizzle, sessions: {} } })

  /** The request's transaction handle from the registry, refusing the root handle. */
  const handleOf = async (
    payload: BasePayload,
    req: Partial<PayloadRequest>,
  ): Promise<OpenTransactionDb> => {
    const db = transactionDb(payload, await req.transactionID)

    if (!('rollback' in db)) throw new Error('the request holds no transaction')

    return db
  }

  /**
   * `db.query.stubLabels.findFirst()`, the relational builder Payload reads documents through. The
   * handle's `query` type is a union drizzle builds per schema, which names no table here.
   */
  const firstLabel = async (db: object): Promise<unknown> => {
    const query: unknown = Reflect.get(db, 'query')
    const builder: unknown = isRecord(query) ? query.stubLabels : undefined
    const findFirst: unknown = isRecord(builder) ? builder.findFirst : undefined

    if (typeof findFirst !== 'function') throw new Error('the handle has no labels builder')

    return await Reflect.apply(findFirst, builder, [])
  }

  /** The driver client under a handle's session, called directly. */
  const queryClient = (db: object, text: string): unknown => {
    const session: unknown = Reflect.get(db, 'session')
    const client: unknown = isRecord(session) ? session.client : undefined

    if (!isRecord(client)) throw new Error('the handle has no client')

    return call(client, 'query', { text })
  }

  it('runs every kind of statement on the handle inside its savepoint', async () => {
    const client = postgresClient()
    const payload = drizzlePayload(client)

    const rows = await withTransaction(payload, async (req) => {
      const db = await handleOf(payload, req)

      await db.insert(labels).values({ label: 'a' })
      await inSavepoint(db, sql`NESTED`)
      await db.execute(sql`RAW`)
      await firstLabel(db)

      return await db.select().from(labels)
    })

    expect(rows).toEqual([])
    expect(client.sent).toEqual([
      'begin',
      openSavepoint,
      'insert into "labels" ("label") values ($1)',
      'savepoint sp1',
      'NESTED',
      'release savepoint sp1',
      'RAW',
      'select "label" from "labels" "stubLabels" limit $1',
      'select "label" from "labels"',
      releaseSavepoint,
      'COMMIT',
    ])
  })

  // Drizzle's own COMMIT, after withTransaction's, goes through the same session.
  it('refuses every statement on a kept handle once the transaction has closed', async () => {
    const client = postgresClient()
    const payload = drizzlePayload(client)
    let kept: OpenTransactionDb | undefined

    await withTransaction(payload, async (req) => {
      kept = await handleOf(payload, req)
    })

    if (!kept) throw new Error('work did not run')

    const db = kept

    await expect(db.execute(sql`LATE`)).rejects.toSatisfy(hasStatus(503))
    await expect(db.execute(sql`commit`)).rejects.toSatisfy(hasStatus(503))
    expect(() => queryClient(db, 'LATE')).toThrow(expect.objectContaining({ status: 503 }))
    expect(client.sent).toEqual(['begin', openSavepoint, releaseSavepoint, 'COMMIT'])
  })

  // pg emits a closed connection as an 'error' on the client as well as failing its statements,
  // and an emitter with no 'error' listener throws it, which crashes the process.
  it('takes an error the client emits while it holds the client, and no longer once it’s back', async () => {
    const pool = drizzleOnFakePool((text) => (/SAVEPOINT ck_/.test(text) ? startedRow : undefined))
    const payload = drizzlePayload(pool)

    await withTransaction(payload, () => {
      const [client] = pool.clients

      expect(() => client?.emit('error', new Error('Connection terminated'))).not.toThrow()

      return Promise.resolve()
    })

    expect(pool.clients.map((client) => client.listenerCount('error'))).toEqual([0])
  })

  // drizzle runs a transaction on a client it doesn't take for a pool through its root session,
  // whose client every query of the site shares.
  it('refuses a transaction drizzle runs on its root session, sending nothing of its own', async () => {
    const client = drizzleOnFakeClient(() => undefined)
    const payload = drizzlePayload(client)
    const work = vi.fn(() => Promise.resolve())

    await expect(withTransaction(payload, work)).rejects.toThrow(/root session/)
    await client.drizzle.execute(sql`AFTER`)

    expect(work).not.toHaveBeenCalled()
    expect(client.sent).toEqual(['begin', 'rollback', 'AFTER'])
    expect(payload.db.sessions).toEqual({})
  })

  // pg-pool emits 'acquire' before it stops listening for the client's errors, and drizzle sends
  // BEGIN before withTransaction holds the client.
  it('takes an error the client emits during drizzle’s BEGIN', async () => {
    const pool = drizzleOnFakePool((text) => {
      if (text.startsWith('begin')) pool.clients.at(-1)?.emit('error', new Error('Connection lost'))

      return /SAVEPOINT ck_/.test(text) ? startedRow : undefined
    })

    await withTransaction(drizzlePayload(pool), () => Promise.resolve())

    expect(pool.clients.map((client) => client.listenerCount('error'))).toEqual([0])
    expect(pool.pool.listenerCount('acquire')).toBe(0)
  })

  it('throws when it can’t read when the transaction started, sending no COMMIT', async () => {
    const client = drizzleOnFakePool(() => undefined)
    const work = vi.fn(() => Promise.resolve())

    await expect(withTransaction(drizzlePayload(client), work)).rejects.toThrow(
      /when it started could not be read/,
    )
    expect(work).not.toHaveBeenCalled()
    expect(client.sent.at(-1)).toBe('ROLLBACK')
  })

  it('throws when Postgres answers its COMMIT with ROLLBACK', async () => {
    const client = drizzleOnFakePool((text) => {
      if (text === 'COMMIT') return { command: 'ROLLBACK', rows: [] }

      return /SAVEPOINT ck_/.test(text) ? startedRow : undefined
    })

    await expect(withTransaction(drizzlePayload(client), () => Promise.resolve())).rejects.toThrow(
      /rolled the transaction back at COMMIT/,
    )
  })

  // The answer to the release reaches withTransaction a microtask after the late statement's
  // refusal.
  it('rolls back instead of committing once it refused a statement sent after work returned', async () => {
    let kept: OpenTransactionDb | undefined
    let late: Settled | undefined
    const client = drizzleOnFakePool((text) => {
      const db = kept

      if (text.startsWith('RELEASE') && db) late = settle(() => db.execute(sql`LATE`))

      return /SAVEPOINT ck_/.test(text) ? startedRow : undefined
    })
    const payload = drizzlePayload(client)

    const outcome = withTransaction(payload, async (req) => {
      kept = await handleOf(payload, req)
    })

    await expect(outcome).rejects.toThrow(/refused a statement sent after work returned/)
    expect((await late)?.[0]?.status).toBe('rejected')
    expect(client.sent.at(-1)).toBe('ROLLBACK')
    expect(client.sent).not.toContain('COMMIT')
  })

  it('names its savepoint afresh on every attempt', async () => {
    const client = postgresClient({ deadlocks: 1 })
    const payload = drizzlePayload(client)

    await withTransaction(
      payload,
      async (req) => {
        await (await handleOf(payload, req)).execute(sql`DEADLOCK`)
      },
      { retryTransient: true },
    )

    const names = client.sent.flatMap((text) => /^SAVEPOINT (ck_\w+);/.exec(text)?.[1] ?? [])

    expect(names).toHaveLength(2)
    expect(new Set(names).size).toBe(2)
  })

  // The closing release is what fails, with 25P02, which is no contention failure of its own.
  it('reruns work whose caught deadlock aborted the transaction, when opted in', async () => {
    const client = postgresClient({ deadlocks: 1 })
    const payload = drizzlePayload(client)
    const calls = { count: 0 }

    const outcome = withTransaction(
      payload,
      async (req) => {
        const db = await handleOf(payload, req)

        calls.count++
        await db.execute(sql`DEADLOCK`).catch(() => null)
        await db.execute(sql`WRITE`).catch(() => null)

        return 'done'
      },
      { retryTransient: true },
    )

    await expect(outcome).resolves.toBe('done')
    expect(calls.count).toBe(2)
    expect(client.sent.filter((text) => ['begin', 'COMMIT', 'ROLLBACK'].includes(text))).toEqual([
      'begin',
      'ROLLBACK',
      'begin',
      'COMMIT',
    ])
  })

  it('reruns work whose deadlock through the raw client it caught, when opted in', async () => {
    const client = postgresClient({ deadlocks: 1 })
    const payload = drizzlePayload(client)
    const calls = { count: 0 }

    const outcome = withTransaction(
      payload,
      async (req) => {
        calls.count++
        await Promise.resolve(queryClient(await handleOf(payload, req), 'DEADLOCK')).catch(
          () => null,
        )

        return 'done'
      },
      { retryTransient: true },
    )

    await expect(outcome).resolves.toBe('done')
    expect(calls.count).toBe(2)
  })

  // Payload passes `transactionOptions` to drizzle as given, and Postgres reads the level in any
  // case.
  it('opens its own transaction at an isolation level and access mode given in capitals', async () => {
    const client = postgresClient()
    const payload = payloadFixture({
      config,
      db: {
        name: 'postgres',
        drizzle: client.drizzle,
        sessions: {},
        transactionOptions: { isolationLevel: 'SERIALIZABLE', accessMode: 'READ WRITE' },
      },
    })

    await withTransaction(payload, () => Promise.resolve())

    expect(client.sent[0]).toBe('begin isolation level serializable read write')
  })

  // Once work is seen to have ended the block, what it committed stays, so no later failure (the
  // ROLLBACK on a dropped connection here) reruns it on a contention failure it caught.
  it('never reruns once work ended the block, whatever fails after', async () => {
    let aborted = false
    let blockOpen = true
    const client = drizzleOnFakePool((text) => {
      if (text === 'COMMIT') blockOpen = false
      if (text === 'ROLLBACK') throw new Error('Connection terminated unexpectedly')
      if (/SAVEPOINT ck_/.test(text) && !blockOpen) throw pgError('25P01')
      if (aborted) throw pgError('25P02')

      if (text === 'DEADLOCK') {
        aborted = true

        throw pgError('40P01')
      }

      return /SAVEPOINT ck_/.test(text) ? startedRow : undefined
    })
    const payload = drizzlePayload(client)
    const calls = { count: 0 }

    const outcome = withTransaction(
      payload,
      async (req) => {
        const db = await handleOf(payload, req)

        calls.count++
        await db.execute(sql`COMMIT`)
        await db.execute(sql`DEADLOCK`).catch(() => null)
      },
      { retryTransient: true },
    )

    await expect(outcome).rejects.toThrow(/ended its transaction/)
    expect(calls.count).toBe(1)
  })

  // pg rejects a statement on a client whose connection has gone with an error carrying no SQLSTATE.
  it.each([
    ['an error with no SQLSTATE', new Error('Client has encountered a connection error')],
    ['a connection exception', pgError('08006')],
    ['a FATAL answer', Object.assign(pgError('25P03'), { severity: 'FATAL' })],
  ])('throws without a rerun when the savepoint check fails with %s', async (_name, closed) => {
    let lost = false
    const client = drizzleOnFakePool((text) => {
      if (text === 'DEADLOCK') {
        lost = true

        throw pgError('40P01')
      }

      if (lost) throw closed

      return /SAVEPOINT ck_/.test(text) ? startedRow : undefined
    })
    const payload = drizzlePayload(client)
    const calls = { count: 0 }

    const outcome = withTransaction(
      payload,
      async (req) => {
        calls.count++
        await (await handleOf(payload, req)).execute(sql`DEADLOCK`)
      },
      { retryTransient: true },
    )

    await expect(outcome).rejects.toMatchObject({
      message: expect.stringMatching(/connection closed/),
      cause: expect.toSatisfy(hasCode('40P01')),
    })
    expect(calls.count).toBe(1)
  })

  it('throws the work-ended error, naming work’s own, when the savepoint is gone', async () => {
    const client = postgresClient()
    const payload = drizzlePayload(client)
    const failure = new Error('work failed')

    const outcome = withTransaction(payload, async (req) => {
      await (await handleOf(payload, req)).execute(sql`COMMIT`)

      throw failure
    })

    await expect(outcome).rejects.toMatchObject({
      message: expect.stringMatching(/ended its transaction/),
      cause: failure,
    })
    expect(client.sent.slice(-2)).toEqual([rollbackToSavepoint, 'ROLLBACK'])
  })

  it('throws the aborted transaction’s own error for a caught deadlock by default', async () => {
    const client = postgresClient({ deadlocks: 1 })
    const payload = drizzlePayload(client)

    const outcome = withTransaction(payload, async (req) => {
      await (await handleOf(payload, req)).execute(sql`DEADLOCK`).catch(() => null)
    })

    await expect(outcome).rejects.toSatisfy(hasCode('25P02'))
    expect(client.sent.slice(-3)).toEqual([releaseSavepoint, rollbackToSavepoint, 'ROLLBACK'])
  })

  it('reruns work whose COMMIT failed for contention, when opted in', async () => {
    let commits = 0
    const client = drizzleOnFakePool((text) => {
      if (text === 'COMMIT' && commits++ === 0) throw pgError('40001')

      return /SAVEPOINT ck_/.test(text) ? startedRow : undefined
    })
    const payload = drizzlePayload(client)
    const calls = { count: 0 }

    await withTransaction(
      payload,
      () => {
        calls.count++

        return Promise.resolve()
      },
      { retryTransient: true },
    )

    expect(calls.count).toBe(2)
    expect(client.sent.filter((text) => /^(?:begin|COMMIT|ROLLBACK|rollback)$/.test(text))).toEqual(
      ['begin', 'COMMIT', 'begin', 'COMMIT'],
    )
  })

  it('commits without a rerun when a caught deadlock was rolled back to a savepoint', async () => {
    const client = postgresClient({ deadlocks: 1 })
    const payload = drizzlePayload(client)
    const calls = { count: 0 }

    await withTransaction(
      payload,
      async (req) => {
        const db = await handleOf(payload, req)

        calls.count++
        await inSavepoint(db, sql`DEADLOCK`).catch(() => null)
        await db.execute(sql`WRITE`)
      },
      { retryTransient: true },
    )

    expect(calls.count).toBe(1)
    expect(client.sent).toEqual([
      'begin',
      openSavepoint,
      'savepoint sp1',
      'DEADLOCK',
      'rollback to savepoint sp1',
      'WRITE',
      releaseSavepoint,
      'COMMIT',
    ])
  })
})

describe('withTransaction transient failures', () => {
  const lockedWork =
    (payload: BasePayload, calls: { count: number }) => async (req: PayloadRequest) => {
      calls.count++
      await run(payload, req, `WRITE attempt${calls.count}`)
      await run(payload, req, 'LOCKED')

      return 'done'
    }

  it('throws a refused lock wait at once by default', async () => {
    const fake = fakePostgres({ locked: 1 })
    const payload = fakePayload(fake)
    const calls = { count: 0 }

    await expect(withTransaction(payload, lockedWork(payload, calls))).rejects.toMatchObject({
      cause: { code: '55P03' },
    })
    expect(calls.count).toBe(1)
    expect(fake.rows).toEqual([])
  })

  it('reruns work on a new transaction once a refused lock wait is opted into', async () => {
    vi.useFakeTimers()

    const fake = fakePostgres({ locked: 2 })
    const payload = fakePayload(fake)
    const calls = { count: 0 }
    const outcome = withTransaction(payload, lockedWork(payload, calls), {
      retryTransient: true,
    })

    await vi.runAllTimersAsync()

    await expect(outcome).resolves.toBe('done')
    expect(calls.count).toBe(3)
    expect(fake.rows).toEqual(['attempt3'])
    expect(fake.log.filter((line) => line === 'ROLLBACK')).toHaveLength(2)
    expect(payload.db.sessions).toEqual({})
  })

  it('backs off from 100ms, doubling to a 2s cap, plus up to 100ms of jitter', async () => {
    vi.useFakeTimers()
    vi.spyOn(Math, 'random').mockReturnValue(0.5)

    const fake = fakePostgres({ locked: 7 })
    const payload = fakePayload(fake)
    const start = Date.now()
    const startedAt: number[] = []

    const outcome = withTransaction(
      payload,
      async (req) => {
        startedAt.push(Date.now() - start)
        await run(payload, req, 'LOCKED')
      },
      { retryTransient: true },
    )

    await vi.runAllTimersAsync()
    await outcome

    expect(startedAt).toEqual([0, 150, 400, 850, 1700, 3350, 5400, 7450])
    vi.restoreAllMocks()
  })

  it('gives up with the refusal once 30s have passed since the first attempt', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })

    const fake = fakePostgres({ locked: 1_000 })
    const payload = fakePayload(fake)
    const calls = { count: 0 }
    const refused = expect(
      withTransaction(payload, lockedWork(payload, calls), { retryTransient: true }),
    ).rejects.toMatchObject({ cause: { code: '55P03' } })

    await vi.waitFor(() => expect(calls.count).toBe(1))
    vi.setSystemTime(Date.now() + 30_000)
    await refused

    const attempts = calls.count

    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(calls.count).toBe(attempts)
    expect(attempts).toBeLessThanOrEqual(2)
    expect(fake.rows).toEqual([])
  })

  // An attempt started past the caller's deadline could only be cut off mid-save.
  it('starts no attempt once retryDeadline has passed, even after a backoff', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5)

    const fake = fakePostgres({ locked: 1_000 })
    const payload = fakePayload(fake)
    const calls = { count: 0 }

    await expect(
      withTransaction(payload, lockedWork(payload, calls), {
        retryTransient: true,
        retryDeadline: Date.now() + 120,
      }),
    ).rejects.toMatchObject({ cause: { code: '55P03' } })
    expect(calls.count).toBe(1)
    vi.restoreAllMocks()
  })

  it('retries a refusal just inside the 30s', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })

    const fake = fakePostgres({ locked: 1 })
    const payload = fakePayload(fake)
    const calls = { count: 0 }
    const outcome = withTransaction(payload, lockedWork(payload, calls), { retryTransient: true })

    await vi.waitFor(() => expect(calls.count).toBe(1))
    vi.setSystemTime(Date.now() + 29_000)

    await expect(outcome).resolves.toBe('done')
    expect(calls.count).toBe(2)
  })

  it('throws any other failure at once even when opted in', async () => {
    const fake = fakePostgres()
    const payload = fakePayload(fake)
    const work = vi.fn(async (req: PayloadRequest) => {
      await run(payload, req, 'FAIL 23505')
    })

    await expect(withTransaction(payload, work, { retryTransient: true })).rejects.toMatchObject({
      code: '23505',
    })
    expect(work).toHaveBeenCalledTimes(1)
  })

  // Postgres picks one side of a deadlock or a serialisation conflict to fail, and the other goes
  // on: rerun after it, the failed side's work succeeds.
  it.each([
    ['a deadlock', '40P01'],
    ['a serialisation failure', '40001'],
  ])('reruns work after %s, on the error or wrapped in a cause', async (_name, code) => {
    vi.useFakeTimers()

    const fake = fakePostgres()
    const payload = fakePayload(fake)
    const calls = { count: 0 }
    const outcome = withTransaction(
      payload,
      async (req) => {
        calls.count++
        await run(payload, req, `WRITE attempt${calls.count}`)

        if (calls.count === 1) await run(payload, req, `FAIL ${code}`)
        if (calls.count === 2) throw new Error('Failed query', { cause: pgError(code) })

        return 'done'
      },
      { retryTransient: true },
    )

    await vi.runAllTimersAsync()

    await expect(outcome).resolves.toBe('done')
    expect(calls.count).toBe(3)
    expect(fake.rows).toEqual(['attempt3'])
  })

  it.each(['40P01', '40001'])('throws %s at once by default', async (code) => {
    const payload = fakePayload(fakePostgres())
    const work = vi.fn(async (req: PayloadRequest) => {
      await run(payload, req, `FAIL ${code}`)
    })

    await expect(withTransaction(payload, work)).rejects.toMatchObject({ code })
    expect(work).toHaveBeenCalledTimes(1)
  })

  // Under SERIALIZABLE, Postgres can report the conflict at COMMIT, after work has returned.
  it('reruns work when the COMMIT fails for serialisation', async () => {
    vi.useFakeTimers()

    const commits = [true, false]
    const fake = fakePostgres({ commitFails: () => commits.shift() ?? false })
    const payload = fakePayload(fake)
    const work = vi.fn(() => Promise.resolve('done'))
    const outcome = withTransaction(payload, work, { retryTransient: true })

    await vi.runAllTimersAsync()

    await expect(outcome).resolves.toBe('done')
    expect(work).toHaveBeenCalledTimes(2)
    expect(fake.log.filter((line) => line.startsWith('COMMIT'))).toEqual([
      'COMMIT failed',
      'COMMIT',
    ])
  })

  it('gives up with a deadlock once 30s have passed since the first attempt', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })

    const payload = fakePayload(fakePostgres())
    const calls = { count: 0 }
    const refused = expect(
      withTransaction(
        payload,
        async (req) => {
          calls.count++
          await run(payload, req, 'FAIL 40P01')
        },
        { retryTransient: true },
      ),
    ).rejects.toMatchObject({ code: '40P01' })

    await vi.waitFor(() => expect(calls.count).toBe(1))
    vi.setSystemTime(Date.now() + 30_000)
    await refused

    expect(calls.count).toBeLessThanOrEqual(2)
  })

  it('leaves a refusal inside the caller’s transaction to its owner', async () => {
    const fake = fakePostgres({ locked: 1 })
    const payload = fakePayload(fake)
    const calls = { count: 0 }

    const outcome = withTransaction(payload, (outer) =>
      withTransaction(payload, lockedWork(payload, calls), {
        req: outer,
        retryTransient: true,
      }),
    )

    await expect(outcome).rejects.toMatchObject({ cause: { code: '55P03' } })
    expect(calls.count).toBe(1)
  })
})

describe.skipIf(!databaseUrl)('withTransaction on Postgres', () => {
  let payload: BasePayload

  // A table of this run only, so a parallel run against the same database never meets it.
  const tableName = `custard_kit_test_${randomUUID().replaceAll('-', '_')}`
  const table = sql.raw(`"${tableName}"`)
  const labels = pgTable(tableName, { label: text('label').notNull() })
  const lockKey = `custard-kit-test:${randomUUID()}`
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

  const savedRows = async () =>
    resultRows(
      await payload.db.drizzle.execute(sql`SELECT label FROM ${table} ORDER BY label`),
    ).map((row) => (isRecord(row) ? row.label : null))

  const insert = (req: Partial<PayloadRequest>, label: string) =>
    runSql(payload, req, sql`INSERT INTO ${table} (label) VALUES (${label})`)

  /** The request's transaction handle, refusing the pooled root handle. */
  const sessionDb = async (req: Partial<PayloadRequest>): Promise<OpenTransactionDb> => {
    const db = transactionDb(payload, await req.transactionID)

    if (!('rollback' in db)) throw new Error('the request holds no transaction')

    return db
  }

  /** Holds the advisory lock on `lockKey` through `withTransaction` until released. */
  const holdLock = async () => {
    const taken = Promise.withResolvers<void>()
    const released = Promise.withResolvers<void>()
    const holder = withTransaction(payload, async (req) => {
      await runSql(payload, req, sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`)
      taken.resolve()
      await released.promise
    })

    await Promise.race([taken.promise, holder])

    return async () => {
      released.resolve()
      await holder
    }
  }

  /** Waits at most 50ms for the lock on `lockKey`, then writes `label`. */
  const lockThenInsert =
    (label: string, calls: { count: number }) => async (req: PayloadRequest) => {
      calls.count++
      await runSql(payload, req, sql`SET LOCAL lock_timeout = '50ms'`)
      await runSql(payload, req, sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`)
      await insert(req, label)

      return label
    }

  beforeAll(async () => {
    payload = await startTestPayload()
    await payload.db.drizzle.execute(sql`CREATE TABLE ${table} (label text NOT NULL)`)
  })

  afterAll(async () => {
    await payload.db.drizzle.execute(sql`DROP TABLE IF EXISTS ${table}`)
    await payload.destroy()
  })

  afterEach(async () => {
    await payload.db.drizzle.execute(sql`DELETE FROM ${table}`)
  })

  it('opens and commits its own transaction for a caller request holding {} as its id', async () => {
    await withTransaction(payload, (req) => insert(req, 'a'), {
      req: requestFixture({ transactionID: {}, context: { quiet: true } }),
    })

    expect(await savedRows()).toEqual(['a'])
  })

  it('refuses a caller request naming a transaction that has ended', async () => {
    const transactionID = await payload.db.beginTransaction()

    if (transactionID == null) throw new Error('the adapter opened no transaction')

    await payload.db.rollbackTransaction(transactionID)

    await expect(
      withTransaction(payload, (req) => insert(req, 'a'), {
        req: requestFixture({ transactionID }),
      }),
    ).rejects.toMatchObject({ status: 503 })
    expect(await savedRows()).toEqual([])
  })

  it('commits work’s writes', async () => {
    await withTransaction(payload, (req) => insert(req, 'a'))

    expect(await savedRows()).toEqual(['a'])
  })

  it('throws and commits nothing when a statement failed and work caught it', async () => {
    const outcome = withTransaction(payload, async (req) => {
      await insert(req, 'a')
      await runSql(payload, req, sql`SELECT 1 / 0`).catch(() => null)
    })

    await expect(outcome).rejects.toSatisfy(hasCode('25P02'))
    expect(await savedRows()).toEqual([])
  })

  // A COMMIT or ROLLBACK that work sends itself ends the transaction under withTransaction: what
  // was committed, or autocommitted on the bare connection after it, stays, so the call must not
  // report a transaction that held together.
  describe('when work ends the transaction with its own statement', () => {
    const endedByWork = { message: expect.stringMatching(/ended its transaction/) }

    it('reads a transaction work sent nothing on as still open', async () => {
      for (let round = 0; round < 50; round++)
        await expect(withTransaction(payload, () => Promise.resolve(round))).resolves.toBe(round)
    })

    // Work runs inside withTransaction's savepoint, where Postgres refuses an isolation level.
    it('refuses work’s own SET TRANSACTION ISOLATION LEVEL with 25001', async () => {
      const outcome = withTransaction(payload, async (req) => {
        await insert(req, 'a')
        await runSql(payload, req, sql`SET TRANSACTION ISOLATION LEVEL SERIALIZABLE`)
      })

      await expect(outcome).rejects.toSatisfy(hasCode('25001'))
      expect(await savedRows()).toEqual([])
    })

    it('rolls back and throws work’s own error when work throws with no database failure', async () => {
      const failure = new Error('work failed')
      const outcome = withTransaction(payload, async (req) => {
        await insert(req, 'a')

        throw failure
      })

      await expect(outcome).rejects.toBe(failure)
      expect(await savedRows()).toEqual([])
    })

    // Releasing a savepoint releases every one set after it, and rolling back to one keeps it.
    it('commits after work released and rolled back to its own savepoints', async () => {
      await withTransaction(payload, async (req) => {
        await run(payload, req, 'SAVEPOINT outer_sp')
        await insert(req, 'a')
        await run(payload, req, 'SAVEPOINT inner_sp')
        await insert(req, 'b')
        await run(payload, req, 'ROLLBACK TO SAVEPOINT inner_sp')
        await run(payload, req, 'SAVEPOINT third_sp')
        await run(payload, req, 'RELEASE SAVEPOINT outer_sp')
        await insert(req, 'c')
      })

      expect(await savedRows()).toEqual(['a', 'c'])
    })

    // A failed PREPARE TRANSACTION (they're off by default) rolls the transaction back, and a
    // working one ends the block, so either way the block is no longer withTransaction's.
    it('throws after a PREPARE TRANSACTION, whatever it did', async () => {
      const name = `custard_kit_${randomUUID()}`

      try {
        const outcome = withTransaction(payload, async (req) => {
          await insert(req, 'a')
          await run(payload, req, `PREPARE TRANSACTION '${name}'`).catch(() => null)
        })

        await expect(outcome).rejects.toMatchObject(endedByWork)
      } finally {
        await payload.db.drizzle.execute(sql.raw(`ROLLBACK PREPARED '${name}'`)).catch(() => null)
      }

      expect(await savedRows()).toEqual([])
    })

    it('throws after a ROLLBACK and an insert that autocommitted', async () => {
      const outcome = withTransaction(payload, async (req) => {
        await insert(req, 'a')
        await runSql(payload, req, sql`ROLLBACK`)
        await insert(req, 'b')
      })

      await expect(outcome).rejects.toMatchObject(endedByWork)
      expect(await savedRows()).toEqual(['b'])
    })

    it('throws its own error, naming work’s, after a COMMIT and a throw', async () => {
      const failure = new Error('work failed')
      const outcome = withTransaction(payload, async (req) => {
        await insert(req, 'a')
        await runSql(payload, req, sql`COMMIT`)
        await insert(req, 'b')

        throw failure
      })

      await expect(outcome).rejects.toMatchObject({ ...endedByWork, cause: failure })
      expect(await savedRows()).toEqual(['a', 'b'])
    })

    it('throws after a COMMIT and a failure work caught', async () => {
      const outcome = withTransaction(payload, async (req) => {
        await insert(req, 'a')
        await runSql(payload, req, sql`COMMIT`)
        await runSql(payload, req, sql`SELECT 1 / 0`).catch(() => null)
      })

      await expect(outcome).rejects.toMatchObject(endedByWork)
      expect(await savedRows()).toEqual(['a'])
    })

    // A chained or re-begun block is a transaction of work's own, which withTransaction rolls back.
    it.each([
      ['COMMIT AND CHAIN', ['a']],
      ['ROLLBACK AND CHAIN', []],
      ['COMMIT; BEGIN', ['a']],
      ['ROLLBACK; BEGIN', []],
    ])('throws after %s', async (statement, kept) => {
      const outcome = withTransaction(payload, async (req) => {
        await insert(req, 'a')

        for (const part of statement.split('; ')) await runSql(payload, req, sql.raw(part))

        await insert(req, 'b')
      })

      await expect(outcome).rejects.toMatchObject(endedByWork)
      expect(await savedRows()).toEqual(kept)
    })

    // Payload ending the id under work takes the early-end branch; the block work ended itself
    // still decides, and a caught contention failure never reruns committed work.
    it('never reruns work that committed itself when Payload also ended its id', async () => {
      await payload.db.drizzle.execute(sql`INSERT INTO ${table} (label) VALUES ('held')`)

      const taken = Promise.withResolvers<void>()
      const released = Promise.withResolvers<void>()
      const holder = withTransaction(payload, async (req) => {
        await runSql(payload, req, sql`SELECT label FROM ${table} WHERE label = 'held' FOR UPDATE`)
        taken.resolve()
        await released.promise
      })
      const calls = { count: 0 }

      await Promise.race([taken.promise, holder])

      try {
        const outcome = withTransaction(
          payload,
          async (req) => {
            calls.count++
            const id = await openID(req)

            await insert(req, 'a')
            await runSql(payload, req, sql`COMMIT`)
            await runSql(
              payload,
              req,
              sql`SELECT label FROM ${table} WHERE label = 'held' FOR UPDATE NOWAIT`,
            ).catch(() => null)

            if (calls.count > 1) return

            const sessions = payload.db.sessions ?? {}
            const entry = sessions[id]

            delete sessions[id]
            await entry?.reject().catch(() => null)
          },
          { retryTransient: true },
        )

        await expect(outcome).rejects.toMatchObject(endedByWork)
      } finally {
        released.resolve()
        await holder
      }

      expect(calls.count).toBe(1)
      expect(await savedRows()).toEqual(['a', 'held'])
    })

    /** Holds the committed row labelled 'held' FOR UPDATE through `withTransaction` until released. */
    const holdHeldRow = async () => {
      await payload.db.drizzle.execute(sql`INSERT INTO ${table} (label) VALUES ('held')`)

      const taken = Promise.withResolvers<void>()
      const released = Promise.withResolvers<void>()
      const holder = withTransaction(payload, async (req) => {
        await runSql(payload, req, sql`SELECT label FROM ${table} WHERE label = 'held' FOR UPDATE`)
        taken.resolve()
        await released.promise
      })

      await Promise.race([taken.promise, holder])

      return async () => {
        released.resolve()
        await holder
      }
    }

    const lockHeld = () => sql`SELECT label FROM ${table} WHERE label = 'held' FOR UPDATE NOWAIT`

    // Work's own block after a chained or re-begun end is aborted by the failure; rolling back to
    // withTransaction's savepoint fails there, as the savepoint went with the block it ended.
    describe.each([
      ['COMMIT AND CHAIN', ['a']],
      ['COMMIT; BEGIN', ['a']],
      ['ROLLBACK; BEGIN', []],
      ['ROLLBACK AND CHAIN', []],
    ])('after %s', (ending, committed) => {
      it.each([
        ['a caught 55P03', true, true],
        ['a thrown 55P03', true, false],
        ['a caught division by zero', false, true],
        ['a thrown division by zero', false, false],
      ])('throws the work-ended error after %s, never rerunning', async (_name, lock, caught) => {
        for (const retryTransient of [true, false]) {
          const release = lock ? await holdHeldRow() : async () => {}
          const calls = { count: 0 }

          try {
            const outcome = withTransaction(
              payload,
              async (req) => {
                calls.count++
                await insert(req, 'a')

                for (const part of ending.split('; ')) await runSql(payload, req, sql.raw(part))

                const failing = runSql(payload, req, lock ? lockHeld() : sql`SELECT 1 / 0`)

                if (caught) await failing.catch(() => null)
                else await failing
              },
              { retryTransient },
            )

            await expect(outcome).rejects.toMatchObject(endedByWork)
          } finally {
            await release()
          }

          expect(calls.count).toBe(1)
          expect(await savedRows()).toEqual(lock ? [...committed, 'held'] : committed)
          await payload.db.drizzle.execute(sql`DELETE FROM ${table}`)
        }
      })
    })

    // Work's own savepoints, and the words of a transaction-control statement inside a literal or
    // an identifier, leave the block open, so a contention failure still reruns.
    it('reruns a contention failure in a block work only touched savepoints in', async () => {
      const release = await holdHeldRow()
      const calls = { count: 0 }

      try {
        await withTransaction(
          payload,
          async (req) => {
            calls.count++
            await runSql(payload, req, sql`SAVEPOINT before_write`)
            await insert(req, 'a')
            await runSql(payload, req, sql`ROLLBACK TO SAVEPOINT before_write`)
            await runSql(payload, req, sql`ROLLBACK TO before_write`)
            await runSql(payload, req, sql`RELEASE SAVEPOINT before_write`)
            await runSql(payload, req, sql.raw(`SELECT 'COMMIT; BEGIN' AS "commit", $$END$$ AS x`))
            await runSql(payload, req, sql.raw(`/* ROLLBACK */ SELECT 1 -- COMMIT`))

            if (calls.count === 1) await runSql(payload, req, lockHeld())
            else await insert(req, 'b')
          },
          { retryTransient: true },
        )
      } finally {
        await release()
      }

      expect(calls.count).toBe(2)
      expect(await savedRows()).toEqual(['b', 'held'])
    })

    // Each text sends a COMMIT AND CHAIN that a lexer differing from Postgres's would read as part
    // of a comment, a literal or a dollar-quoted body. Postgres lexes a whole query string before
    // running any of it, so a setting it reads applies from the next string on.
    it.each([
      ['after a comment ended by a carriage return', ['SELECT 1 -- note\r; COMMIT AND CHAIN']],
      [
        'after a dollar quote with a non-ASCII tag',
        ["SELECT $é$it's$é$; COMMIT AND CHAIN; SELECT 'x'"],
      ],
      [
        'between non-ASCII identifiers holding $',
        ['SELECT 1 AS é$q$; COMMIT AND CHAIN; SELECT 1 AS é$q$'],
      ],
      [
        'after a backslash-escaped quote',
        ['SET LOCAL standard_conforming_strings = off', "SELECT 'x\\'' ; COMMIT AND CHAIN; --'"],
      ],
    ])('never reruns work that sent COMMIT AND CHAIN %s', async (_name, statements) => {
      const release = await holdHeldRow()
      const calls = { count: 0 }

      try {
        const outcome = withTransaction(
          payload,
          async (req) => {
            calls.count++
            await insert(req, 'a')

            for (const statement of statements) await runSql(payload, req, sql.raw(statement))

            await runSql(payload, req, lockHeld()).catch(() => null)
          },
          { retryTransient: true },
        )

        await expect(outcome).rejects.toMatchObject(endedByWork)
      } finally {
        await release()
      }

      expect(calls.count).toBe(1)
      expect(await savedRows()).toEqual(['a', 'held'])
    })

    // BEGIN is an unreserved keyword, so a routine, a parameter or an alias can be named begin,
    // and a literal continued over a newline keeps its escapes: none of these hides the COMMIT.
    describe('with a statement a splitter can misread', () => {
      const lockSql = `SELECT label FROM "${tableName}" WHERE label = 'held' FOR UPDATE NOWAIT`
      const routine = 'CREATE OR REPLACE FUNCTION pg_temp'

      it.each([
        [
          'a routine named begin',
          [`${routine}.begin() RETURNS int LANGUAGE sql RETURN 1; COMMIT; BEGIN; ${lockSql}`],
        ],
        [
          'a parameter named begin',
          [
            `${routine}.custard_kit_f(begin int) RETURNS int LANGUAGE sql RETURN begin; COMMIT; BEGIN; ${lockSql}`,
          ],
        ],
        [
          'an alias named begin in a body',
          [
            `${routine}.custard_kit_g() RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT 1 AS begin; END; COMMIT; BEGIN; ${lockSql}`,
          ],
        ],
        [
          'a routine named begin, then END AND CHAIN',
          [`${routine}.begin() RETURNS int LANGUAGE sql RETURN 1; END AND CHAIN`, lockSql],
        ],
        [
          'a routine named begin, then a bare END',
          [`${routine}.begin() RETURNS int LANGUAGE sql RETURN 1; END`, lockSql],
        ],
        [
          'a routine with a parameter named begin, then a bare END',
          [
            `${routine}.custard_kit_f(begin int) RETURNS int LANGUAGE sql AS 'select 1'; /* c */ END -- x`,
            lockSql,
          ],
        ],
        [
          'an escape literal continued after a newline',
          [`SELECT E'x'\n'\\';'; SELECT 'a\\'; COMMIT; BEGIN; ${lockSql}`],
        ],
        [
          'an escape literal continued after a comment line',
          [`SELECT E'x'\n-- c\n'\\';'; SELECT 'a\\'; COMMIT; BEGIN; ${lockSql}`],
        ],
        [
          'an escape literal continued after a trailing comment',
          [`SELECT E'x' -- c\n'\\';'; SELECT 'a\\'; COMMIT; BEGIN; ${lockSql}`],
        ],
      ])('never reruns work that committed after %s', async (_name, statements) => {
        const release = await holdHeldRow()
        const calls = { count: 0 }

        try {
          const outcome = withTransaction(
            payload,
            async (req) => {
              calls.count++
              await insert(req, 'a')

              for (const statement of statements)
                await runSql(payload, req, sql.raw(statement)).catch(() => null)
            },
            { retryTransient: true },
          )

          await expect(outcome).rejects.toMatchObject(endedByWork)
        } finally {
          await release()
        }

        expect(calls.count).toBe(1)
        expect(await savedRows()).toEqual(['a', 'held'])
      })
    })

    it('reruns after client methods that send no SQL were given transaction words', async () => {
      const release = await holdHeldRow()
      const calls = { count: 0 }
      const noop = () => {}
      const nonSqlCalls: [string, unknown[]][] = [
        ['escapeIdentifier', ['begin']],
        ['escapeLiteral', ['COMMIT']],
        ['on', ['end', noop]],
        ['removeListener', ['end', noop]],
        ['hasOwnProperty', ['end']],
        ['propertyIsEnumerable', ['begin']],
        ['isPrototypeOf', [{}]],
      ]

      try {
        await withTransaction(
          payload,
          async (req) => {
            const session: unknown = Reflect.get(await sessionDb(req), 'session')
            const client: unknown = isRecord(session) ? session.client : undefined

            if (!isRecord(client)) throw new Error('the handle has no client')

            calls.count++

            for (const [method, args] of nonSqlCalls) {
              const call = client[method]

              if (typeof call !== 'function') throw new Error(`the client has no ${method}`)

              Reflect.apply(call, client, args)
            }

            if (calls.count === 1) await runSql(payload, req, lockHeld()).catch(() => null)
            else await insert(req, 'b')
          },
          { retryTransient: true },
        )
      } finally {
        await release()
      }

      expect(calls.count).toBe(2)
      expect(await savedRows()).toEqual(['b', 'held'])
    })

    // pg keeps a named statement prepared on its pooled connection, so a later transaction can
    // run it by name, sending no text.
    describe('when work reaches the raw client or connection another way', () => {
      const noop = () => {}

      /** The client `method` returns, sent COMMIT AND CHAIN. */
      const throughReturned =
        (method: string, ...args: unknown[]) =>
        async (client: Record<string, unknown>) => {
          const returned = call(client, method, ...args)

          if (!isRecord(returned)) throw new Error(`${method} returned no client`)

          await Promise.resolve(call(returned, 'query', 'COMMIT AND CHAIN'))
        }

      /** A pg submittable holding text, that sends COMMIT AND CHAIN on the connection pg gives it. */
      const committer = (done: (value: unknown) => void, fail: (error: unknown) => void) => ({
        text: 'SELECT 1',
        submit: (connection: unknown) => {
          if (isRecord(connection)) call(connection, 'query', 'COMMIT AND CHAIN')
        },
        handleRowDescription: noop,
        handleDataRow: noop,
        handleCommandComplete: noop,
        handleEmptyQuery: noop,
        handleError: fail,
        handleReadyForQuery: () => done(undefined),
      })

      // pg hands a submittable the raw protocol connection, whatever text the object also holds.
      const throughSubmit = async (client: Record<string, unknown>) =>
        await new Promise((resolve, reject) => {
          call(client, 'query', committer(resolve, reject))
        })

      // pg sends the head of its queue at its next query.
      const throughQueue = async (client: Record<string, unknown>) => {
        const queue = client.queryQueue

        if (!isRecord(queue)) throw new Error('the client has no query queue')

        await new Promise((resolve, reject) => {
          call(queue, 'push', committer(resolve, reject))
          Promise.resolve(call(client, 'query', 'SELECT 1')).catch(reject)
        })
      }

      const throughGetter = async (client: Record<string, unknown>) => {
        await Promise.resolve(
          call(client, 'query', {
            get text() {
              return 'COMMIT AND CHAIN'
            },
          }),
        )
      }

      // EventEmitter calls a listener with the raw emitter as `this`.
      const throughListener = async (client: Record<string, unknown>) => {
        let sent: unknown

        // A `function` for `this`, which EventEmitter binds to the emitter.
        call(client, 'once', 'custard_kit_test', function (this: unknown) {
          if (isRecord(this)) sent = call(this, 'query', 'COMMIT AND CHAIN')
        })
        call(client, 'emit', 'custard_kit_test')
        await Promise.resolve(sent)
      }

      // The client's own `query` read off its prototype, past anything wrapping the client.
      const throughDescriptor = async (client: Record<string, unknown>) => {
        const query: unknown = Reflect.getOwnPropertyDescriptor(
          Object.getPrototypeOf(client),
          'query',
        )?.value

        if (typeof query !== 'function') throw new Error('the client has no query')

        await Promise.resolve(Reflect.apply(query, client, ['COMMIT AND CHAIN']))
      }

      // The adapter's pool holds every connection it handed out, this transaction's included.
      const throughPool = async (client: Record<string, unknown>) => {
        const pool: unknown = Reflect.get(payload.db.drizzle, '$client')
        const clients: unknown = isRecord(pool) ? pool._clients : undefined
        const raw: unknown = Array.isArray(clients)
          ? clients.find((each) => isRecord(each) && each.processID === client.processID)
          : undefined

        if (!isRecord(raw)) throw new Error('the pool holds no client for this connection')

        await Promise.resolve(call(raw, 'query', 'COMMIT AND CHAIN'))
      }

      it.each([
        ['on', throughReturned('on', 'custard_kit_test', noop)],
        ['once', throughReturned('once', 'custard_kit_test', noop)],
        ['addListener', throughReturned('addListener', 'custard_kit_test', noop)],
        ['removeAllListeners', throughReturned('removeAllListeners', 'custard_kit_test')],
        ['setMaxListeners', throughReturned('setMaxListeners', 20)],
        ['valueOf', throughReturned('valueOf')],
        ['a submittable that also holds text', throughSubmit],
        ['the query queue', throughQueue],
        ['a text getter', throughGetter],
        ['a listener’s this', throughListener],
        ['the query method read off the prototype', throughDescriptor],
        ['the pool’s own client for the connection', throughPool],
      ])('never reruns work that committed through %s', async (_name, send) => {
        const release = await holdHeldRow()
        const calls = { count: 0 }

        try {
          const outcome = withTransaction(
            payload,
            async (req) => {
              const session: unknown = Reflect.get(await sessionDb(req), 'session')
              const client: unknown = isRecord(session) ? session.client : undefined

              if (!isRecord(client)) throw new Error('the handle has no client')

              calls.count++
              await insert(req, 'a')
              await send(client)
              await runSql(payload, req, lockHeld()).catch(() => null)
            },
            { retryTransient: true },
          )

          await expect(outcome).rejects.toMatchObject(endedByWork)
        } finally {
          await release()
        }

        expect(calls.count).toBe(1)
        expect(await savedRows()).toEqual(['a', 'held'])
      })
    })

    it('never reruns work that ran a prepared COMMIT AND CHAIN by name', async () => {
      const name = `custard_kit_${randomUUID().replaceAll('-', '_')}`
      const send = async (req: PayloadRequest, config: object) => {
        const session: unknown = Reflect.get(await sessionDb(req), 'session')
        const client: unknown = isRecord(session) ? session.client : undefined

        if (!isRecord(client)) throw new Error('the handle has no client')

        return await Promise.resolve(call(client, 'query', config))
      }
      const prepared = async (req: PayloadRequest) => {
        const [row] = resultRows(
          await runSql(
            payload,
            req,
            sql`SELECT count(*)::int AS n FROM pg_prepared_statements WHERE name = ${name}`,
          ),
        )

        return isRecord(row) && row.n === 1
      }
      // The holder takes its connection first, so the pool hands the next two transactions the
      // same idle one.
      const release = await holdHeldRow()
      const calls = { count: 0 }

      try {
        await withTransaction(payload, (req) =>
          send(req, { name, text: 'COMMIT AND CHAIN' }),
        ).catch(() => null)

        const outcome = withTransaction(
          payload,
          async (req) => {
            calls.count++

            if (!(await prepared(req))) throw new Error('the statement is on another connection')

            await insert(req, 'a')
            await send(req, { name })
            await runSql(payload, req, lockHeld()).catch(() => null)
          },
          { retryTransient: true },
        )

        await expect(outcome).rejects.toMatchObject(endedByWork)
      } finally {
        await release()
      }

      expect(calls.count).toBe(1)
      expect(await savedRows()).toEqual(['a', 'held'])
    })

    // Postgres only warns about a BEGIN inside a block and leaves the block, savepoint included, open.
    it.each(['BEGIN', 'START TRANSACTION'])(
      'reruns a contention failure after a stray %s',
      async (statement) => {
        const release = await holdHeldRow()
        const calls = { count: 0 }

        try {
          await withTransaction(
            payload,
            async (req) => {
              calls.count++
              await insert(req, calls.count === 1 ? 'a' : 'b')
              await runSql(payload, req, sql.raw(statement))

              if (calls.count === 1) await runSql(payload, req, lockHeld()).catch(() => null)
            },
            { retryTransient: true },
          )
        } finally {
          await release()
        }

        expect(calls.count).toBe(2)
        expect(await savedRows()).toEqual(['b', 'held'])
      },
    )

    // The `;` inside a BEGIN ATOMIC body belongs to the CREATE statement, which leaves the block open.
    it('reruns a contention failure after creating a routine with a BEGIN ATOMIC body', async () => {
      const release = await holdHeldRow()
      const calls = { count: 0 }

      try {
        await withTransaction(
          payload,
          async (req) => {
            calls.count++
            await runSql(
              payload,
              req,
              sql.raw(
                'CREATE OR REPLACE FUNCTION pg_temp.custard_kit_atomic() RETURNS int LANGUAGE sql ' +
                  'BEGIN ATOMIC SELECT CASE WHEN true THEN 1 END; SELECT 2; END',
              ),
            )

            if (calls.count === 1) await runSql(payload, req, lockHeld()).catch(() => null)
            else await insert(req, 'b')
          },
          { retryTransient: true },
        )
      } finally {
        await release()
      }

      expect(calls.count).toBe(2)
      expect(await savedRows()).toEqual(['b', 'held'])
    })

    it('commits after a RESET ALL inside work', async () => {
      await withTransaction(payload, async (req) => {
        await insert(req, 'a')
        await runSql(payload, req, sql`RESET ALL`)
      })

      expect(await savedRows()).toEqual(['a'])
    })

    it('throws after an END, and keeps a savepoint rollback as work’s own', async () => {
      await expect(
        withTransaction(payload, (req) => runSql(payload, req, sql`END`)),
      ).rejects.toMatchObject(endedByWork)

      await withTransaction(payload, async (req) => {
        await insert(req, 'kept')
        await inSavepoint(await sessionDb(req), sql`SELECT 1 / 0`).catch(() => null)
      })

      expect(await savedRows()).toEqual(['kept'])
    })

    // The caught lock failure aborts the transaction, so the COMMIT rolls it back, and the insert
    // after it autocommits: a rerun would write it twice.
    it('never reruns work that ended the transaction, after a caught contention failure', async () => {
      const calls = { count: 0 }
      const release = await holdLock()

      try {
        const outcome = withTransaction(
          payload,
          async (req) => {
            calls.count++
            await lockThenInsert('a', { count: 0 })(req).catch(() => null)
            await runSql(payload, req, sql`COMMIT`)
            await insert(req, 'b')
          },
          { retryTransient: true },
        )

        await expect(outcome).rejects.toMatchObject(endedByWork)
      } finally {
        await release()
      }

      expect(calls.count).toBe(1)
      expect(await savedRows()).toEqual(['b'])
    })

    // Nested work opens no savepoint of its own; the owner's savepoint answers for both levels.
    it('never reruns the owner once nested work ended the block', async () => {
      const release = await holdHeldRow()
      const calls = { count: 0 }

      try {
        const outcome = withTransaction(
          payload,
          async (outer) => {
            calls.count++
            await insert(outer, 'a')
            await withTransaction(
              payload,
              (inner) => runSql(payload, inner, sql`COMMIT AND CHAIN`),
              { req: outer },
            )
            await runSql(payload, outer, lockHeld()).catch(() => null)
          },
          { retryTransient: true },
        )

        await expect(outcome).rejects.toMatchObject(endedByWork)
      } finally {
        await release()
      }

      expect(calls.count).toBe(1)
      expect(await savedRows()).toEqual(['a', 'held'])
    })

    it('reruns the owner for a contention failure nested work caught', async () => {
      const release = await holdHeldRow()
      const calls = { count: 0 }

      try {
        await withTransaction(
          payload,
          async (outer) => {
            calls.count++
            await withTransaction(
              payload,
              async (inner) => {
                await insert(inner, calls.count === 1 ? 'a' : 'b')

                if (calls.count === 1) await runSql(payload, inner, lockHeld()).catch(() => null)
              },
              { req: outer },
            )
          },
          { retryTransient: true },
        )
      } finally {
        await release()
      }

      expect(calls.count).toBe(2)
      expect(await savedRows()).toEqual(['b', 'held'])
    })

    // The savepoint's name is in the statement that set it, which pg_stat_activity shows another
    // connection until the transaction's connection sends the next one.
    describe('when work sets withTransaction’s savepoint again in a block of its own', () => {
      const ownSavepoint = async (req: Partial<PayloadRequest>) => {
        const session: unknown = Reflect.get(await sessionDb(req), 'session')
        const client: unknown = isRecord(session) ? session.client : undefined
        const pid: unknown = isRecord(client) ? client.processID : undefined
        const [row] = resultRows(
          await payload.db.drizzle.execute(
            sql`SELECT query FROM pg_stat_activity WHERE pid = ${pid}`,
          ),
        )
        const name = isRecord(row) ? /ck_[0-9a-f]{32}/.exec(String(row.query))?.[0] : undefined

        if (!name) throw new Error('the savepoint name is not in pg_stat_activity')

        return name
      }

      it('never reruns a contention failure after it', async () => {
        const release = await holdHeldRow()
        const calls = { count: 0 }

        try {
          const outcome = withTransaction(
            payload,
            async (req) => {
              const savepoint = await ownSavepoint(req)

              calls.count++
              await insert(req, 'dup')
              await runSql(payload, req, sql`COMMIT AND CHAIN`)
              await runSql(payload, req, sql.raw(`SAVEPOINT ${savepoint}`))
              await runSql(payload, req, lockHeld())
            },
            { retryTransient: true },
          )

          await expect(outcome).rejects.toMatchObject({
            ...endedByWork,
            cause: expect.toSatisfy(hasCode('55P03')),
          })
        } finally {
          await release()
        }

        expect(calls.count).toBe(1)
        expect(await savedRows()).toEqual(['dup', 'held'])
      })

      it('throws, rolling back what work wrote after it, when work returns', async () => {
        const outcome = withTransaction(payload, async (req) => {
          const savepoint = await ownSavepoint(req)

          await insert(req, 'dup')
          await runSql(payload, req, sql`COMMIT AND CHAIN`)
          await runSql(payload, req, sql.raw(`SAVEPOINT ${savepoint}`))
          await insert(req, 'after')
        })

        await expect(outcome).rejects.toMatchObject(endedByWork)
        expect(await savedRows()).toEqual(['dup'])
      })
    })
  })

  it('refuses a write through the request once the transaction has ended', async () => {
    let held: PayloadRequest | undefined

    await withTransaction(payload, async (req) => {
      held = req
      await insert(req, 'a')
    })

    if (!held) throw new Error('work did not run')

    await expect(insert(held, 'late')).rejects.toMatchObject({ status: 503 })
    await expect(initTransaction(held)).rejects.toMatchObject({ status: 503 })
    expect(await savedRows()).toEqual(['a'])
  })

  it('throws and commits nothing when a statement work left running fails', async () => {
    let floating: Settled | undefined

    const outcome = withTransaction(payload, async (req) => {
      const db = transactionDb(payload, await req.transactionID)

      await insert(req, 'a')

      floating = settle(() => db.execute(sql`SELECT 1 / (SELECT 0 FROM pg_sleep(0.05))`))

      // Lets the floating statement reach the connection before work returns.
      await new Promise((resolve) => setImmediate(resolve))
    })

    await expect(outcome).rejects.toSatisfy(hasCode('25P02'))
    const [left] = (await floating) ?? []

    expect(left?.status === 'rejected' && hasCode('22012')(left.reason)).toBe(true)
    expect(await savedRows()).toEqual([])
  })

  /** Settles once `send` has run on a later turn of the event loop. */
  const later = (send: () => Settled): Promise<Settled> =>
    new Promise((resolve) => setImmediate(() => resolve(send())))

  // The session refuses the late statement, so it never reaches the connection between the
  // release and the COMMIT, where Postgres would answer the COMMIT with ROLLBACK. Refused before
  // the COMMIT, it rolls the transaction back; after, it leaves the commit as it was.
  it.each([
    ['a failing statement', sql`SELECT 1 / 0`],
    ['a ROLLBACK', sql`ROLLBACK`],
  ])(
    'refuses %s a handle sends after work returned, never reporting success over it',
    async (_name, statement) => {
      let floating: Promise<Settled> | undefined

      const [outcome] = await Promise.allSettled([
        withTransaction(payload, async (req) => {
          const db = transactionDb(payload, await req.transactionID)

          await insert(req, 'a')
          floating = later(() => settle(() => db.execute(statement)))
        }),
      ])
      const [left] = (await await floating) ?? []

      expect(left?.status === 'rejected' && hasStatus(503)(left.reason)).toBe(true)
      expect([
        ['fulfilled', ['a']],
        ['rejected', []],
      ]).toContainEqual([outcome?.status, await savedRows()])
    },
  )

  // An id with no open transaction would otherwise fall back to the pool and autocommit.
  it('refuses a lookup of the plain id work kept, once the transaction has ended', async () => {
    let id: unknown

    await withTransaction(payload, async (req) => {
      id = await req.transactionID
      await insert(req, 'a')
    })

    expect(typeof id).toBe('string')
    expect(() => transactionDb(payload, typeof id === 'string' ? id : null)).toThrow(
      expect.objectContaining({ status: 503 }),
    )
    expect(await savedRows()).toEqual(['a'])
  })

  // A driver-wide type parser applies to withTransaction's own reads as to any other.
  it('reads when the transaction started whatever parser the driver has for numeric', async () => {
    const pool: unknown = Reflect.get(payload.db.drizzle, '$client')

    await payload.db.drizzle.execute(sql`SELECT 1`)

    const idle: unknown = isRecord(pool) ? pool._clients : undefined
    const clients = Array.isArray(idle) ? idle.filter(isRecord) : []
    const parsers = clients.map((client) => call(client, 'getTypeParser', 1700, 'text'))

    expect(clients.length).toBeGreaterThan(0)

    clients.forEach((client) => call(client, 'setTypeParser', 1700, () => ({ parsed: true })))

    try {
      await withTransaction(payload, (req) => insert(req, 'a'))
    } finally {
      clients.forEach((client, index) => call(client, 'setTypeParser', 1700, parsers[index]))
    }

    expect(await savedRows()).toEqual(['a'])
  })

  // vercelPostgresAdapter with no pool, a bundled VercelPool or a plain pg Client: drizzle takes
  // none of them for a pool, and runs a transaction on its root session.
  it('refuses a transaction on a pool drizzle doesn’t take for one, leaving it working', async () => {
    const pool: unknown = Reflect.get(payload.db.drizzle, '$client')

    if (!isRecord(pool)) throw new Error('the adapter has no pool')

    const hidden = new Proxy(() => {}, {
      get: (_target, prop) => {
        const value: unknown = Reflect.get(pool, prop)

        return typeof value === 'function' ? value.bind(pool) : value
      },
    })
    const root = drizzleOn(hidden)
    const wrapped = payloadFixture({
      config,
      db: { name: 'postgres', drizzle: root, sessions: {} },
    })
    const work = vi.fn((req: PayloadRequest) => insert(req, 'a'))

    await expect(withTransaction(wrapped, work)).rejects.toThrow(/root session/)
    await root.execute(sql`INSERT INTO ${table} (label) VALUES ('after')`)

    expect(work).not.toHaveBeenCalled()
    expect(await savedRows()).toEqual(['after'])
  })

  // However many turns of the microtask queue it waits, a statement sent as work returns reaches the
  // connection before the release, failing it, or is refused.
  it.each([0, 1, 2, 3, 5, 8, 13])(
    'never reports success over a failed statement sent %i microtasks after work returned',
    async (hops) => {
      let floating: Settled | undefined

      const outcome = await Promise.allSettled([
        withTransaction(payload, async (req) => {
          const db = transactionDb(payload, await req.transactionID)
          let chain = Promise.resolve()

          await insert(req, 'a')

          for (let hop = 0; hop < hops; hop++) chain = chain.then(() => {})

          floating = (async () => {
            await chain

            return await settle(() => db.execute(sql`SELECT 1 / 0`))
          })()
        }),
      ])

      await floating

      expect([
        ['fulfilled', ['a']],
        ['rejected', []],
      ]).toContainEqual([outcome[0]?.status, await savedRows()])
    },
  )

  // Drizzle's transaction hands its connection back to the pool once it ends, and pg-pool hands
  // out the connection it took back last, so the next transaction runs on it.
  it('refuses every statement on a handle work kept, once the transaction has ended', async () => {
    let kept: OpenTransactionDb | undefined
    let builtEarly: PromiseLike<unknown> | undefined
    let prepared: { execute: () => PromiseLike<unknown> } | undefined

    await withTransaction(payload, async (req) => {
      kept = await sessionDb(req)
      builtEarly = kept.insert(labels).values({ label: 'built early' })
      prepared = kept
        .insert(labels)
        .values({ label: 'prepared' })
        .prepare(`custard_kit_${randomUUID().replaceAll('-', '_')}`)
      await insert(req, 'a')
    })

    if (!kept || !prepared) throw new Error('work did not run')

    const db = kept
    const [firstQuery] = Object.values(db.query)
    const next = await payload.db.beginTransaction()

    if (next == null) throw new Error('the adapter opened no transaction')

    try {
      await expect(db.execute(sql`INSERT INTO ${table} (label) VALUES ('late')`)).rejects.toSatisfy(
        hasStatus(503),
      )
      await expect(builtEarly).rejects.toSatisfy(hasStatus(503))
      await expect(prepared.execute()).rejects.toSatisfy(hasStatus(503))
      await expect(db.insert(labels).values({ label: 'builder' })).rejects.toSatisfy(hasStatus(503))
      await expect(db.select().from(labels)).rejects.toSatisfy(hasStatus(503))
      await expect(firstQuery?.findFirst()).rejects.toSatisfy(hasStatus(503))
      await expect(
        inSavepoint(db, sql`INSERT INTO ${table} (label) VALUES ('nested')`),
      ).rejects.toSatisfy(hasStatus(503))
      await expect(payload.db.execute({ db, raw: 'SELECT 1' })).rejects.toSatisfy(hasStatus(503))
    } finally {
      await payload.db.commitTransaction(next)
    }

    expect(await savedRows()).toEqual(['a'])
  })

  // pg_terminate_backend ends the connection under the statement running on it (57P01), and the
  // client takes no statement after that, so whether work ended the block can't be read.
  it('throws without a rerun, committing nothing, when the connection closes', async () => {
    const calls = { count: 0 }

    const outcome = withTransaction(
      payload,
      async (req) => {
        const db = await sessionDb(req)
        const session: unknown = Reflect.get(db, 'session')
        const client: unknown = isRecord(session) ? session.client : undefined
        const pid: unknown = isRecord(client) ? client.processID : undefined

        calls.count++
        await insert(req, 'a')

        const sleeping = settle(() => db.execute(sql`SELECT pg_sleep(5)`))

        await new Promise((resolve) => setTimeout(resolve, 100))
        await payload.db.drizzle.execute(sql`SELECT pg_terminate_backend(${pid})`)

        const [slept] = await sleeping

        if (slept?.status === 'rejected') throw slept.reason
      },
      { retryTransient: true },
    )

    await expect(outcome).rejects.toMatchObject({
      message: expect.stringMatching(/connection closed/),
      cause: expect.toSatisfy(hasCode('57P01')),
    })
    expect(calls.count).toBe(1)
    expect(await savedRows()).toEqual([])
  })

  it('runs every kind of statement on a kept handle while the transaction is open', async () => {
    const outcome = withTransaction(payload, async (req) => {
      const db = await sessionDb(req)

      await db.insert(labels).values({ label: 'builder' })
      await inSavepoint(db, sql`INSERT INTO ${table} (label) VALUES ('nested')`)
      await payload.db.execute({ db, raw: `INSERT INTO "${tableName}" (label) VALUES ('raw')` })

      return (await db.select().from(labels)).map((row) => row.label).sort()
    })

    await expect(outcome).resolves.toEqual(['builder', 'nested', 'raw'])
    expect(await savedRows()).toEqual(['builder', 'nested', 'raw'])
  })

  // Payload's REST handlers build the request on a `Request`, whose headers, method and body live
  // in private fields behind getters on its prototype; a copy of its own fields loses all three.
  it('keeps a Request-based caller request’s headers and method, and leaves it untouched', async () => {
    const caller = Object.assign(
      new Request('https://example.test/api/labels', {
        method: 'POST',
        headers: { 'x-custard': 'kept' },
        body: JSON.stringify({ label: 'from body' }),
      }),
      { context: { quiet: true } },
    )
    const callerKeys = Reflect.ownKeys(caller)

    const seen = await withTransaction(
      payload,
      async (req) => {
        const body: unknown = await req.json?.()

        await insert(req, isRecord(body) && typeof body.label === 'string' ? body.label : 'none')

        return {
          header: req.headers.get('x-custard'),
          method: req.method,
          url: req.url,
          context: req.context,
          isRequest: req instanceof Request,
        }
      },
      { req: caller },
    )

    expect(seen).toEqual({
      header: 'kept',
      method: 'POST',
      url: 'https://example.test/api/labels',
      context: { quiet: true },
      isRequest: true,
    })
    expect(await savedRows()).toEqual(['from body'])
    expect(Reflect.ownKeys(caller)).toEqual(callerKeys)
    expect(caller.context).toEqual({ quiet: true })
  })

  // A caught lock-wait refusal leaves the transaction aborted, so the closing check fails with
  // 25P02, which is no contention failure of its own.
  it('reruns work whose refused lock wait it caught, when opted in', async () => {
    const release = await holdLock()
    const calls = { count: 0 }
    const waiter = withTransaction(
      payload,
      async (req) => {
        calls.count++
        await runSql(payload, req, sql`SET LOCAL lock_timeout = '50ms'`)
        await runSql(
          payload,
          req,
          sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`,
        ).catch(() => null)
        await insert(req, 'waiter').catch(() => null)

        return 'waiter'
      },
      { retryTransient: true },
    )

    await pause(400)
    await release()

    await expect(waiter).resolves.toBe('waiter')
    expect(calls.count).toBeGreaterThan(1)
    expect(await savedRows()).toEqual(['waiter'])
  })

  it('throws the aborted transaction’s own error for a caught lock-wait refusal by default', async () => {
    const release = await holdLock()

    try {
      await expect(
        withTransaction(payload, async (req) => {
          await runSql(payload, req, sql`SET LOCAL lock_timeout = '50ms'`)
          await runSql(
            payload,
            req,
            sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`,
          ).catch(() => null)
        }),
      ).rejects.toSatisfy(hasCode('25P02'))
    } finally {
      await release()
    }

    expect(await savedRows()).toEqual([])
  })

  it('commits without a rerun when a caught lock-wait refusal was rolled back to a savepoint', async () => {
    const release = await holdLock()
    const calls = { count: 0 }

    try {
      await withTransaction(
        payload,
        async (req) => {
          const db = await sessionDb(req)

          calls.count++
          await db.execute(sql`SET LOCAL lock_timeout = '50ms'`)
          await inSavepoint(
            db,
            sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`,
          ).catch(() => null)
          await insert(req, 'after')
        },
        { retryTransient: true },
      )
    } finally {
      await release()
    }

    expect(calls.count).toBe(1)
    expect(await savedRows()).toEqual(['after'])
  })

  it('throws and commits nothing when Payload ends the transaction under work', async () => {
    const outcome = withTransaction(payload, async (req) => {
      await insert(req, 'a')
      await payload.db.commitTransaction(await openID(req)).catch(() => null)
      await insert(req, 'b').catch(() => null)
    })

    await expect(outcome).rejects.toMatchObject({ status: 503 })
    expect(await savedRows()).toEqual([])
  })

  it('runs nested work in the caller’s transaction, rolled back with it', async () => {
    const failure = new Error('outer failed')

    const outcome = withTransaction(payload, async (outer) => {
      await withTransaction(payload, (inner) => insert(inner, 'inner'), { req: outer })

      throw failure
    })

    await expect(outcome).rejects.toBe(failure)
    expect(await savedRows()).toEqual([])
  })

  it('commits the caller’s work when nested work’s thrown error is caught', async () => {
    await withTransaction(payload, async (outer) => {
      await insert(outer, 'outer')
      await withTransaction(
        payload,
        async (inner) => {
          await insert(inner, 'inner')

          throw new Error('inner failed')
        },
        { req: outer },
      ).catch(() => null)
    })

    expect(await savedRows()).toEqual(['inner', 'outer'])
  })

  it('throws a refused lock wait by default', async () => {
    const release = await holdLock()
    const calls = { count: 0 }

    try {
      await expect(withTransaction(payload, lockThenInsert('waiter', calls))).rejects.toSatisfy(
        hasCode('55P03'),
      )
    } finally {
      await release()
    }

    expect(calls.count).toBe(1)
    expect(await savedRows()).toEqual([])
  })

  it('reruns work once the held lock is released, when opted in', async () => {
    const release = await holdLock()
    const calls = { count: 0 }
    const waiter = withTransaction(payload, lockThenInsert('waiter', calls), {
      retryTransient: true,
    })

    await new Promise((resolve) => setTimeout(resolve, 400))
    await release()

    await expect(waiter).resolves.toBe('waiter')
    expect(calls.count).toBeGreaterThan(1)
    expect(await savedRows()).toEqual(['waiter'])
  })

  /**
   * Two transactions that each take one advisory lock, wait for the other to take its own, then
   * reach for the other's: a deadlock, which Postgres breaks after `deadlock_timeout` (1s by
   * default) by failing one of them with 40P01.
   */
  const crossLocks = (options: { retryTransient?: boolean }) => {
    const first = `${lockKey}:first`
    const second = `${lockKey}:second`
    const bothHeld = Promise.withResolvers<void>()
    const calls = { count: 0 }
    let holding = 0

    const takeBoth =
      (mine: string, theirs: string, label: string) => async (req: PayloadRequest) => {
        calls.count++
        await runSql(payload, req, sql`SELECT pg_advisory_xact_lock(hashtextextended(${mine}, 0))`)

        if (++holding === 2) bothHeld.resolve()

        await bothHeld.promise
        await runSql(
          payload,
          req,
          sql`SELECT pg_advisory_xact_lock(hashtextextended(${theirs}, 0))`,
        )
        await insert(req, label)

        return label
      }

    const outcomes = Promise.allSettled([
      withTransaction(payload, takeBoth(first, second, 'a'), options),
      withTransaction(payload, takeBoth(second, first, 'b'), options),
    ])

    return { outcomes, calls }
  }

  it('throws a deadlock on the side Postgres picks, by default', async () => {
    const { outcomes, calls } = crossLocks({})
    const [a, b] = await outcomes
    const failed = [a, b].filter((outcome) => outcome.status === 'rejected')

    expect(failed).toHaveLength(1)
    expect(failed[0]?.reason).toSatisfy(hasCode('40P01'))
    expect(calls.count).toBe(2)
    expect(await savedRows()).toHaveLength(1)
  }, 15_000)

  it('reruns the side Postgres fails in a deadlock, when opted in', async () => {
    const { outcomes, calls } = crossLocks({ retryTransient: true })

    expect(await outcomes).toEqual([
      { status: 'fulfilled', value: 'a' },
      { status: 'fulfilled', value: 'b' },
    ])
    expect(calls.count).toBe(3)
    expect(await savedRows()).toEqual(['a', 'b'])
  }, 15_000)

  // Under REPEATABLE READ, an update of a row another transaction changed after this one's snapshot
  // fails with 40001; a rerun takes a new snapshot and sees the change.
  it('reruns work after a serialisation failure, when opted in', async () => {
    await payload.db.drizzle.execute(sql`INSERT INTO ${table} (label) VALUES ('start')`)

    const snapshotTaken = Promise.withResolvers<void>()
    const writerDone = Promise.withResolvers<void>()
    const calls = { count: 0 }
    const options = payload.db.transactionOptions

    payload.db.transactionOptions = { isolationLevel: 'repeatable read' }

    try {
      const reader = withTransaction(
        payload,
        async (req) => {
          calls.count++
          await runSql(payload, req, sql`SELECT label FROM ${table}`)
          snapshotTaken.resolve()
          await writerDone.promise
          await runSql(payload, req, sql`UPDATE ${table} SET label = 'reader'`)
        },
        { retryTransient: true },
      )

      await snapshotTaken.promise
      await withTransaction(payload, (req) =>
        runSql(payload, req, sql`UPDATE ${table} SET label = 'writer'`),
      )
      writerDone.resolve()
      await reader
    } finally {
      payload.db.transactionOptions = options
    }

    expect(calls.count).toBe(2)
    expect(await savedRows()).toEqual(['reader'])
  })

  it('gives up after 30s of a held lock', async () => {
    const release = await holdLock()
    const calls = { count: 0 }

    vi.useFakeTimers({ toFake: ['Date'] })

    try {
      const refused = expect(
        withTransaction(payload, lockThenInsert('waiter', calls), { retryTransient: true }),
      ).rejects.toSatisfy(hasCode('55P03'))

      vi.setSystemTime(Date.now() + 30_000)
      await refused
    } finally {
      vi.useRealTimers()
      await release()
    }

    expect(await savedRows()).toEqual([])
  })
})

const limits: TransactionSettings = {
  lock_timeout: '200ms',
  idle_in_transaction_session_timeout: '60s',
}

/**
 * An adapter result whose `init` returns a fake db: `beginTransaction` opens `opened` (or null) on
 * a session answering from `responses`, and `rollbackTransaction` records the ids it ends.
 */
const settingsAdapter = (
  responses: unknown[],
  { opened = 'opened', drizzle = {} }: { opened?: string | null; drizzle?: object } = {},
) => {
  const session = fakeDrizzle(responses)
  const rolledBack: unknown[] = []
  const db = {
    name: 'postgres',
    drizzle,
    sessions: { opened: { db: session.drizzle } },
    beginTransaction: () => Promise.resolve(opened),
    rollbackTransaction: (id: unknown) => {
      rolledBack.push(id)

      return Promise.resolve()
    },
  }

  const adapter = {
    defaultIDType: 'number' as const,
    init: () => payloadFixture({ db }).db,
  }

  return { adapter, session, rolledBack }
}

/** The adapter's `init` run as Payload runs it, and a Payload holding the result as its db. */
const initialise = (adapter: { init: (args: { payload: BasePayload }) => unknown }) => {
  const payload = payloadFixture({ config })

  Object.assign(payload, { db: adapter.init({ payload }) })

  return payload
}

describe('withTransactionSettings', () => {
  it('applies every setting as an escaped literal on each transaction Payload begins', async () => {
    const { adapter, session } = settingsAdapter([{ rows: [] }])
    const payload = initialise(withTransactionSettings(adapter, limits))

    await expect(payload.db.beginTransaction()).resolves.toBe('opened')
    expect(
      session.statements.map((text) => {
        const query = { queryChunks: JSON.parse(text) }

        return [statementText(query), statementParams(query)]
      }),
    ).toEqual([[settingsStatement, []]])
  })

  // A name goes into the SET statement as it is, so anything but a parameter name is refused.
  it('refuses a setting name that is no parameter name, or a value holding a NUL', () => {
    const { adapter } = settingsAdapter([])

    expect(() =>
      initialise(withTransactionSettings(adapter, { 'lock_timeout = 0; DROP TABLE x; --': '1s' })),
    ).toThrow('Not a Postgres setting name')
    expect(() => initialise(withTransactionSettings(adapter, { lock_timeout: '1s\0' }))).toThrow(
      'NUL character',
    )
    expect(() =>
      initialise(withTransactionSettings(adapter, { 'custard.limit': '1', lock_timeout: '1s' })),
    ).not.toThrow()
  })

  // A plain string is one quoted element, so a list-valued parameter given one would name a
  // single schema called "public, pg_catalog".
  it('refuses a comma-separated string for a list-valued parameter', () => {
    const { adapter } = settingsAdapter([])

    for (const name of [
      'search_path',
      'Search_Path',
      'temp_tablespaces',
      'session_preload_libraries',
      'local_preload_libraries',
    ])
      expect(() =>
        initialise(withTransactionSettings(adapter, { [name]: 'public, pg_catalog' })),
      ).toThrow(/list/)

    expect(() => initialise(withTransactionSettings(adapter, { search_path: [] }))).toThrow(
      /at least one/,
    )
    expect(() =>
      initialise(withTransactionSettings(adapter, { search_path: ['public', 'pg_catalog'] })),
    ).not.toThrow()
  })

  it('sends a list as escaped literals, and quotes every part of the name', async () => {
    const { adapter, session } = settingsAdapter([{ rows: [] }])
    const payload = initialise(
      withTransactionSettings(adapter, {
        search_path: ['public', "o'brien"],
        'app.user': 'x',
      }),
    )

    await payload.db.beginTransaction()

    expect(
      session.statements.map((text) => statementText({ queryChunks: JSON.parse(text) })),
    ).toEqual([`SET LOCAL "search_path" = E'public', E'o''brien'; SET LOCAL "app"."user" = E'x'`])
  })

  // A transaction whose settings failed would run without the limits the site relies on.
  it('rolls back and throws when Postgres refuses a setting', async () => {
    const refused = pgError('22023')
    const { adapter, rolledBack } = settingsAdapter([])
    const payload = initialise(withTransactionSettings(adapter, limits))
    const sessions = payload.db.sessions ?? {}

    Object.assign(sessions, { opened: { db: { execute: () => Promise.reject(refused) } } })

    await expect(payload.db.beginTransaction()).rejects.toBe(refused)
    expect(rolledBack).toEqual(['opened'])
  })

  it('sends nothing when the adapter opens no transaction', async () => {
    const { adapter, session } = settingsAdapter([], { opened: null })
    const payload = initialise(withTransactionSettings(adapter, limits))

    await expect(payload.db.beginTransaction()).resolves.toBeNull()
    expect(session.calls()).toBe(0)
  })

  it('leaves beginTransaction alone with no settings', async () => {
    const { adapter, session } = settingsAdapter([])
    const payload = initialise(withTransactionSettings(adapter, {}))

    await expect(payload.db.beginTransaction()).resolves.toBe('opened')
    expect(session.calls()).toBe(0)
  })

  it('applies the settings first in a transaction of withTransaction’s own', async () => {
    const fake = fakePostgres()
    const { adapter } = settingsAdapter([], { drizzle: fake.drizzle })
    const payload = initialise(withTransactionSettings(adapter, limits))

    Object.assign(payload.db, { sessions: {} })

    await withTransaction(payload, (req) => run(payload, req, 'WRITE a'))

    expect(fake.log).toEqual(['BEGIN', settingsStatement, 'WRITE a', 'COMMIT'])
  })

  // The transaction's owner applied them when it began; applying them again would undo a setting
  // the owner changed since.
  it('applies nothing when withTransaction joins a caller’s transaction', async () => {
    const fake = fakePostgres()
    const { adapter } = settingsAdapter([], { drizzle: fake.drizzle })
    const payload = initialise(withTransactionSettings(adapter, limits))

    Object.assign(payload.db, { sessions: {} })

    await withTransaction(payload, (outer) =>
      withTransaction(payload, (inner) => run(payload, inner, 'WRITE inner'), { req: outer }),
    )

    expect(fake.log.filter((line) => line === settingsStatement)).toHaveLength(1)
  })

  it('applies nothing on an adapter given no settings', async () => {
    const fake = fakePostgres()
    const payload = fakePayload(fake)

    await withTransaction(payload, (req) => run(payload, req, 'WRITE a'))

    expect(fake.log).toEqual(['BEGIN', 'WRITE a', 'COMMIT'])
  })
})

describe.skipIf(!databaseUrl)('withTransactionSettings on Postgres', () => {
  let payload: BasePayload

  // A table of this run only, so a parallel run against the same database never meets it.
  const table = sql.raw(`"custard_kit_test_${randomUUID().replaceAll('-', '_')}"`)

  const show = async (db: { execute: (query: SQL) => Promise<unknown> }, name: string) => {
    const [row] = resultRows(await db.execute(sql`SELECT current_setting(${name}) AS value`))

    return isRecord(row) ? row.value : null
  }

  /** Holds the table's row lock through `withTransaction` until released. */
  const holdRow = async () => {
    const taken = Promise.withResolvers<void>()
    const released = Promise.withResolvers<void>()
    const holder = withTransaction(payload, async (req) => {
      await runSql(payload, req, sql`SELECT label FROM ${table} FOR UPDATE`)
      taken.resolve()
      await released.promise
    })

    await Promise.race([taken.promise, holder])

    return async () => {
      released.resolve()
      await holder
    }
  }

  /** Waits for the table's row lock, then updates the row. */
  const lockRow = (calls: { count: number }) => async (req: PayloadRequest) => {
    calls.count++
    await runSql(payload, req, sql`SELECT label FROM ${table} FOR UPDATE`)
    await runSql(payload, req, sql`UPDATE ${table} SET label = 'waiter'`)
  }

  beforeAll(async () => {
    payload = await startTestPayload({ transactionSettings: limits, key: 'transaction-settings' })
    await payload.db.drizzle.execute(sql`CREATE TABLE ${table} (label text NOT NULL)`)
    await payload.db.drizzle.execute(sql`INSERT INTO ${table} (label) VALUES ('start')`)
  })

  afterAll(async () => {
    await payload.db.drizzle.execute(sql`DROP TABLE IF EXISTS ${table}`)
    await payload.destroy()
  })

  it('holds the settings inside work, and only there', async () => {
    const inside = await withTransaction(payload, async (req) => {
      const db = transactionDb(payload, await req.transactionID)

      return [await show(db, 'lock_timeout'), await show(db, 'idle_in_transaction_session_timeout')]
    })

    expect(inside).toEqual(['200ms', '1min'])
    expect(await show(payload.db.drizzle, 'lock_timeout')).toBe('0')
  })

  it('lets a transaction Payload begins open with SET TRANSACTION under the settings', async () => {
    const transactionID = await payload.db.beginTransaction()

    if (transactionID == null) throw new Error('the adapter opened no transaction')

    try {
      const db = transactionDb(payload, transactionID)

      await db.execute(sql`SET TRANSACTION ISOLATION LEVEL SERIALIZABLE`)
      expect(await show(db, 'transaction_isolation')).toBe('serializable')
    } finally {
      await payload.db.rollbackTransaction(transactionID)
    }
  })

  it('applies a list, a reserved-word custom name and a mixed-case name as Postgres reads them', async () => {
    const configured = await startTestPayload({
      transactionSettings: {
        search_path: ['public', 'pg_catalog'],
        'app.user': 'mr.example',
        'myapp.order': '3',
        Lock_Timeout: '250ms',
      },
      key: 'list-and-reserved-settings',
    })

    try {
      const values = await withTransaction(configured, async (req) => {
        const db = transactionDb(configured, await req.transactionID)

        return [
          await show(db, 'search_path'),
          await show(db, 'app.user'),
          await show(db, 'myapp.order'),
          await show(db, 'lock_timeout'),
        ]
      })

      expect(values).toEqual(['public, pg_catalog', 'mr.example', '3', '250ms'])
    } finally {
      await configured.destroy()
    }
  })

  it('applies a value that needs quoting as given', async () => {
    const quoted = await startTestPayload({
      transactionSettings: { application_name: "custard-kit's \\ test" },
      key: 'quoted-settings',
    })

    try {
      const name = await withTransaction(quoted, async (req) =>
        show(transactionDb(quoted, await req.transactionID), 'application_name'),
      )

      expect(name).toBe("custard-kit's \\ test")
    } finally {
      await quoted.destroy()
    }
  })

  it('holds the settings in a transaction Payload begins', async () => {
    const transactionID = await payload.db.beginTransaction()

    if (transactionID == null) throw new Error('the adapter opened no transaction')

    try {
      expect(await show(transactionDb(payload, transactionID), 'lock_timeout')).toBe('200ms')
    } finally {
      await payload.db.rollbackTransaction(transactionID)
    }
  })

  it('leaves a setting the caller’s transaction changed when work joins it', async () => {
    const joined = await withTransaction(payload, async (outer) => {
      await runSql(payload, outer, sql`SET LOCAL lock_timeout = '5s'`)

      return await withTransaction(
        payload,
        async (inner) =>
          await show(transactionDb(payload, await inner.transactionID), 'lock_timeout'),
        { req: outer },
      )
    })

    expect(joined).toBe('5s')
  })

  it('fails a wait on a held row lock with 55P03 once the lock timeout passes', async () => {
    const release = await holdRow()
    const calls = { count: 0 }
    const started = Date.now()

    try {
      await expect(withTransaction(payload, lockRow(calls))).rejects.toSatisfy(hasCode('55P03'))
    } finally {
      await release()
    }

    expect(Date.now() - started).toBeGreaterThanOrEqual(150)
    expect(calls.count).toBe(1)
  })

  it('reruns work refused by the lock timeout once the row is free, with retryTransient', async () => {
    const release = await holdRow()
    const calls = { count: 0 }
    const waiter = withTransaction(payload, lockRow(calls), { retryTransient: true })

    await new Promise((resolve) => setTimeout(resolve, 500))
    await release()
    await waiter

    expect(calls.count).toBeGreaterThan(1)
    expect(
      resultRows(await payload.db.drizzle.execute(sql`SELECT label FROM ${table}`)).map((row) =>
        isRecord(row) ? row.label : null,
      ),
    ).toEqual(['waiter'])
  })
})

describe.skipIf(!databaseUrl)('withTransaction on a configured Postgres adapter', () => {
  const instances: BasePayload[] = []

  const start = async (options: Parameters<typeof startTestPayload>[0]) => {
    const payload = await startTestPayload(options)

    instances.push(payload)

    return payload
  }

  const setting = async (db: { execute: (query: SQL) => Promise<unknown> }, name: string) => {
    const [row] = resultRows(await db.execute(sql`SELECT current_setting(${name}) AS value`))

    return isRecord(row) ? row.value : null
  }

  /** Each setting named, inside a transaction of withTransaction's own and one Payload begins. */
  const settingsInBoth = async (payload: BasePayload, names: string[]) => {
    const own = await withTransaction(payload, async (req) => {
      const db = transactionDb(payload, await req.transactionID)

      return await Promise.all(names.map((name) => setting(db, name)))
    })
    const transactionID = await payload.db.beginTransaction()

    if (transactionID == null) throw new Error('the adapter opened no transaction')

    try {
      const db = transactionDb(payload, transactionID)
      const begun = await Promise.all(names.map((name) => setting(db, name)))

      return { own, begun }
    } finally {
      await payload.db.rollbackTransaction(transactionID)
    }
  }

  afterAll(async () => {
    await Promise.all(instances.map((payload) => payload.destroy()))
  })

  // Payload's beginTransaction opens every transaction with the adapter's transactionOptions.
  it('opens its own transaction at the adapter’s isolation level', async () => {
    const payload = await start({
      transactionOptions: { isolationLevel: 'serializable' },
      key: 'transaction-options',
    })

    expect(await settingsInBoth(payload, ['transaction_isolation'])).toEqual({
      own: ['serializable'],
      begun: ['serializable'],
    })
  })

  // Payload calls beginTransaction on `payload.db`, the copy, and only the copy gets a drizzle
  // when the adapter connects.
  it('applies the settings through an outer wrapper that spreads the adapter instance', async () => {
    const payload = await start({
      transactionSettings: limits,
      wrapAdapter: (adapter) => ({ ...adapter, init: (args) => ({ ...adapter.init(args) }) }),
      key: 'spread-adapter',
    })

    expect(await settingsInBoth(payload, ['lock_timeout'])).toEqual({
      own: ['200ms'],
      begun: ['200ms'],
    })
  })

  it('applies both sets of settings when the adapter is wrapped twice, the outer winning', async () => {
    const payload = await start({
      transactionSettings: { lock_timeout: '200ms', statement_timeout: '5s' },
      wrapAdapter: (adapter) =>
        withTransactionSettings(adapter, {
          statement_timeout: '7s',
          idle_in_transaction_session_timeout: '60s',
        }),
      key: 'twice-wrapped-adapter',
    })
    const names = ['lock_timeout', 'statement_timeout', 'idle_in_transaction_session_timeout']

    expect(await settingsInBoth(payload, names)).toEqual({
      own: ['200ms', '7s', '1min'],
      begun: ['200ms', '7s', '1min'],
    })
  })
})
