import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { initTransaction, killTransaction, type BasePayload, type SanitizedConfig } from 'payload'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { isRecord } from '@quitecustard/core/utils/is-record'
import {
  advisoryLockSql,
  holdAdvisoryLock,
  type LockTransaction,
  withAdvisoryLock,
  withAdvisoryLocks,
} from './advisory-lock.js'
import { resultRows } from './sql-result.js'
import { transactionDb } from './transaction-db.js'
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

const commitFailure = Object.assign(new Error('could not serialize access'), { code: '40001' })

/**
 * A Payload on a fake drizzle: `transaction` runs its callback on a handle answering from
 * `responses` and records how it ended, and `sessions` holds one open transaction, 7, on that
 * handle. `failures` maps a statement's position on that handle (from 1) to the error it throws.
 * With `transactions: false` the adapter has no drizzle at all.
 */
const lockPayload = (
  responses: unknown[],
  {
    transactions = true,
    commitFails = false,
    failures = new Map<number, Error>(),
  }: { transactions?: boolean; commitFails?: boolean; failures?: Map<number, Error> } = {},
) => {
  const root = fakeDrizzle([])
  const session = fakeDrizzle(responses)
  const ended: string[] = []
  const begun: number[] = []
  let statements = 0

  const execute = async (query: unknown) => {
    const failure = failures.get(++statements)

    if (failure) throw failure

    return await session.drizzle.execute(query)
  }

  const transaction = async <T>(
    work: (tx: { execute: typeof execute }) => Promise<T>,
  ): Promise<T> => {
    begun.push(Date.now())

    let result: T

    try {
      result = await work({ execute: answerSavepoint(execute) })
    } catch (error) {
      ended.push('rollback')

      throw error
    }

    if (commitFails) throw commitFailure

    ended.push('commit')

    return result
  }

  const payload = payloadFixture({
    config,
    db: transactions
      ? {
          name: 'postgres',
          drizzle: { execute: root.drizzle.execute, transaction },
          sessions: { 7: { db: session.drizzle } },
        }
      : {},
  })

  return { payload, root, session, ended, begun }
}

const free = { rows: [{ acquired: true }] }
const busy = { rows: [{ acquired: false }] }

/** A statement's SQL text, with `$` where a value is bound, and the bound values. */
const statement = (chunks: unknown) => {
  const text: string[] = []
  const params: unknown[] = []

  const walk = (chunk: unknown) => {
    if (isRecord(chunk) && Array.isArray(chunk.queryChunks)) chunk.queryChunks.forEach(walk)
    else if (isRecord(chunk) && Array.isArray(chunk.value)) text.push(chunk.value.join(''))
    else {
      text.push('$')
      params.push(chunk)
    }
  }

  walk({ queryChunks: chunks })

  return { text: text.join(''), params }
}

const blockingLock = 'SELECT pg_advisory_xact_lock(hashtextextended($, 0))'
const tryLock = 'SELECT pg_try_advisory_xact_lock(hashtextextended($, 0)) AS acquired'

/** Every statement a fake session received, parsed. */
const sent = (session: ReturnType<typeof fakeDrizzle>) =>
  session.statements.map((text) => statement(JSON.parse(text)))

/** The key each try-lock statement a fake session received was bound to, in order. */
const lockedKeys = (session: ReturnType<typeof fakeDrizzle>) =>
  sent(session)
    .filter((each) => each.text === tryLock)
    .map((each) => each.params[0])

describe('advisoryLockSql', () => {
  // A key inlined into the text instead of bound would be an injection point.
  it('waits for the lock on a 64-bit hash of the key, bound as a value', () => {
    expect(statement(advisoryLockSql('team-record:12').queryChunks)).toEqual({
      text: blockingLock,
      params: ['team-record:12'],
    })
  })
})

describe('holdAdvisoryLock', () => {
  it('waits for the lock on the transaction’s own connection', async () => {
    const { payload, root, session } = lockPayload([{ rows: [] }])

    await holdAdvisoryLock(payload, 7, 'reward:win:1')

    expect(root.calls()).toBe(0)
    expect(sent(session)).toEqual([{ text: blockingLock, params: ['reward:win:1'] }])
  })

  // On the pooled root handle the statement autocommits, so the lock is gone before the guarded
  // read runs and nothing is serialised.
  it('refuses without a transaction, or with one whose connection is gone', async () => {
    const { payload, root } = lockPayload([])

    await expect(holdAdvisoryLock(payload, null, 'k')).rejects.toThrow(/needs an open transaction/)
    await expect(holdAdvisoryLock(payload, 8, 'k')).rejects.toThrow(/needs an open transaction/)
    expect(root.calls()).toBe(0)
  })
})

