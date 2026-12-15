import { randomUUID } from 'node:crypto'
import { sql, type SQL } from 'drizzle-orm'
import {
  APIError,
  createLocalReq,
  type BasePayload,
  type BeginTransaction,
  type DatabaseAdapterObj,
  type Payload,
  type PayloadRequest,
} from 'payload'
import { isRecord } from '@quitecustard/core/utils/is-record'
import { sleep } from '@quitecustard/core/utils/sleep'
import { transactionDb } from './transaction-db.js'

// The Postgres adapter's augmentation of `payload.db` (`drizzle`, `sessions`), as in transaction-db.
import type {} from '@payloadcms/db-vercel-postgres'

const retryMs = 30_000
const maxPauseMs = 2_000

// lock_not_available (from `lock_timeout` or `NOWAIT`), deadlock_detected, serialization_failure.
const transientCodes = new Set(['55P03', '40P01', '40001'])

const transactionEnded = () =>
  new APIError('The transaction ended before the work running in it finished', 503)

// Payload's commitTransaction and rollbackTransaction call these on a session they find in the
// registry. The registry entry goes, and the transaction stays with withTransaction, which ends it
// when `work` settles.
const refuseOwned = () =>
  Promise.reject(new Error('withTransaction owns this transaction and ends it itself'))

/**
 * Whether Postgres ended the transaction for contention that a rerun can clear: a refused lock
 * wait, a deadlock or a serialisation failure, on the error or on any `cause` drizzle or Payload
 * wrapped it in.
 */
const isTransient = (error: unknown): boolean => {
  const seen = new Set<unknown>()

  for (let current = error; isRecord(current) && !seen.has(current); current = current.cause) {
    if (typeof current.code === 'string' && transientCodes.has(current.code)) return true

    seen.add(current)
  }

  return false
}

/**
 * The transaction id the request holds while `work` runs. Payload treats a Promise id as its
 * caller's and never commits, rolls back or drops it (initTransaction, killTransaction), so the id
 * is an object on Promise's prototype. It is no native promise: `await` calls a native promise's own
 * `then` past any override, and this `then` runs at every await of the id. Once the transaction's
 * registry entry is gone, an await of it throws, where the adapter's getTransaction and
 * `transactionDb` would fall back to the pool and autocommit. `toJSON` gives Payload's population
 * loader the id to put in its cache keys.
 */
const ownedTransactionID = (payload: BasePayload, id: string) => {
  const current = async () => {
    if (!payload.db.sessions?.[id]) throw transactionEnded()

    return id
  }

  const owned = {
    then: <A = string, B = never>(
      onFulfilled?: ((value: string) => A | PromiseLike<A>) | null,
      onRejected?: ((reason: unknown) => B | PromiseLike<B>) | null,
    ) => current().then(onFulfilled, onRejected),
    toJSON: () => id,
  }

  Object.setPrototypeOf(owned, Promise.prototype)

  return owned
}

/** A request of the caller's, or a new one, holding the owned transaction id. */
const transactionRequest = async (
  payload: BasePayload,
  id: string,
  base: Partial<PayloadRequest> | undefined,
): Promise<PayloadRequest> => {
  const req: Partial<PayloadRequest> = { ...base }

  // Payload's population loader is bound to the request that built it and writes each batch's
  // transaction id back onto that request. A copied one would populate through the caller's
  // request and leave this transaction's id on it, so createLocalReq builds a fresh one.
  delete req.payloadDataLoader
  delete req.transactionID

  const owned = ownedTransactionID(payload, id)

  Object.defineProperty(req, 'transactionID', {
    enumerable: true,
    get: () => owned,
    // The population loader writes the id back onto the request as the string from its cache key.
    set: (value: unknown) => {
      if (value !== id && value !== owned)
        throw new Error('withTransaction: the request’s transaction was replaced')
    },
  })

  return createLocalReq({ req }, payload)
}

/**
 * Postgres settings for the length of one transaction, by parameter name: `{ lock_timeout: '10s',
 * idle_in_transaction_session_timeout: '60s' }`. Each is applied with `set_config(name, value,
 * true)`, so it ends with the transaction and a pooled connection goes back without it.
 */
