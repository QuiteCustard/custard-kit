import { randomUUID } from 'node:crypto'
import { sql, type SQL } from 'drizzle-orm'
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
import { transactionDb } from './transaction-db.js'
import {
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

const settingsStatement = 'SELECT set_config($, $, true), set_config($, $, true)'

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
      result = await work({ execute })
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

const fakePayload = (fake: ReturnType<typeof fakePostgres>) =>
  payloadFixture({ config, db: { drizzle: fake.drizzle, sessions: {} } })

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
    expect(fake.log).toEqual(['BEGIN', 'WRITE a', 'SELECT 1', 'COMMIT'])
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

  it('refuses a commit or rollback of its transaction from anywhere else', async () => {
    const payload = fakePayload(fakePostgres())

    await withTransaction(payload, async (req) => {
      const session = await sessionOf(payload, req)

      await expect(session?.resolve()).rejects.toThrow(/owns this transaction/)
      await expect(session?.reject()).rejects.toThrow(/owns this transaction/)
    })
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

  it('refuses an adapter without drizzle transactions', async () => {
    const payload = payloadFixture({ config, db: {} })

    await expect(withTransaction(payload, () => Promise.resolve(1))).rejects.toThrow(
      /needs a Postgres adapter/,
    )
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
  const table = sql.raw(`"custard_kit_test_${randomUUID().replaceAll('-', '_')}"`)
  const lockKey = `custard-kit-test:${randomUUID()}`

  const savedRows = async () =>
    resultRows(
      await payload.db.drizzle.execute(sql`SELECT label FROM ${table} ORDER BY label`),
    ).map((row) => (isRecord(row) ? row.label : null))

  const insert = (req: Partial<PayloadRequest>, label: string) =>
    runSql(payload, req, sql`INSERT INTO ${table} (label) VALUES (${label})`)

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

    const reader = withTransaction(
      payload,
      async (req) => {
        calls.count++
        await runSql(payload, req, sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ`)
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
  it('applies every setting, bound as values, on each transaction Payload begins', async () => {
    const { adapter, session } = settingsAdapter([{ rows: [] }])
    const payload = initialise(withTransactionSettings(adapter, limits))

    await expect(payload.db.beginTransaction()).resolves.toBe('opened')
    expect(
      session.statements.map((text) => {
        const query = { queryChunks: JSON.parse(text) }

        return [statementText(query), statementParams(query)]
      }),
    ).toEqual([
      [settingsStatement, ['lock_timeout', '200ms', 'idle_in_transaction_session_timeout', '60s']],
    ])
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

    expect(fake.log).toEqual(['BEGIN', settingsStatement, 'WRITE a', 'SELECT 1', 'COMMIT'])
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

    expect(fake.log).toEqual(['BEGIN', 'WRITE a', 'SELECT 1', 'COMMIT'])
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