describe('withAdvisoryLock', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  // The same hash of the same key as holdAdvisoryLock, so the two exclude each other.
  it('tries the lock on its own transaction, then runs and commits when it is free', async () => {
    const { payload, root, session, ended } = lockPayload([free])
    const handed: unknown[] = []

    const result = withAdvisoryLock(payload, 'k', async (transactionID) => {
      const id = await transactionID

      handed.push(id, id == null ? undefined : payload.db.sessions?.[id])

      return 'done'
    })

    await expect(result).resolves.toBe('done')
    // `run` gets the lock's transaction, open while it runs, to do its own work on it.
    expect(handed).toEqual([expect.any(String), expect.anything()])
    expect(sent(session)).toEqual([{ text: tryLock, params: ['k'] }])
    expect(root.calls()).toBe(0)
    expect(ended).toEqual(['commit'])
  })

  // A caller that skipped a busy lock would skip its own write.
  it('waits for a busy lock, releasing its connection between attempts', async () => {
    const { payload, ended } = lockPayload([busy, busy, free])
    const run = vi.fn(() => Promise.resolve('done'))
    const result = withAdvisoryLock(payload, 'k', run)

    await vi.runAllTimersAsync()

    await expect(result).resolves.toBe('done')
    expect(run).toHaveBeenCalledTimes(1)
    expect(ended).toEqual(['rollback', 'rollback', 'commit'])
    expect(payload.db.sessions).toEqual({ 7: expect.anything() })
  })

  it('gives up after two minutes of a held lock', async () => {
    const { payload } = lockPayload(Array.from({ length: 200 }, () => busy))
    const run = vi.fn(() => Promise.resolve('done'))
    const refused = expect(withAdvisoryLock(payload, 'k', run)).rejects.toThrow(/"k" still held/)

    await vi.advanceTimersByTimeAsync(121_000)
    await refused
    expect(run).not.toHaveBeenCalled()
  })

  it('rolls back and rethrows when run throws', async () => {
    const { payload, ended } = lockPayload([free])

    await expect(
      withAdvisoryLock(payload, 'k', () => Promise.reject(new Error('no'))),
    ).rejects.toThrow('no')
    expect(ended).toEqual(['rollback'])
  })

  // Postgres answers COMMIT on a transaction a failed statement aborted with ROLLBACK and no
  // error, so `run` catching the failure would otherwise report success with nothing saved.
  it('throws and commits nothing when a statement failed and run caught it', async () => {
    const divided = Object.assign(new Error('division by zero'), { code: '22012' })
    const aborted = Object.assign(new Error('current transaction is aborted'), { code: '25P02' })
    const { payload, ended } = lockPayload([free], {
      failures: new Map([
        [2, divided],
        [3, aborted],
      ]),
    })

    const outcome = withAdvisoryLock(payload, 'k', async (transactionID) => {
      await transactionDb(payload, await transactionID)
        .execute(sql`SELECT 1 / 0`)
        .catch(() => null)
    })

    await expect(outcome).rejects.toBe(aborted)
    expect(ended).toEqual(['rollback'])
  })

  it('throws a failed COMMIT', async () => {
    const { payload } = lockPayload([free], { commitFails: true })

    await expect(withAdvisoryLock(payload, 'k', () => Promise.resolve('done'))).rejects.toBe(
      commitFailure,
    )
  })

  // A plain id would let a write still holding it after the end fall back to the pool and
  // autocommit, outside the lock.
  it('hands run an id every await of which throws once the lock’s transaction has ended', async () => {
    const { payload } = lockPayload([free])
    let held: LockTransaction = null

    await withAdvisoryLock(payload, 'k', async (transactionID) => {
      held = transactionID
    })

    await expect(Promise.resolve(held)).rejects.toMatchObject({ status: 503 })
    await expect(
      initTransaction(requestFixture({ transactionID: held ?? undefined })),
    ).rejects.toMatchObject({ status: 503 })
  })

  // A Promise id is how Payload tells a caller-owned transaction from its own: a Local API call
  // handed it joins the lock's transaction and leaves the commit to the lock.
  it('hands run an id Payload treats as its caller’s', async () => {
    const { payload } = lockPayload([free])

    await withAdvisoryLock(payload, 'k', async (transactionID) => {
      const req = requestFixture({ payload, transactionID: transactionID ?? undefined })

      expect(transactionID).toBeInstanceOf(Promise)
      await expect(initTransaction(req)).resolves.toBe(false)
    })
  })

  it('hands run the lock transaction’s request, holding the same id', async () => {
    const { payload } = lockPayload([free])

    await withAdvisoryLock(payload, 'k', async (transactionID, req) => {
      expect(req?.payload).toBe(payload)
      expect(req?.transactionID).toBe(transactionID)
      await expect(initTransaction(req ?? requestFixture({}))).resolves.toBe(false)
    })
  })

  it('runs unlocked when the adapter has no drizzle transactions', async () => {
    const { payload, session } = lockPayload([], { transactions: false })
    const run = vi.fn<(transactionID: LockTransaction) => Promise<number>>(() => Promise.resolve(1))

    await expect(withAdvisoryLock(payload, 'k', run)).resolves.toBe(1)
    expect(run.mock.calls).toEqual([[null, undefined]])
    expect(session.calls()).toBe(0)
  })
})