export type TransactionSettings = Readonly<Record<string, string>>

// Keyed by the adapter instance `init` returns, which Payload keeps as `payload.db`.
const adapterSettings = new WeakMap<object, TransactionSettings>()

/** One statement applying every setting to the current transaction, or null for none. */
const settingsSql = (settings: TransactionSettings | undefined): SQL | null => {
  const entries = Object.entries(settings ?? {})

  if (entries.length === 0) return null

  const each = entries.map(([name, value]) => sql`set_config(${name}, ${value}, true)`)

  return sql`SELECT ${sql.join(each, sql`, `)}`
}

/**
 * The site's database adapter, applying `settings` as the first statement of every transaction
 * on it: Payload's own (`beginTransaction`, which every Local API write opens), and every
 * `withTransaction` (so `withAdvisoryLock`, `createSyncLock` and `deleteManyWithVersions` too).
 * The values live here once for both. A `withTransaction` that joins a caller's transaction
 * applies nothing: the transaction's owner applied them when it began.
 *
 * ```ts
 * // payload.config.ts
 * db: withTransactionSettings(vercelPostgresAdapter({ pool: { connectionString } }), {
 *   lock_timeout: '10s',
 *   idle_in_transaction_session_timeout: '60s',
 * }),
 * ```
 *
 * A `lock_timeout` is what turns a lock wait into a 55P03 that `withTransaction`'s
 * `retryTransient` can rerun; without one a wait queues for as long as the holder holds. A
 * setting Postgres refuses (an unknown name, a value out of range) fails every transaction at
 * its first statement.
 */
export const withTransactionSettings = <Adapter extends DatabaseAdapterObj>(
  adapter: Adapter,
  settings: TransactionSettings,
): Adapter => ({
  ...adapter,
  init: (args: { payload: Payload }) => {
    const db = adapter.init(args)
    const statement = settingsSql(settings)
    const beginTransaction = db.beginTransaction.bind(db)

    adapterSettings.set(db, settings)

    if (!statement) return db

    db.beginTransaction = async (options?: Parameters<BeginTransaction>[0]) => {
      const transactionID = await beginTransaction(options)

      if (transactionID == null) return transactionID

      try {
        await transactionDb(args.payload, transactionID).execute(statement)
      } catch (error) {
        await db.rollbackTransaction(transactionID)

        throw error
      }

      return transactionID
    }

    return db
  },
})

/** The adapter's drizzle handle and session registry, or null without either. */
const drizzleAdapter = (payload: BasePayload) => {
  const { drizzle, sessions } = payload.db

  return sessions !== undefined && typeof drizzle?.transaction === 'function'
    ? { drizzle, sessions }
    : null
}

/**
 * Whether `withTransaction` can run on the adapter: a Postgres adapter built on drizzle, with the
 * session registry Payload's Local API reads a request's transaction from.
 */
export const hasDrizzleTransactions = (payload: BasePayload): boolean =>
  drizzleAdapter(payload) !== null

const attempt = async <Result>(
  payload: BasePayload,
  work: (req: PayloadRequest) => Promise<Result>,
  base: Partial<PayloadRequest> | undefined,
): Promise<Result> => {
  const adapter = drizzleAdapter(payload)

  if (!adapter) throw new Error('withTransaction needs a Postgres adapter built on drizzle')

  const { drizzle, sessions } = adapter
  const settings = settingsSql(adapterSettings.get(payload.db))

  // drizzle's own transaction rather than Payload's beginTransaction: Payload's commitTransaction
  // swallows a failed COMMIT, and drizzle rejects with it.
  return await drizzle.transaction(async (db) => {
    const id = randomUUID()

    sessions[id] = { db, resolve: refuseOwned, reject: refuseOwned }

    try {
      if (settings) await db.execute(settings)

      const result = await work(await transactionRequest(payload, id, base))

      if (!sessions[id]) throw transactionEnded()

      // A statement that failed and was caught inside `work` aborts the transaction, and Postgres
      // answers the COMMIT that follows with ROLLBACK, which drizzle reports as success. Any
      // statement on an aborted transaction fails (25P02), so this one rolls it back and throws.
      await db.execute(sql`SELECT 1`)

      return result
    } finally {
      delete sessions[id]
    }
  })
}

