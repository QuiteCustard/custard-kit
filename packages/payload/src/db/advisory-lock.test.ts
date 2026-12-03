import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import type { BasePayload } from 'payload'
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
import { databaseUrl, startTestPayload } from '@quitecustard/payload/database.fixture.js'
import { fakeDrizzle, payloadFixture } from '@quitecustard/payload/payload.fixture.js'

const lockPayload = (responses: unknown[], transactions = true) => {
  const root = fakeDrizzle([])
  const session = fakeDrizzle(responses)
  const ended: string[] = []

  const payload = payloadFixture({
    db: {
      drizzle: root.drizzle,
      sessions: { 7: { db: session.drizzle } },
      beginTransaction: () => Promise.resolve(transactions ? 7 : null),
      commitTransaction: () => Promise.resolve(ended.push('commit')),
      rollbackTransaction: () => Promise.resolve(ended.push('rollback')),
    },
  })

  return { payload, root, session, ended }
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
    expect(session.statements.map((sent) => statement(JSON.parse(sent)))).toEqual([
      { text: blockingLock, params: ['reward:win:1'] },
    ])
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
    const { payload, session, ended } = lockPayload([free])
    const run = vi.fn<(transactionID: LockTransaction) => Promise<string>>(() =>
      Promise.resolve('done'),
    )

    await expect(withAdvisoryLock(payload, 'k', run)).resolves.toBe('done')
    // `run` gets the lock's transaction, to do its own work on the same connection.
    expect(run.mock.calls).toEqual([[7]])
    expect(session.statements.map((sent) => statement(JSON.parse(sent)))).toEqual([
      {
        text: 'SELECT pg_try_advisory_xact_lock(hashtextextended($, 0)) AS acquired',
        params: ['k'],
      },
    ])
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

  it('runs unlocked when the adapter has no transactions', async () => {
    const { payload, session } = lockPayload([], false)
    const run = vi.fn<(transactionID: LockTransaction) => Promise<number>>(() => Promise.resolve(1))

    await expect(withAdvisoryLock(payload, 'k', run)).resolves.toBe(1)
    expect(run.mock.calls).toEqual([[null]])
    expect(session.calls()).toBe(0)
  })
})

/** The key each try-lock statement a fake session received was bound to, in order. */
const lockedKeys = (session: ReturnType<typeof fakeDrizzle>) =>
  session.statements.map((sent) => statement(JSON.parse(sent)).params[0])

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
    expect(run.mock.calls).toEqual([[7]])
    expect(session.statements.map((sent) => statement(JSON.parse(sent)))).toEqual(
      ['a', 'b', 'c'].map((key) => ({
        text: 'SELECT pg_try_advisory_xact_lock(hashtextextended($, 0)) AS acquired',
        params: [key],
      })),
    )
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

    const { payload } = lockPayload([...Array.from({ length: 8 }, () => busy), free])
    const start = Date.now()
    const startedAt: number[] = []

    vi.spyOn(payload.db, 'beginTransaction').mockImplementation(() => {
      startedAt.push(Date.now() - start)

      return Promise.resolve(7)
    })

    const result = withAdvisoryLocks(payload, ['a'], () => Promise.resolve('done'))

    await vi.runAllTimersAsync()

    await expect(result).resolves.toBe('done')
    expect(startedAt).toEqual([0, 75, 200, 425, 850, 1675, 3300, 5325, 7350])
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
    const earlyBegin = vi.spyOn(early.payload.db, 'beginTransaction')
    const onTimeBegin = vi.spyOn(onTime.payload.db, 'beginTransaction')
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
    expect(earlyBegin).toHaveBeenCalledTimes(2)
    expect(onTimeBegin).toHaveBeenCalledTimes(1)
  })

  it('rolls back and rethrows when run throws', async () => {
    const failure = new Error('run failed')
    const { payload, ended } = lockPayload([free, free])

    await expect(
      withAdvisoryLocks(payload, ['a', 'b'], () => Promise.reject(failure)),
    ).rejects.toBe(failure)
    expect(ended).toEqual(['rollback'])
  })

  it('runs unlocked when the adapter has no transactions', async () => {
    const { payload, session } = lockPayload([], false)
    const run = vi.fn<(transactionID: LockTransaction) => Promise<number>>(() => Promise.resolve(1))

    await expect(withAdvisoryLocks(payload, ['a', 'b'], run)).resolves.toBe(1)
    expect(run.mock.calls).toEqual([[null]])
    expect(session.calls()).toBe(0)
  })

  it('runs an empty list once, locking nothing', async () => {
    const { payload, session, ended } = lockPayload([])

    await expect(withAdvisoryLocks(payload, [], () => Promise.resolve(1))).resolves.toBe(1)
    expect(session.calls()).toBe(0)
    expect(ended).toEqual(['commit'])
  })
})

describe.skipIf(!databaseUrl)('withAdvisoryLocks on Postgres', () => {
  let payload: BasePayload

  // Keys of this run only, so a parallel run against the same database never meets them.
  const prefix = `custard-kit-test:${randomUUID()}:`
  const key = (name: string) => prefix + name
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

  beforeAll(async () => {
    payload = await startTestPayload()
  })

  afterAll(async () => {
    await payload.destroy()
  })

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
        await transactionDb(payload, transactionID).execute(
          sql`SELECT count(*)::int AS held FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid()`,
        ),
      )

      return isRecord(row) ? row.held : null
    }

    await expect(withAdvisoryLock(payload, key('t'), heldOn)).resolves.toBe(1)
    await expect(withAdvisoryLocks(payload, [key('t'), key('u')], heldOn)).resolves.toBe(2)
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
