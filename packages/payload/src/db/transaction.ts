import { randomUUID } from 'node:crypto'
import { sql, type SQL } from 'drizzle-orm'
import type { PgTransactionConfig } from 'drizzle-orm/pg-core'
import {
  createLocalReq,
  type BasePayload,
  type BeginTransaction,
  type DatabaseAdapterObj,
  type Payload,
  type PayloadRequest,
} from 'payload'
import { isRecord } from '@quitecustard/core/utils/is-record'
import { sleep } from '@quitecustard/core/utils/sleep'
import { isOpenSession, refuseSession, transactionEnded } from '../internal/open-session.js'
import { sendsTransactionControl } from '../internal/transaction-control.js'
import { resultRows } from './sql-result.js'
import { requestTransactionID, transactionDb } from './transaction-db.js'

// The Postgres adapter's augmentation of `payload.db` (`drizzle`, `sessions`), as in transaction-db.
import type {} from '@payloadcms/db-vercel-postgres'

const retryMs = 30_000
const maxPauseMs = 2_000

// lock_not_available (from `lock_timeout` or `NOWAIT`), deadlock_detected, serialization_failure.
const transientCodes = new Set(['55P03', '40P01', '40001'])

const isolationLevels: NonNullable<PgTransactionConfig['isolationLevel']>[] = [
  'read uncommitted',
  'read committed',
  'repeatable read',
  'serializable',
]

const accessModes: NonNullable<PgTransactionConfig['accessMode']>[] = ['read only', 'read write']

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

const isObject = (value: unknown): value is object =>
  (typeof value === 'object' && value !== null) || typeof value === 'function'

/** What one transaction of `withTransaction`'s own records while it is open. */
type Guard = {
  /** Set once the transaction takes no more statements from `work`'s handles. */
  ended: boolean
  /** The contention failure that aborted the transaction, until a statement succeeds after it. */
  transient?: unknown
  /** Set once the block `withTransaction` opened is found ended by `work`. */
  blockEnded?: boolean
  /**
   * Set once `work` sends a statement that ends or begins a transaction block. When the marker
   * can't be read after that (work's own later block aborted), the block counts as ended.
   */
  mayHaveEnded?: boolean
}

/** `pending`, recording a contention failure it rejects with on the guard. */
const recordTransient = async (pending: unknown, guard: Guard): Promise<unknown> => {
  try {
    const result: unknown = await pending

    guard.transient = undefined

    return result
  } catch (error) {
    if (isTransient(error)) guard.transient = error

    throw error
  }
}

const isThenable = (value: unknown): value is PromiseLike<unknown> =>
  isObject(value) && typeof Reflect.get(value, 'then') === 'function'

/** The SQL text of a driver `query` call's first argument: a string, or a config with `text`. */
const queryText = (query: unknown): string | null => {
  if (typeof query === 'string') return query

  return isRecord(query) && typeof query.text === 'string' ? query.text : null
}

/**
 * The driver client, refusing every call once the transaction has ended, recording a contention
 * failure of a query it sends on the guard, and noting a transaction-control statement. Every
 * statement sent on `work`'s handles reaches the driver through here, a prepared query's included.
 * A call answering by callback is passed through as it is.
 */
const guardClient = (client: object, guard: Guard): object =>
  new Proxy(client, {
    get: (target, prop) => {
      const value: unknown = Reflect.get(target, prop, target)

      if (typeof value !== 'function') return value

      return (...args: unknown[]) => {
        if (guard.ended) throw transactionEnded()

        const text = queryText(args[0])

        if (text !== null && sendsTransactionControl(text)) guard.mayHaveEnded = true

        const result: unknown = Reflect.apply(value, target, args)

        return isThenable(result) ? recordTransient(result, guard) : result
      }
    },
  })

// The methods of a drizzle prepared query that send it.
const sendingMethods = new Set<PropertyKey>(['execute', 'all', 'values'])

