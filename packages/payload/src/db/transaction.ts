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
import {
  endTransactionID,
  isOpenSession,
  refuseSession,
  transactionEnded,
} from '../internal/open-session.js'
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

/** What one attempt of `withTransaction` records while its transaction is open. */
type Attempt = {
  /** Set once the transaction takes no more work: `work` settled, or Payload tried to end it. */
  ended: boolean
  /**
   * Drizzle's own closing statement, once withTransaction has ended the block itself: the session
   * answers it without the connection.
   */
  closing?: 'commit' | 'rollback'
  /** Set once the session refused a statement, which then never reached the transaction. */
  refused?: boolean
  /** The contention failure that aborted the transaction, until a statement succeeds after it. */
  transient?: unknown
}

/** `pending`, recording a contention failure it rejects with on the attempt. */
const recordTransient = async (pending: unknown, state: Attempt): Promise<unknown> => {
  try {
    const result: unknown = await pending

    state.transient = undefined

    return result
  } catch (error) {
    if (isTransient(error)) state.transient = error

    throw error
  }
}

const isThenable = (value: unknown): value is PromiseLike<unknown> =>
  isObject(value) && typeof Reflect.get(value, 'then') === 'function'

const isCallable = (value: unknown): value is (...args: unknown[]) => unknown =>
  typeof value === 'function'

/** The text of a statement handed to a client's `query`, or null for any other argument. */
const queryText = (config: unknown): string | null => {
  if (typeof config === 'string') return config

  return isRecord(config) && typeof config.text === 'string' ? config.text : null
}

/**
 * Drizzle's own closing statement, answered without the connection once withTransaction has ended
 * the block itself. Anything else throws the 503. Matched by its text once, so a literal `commit`
 * or `rollback` that `work` sends after returning, before drizzle's, takes the answer, and drizzle's
 * own then fails: withTransaction reports a failure over a committed transaction.
 */
const closingAnswer = (state: Attempt, config: unknown): Promise<unknown> => {
  const closing = state.closing
  const refused = closing === undefined || queryText(config) !== closing

  state.refused ||= refused

  if (refused) throw transactionEnded()

  state.closing = undefined

  return Promise.resolve({ command: closing.toUpperCase(), rowCount: null, rows: [], fields: [] })
}

/**
 * `client` as the transaction's session sees it. While the transaction is open, `query` records
 * the contention failures it rejects with. Once `work` has settled, or Payload tried to end the
 * transaction, `query` throws a 503 `APIError`. This only refuses: whether the block is still
 * withTransaction's own is decided by its savepoint.
 */
const sessionClient = (
  client: object,
  query: (...args: unknown[]) => unknown,
  state: Attempt,
): object =>
  new Proxy(client, {
    get: (target, prop, receiver) => {
      if (prop !== 'query') return Reflect.get(target, prop, receiver)

      return (...args: unknown[]) => {
        if (state.ended) return closingAnswer(state, args[0])

        const result: unknown = Reflect.apply(query, target, args)

        return isThenable(result) ? recordTransient(result, state) : result
      }
    },
  })

type ExecuteHandle = { execute: (query: SQL) => PromiseLike<unknown> }

/** How withTransaction reaches the connection its transaction runs on. */
type Connection = {
  /** Sends one of withTransaction's own statements, past the session's refusal. */
  send: (text: string) => Promise<unknown>
  /**
   * Ends the block with withTransaction's own COMMIT or ROLLBACK, leaving drizzle's to be answered
   * without the connection. Does nothing on a session with no client to wrap, where drizzle's own
   * statement ends the block.
   */
  end: (statement: 'commit' | 'rollback') => Promise<unknown>
  /** Stops taking the client's errors. */
  giveBack: () => void
}

/**
 * Takes the 'error' events `emitter` emits until the returned function runs. pg emits a closed
 * connection on the client as well as failing its statements, pg-pool stops listening for it while
 * the client is checked out, and an emitter with no 'error' listener throws, ending the process.
 * The failure reaches withTransaction through the pending statement or the savepoint check.
 */