/** How `withTransaction` runs. */
export type TransactionOptions = {
  /**
   * The caller's request. When it already holds an open transaction, `work` runs in that one and
   * the caller's owner commits or rolls it back; otherwise `work` gets a copy of it (user, context,
   * locale) holding a transaction of its own. Throws when it names a transaction that has ended.
   */
  req?: Partial<PayloadRequest>
  /**
   * Rerun `work` on a new transaction when Postgres ends it for contention: a refused lock wait
   * (55P03, from `lock_timeout` or `NOWAIT`), a deadlock (40P01) or a serialisation failure
   * (40001), whether on the error itself or on any `cause` it wraps, and whether raised by a
   * statement or by the COMMIT. Each such attempt rolls back, and the next starts after a backoff
   * of 100ms doubling to 2s; nothing is held between attempts. Retries stop 30s after the first
   * attempt started, or at `retryDeadline` when that is sooner: a failure at or after that time is
   * thrown, and so is one whose backoff ends there. Any other error is thrown at once. Off by
   * default.
   *
   * Opt in only for `work` that touches nothing but the database: a file deleted, a request sent,
   * a cache tag purged or an `after()` scheduled happens again on each attempt, and is not undone
   * by the rollback. Collection hooks that the Local API runs inside `work` count.
   *
   * No effect when `work` runs in the caller's transaction: that transaction's owner retries.
   */
  retryTransient?: boolean
  /**
   * With `retryTransient`, a timestamp in ms (`Date.now()` scale) after which no attempt starts,
   * such as what a function's `maxDuration` leaves for the save.
   */
  retryDeadline?: number
}

/**
 * Runs `work` in one Postgres transaction, committing once it returns and rolling back once it
 * throws. Every Local API call, `transactionDb` statement and advisory lock that `work` passes its
 * request to runs on that transaction.
 *
 * ```ts
 * const team = await withTransaction(payload, async (req) => {
 *   await holdAdvisoryLock(payload, await req.transactionID, `team:${id}`)
 *
 *   return payload.update({ collection: 'teams', id, data, req })
 * })
 * ```
 *
 * Throws, and commits nothing, when:
 * - a statement inside `work` failed, even one whose error `work` (or a plugin's hook) caught:
 *   Postgres would roll that transaction back at COMMIT without an error;
 * - the transaction's registry entry was removed before `work` returned, by a
 *   `commitTransaction` or `rollbackTransaction` call on its id;
 * - the COMMIT itself fails.
 *
 * A transaction of its own begins with the settings the adapter was given through
 * `withTransactionSettings`, if any.
 *
 * Once the transaction has ended, every await of the request's `transactionID` throws, so a write
 * still holding the request (a floating promise, deferred work) fails instead of autocommitting on
 * the pool.
 */
export const withTransaction = async <Result>(
  payload: BasePayload,
  work: (req: PayloadRequest) => Promise<Result>,
  { req, retryTransient = false, retryDeadline = Infinity }: TransactionOptions = {},
): Promise<Result> => {
  const retryUntil = Math.min(Date.now() + retryMs, retryDeadline)
  const callerTransactionID = await req?.transactionID

  if (callerTransactionID != null) {
    if (!payload.db.sessions?.[callerTransactionID]) throw transactionEnded()

    return await work(await createLocalReq({ req }, payload))
  }

  if (!retryTransient) return await attempt(payload, work, req)

  for (let tries = 0; ; tries++) {
    try {
      return await attempt(payload, work, req)
    } catch (error) {
      const retry = isTransient(error) && Date.now() < retryUntil

      if (!retry) throw error

      await sleep(Math.min(maxPauseMs, 100 * 2 ** tries) + Math.random() * 100)

      if (Date.now() >= retryUntil) throw error
    }
  }
}