describe('withAdvisoryLocks', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  // Every caller takes a shared pair of keys in the same order, so two overlapping sets meet at
  // the first key they share instead of each holding one the other needs.
  it('try-locks each distinct key once, in sorted order, then runs and commits', async () => {
    const { payload, session, ended } = lockPayload([free, free, free])
    const run = vi.fn<(transactionID: LockTransaction) => Promise<string>>(() =>
      Promise.resolve('done'),
    )

    await expect(withAdvisoryLocks(payload, ['b', 'c', 'a', 'b'], run)).resolves.toBe('done')
    expect(run).toHaveBeenCalledTimes(1)
    expect(run.mock.calls[0]?.[0]).toBeInstanceOf(Promise)
    expect(lockedKeys(session)).toEqual(['a', 'b', 'c'])
    expect(ended).toEqual(['commit'])
  })

  it('stops at the first busy key, rolls back and retries the whole set', async () => {
    const { payload, session, ended } = lockPayload([free, busy, busy, free, free])
    const run = vi.fn(() => Promise.resolve('done'))
    const result = withAdvisoryLocks(payload, ['b', 'a'], run)

    await vi.runAllTimersAsync()

    await expect(result).resolves.toBe('done')
    expect(lockedKeys(session)).toEqual(['a', 'b', 'a', 'a', 'b'])
    expect(run).toHaveBeenCalledTimes(1)
    expect(ended).toEqual(['rollback', 'rollback', 'commit'])
  })

  it('counts an answer with no row as busy', async () => {
    const { payload, ended } = lockPayload([{ rows: [] }, free])
    const result = withAdvisoryLocks(payload, ['a'], () => Promise.resolve('done'))

    await vi.runAllTimersAsync()

    await expect(result).resolves.toBe('done')
    expect(ended).toEqual(['rollback', 'commit'])
  })

  it('backs off from 50ms, doubling to a 2s cap, plus up to 50ms of jitter', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5)

    const { payload, begun } = lockPayload([...Array.from({ length: 8 }, () => busy), free])
    const start = Date.now()
    const result = withAdvisoryLocks(payload, ['a'], () => Promise.resolve('done'))

    await vi.runAllTimersAsync()

    await expect(result).resolves.toBe('done')
    expect(begun.map((at) => at - start)).toEqual([0, 75, 200, 425, 850, 1675, 3300, 5325, 7350])
  })

  it('gives up after two minutes with withAdvisoryLock’s error, naming the busy key', async () => {
    const single = lockPayload(Array.from({ length: 200 }, () => busy))
    const multi = lockPayload(Array.from({ length: 400 }, (_, index) => (index % 2 ? busy : free)))
    const run = vi.fn(() => Promise.resolve('done'))
    const error = new Error('Advisory lock "k" still held after 120000ms')
    const singleRefused = expect(withAdvisoryLock(single.payload, 'k', run)).rejects.toEqual(error)
    const multiRefused = expect(withAdvisoryLocks(multi.payload, ['k', 'a'], run)).rejects.toEqual(
      error,
    )

    await vi.advanceTimersByTimeAsync(121_000)
    await singleRefused
    await multiRefused
    expect(run).not.toHaveBeenCalled()
  })

  it('retries up to the two-minute mark, and not at it', async () => {
    const early = lockPayload([busy, busy])
    const onTime = lockPayload([busy, busy])
    const run = () => Promise.resolve('done')
    const earlyRefused = expect(withAdvisoryLocks(early.payload, ['k'], run)).rejects.toThrow(
      /"k" still held/,
    )

    vi.setSystemTime(Date.now() + 119_999)
    await vi.runAllTimersAsync()
    await earlyRefused

    const onTimeRefused = expect(withAdvisoryLocks(onTime.payload, ['k'], run)).rejects.toThrow(
      /"k" still held/,
    )

    vi.setSystemTime(Date.now() + 120_000)
    await vi.runAllTimersAsync()
    await onTimeRefused
    expect(early.begun).toHaveLength(2)
    expect(onTime.begun).toHaveLength(1)
  })

  it('rolls back and rethrows when run throws', async () => {
    const failure = new Error('run failed')
    const { payload, ended } = lockPayload([free, free])

    await expect(
      withAdvisoryLocks(payload, ['a', 'b'], () => Promise.reject(failure)),
    ).rejects.toBe(failure)
    expect(ended).toEqual(['rollback'])
  })

  it('throws an error from the try-lock itself, without retrying', async () => {
    const failure = new Error('connection lost')
    const { payload, ended, begun } = lockPayload([], { failures: new Map([[1, failure]]) })
    const run = vi.fn(() => Promise.resolve('done'))

    await expect(withAdvisoryLocks(payload, ['a'], run)).rejects.toBe(failure)
    expect(run).not.toHaveBeenCalled()
    expect(begun).toHaveLength(1)
    expect(ended).toEqual(['rollback'])
  })

  it('runs unlocked when the adapter has no drizzle transactions', async () => {
    const { payload, session } = lockPayload([], { transactions: false })
    const run = vi.fn<(transactionID: LockTransaction) => Promise<number>>(() => Promise.resolve(1))

    await expect(withAdvisoryLocks(payload, ['a', 'b'], run)).resolves.toBe(1)
    expect(run.mock.calls).toEqual([[null, undefined]])
    expect(session.calls()).toBe(0)
  })

  it('runs an empty list once, locking nothing', async () => {
    const { payload, session, ended } = lockPayload([])

    await expect(withAdvisoryLocks(payload, [], () => Promise.resolve(1))).resolves.toBe(1)
    expect(lockedKeys(session)).toEqual([])
    expect(ended).toEqual(['commit'])
  })
})