/**
 * A drizzle prepared query that refuses to send once the transaction has ended, and records a
 * contention failure on the guard.
 */
const guardPrepared = (prepared: object, guard: Guard): object =>
  new Proxy(prepared, {
    get: (target, prop, receiver) => {
      const value: unknown = Reflect.get(target, prop, target)

      if (typeof value !== 'function') return value

      if (sendingMethods.has(prop))
        return async (...args: unknown[]) => {
          if (guard.ended) throw transactionEnded()

          return await recordTransient(Reflect.apply(value, target, args), guard)
        }

      // `setToken` returns the query itself, which drizzle then sends.
      return (...args: unknown[]) => {
        const result: unknown = Reflect.apply(value, target, args)

        return result === target ? receiver : result
      }
    },
  })

/**
 * A drizzle session whose client and prepared queries are guarded. Its methods run with the proxy
 * as `this`, so `this.client` and `this.prepareQuery` inside them are the guarded ones.
 */
const guardSession = (session: object, guard: Guard): object => {
  const client: unknown = Reflect.get(session, 'client')
  const guardedClient = isObject(client) ? guardClient(client, guard) : client

  return new Proxy(session, {
    get: (target, prop, receiver) => {
      if (prop === 'client') return guardedClient

      const value: unknown = Reflect.get(target, prop, receiver)

      if (prop !== 'prepareQuery' || typeof value !== 'function') return value

      return (...args: unknown[]) => {
        const prepared: unknown = Reflect.apply(value, receiver, args)

        return isObject(prepared) ? guardPrepared(prepared, guard) : prepared
      }
    },
  })
}

/** `holder` answering `session` with `session`, for a drizzle object that captured its own. */
const withSession = (holder: object, session: object): object =>
  new Proxy(holder, {
    get: (target, prop, receiver) =>
      prop === 'session' ? session : Reflect.get(target, prop, receiver),
  })

/**
 * The transaction handle `work` reaches through the session registry. Drizzle query builders, the
 * relational `query` builders and `execute` read the session off the handle when they are built,
 * and the session hands its client to each prepared query, so the guard sits on every one of
 * those. A handle with no drizzle session is returned as it is.
 */
const guardTransaction = <Tx extends object>(tx: Tx, guard: Guard): Tx => {
  const session: unknown = Reflect.get(tx, 'session')

  if (!isObject(session)) return tx

  const guardedSession = guardSession(session, guard)
  const internals: unknown = Reflect.get(tx, '_')
  const guardedInternals = isRecord(internals)
    ? { ...internals, session: guardedSession }
    : internals
  const query: unknown = Reflect.get(tx, 'query')
  const builders = new Map<PropertyKey, unknown>()

  const guardedQuery = isObject(query)
    ? new Proxy(query, {
        get: (target, prop, receiver) => {
          const builder: unknown = Reflect.get(target, prop, receiver)

          if (!isObject(builder)) return builder

          if (!builders.has(prop)) builders.set(prop, withSession(builder, guardedSession))

          return builders.get(prop)
        },
      })
    : query

  return new Proxy(tx, {
    get: (target, prop, receiver) => {
      if (prop === 'session') return guardedSession
      if (prop === '_') return guardedInternals
      if (prop === 'query') return guardedQuery

      return Reflect.get(target, prop, receiver)
    },
  })
}

/**
 * The transaction id the request holds while `work` runs. Payload treats a Promise id as its
 * caller's and never commits, rolls back or drops it (initTransaction, killTransaction), so the id
 * is an object on Promise's prototype. It is no native promise: `await` calls a native promise's own
 * `then` past any override, and this `then` runs at every await of the id. Once the transaction has
 * ended, an await of it throws, where the adapter's getTransaction and `transactionDb` would fall
 * back to the pool and autocommit. `toJSON` gives Payload's population loader the id to put in its
 * cache keys.
 */