const takeErrors = (emitter: object): (() => void) => {
  const on: unknown = Reflect.get(emitter, 'on')
  const off: unknown = Reflect.get(emitter, 'removeListener')
  const ignore = () => {}

  if (!isCallable(on) || !isCallable(off)) return () => {}

  Reflect.apply(on, emitter, ['error', ignore])

  return () => {
    Reflect.apply(off, emitter, ['error', ignore])
  }
}

/**
 * Takes the errors of every client the pool under `root` hands out until the returned function
 * runs, so drizzle's BEGIN, sent before withTransaction holds the client, is covered too. pg-pool
 * emits 'acquire' as it hands a client out, before it stops listening for the client's errors. A
 * client another caller checks out meanwhile is covered too, until the function runs.
 */
const takeCheckoutErrors = (root: object): (() => void) => {
  const pool: unknown = Reflect.get(root, '$client')
  const on: unknown = isObject(pool) ? Reflect.get(pool, 'on') : undefined
  const off: unknown = isObject(pool) ? Reflect.get(pool, 'removeListener') : undefined
  const taken: (() => void)[] = []
  const acquired = (client: unknown) => {
    if (isObject(client)) taken.push(takeErrors(client))
  }

  if (!isObject(pool) || !isCallable(on) || !isCallable(off)) return () => {}

  Reflect.apply(on, pool, ['acquire', acquired])

  return () => {
    Reflect.apply(off, pool, ['acquire', acquired])
    taken.splice(0).forEach((stop) => stop())
  }
}

const rootSession = () =>
  new Error(
    'withTransaction: drizzle runs this transaction on its root session, as the adapter’s client is no pool it recognises, so the transaction has no connection of its own. Give the adapter a pg Pool; a bundled @vercel/postgres renames VercelPool, so load it unbundled (Next: serverExternalPackages)',
  )

/**
 * Wraps the client of `tx`'s session in `sessionClient` for the session's whole life, so a handle
 * `work` kept is refused once the transaction has closed, and returns withTransaction's own way to
 * the connection. Drizzle's queries, prepared and relational ones included, read the session's
 * client as they are prepared, and Payload's writes go through the same session. Throws, before
 * anything is sent, for drizzle's root session, which it uses when the adapter's client is no pool
 * it recognises: every query of the site shares that session's client.
 */
const takeConnection = (tx: ExecuteHandle, root: object, state: Attempt): Connection => {
  const session: unknown = Reflect.get(tx, 'session')
  const client: unknown = isRecord(session) ? session.client : undefined
  const query: unknown = isObject(client) ? Reflect.get(client, 'query') : undefined

  if (session !== undefined && Reflect.get(root, 'session') === session) throw rootSession()

  if (!isRecord(session) || !isObject(client) || !isCallable(query))
    return {
      send: async (text) => await tx.execute(sql.raw(text)),
      end: async () => null,
      giveBack: () => {},
    }

  const send = async (text: string): Promise<unknown> => await Reflect.apply(query, client, [text])

  session.client = sessionClient(client, query, state)

  return {
    send,
    end: async (statement) => {
      state.closing = statement

      return await send(statement.toUpperCase())
    },
    giveBack: takeErrors(client),
  }
}

/** Ends the block with withTransaction's own COMMIT, which Postgres can answer with ROLLBACK. */
const commit = async (connection: Connection) => {
  const result = await connection.end('commit')

  if (isRecord(result) && result.command === 'ROLLBACK')
    throw new Error('withTransaction: Postgres rolled the transaction back at COMMIT')
}