describe.skipIf(!databaseUrl)('withAdvisoryLocks on Postgres', () => {
  let payload: BasePayload

  // Keys and a table of this run only, so a parallel run against the same database never meets
  // them.
  const prefix = `custard-kit-test:${randomUUID()}:`
  const key = (name: string) => prefix + name
  const table = sql.raw(`"custard_kit_test_${randomUUID().replaceAll('-', '_')}"`)
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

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

  const savedRows = async () =>
    resultRows(
      await payload.db.drizzle.execute(sql`SELECT label FROM ${table} ORDER BY label`),
    ).map((row) => (isRecord(row) ? row.label : null))

  const insert = async (transactionID: LockTransaction, label: string) =>
    await transactionDb(payload, await transactionID).execute(
      sql`INSERT INTO ${table} (label) VALUES (${label})`,
    )

  /** Whether another connection could take the key now: an autocommit try-lock, released at once. */
  const isFree = async (name: string) => {
    const [row] = resultRows(
      await payload.db.drizzle.execute(
        sql`SELECT pg_try_advisory_xact_lock(hashtextextended(${key(name)}, 0)) AS acquired`,
      ),
    )

    return isRecord(row) && row.acquired === true
  }

  /** Holds the key through `withAdvisoryLock` until the returned release is called. */
  const holdKey = async (name: string) => {
    const taken = Promise.withResolvers<void>()
    const released = Promise.withResolvers<void>()
    const holder = withAdvisoryLock(payload, key(name), async () => {
      taken.resolve()
      await released.promise
    })

    await Promise.race([taken.promise, holder])

    return async () => {
      released.resolve()
      await holder
    }
  }

  it('lets callers with overlapping keys in opposite orders all finish, one at a time', async () => {
    let running = 0
    let mostAtOnce = 0

    const work = async () => {
      running++
      mostAtOnce = Math.max(mostAtOnce, running)
      await pause(100)
      running--
    }

    await Promise.all([
      withAdvisoryLocks(payload, [key('x'), key('y'), key('z')], work),
      withAdvisoryLocks(payload, [key('z'), key('y'), key('x')], work),
      withAdvisoryLocks(payload, [key('y'), key('w')], work),
      withAdvisoryLocks(payload, [key('w'), key('z')], work),
    ])

    expect(mostAtOnce).toBe(1)
  })

  it('backs off from a held key, holding none of the others, then runs once it is free', async () => {
    const release = await holdKey('h')
    const run = vi.fn(() => Promise.resolve('done'))
    const waiter = withAdvisoryLocks(payload, [key('h'), key('g')], run)
    let sawFree = false

    for (let probe = 0; probe < 10 && !sawFree; probe++) {
      sawFree = await isFree('g')

      await pause(30)
    }

    expect(sawFree).toBe(true)
    expect(run).not.toHaveBeenCalled()

    await release()

    await expect(waiter).resolves.toBe('done')
    expect(run).toHaveBeenCalledTimes(1)
  })

  it('hands run the transaction holding the locks', async () => {
    const heldOn = async (transactionID: LockTransaction) => {
      const [row] = resultRows(
        await transactionDb(payload, await transactionID).execute(
          sql`SELECT count(*)::int AS held FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid()`,
        ),
      )

      return isRecord(row) ? row.held : null
    }

    await expect(withAdvisoryLock(payload, key('t'), heldOn)).resolves.toBe(1)
    await expect(withAdvisoryLocks(payload, [key('t'), key('u')], heldOn)).resolves.toBe(2)
  })

  it('commits run’s writes on the lock’s transaction', async () => {
    await withAdvisoryLock(payload, key('c'), (transactionID) => insert(transactionID, 'a'))

    expect(await savedRows()).toEqual(['a'])
  })

  it('throws and commits nothing when a statement failed and run caught it', async () => {
    const outcome = withAdvisoryLock(payload, key('f'), async (transactionID) => {
      await insert(transactionID, 'a')
      await transactionDb(payload, await transactionID)
        .execute(sql`SELECT 1 / 0`)
        .catch(() => null)
    })

    await expect(outcome).rejects.toSatisfy(
      (error: unknown) =>
        isRecord(error) &&
        (error.code === '25P02' || (isRecord(error.cause) && error.cause.code === '25P02')),
    )
    expect(await savedRows()).toEqual([])
    expect(await isFree('f')).toBe(true)
  })

  // The COMMIT releases the lock while run carries on writing without it, so the call throws
  // rather than report writes made under the lock.
  it.each(['COMMIT AND CHAIN', 'ROLLBACK AND CHAIN', 'COMMIT; BEGIN', 'ROLLBACK; BEGIN'])(
    'throws when run ends the lock’s transaction with %s and carries on',
    async (statement) => {
      let freeWhileRunning = false
      const outcome = withAdvisoryLock(payload, key('chain'), async (transactionID) => {
        const db = transactionDb(payload, await transactionID)

        await insert(transactionID, 'a')

        for (const part of statement.split('; ')) await db.execute(sql.raw(part))

        freeWhileRunning = await isFree('chain')
        await insert(transactionID, 'b')
      })

      await expect(outcome).rejects.toMatchObject({
        message: expect.stringMatching(/ended its transaction/),
      })
      expect(freeWhileRunning).toBe(true)
      expect(await isFree('chain')).toBe(true)
    },
  )

  it('throws when run commits the lock’s transaction itself', async () => {
    let freeWhileRunning = false
    const outcome = withAdvisoryLock(payload, key('k'), async (transactionID) => {
      await insert(transactionID, 'a')
      await transactionDb(payload, await transactionID).execute(sql`COMMIT`)
      freeWhileRunning = await isFree('k')
      await insert(transactionID, 'b')
    })

    await expect(outcome).rejects.toMatchObject({
      message: expect.stringMatching(/ended its transaction/),
    })
    expect(freeWhileRunning).toBe(true)
    expect(await isFree('k')).toBe(true)
  })

  // Payload's population loader writes the plain id back onto the request it was handed, and a
  // Local API error then rolls the transaction back through that request (killTransaction) and
  // drops the id, so the next write on it would open a transaction of its own outside the lock.
  it('hands run a request that keeps the lock’s transaction through a write-back and a rollback', async () => {
    const outcome = withAdvisoryLock(payload, key('r'), async (transactionID, req) => {
      const id = await transactionID

      if (!req || id == null) throw new Error('run got no transaction')

      req.transactionID = id
      await killTransaction(req)
      await expect(initTransaction(req)).resolves.toBe(false)
      await transactionDb(payload, await req.transactionID).execute(
        sql`INSERT INTO ${table} (label) VALUES ('a')`,
      )

      return await isFree('r')
    })

    await expect(outcome).resolves.toBe(false)
    expect(await savedRows()).toEqual(['a'])
  })

  // A request of run's own holding the plain id: Payload's rollback through it removes the
  // registry entry, and a lookup of the id would then fall back to the pool and autocommit.
  // Drizzle reports the refusal as the cause of its own query error.
  it('refuses a write on the plain id once Payload rolled the lock’s transaction back', async () => {
    const outcome = withAdvisoryLock(payload, key('k2'), async (transactionID) => {
      const id = await transactionID

      if (id == null) throw new Error('run got no transaction')

      await insert(transactionID, 'a')
      await payload.db.rollbackTransaction(id).catch(() => null)
      await expect(
        transactionDb(payload, id).execute(sql`INSERT INTO ${table} (label) VALUES ('late')`),
      ).rejects.toMatchObject({ cause: { status: 503 } })
      await expect(holdAdvisoryLock(payload, id, key('k3'))).rejects.toThrow(
        /needs an open transaction/,
      )
    })

    await expect(outcome).rejects.toMatchObject({ status: 503 })
    expect(await savedRows()).toEqual([])
    expect(await isFree('k2')).toBe(true)
  })

  it('refuses a write through the handed id once the lock’s transaction has ended', async () => {
    let held: LockTransaction = null

    await withAdvisoryLock(payload, key('l'), async (transactionID) => {
      held = transactionID
      await insert(transactionID, 'a')
    })

    await expect(insert(held, 'late')).rejects.toMatchObject({ status: 503 })
    expect(await savedRows()).toEqual(['a'])
  })

  // An id with no open transaction would otherwise fall back to the pool and autocommit.
  it('refuses a write on the plain id work kept, once the lock’s transaction has ended', async () => {
    let late: Promise<unknown> | undefined

    await withAdvisoryLock(payload, key('m'), async (transactionID) => {
      const id = await transactionID

      await insert(transactionID, 'a')
      late = new Promise((resolve) => {
        setTimeout(() => {
          resolve(
            (async () =>
              await transactionDb(payload, id).execute(
                sql`INSERT INTO ${table} (label) VALUES ('late')`,
              ))(),
          )
        }, 20)
      })
    })

    await expect(late).rejects.toMatchObject({ status: 503 })
    expect(await savedRows()).toEqual(['a'])
  })

  it('locks a repeated key once, and releases it', async () => {
    await expect(
      withAdvisoryLocks(payload, [key('d'), key('e'), key('d')], () => isFree('d')),
    ).resolves.toBe(false)
    expect(await isFree('d')).toBe(true)
  })

  it('releases every key when run throws', async () => {
    const failure = new Error('run failed')

    await expect(
      withAdvisoryLocks(payload, [key('p'), key('q')], () => Promise.reject(failure)),
    ).rejects.toBe(failure)
    expect([await isFree('p'), await isFree('q')]).toEqual([true, true])
  })

  it('gives up after two minutes with withAdvisoryLock’s error', async () => {
    const release = await holdKey('k')
    const run = vi.fn(() => Promise.resolve('done'))
    const error = new Error(`Advisory lock "${key('k')}" still held after 120000ms`)

    vi.useFakeTimers({ toFake: ['Date'] })

    try {
      const multiRefused = expect(
        withAdvisoryLocks(payload, [key('j'), key('k')], run),
      ).rejects.toEqual(error)
      const singleRefused = expect(withAdvisoryLock(payload, key('k'), run)).rejects.toEqual(error)

      vi.setSystemTime(Date.now() + 120_000)
      await multiRefused
      await singleRefused
    } finally {
      vi.useRealTimers()
      await release()
    }

    expect(run).not.toHaveBeenCalled()
    expect(await isFree('j')).toBe(true)
  })
})