const ownedTransactionID = (payload: BasePayload, id: string, guard: Guard) => {
  const current = async () => {
    if (guard.ended || !payload.db.sessions?.[id]) throw transactionEnded()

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

/**
 * A view of the caller's request that keeps every write, definition and deletion in `own` and
 * leaves the caller's request as it was. Reads fall back to the caller's request, with it as the
 * receiver: a `Request` keeps its headers, method and body in private fields that only its own
 * getters and methods can read.
 */
const isolatedRequest = (base: Partial<PayloadRequest>, own: object): Partial<PayloadRequest> => {
  const removed = new Set<PropertyKey>()

  return new Proxy(base, {
    get: (target, prop) => {
      if (Object.hasOwn(own, prop)) return Reflect.get(own, prop)
      if (removed.has(prop)) return undefined

      const value: unknown = Reflect.get(target, prop, target)

      return typeof value === 'function' && !Object.hasOwn(target, prop)
        ? value.bind(target)
        : value
    },
    set: (_target, prop, value) => {
      removed.delete(prop)

      return Reflect.set(own, prop, value)
    },
    defineProperty: (_target, prop, descriptor) => {
      removed.delete(prop)

      return Reflect.defineProperty(own, prop, { ...descriptor, configurable: true })
    },
    deleteProperty: (target, prop) => {
      const fixed = Reflect.getOwnPropertyDescriptor(target, prop)?.configurable === false

      if (fixed || !Reflect.deleteProperty(own, prop)) return false

      removed.add(prop)

      return true
    },
    has: (target, prop) => Object.hasOwn(own, prop) || (!removed.has(prop) && prop in target),
    ownKeys: (target) => [
      ...new Set([
        ...Reflect.ownKeys(target).filter((key) => !removed.has(key)),
        ...Reflect.ownKeys(own),
      ]),
    ],
    getOwnPropertyDescriptor: (target, prop) => {
      const ownDescriptor = Reflect.getOwnPropertyDescriptor(own, prop)

      if (ownDescriptor) return { ...ownDescriptor, configurable: true }
      if (removed.has(prop)) return undefined

      return Reflect.getOwnPropertyDescriptor(target, prop)
    },
  })
}

/** A view of the caller's request, or a new one, holding the owned transaction id. */
const transactionRequest = async (
  payload: BasePayload,
  id: string,
  base: Partial<PayloadRequest> | undefined,
  guard: Guard,
): Promise<PayloadRequest> => {
  const owned = ownedTransactionID(payload, id, guard)
  const own: object = Object.create(null)

  Object.defineProperties(own, {
    // Payload's population loader is bound to the request that built it and writes each batch's
    // transaction id back onto that request. The caller's would populate through the caller's
    // request and leave this transaction's id on it, so createLocalReq builds a fresh one.
    payloadDataLoader: { value: undefined, writable: true, enumerable: true, configurable: true },
    transactionID: {
      enumerable: true,
      get: () => owned,
      // The population loader writes the id back onto the request as the string from its cache
      // key.
      set: (value: unknown) => {
        if (value !== id && value !== owned)
          throw new Error('withTransaction: the request’s transaction was replaced')
      },
    },
  })

  return createLocalReq({ req: isolatedRequest(base ?? {}, own) }, payload)
}

/**
 * Postgres settings for the length of one transaction, by parameter name: `{ lock_timeout: '10s',
 * idle_in_transaction_session_timeout: '60s' }`. Each is applied with `SET LOCAL`, so it ends with
 * the transaction and a pooled connection goes back without it. A list-valued parameter takes an
 * array, one element each: `{ search_path: ['app', 'public'] }`.
 *
 * Refused when the adapter is built: a name that is no plain parameter name or custom
 * `prefix.name`, a name under `custard_kit` (`withTransaction`'s own), an empty array, a value
 * holding a NUL, and a comma-separated string for `search_path`, `temp_tablespaces`,
 * `session_preload_libraries` or `local_preload_libraries`, which would read as one element.
 */
export type TransactionSettings = Readonly<Record<string, string | readonly string[]>>

// On the adapter instance `init` returns, under a symbol: a copy an outer wrapper spreads from it
// carries the key along.
const settingsKey = Symbol('custard-kit transaction settings')

const isSettingValue = (value: unknown): value is string | readonly string[] =>
  typeof value === 'string' ||
  (Array.isArray(value) && value.every((each) => typeof each === 'string'))

const isTransactionSettings = (value: unknown): value is TransactionSettings =>
  isRecord(value) && Object.values(value).every(isSettingValue)

/** The settings `withTransactionSettings` stored on an adapter instance, or none. */
const storedSettings = (db: object): TransactionSettings => {
  const stored: unknown = Reflect.get(db, settingsKey)

  return isTransactionSettings(stored) ? stored : {}
}

// A parameter name, or a custom one with one dot. Nothing here can hold a `"`, so each part can
// be quoted as an identifier, which a reserved word (`app.user`) needs.
const settingName = /^[A-Za-z_][A-Za-z0-9_$]*(\.[A-Za-z_][A-Za-z0-9_$]*)?$/

// Parameters whose value is a list. A string goes into SET as one quoted element, so a comma in
// one would name a single element, not a list.
const listParameters = new Set([
  'search_path',
  'temp_tablespaces',
  'session_preload_libraries',
  'local_preload_libraries',
])

/** Each part of a checked setting name quoted as an identifier: `"app"."user"`. */
const quotedName = (name: string) =>
  name
    .split('.')
    .map((part) => `"${part}"`)
    .join('.')

/** `value` as an escape-string literal, which reads alike whatever `standard_conforming_strings` is. */
const literal = (value: string) => `E'${value.replaceAll('\\', '\\\\').replaceAll("'", "''")}'`

/**
 * One `SET LOCAL` per setting, an array as a list of literals. A SET takes no snapshot, so `work`
 * can still open with `SET TRANSACTION` after them. Throws on whatever `TransactionSettings`
 * refuses.
 */
const settingStatements = (settings: TransactionSettings): string[] =>
  Object.entries(settings).map(([name, value]) => {
    const values = typeof value === 'string' ? [value] : value

    if (!settingName.test(name)) throw new Error(`Not a Postgres setting name: ${name}`)
    if (name.split('.')[0]?.toLowerCase() === 'custard_kit')
      throw new Error(`Settings under custard_kit are withTransaction's own: ${name}`)
    if (values.length === 0) throw new Error(`${name} needs at least one value`)
    if (values.some((each) => each.includes('\0')))
      throw new Error(`The value of ${name} holds a NUL character`)

    const commaString = typeof value === 'string' && value.includes(',')

    if (commaString && listParameters.has(name.toLowerCase()))
      throw new Error(`${name} takes a list: give it as an array, one element each`)

    return `SET LOCAL ${quotedName(name)} = ${values.map(literal).join(', ')}`
  })

/** The statements sent as one, or null for none. They take no values, so they go as simple SQL. */
const asOneStatement = (statements: string[]): SQL | null =>
  statements.length === 0 ? null : sql.raw(statements.join('; '))

// A transaction-local setting `withTransaction` sets to a random value as it opens, before
// `work` runs. Any end of the block reverts it: a COMMIT, ROLLBACK or END that `work` sends
// itself, chained or followed by a BEGIN, and so does a RESET ALL inside `work`. A rolled-back
// savepoint keeps it. Reading it back at the close shows whether the transaction on the connection
// is still the one `withTransaction` opened.
const markerName = 'custard_kit.tx'
const setMarker = (marker: string) => `SET LOCAL ${markerName} = '${marker}'`
const readMarkerSql = sql.raw(`SELECT pg_catalog.current_setting('${markerName}', true) AS marker`)

// Errors for work that ended its own transaction. Their `cause` may be a contention failure, and
// work that may have committed never reruns.
const endedByWork = new WeakSet<object>()

const workEndedTransaction = (cause?: unknown) => {
  const error = new Error(
    'withTransaction: work ended its transaction with a COMMIT, ROLLBACK, END or RESET ALL of its own, so what it wrote before or after may be committed',
    cause === undefined ? undefined : { cause },
  )

  endedByWork.add(error)

  return error
}

const isRetryable = (error: unknown): boolean =>
  isTransient(error) && !(isObject(error) && endedByWork.has(error))

type ExecuteHandle = { execute: (query: SQL) => PromiseLike<unknown> }

/** Whether the connection still holds `marker`. Fails on an aborted transaction. */
const holdsMarker = async (tx: ExecuteHandle, marker: string): Promise<boolean> => {
  const [row] = resultRows(await tx.execute(readMarkerSql))

  return isRecord(row) && row.marker === marker
}

/**
 * Whether the block holding `marker` has ended. When the read fails, the connection is in an
 * aborted block: the one `withTransaction` opened, unless `work` sent a statement that ends or
 * begins a block, after which it counts as ended.
 */
const markerLost = async (tx: ExecuteHandle, marker: string, guard: Guard): Promise<boolean> => {
  try {
    return !(await holdsMarker(tx, marker))
  } catch {
    return guard.mayHaveEnded === true
  }
}

/**
 * The site's Postgres adapter, applying `settings` with `SET LOCAL` as the first statement of every
 * transaction on it, which takes no snapshot, so the transaction can still open with
 * `SET TRANSACTION`: Payload's own (`beginTransaction`, which every Local API write opens), and every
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
 * its first statement. A name that is no parameter name throws when the adapter is built.
 *
 * Wrapping an adapter twice applies both sets, the outer one's value winning for a name in both.
 * Another wrapper may spread the adapter instance into a copy: the settings travel with it.
 */
export const withTransactionSettings = <Adapter extends DatabaseAdapterObj>(
  adapter: Adapter,
  settings: TransactionSettings,
): Adapter => ({
  ...adapter,
  init: (args: { payload: Payload }) => {
    const db = adapter.init(args)
    const statement = asOneStatement(settingStatements(settings))
    const beginTransaction = db.beginTransaction

    Object.assign(db, { [settingsKey]: { ...storedSettings(db), ...settings } })

    if (!statement) return db

    // A `function` for `this`: Payload calls it on `payload.db`, which is a copy of `db` when an
    // outer wrapper spreads it, and only that copy is given a drizzle when the adapter connects.
    db.beginTransaction = async function (
      this: typeof db,
      options?: Parameters<BeginTransaction>[0],
    ) {
      const transactionID = await beginTransaction.call(this, options)

      if (transactionID == null) return transactionID

      try {
        await transactionDb(args.payload, transactionID).execute(statement)
      } catch (error) {
        await this.rollbackTransaction(transactionID)

        throw error
      }

      return transactionID
    }

    return db
  },
})

/**
 * Payload's `transactionOptions`, as drizzle's transaction config: what Payload's own
 * `beginTransaction` passes, so both open transactions alike.
 */
const transactionConfig = (options: unknown): PgTransactionConfig | undefined => {
  if (!isRecord(options)) return undefined

  const { isolationLevel, accessMode, deferrable } = options
  // Payload hands these to drizzle as given, and Postgres reads them in any case.
  const lower = (value: unknown) => (typeof value === 'string' ? value.toLowerCase() : value)

  return {
    isolationLevel: isolationLevels.find((level) => level === lower(isolationLevel)),
    accessMode: accessModes.find((mode) => mode === lower(accessMode)),
    deferrable: typeof deferrable === 'boolean' ? deferrable : undefined,
  }
}

/** The adapter's drizzle handle and session registry, or null without either or off Postgres. */
const drizzleAdapter = (payload: BasePayload) => {
  const { drizzle, name, sessions } = payload.db
  const postgres = name === 'postgres'

  return postgres && sessions !== undefined && typeof drizzle?.transaction === 'function'
    ? { drizzle, sessions }
    : null
}

/**
 * Whether `withTransaction` can run on the adapter: a Postgres adapter (`name: 'postgres'`) built on
 * drizzle, with the session registry Payload's Local API reads a request's transaction from. False
 * on SQLite, whose adapter has both but speaks none of the Postgres this package sends.
 */
export const hasDrizzleTransactions = (payload: BasePayload): boolean =>
  drizzleAdapter(payload) !== null

const attempt = async <Result>(
  payload: BasePayload,
  work: (req: PayloadRequest) => Promise<Result>,
  base: Partial<PayloadRequest> | undefined,
  retryTransient: boolean,
): Promise<Result> => {
  const adapter = drizzleAdapter(payload)

  if (!adapter) throw new Error('withTransaction needs a Postgres adapter built on drizzle')

  const { drizzle, sessions } = adapter
  const settings = settingStatements(storedSettings(payload.db))
  const marker = randomUUID()
  const guard: Guard = { ended: false }

  try {
    // drizzle's own transaction rather than Payload's beginTransaction: Payload's
    // commitTransaction swallows a failed COMMIT, and drizzle rejects with it.
    return await drizzle.transaction(async (tx) => {
      const id = randomUUID()
      let closed = false

      // Payload's commitTransaction and rollbackTransaction remove the registry entry, then call
      // these. The entry goes back while `work` runs, ended, so a lookup of the id refuses rather
      // than falling back to the pool, and the transaction stays with withTransaction, which ends
      // it when `work` settles.
      const refuse = () => {
        guard.ended = true
        refuseSession(entry)

        if (!closed) sessions[id] = entry

        return Promise.reject(new Error('withTransaction owns this transaction and ends it itself'))
      }

      const entry = { db: guardTransaction(tx, guard), resolve: refuse, reject: refuse }

      sessions[id] = entry

      /** The work-ended error when the block has ended, else `otherwise`. */
      const endedOr = async (otherwise: unknown, cause?: unknown): Promise<unknown> => {
        if (!(await markerLost(tx, marker, guard))) return otherwise

        guard.blockEnded = true

        return workEndedTransaction(cause)
      }

      try {
        await tx.execute(sql.raw([setMarker(marker), ...settings].join('; ')))

        let result: Result

        try {
          result = await work(await transactionRequest(payload, id, base, guard))
        } catch (error) {
          guard.ended = true

          throw await endedOr(error, error)
        }

        const endedEarly = guard.ended || sessions[id] !== entry

        guard.ended = true

        if (endedEarly) throw await endedOr(transactionEnded())

        // A statement that failed, even one `work` caught, aborts the transaction, and Postgres
        // answers the COMMIT that follows with ROLLBACK, which drizzle reports as success. Any
        // statement on an aborted transaction fails (25P02), so this read rolls it back and
        // throws. It goes on the unguarded handle after the guard closed: the connection answers
        // in the order statements were sent, so every statement `work` sent comes back before it,
        // and the guard refuses any `work` sends after.
        let holds: boolean

        try {
          holds = await holdsMarker(tx, marker)
        } catch (error) {
          if (!guard.mayHaveEnded) throw error

          guard.blockEnded = true

          throw workEndedTransaction(error)
        }

        if (!holds) {
          guard.blockEnded = true

          throw workEndedTransaction()
        }

        return result
      } finally {
        guard.ended = true
        closed = true
        delete sessions[id]
      }
    }, transactionConfig(payload.db.transactionOptions))
  } catch (error) {
    // Work that ended the block itself may have committed, so whatever fails after that is never
    // rerun.
    if (guard.blockEnded) {
      if (isObject(error)) endedByWork.add(error)

      throw error
    }

    // A contention failure `work` caught leaves the transaction aborted, so the attempt fails
    // later with 25P02 or another error; the contention failure is the one to rerun on.
    throw retryTransient ? (guard.transient ?? error) : error
  }
}

/** How `withTransaction` runs. */
export type TransactionOptions = {
  /**
   * The caller's request. When it already holds an open transaction, `work` runs in that one and
   * the caller's owner commits or rolls it back; otherwise `work` gets a view of it (user,
   * context, locale, headers) holding a transaction of its own. The view keeps its top-level
   * properties to itself, so the caller's request keeps its own; the objects under them (`user`,
   * `context`, `query`, which Payload's createLocalReq writes `depth` into) are the caller's.
   * Throws when it names a transaction that has ended.
   */
  req?: Partial<PayloadRequest>
  /**
   * Rerun `work` on a new transaction when Postgres ends it for contention: a refused lock wait
   * (55P03, from `lock_timeout` or `NOWAIT`), a deadlock (40P01) or a serialisation failure
   * (40001), whether on the error itself or on any `cause` it wraps, whether raised by a
   * statement or by the COMMIT, and whether or not `work` caught it. Each such attempt rolls back,
   * and the next starts after a backoff of 100ms doubling to 2s; nothing is held between attempts.
   * Retries stop 30s after the first attempt started, or at `retryDeadline` when that is sooner: a
   * failure at or after that time is thrown, and so is one whose backoff ends there. Any other
   * error is thrown at once. Off by default.
   *
   * Opt in only for `work` that touches nothing but the database: a file deleted, a request sent,
   * a cache tag purged, an `after()` scheduled, or a `withTransaction` or advisory lock of its own
   * (each commits apart from this transaction) happens again on each attempt, and is not undone by
   * the rollback. Collection hooks that the Local API runs inside `work` count.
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
 *   Postgres would roll that transaction back at COMMIT without an error. That includes a
 *   statement still running when `work` returned;
 * - Payload's `commitTransaction` or `rollbackTransaction` was called on its id before `work`
 *   returned;
 * - the COMMIT itself fails.
 *
 * A COMMIT, ROLLBACK or END that `work` sends itself, chained or followed by a BEGIN, ends the
 * transaction under it: what was committed by it, or autocommitted on the bare connection after
 * it, stays. Then it throws, with `work`'s own error as the `cause` when there is one, and never
 * reruns. A RESET ALL inside `work` reverts the transaction-local setting this check reads
 * (`custard_kit.tx`), so it throws the same way.
 *
 * A transaction of its own begins with the adapter's `transactionOptions` (isolation level,
 * access mode), as Payload's own do, then with one `SET LOCAL` statement for that setting and the
 * settings the adapter was given through `withTransactionSettings`, if any. A SET takes no
 * snapshot, so `work` can still open with `SET TRANSACTION`.
 *
 * Once `work` has returned or thrown, the transaction takes nothing more from it: every await of
 * the request's `transactionID` throws, and so does every statement sent on a handle taken from
 * it (`transactionDb`, the adapter's session, a query builder built earlier), with a 503
 * `APIError`. A write still holding the request or the handle (a floating promise, deferred work)
 * fails instead of autocommitting on the pool or running on the released connection.
 */
export const withTransaction = async <Result>(
  payload: BasePayload,
  work: (req: PayloadRequest) => Promise<Result>,
  { req, retryTransient = false, retryDeadline = Infinity }: TransactionOptions = {},
): Promise<Result> => {
  const retryUntil = Math.min(Date.now() + retryMs, retryDeadline)
  const callerTransactionID = await requestTransactionID(req)

  if (callerTransactionID !== null) {
    if (!isOpenSession(payload, callerTransactionID)) throw transactionEnded()

    return await work(await createLocalReq({ req }, payload))
  }

  if (!retryTransient) return await attempt(payload, work, req, false)

  for (let tries = 0; ; tries++) {
    try {
      return await attempt(payload, work, req, true)
    } catch (error) {
      const retry = isRetryable(error) && Date.now() < retryUntil

      if (!retry) throw error

      await sleep(Math.min(maxPauseMs, 100 * 2 ** tries) + Math.random() * 100)

      if (Date.now() >= retryUntil) throw error
    }
  }
}