/** Ends the block with a ROLLBACK, which fails only on a connection that has closed with it. */
const rollBack = async (connection: Connection) => {
  try {
    await connection.end('rollback')
  } catch {
    // The block closed with the connection.
  }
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
const ownedTransactionID = (payload: BasePayload, id: string, state: Attempt) => {
  const current = async () => {
    if (state.ended || !payload.db.sessions?.[id]) throw transactionEnded()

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
  state: Attempt,
): Promise<PayloadRequest> => {
  const owned = ownedTransactionID(payload, id, state)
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
 * array, one element each: `{ search_path: ['app', 'public'] }`. Each element is an exact,
 * case-sensitive name, as if double-quoted: `['PUBLIC']` doesn't name the `public` schema.
 *
 * Refused when the adapter is built: a name that is no plain parameter name or custom
 * `prefix.name`, an empty array, a value holding a NUL, and a comma-separated string for
 * `search_path`, `temp_tablespaces`, `session_preload_libraries` or `local_preload_libraries`,
 * which would read as one element.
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
 * One `SET LOCAL` per setting, an array as a list of literals. A SET takes no snapshot, so a
 * transaction Payload began can still open with `SET TRANSACTION` after them. Throws on whatever
 * `TransactionSettings` refuses.
 */
const settingStatements = (settings: TransactionSettings): string[] =>
  Object.entries(settings).map(([name, value]) => {
    const values = typeof value === 'string' ? [value] : value

    if (!settingName.test(name)) throw new Error(`Not a Postgres setting name: ${name}`)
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

// A savepoint `withTransaction` sets as its transaction opens, under a random name `work` can't
// know. It exists only in that transaction block: once `work` ends the block (a COMMIT, ROLLBACK,
// END or PREPARE TRANSACTION, chained or followed by a BEGIN), it's gone, and releasing it or
// rolling back to it fails. Work's own savepoints come after it, so releasing or rolling back to
// them leaves it in place, and rolling back to it works in an aborted block too.
const savepointName = () => `ck_${randomUUID().replaceAll('-', '')}`

// When the transaction the connection is in started. A block `work` opens (chained, or after a
// COMMIT or ROLLBACK of its own) starts later, which tells it apart even under a savepoint of the
// same name. Read as text, exact to the microsecond whatever type parsers the driver was given.
const startedSql =
  'SELECT extract(epoch FROM pg_catalog.transaction_timestamp())::pg_catalog.text AS started'

/** The start `startedSql` read, from the last result of the statements sent with it, or null. */
const startedAt = (result: unknown): string | null => {
  const last: unknown = Array.isArray(result) ? result.at(-1) : result
  const rows: unknown = isRecord(last) ? last.rows : undefined
  const row: unknown = Array.isArray(rows) ? rows[0] : undefined
  const started: unknown = isRecord(row) ? row.started : undefined

  return typeof started === 'string' ? started : null
}

// Errors withTransaction never reruns on: their `cause` may be a contention failure, but work
// may have committed.
const neverRerun = new WeakSet<object>()

const workEndedTransaction = (cause?: unknown) => {
  const error = new Error(
    'withTransaction: work ended its transaction with a COMMIT, ROLLBACK, END or PREPARE TRANSACTION of its own, so what it wrote before or after may be committed',
    cause === undefined ? undefined : { cause },
  )

  neverRerun.add(error)

  return error
}

const unreadableStart = () =>
  new Error('withTransaction: the transaction opened, but when it started could not be read')

const lateStatementRefused = () =>
  new Error(
    'withTransaction: the transaction refused a statement sent after work returned, so it rolled back rather than commit part of the work',
  )

const connectionClosed = (cause: unknown) => {
  const error = new Error(
    'withTransaction: the database connection closed before the transaction ended, so the transaction rolled back',
    { cause },
  )

  neverRerun.add(error)

  return error
}

const isRetryable = (error: unknown): boolean =>
  isTransient(error) && !(isObject(error) && neverRerun.has(error))

/**
 * Whether `error` leaves the connection closed: Postgres ended the session (a FATAL or PANIC
 * answer, a connection exception, an operator intervention such as `pg_terminate_backend`), or
 * the client failed with no answer from Postgres at all.
 */
const closesConnection = (error: unknown): boolean => {
  const seen = new Set<unknown>()

  for (let current = error; isRecord(current) && !seen.has(current); current = current.cause) {
    const { code, severity } = current

    if (typeof code === 'string')
      return (
        code.startsWith('08') ||
        code.startsWith('57P0') ||
        severity === 'FATAL' ||
        severity === 'PANIC'
      )

    seen.add(current)
  }

  return true
}

/**
 * The site's Postgres adapter, applying `settings` with `SET LOCAL` as the first statement of every
 * transaction on it: Payload's own (`beginTransaction`, which every Local API write opens), and
 * every `withTransaction` (so `withAdvisoryLock`, `createSyncLock` and `deleteManyWithVersions`
 * too). A SET takes no snapshot, so a transaction Payload began can still open with
 * `SET TRANSACTION` after them. `work` in a `withTransaction` of its own runs inside a savepoint,
 * where Postgres refuses a change of isolation level and `[NOT] DEFERRABLE`, so its isolation
 * level comes from the adapter's `transactionOptions`. The values live here once for both. A `withTransaction` that joins a caller's transaction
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
  const savepoint = savepointName()
  const state: Attempt = { ended: false }
  let decided = false
  let giveBack = () => {}
  const stopTakingCheckoutErrors = takeCheckoutErrors(drizzle)

  try {
    // drizzle's own transaction, whose session withTransaction wraps, rather than Payload's
    // beginTransaction, whose commitTransaction swallows a failed COMMIT.
    return await drizzle.transaction(async (tx) => {
      const id = randomUUID()
      const connection = takeConnection(tx, drizzle, state)
      let closed = false
      let opened: string | null = null

      giveBack = connection.giveBack
      stopTakingCheckoutErrors()

      // Payload's commitTransaction and rollbackTransaction remove the registry entry, then call
      // these. The entry goes back while `work` runs, ended, so a lookup of the id refuses rather
      // than falling back to the pool, and the transaction stays with withTransaction, which ends
      // it when `work` settles.
      const refuse = () => {
        state.ended = true
        refuseSession(entry)

        if (!closed) sessions[id] = entry

        return Promise.reject(new Error('withTransaction owns this transaction and ends it itself'))
      }

      const entry = { db: tx, resolve: refuse, reject: refuse }

      /** The error for an attempt that may have committed, which is never rerun. */
      const ended = (error: unknown) => {
        decided = true

        return error
      }

      /**
       * `otherwise` while the block is still the one this attempt opened, else the error saying
       * why it isn't. Rolling back to the savepoint and reading when the transaction started
       * answers it, and leaves a block that is still this one ready to roll back.
       */
      const failure = async (otherwise: unknown, cause?: unknown): Promise<unknown> => {
        let checked: unknown

        try {
          checked = await connection.send(`ROLLBACK TO SAVEPOINT ${savepoint}; ${startedSql}`)
        } catch (error) {
          return ended(
            closesConnection(error)
              ? connectionClosed(cause ?? otherwise)
              : workEndedTransaction(cause),
          )
        }

        return startedAt(checked) === opened ? otherwise : ended(workEndedTransaction(cause))
      }

      try {
        opened = startedAt(
          await connection.send([...settings, `SAVEPOINT ${savepoint}`, startedSql].join('; ')),
        )

        if (opened === null) throw unreadableStart()

        sessions[id] = entry

        let result: Result

        try {
          result = await work(await transactionRequest(payload, id, base, state))
        } catch (error) {
          state.ended = true

          throw await failure(error, error)
        }

        const endedEarly = state.ended || sessions[id] !== entry

        // From here the session refuses every statement, so none lands between the release and
        // the COMMIT.
        state.ended = true

        if (endedEarly) throw await failure(transactionEnded())

        // A statement that failed, even one `work` caught, aborts the savepoint's subtransaction,
        // and Postgres answers the COMMIT that follows with ROLLBACK, which drizzle reports as
        // success. Releasing an aborted subtransaction fails (25P02), as does releasing a
        // savepoint whose block `work` ended. The connection answers in the order statements were
        // sent, so every statement `work` sent before it returned comes back first.
        let released: unknown

        try {
          released = await connection.send(`RELEASE SAVEPOINT ${savepoint}; ${startedSql}`)
        } catch (error) {
          throw await failure(error, error)
        }

        if (startedAt(released) !== opened) throw ended(workEndedTransaction())

        // A statement the session refused would have run before the COMMIT.
        if (state.refused) throw lateStatementRefused()

        try {
          await commit(connection)
        } catch (error) {
          // A failed COMMIT ends the block, and drizzle answers it with a ROLLBACK of its own.
          state.closing = 'rollback'

          throw error
        }

        return result
      } catch (error) {
        if (state.closing === undefined) await rollBack(connection)

        throw error
      } finally {
        state.ended = true
        closed = true
        delete sessions[id]
        endTransactionID(id)
      }
    }, transactionConfig(payload.db.transactionOptions))
  } catch (error) {
    if (decided) {
      if (isObject(error)) neverRerun.add(error)

      throw error
    }

    // A contention failure `work` caught leaves the transaction aborted, so the attempt fails
    // later with 25P02 or another error; the contention failure is the one to rerun on.
    throw retryTransient ? (state.transient ?? error) : error
  } finally {
    stopTakingCheckoutErrors()
    giveBack()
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
 * - the COMMIT itself fails;
 * - the connection closed under the transaction (`pg_terminate_backend`, an
 *   `idle_in_transaction_session_timeout`, a dropped network). That never reruns: whether `work`
 *   had ended the block itself can't be read on a closed connection.
 *
 * A transaction of its own opens with a savepoint under a random name, which only that transaction
 * block holds, and reads when the transaction started. Releasing the savepoint at the close, or
 * rolling back to it after a failure, and reading the start again, is what tells the block is
 * still this one: a COMMIT, ROLLBACK, END or PREPARE TRANSACTION that `work` sends itself,
 * chained or followed by a BEGIN, ends the block, and a block `work` opens starts later, even
 * with the savepoint set again under its name. Then it throws, with `work`'s own error as the
 * `cause` when there is one, and never reruns, whatever failed after it: what was committed by it,
 * or autocommitted on the bare connection after it, stays. The check reads no SQL `work` sends,
 * so it holds however the statement reached the connection. `work`'s own savepoints, released or
 * rolled back to, leave it in place. A BEGIN or START TRANSACTION inside the block, which
 * Postgres only warns about, and a RESET ALL leave the block as it was.
 *
 * When `req` holds a caller's transaction, `work` runs in that one with no savepoint of its own: a
 * COMMIT or ROLLBACK it sends there is the caller's owner's to detect. A `withTransaction` owner
 * does, as its own close reads its savepoint; a transaction Payload began (a REST request's) does
 * not.
 *
 * Everything `work` does runs inside that savepoint's subtransaction: the first write takes a
 * subtransaction id as well as the transaction's. Postgres refuses `SET TRANSACTION` there for a
 * change of isolation level and for `[NOT] DEFERRABLE` (25001), so the isolation level comes from
 * the adapter's `transactionOptions`.
 *
 * A transaction of its own begins with the adapter's `transactionOptions` (isolation level,
 * access mode), as Payload's own do, then with one statement setting the savepoint after the
 * settings the adapter was given through `withTransactionSettings`, if any, as `SET LOCAL`s.
 *
 * Once `work` has returned or thrown, the transaction takes nothing more from it: every await of
 * the request's `transactionID`, and every statement on a handle taken from the transaction
 * (`transactionDb`'s result, the adapter's session, a query builder, a prepared query), throws a
 * 503 `APIError`. Drizzle reports a refused statement as the `cause` of its own query error. So a
 * late statement never autocommits on the pool, never runs inside the transaction of the next
 * request handed the same connection, and never lands between the close and the COMMIT. This
 * refusal only catches mistakes, and decides nothing about reruns: code that digs the driver's
 * own client out of the connection or the pool gets past it, and a literal `commit` or `rollback`
 * that `work` sends after returning can take the answer to drizzle's own closing statement, so a
 * committed transaction is reported as failed.
 *
 * While it holds the connection, it takes the 'error' events the driver's client emits, so a
 * connection that closes fails the transaction instead of the process.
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
