import { EventEmitter } from 'node:events'
import { sql } from 'drizzle-orm'
import { drizzle, type NodePgClient } from 'drizzle-orm/node-postgres'
import { isRecord } from '@quitecustard/core/utils/is-record'
import type {
  Access,
  BasePayload,
  CollectionAfterChangeHook,
  FieldAccess,
  FieldHook,
  PayloadRequest,
  SanitizedCollectionConfig,
  SanitizedConfig,
  TypedUser,
} from 'payload'

/**
 * Fixtures for exercising this package's rules, hooks and raw-SQL helpers. `.fixture.ts` is
 * excluded from every package's build tsconfig, so nothing here reaches `dist` or becomes a
 * published subpath.
 *
 * Payload's argument types nest the whole `PayloadRequest` and `BasePayload` - hundreds of fields,
 * a handful of which anything in this package reads - and building a real one needs a live
 * instance and a database. So each literal is reshaped to its parameter type at this one place
 * rather than at every call site. Nothing here narrows external data: every object is written a
 * line or two above the reshape.
 */
const asRequest = (user: unknown): PayloadRequest => ({ user }) as unknown as PayloadRequest

/** Collection-level access args for a caller with the given user (null for anonymous). */
export const accessArgs = (user: unknown): Parameters<Access>[0] => ({ req: asRequest(user) })

/**
 * An authenticated user for the id-comparison helpers. `id` is deliberately wider than Payload's
 * own type: a row whose id came back null is exactly the case `isSameUser` has to refuse.
 */
export const userFixture = (id: unknown, extra: Record<string, unknown> = {}): TypedUser =>
  ({ id, collection: 'users', ...extra }) as unknown as TypedUser

/**
 * The context Payload passes an admin `condition` as its third argument. Fields here read `data`
 * and `siblingData` only, so the rest is filled in once.
 */
export const conditionContext = {
  blockData: {},
  operation: 'create' as const,
  path: [],
  user: null,
}

/**
 * Field-level access args. `doc`, `id` and `data` are populated separately because Payload fills a
 * DIFFERENT subset of them in each of the three code paths that run field access, and which one
 * carries the id is the whole question a self-access rule answers.
 */
export const fieldAccessArgs = (
  user: unknown,
  extra: { doc?: unknown; id?: number | string; data?: unknown } = {},
): Parameters<FieldAccess>[0] => ({ req: asRequest(user), ...extra }) as Parameters<FieldAccess>[0]

/** Field-hook args, for the `beforeChange` hooks this package installs on its field factories. */
export const fieldHookArgs = (args: {
  user?: unknown
  operation?: 'create' | 'update'
  value?: unknown
  data?: unknown
  /** Omit `req` entirely, as a Local API call reaching a field hook does. */
  withoutRequest?: boolean
}): Parameters<FieldHook>[0] => {
  const { user, operation, value, data, withoutRequest } = args

  return {
    ...(withoutRequest ? {} : { req: asRequest(user) }),
    operation,
    value,
    data,
  } as Parameters<FieldHook>[0]
}

/** A collection afterChange hook's args, with the collection reduced to its slug. */
export const afterChangeArgs = (args: {
  collection: string
  doc: unknown
  previousDoc: unknown
  operation: 'create' | 'update'
  req: PayloadRequest
}): Parameters<CollectionAfterChangeHook>[0] =>
  ({
    ...args,
    collection: { slug: args.collection },
    context: {},
    data: {},
  }) as unknown as Parameters<CollectionAfterChangeHook>[0]

/**
 * A request carrying only the parts a helper under test reads. `transactionID` also takes what
 * Payload can leave there that its type does not admit: a promise of null, or `{}`.
 */
export const requestFixture = (parts: {
  user?: unknown
  query?: Record<string, unknown>
  payload?: unknown
  transactionID?: number | string | Promise<number | string | null> | Record<string, never>
  context?: Record<string, unknown>
}): PayloadRequest => ({ context: {}, ...parts }) as unknown as PayloadRequest

/** A payload instance carrying only the parts a helper under test reads. */
export const payloadFixture = (parts: Record<string, unknown>): BasePayload =>
  parts as unknown as BasePayload

/**
 * An auth collection's sanitised `auth` config carrying only what Payload's cookie writer reads:
 * the cookie flags and the token lifetime in seconds.
 */
export const authConfigFixture = (
  cookies: { sameSite?: 'Lax' | 'None' | 'Strict' | boolean; secure?: boolean; domain?: string },
  tokenExpiration: number,
): SanitizedCollectionConfig['auth'] =>
  ({ cookies, tokenExpiration }) as unknown as SanitizedCollectionConfig['auth']

/** A config to hand `setSiteConfig` where `getPayload` is mocked and never reads it. */
export const siteConfigFixture = {} as unknown as SanitizedConfig

/** A drizzle statement's text, nested fragments included, with `$` where a value is bound. */
const statementText = (query: unknown): string => {
  const text: string[] = []

  const walk = (chunk: unknown) => {
    if (isRecord(chunk) && Array.isArray(chunk.queryChunks)) chunk.queryChunks.forEach(walk)
    else if (isRecord(chunk) && Array.isArray(chunk.value)) text.push(chunk.value.join(''))
    else text.push('$')
  }

  walk(query)

  return text.join('')
}

// withTransaction's savepoint statements, each sent with a read of when the transaction started.
const openSavepoint = /(?:^|; )SAVEPOINT ck_[0-9a-f]{32}; SELECT [^;]+ AS started$/
const releaseSavepoint = /^RELEASE SAVEPOINT ck_[0-9a-f]{32}; SELECT [^;]+ AS started$/
const rollbackToSavepoint = /^ROLLBACK TO SAVEPOINT ck_[0-9a-f]{32}; SELECT [^;]+ AS started$/

/** The answer to withTransaction's read of when the transaction started, as text. */
export const startedRow = { rows: [{ started: '1765900000.123456' }] }

/**
 * A transaction handle's `execute`, answering `withTransaction`'s savepoint as Postgres does inside
 * the block it opened: setting it, releasing it while no statement has failed since, and rolling
 * back to it, each answering the read of when the transaction started. Settings sent before the savepoint reach `execute`
 * without it. The release reaches `execute` only after a statement failed, as Postgres refuses it
 * on an aborted transaction, so the stand-in's own failure (or answer) decides it.
 */
export const answerSavepoint = (execute: (query: unknown) => Promise<unknown>) => {
  let lastFailed = false

  return async (query: unknown): Promise<unknown> => {
    const text = statementText(query)
    const opening = openSavepoint.exec(text)

    if (opening) {
      const rest = text.slice(0, opening.index)

      if (rest !== '') await execute(sql.raw(rest))

      return startedRow
    }

    if (rollbackToSavepoint.test(text)) {
      lastFailed = false

      return startedRow
    }

    if (releaseSavepoint.test(text) && !lastFailed) return startedRow

    try {
      const result = await execute(query)

      lastFailed = false

      return result
    } catch (error) {
      lastFailed = true

      throw error
    }
  }
}

/**
 * A `payload.db.drizzle` stand-in that answers `execute` from a queued list and records the SQL it
 * was handed, so a test can assert both the outcome and the statement that produced it.
 *
 * Drizzle builds a template into `queryChunks`, so the recorded text is the fragments the helper
 * assembled - which is what identifier interpolation has to be checked against.
 */
export const fakeDrizzle = (responses: unknown[]) => {
  const statements: string[] = []
  let call = 0

  const execute = (query: unknown) => {
    const chunks =
      query && typeof query === 'object' && 'queryChunks' in query ? query.queryChunks : query

    statements.push(JSON.stringify(chunks))

    return Promise.resolve(responses[call++])
  }

  // A transaction runs its callback against a handle drawing from the SAME queue, so a test writes
  // one list of responses in the order the statements are actually issued.
  const transaction = <T>(work: (tx: { execute: typeof execute }) => Promise<T>) =>
    work({ execute: answerSavepoint(execute) })

  return { statements, calls: () => call, drizzle: { execute, transaction } }
}

/**
 * Real drizzle (node-postgres) on a stand-in client: every statement drizzle sends reaches
 * `answer` as its SQL text, and is logged in `sent`, whether `answer` returns or throws. Drizzle
 * runs a transaction on a client that is no pool as `begin` ... `commit` on that same client.
 * `schema`'s tables get relational `query` builders, as Payload's do.
 */
export const drizzleOnFakeClient = (
  answer: (text: string) => unknown,
  schema: Record<string, unknown> = {},
) => {
  const sent: string[] = []

  const query = async (config: unknown) => {
    const text = isRecord(config) && typeof config.text === 'string' ? config.text : String(config)

    sent.push(text)

    return answer(text) ?? { rows: [], rowCount: 0, fields: [] }
  }

  return {
    sent,
    drizzle: drizzle({ client: { query } as unknown as NodePgClient, schema }),
  }
}

/** Real drizzle (node-postgres) on `client`, whatever it is. */
export const drizzleOn = (client: object) => drizzle({ client: client as NodePgClient })

/**
 * drizzleOnFakeClient on a stand-in pool, which drizzle tells by its constructor's name: each
 * transaction runs on a client of its own from `connect`, an event emitter like pg's, which
 * answers as the pool does. The pool emits 'acquire' with each client it hands out, as pg-pool
 * does, and `clients` holds them all.
 */
export const drizzleOnFakePool = (
  answer: (text: string) => unknown,
  schema: Record<string, unknown> = {},
) => {
  const { sent, drizzle: onClient } = drizzleOnFakeClient(answer)
  const query = onClient.$client.query
  const clients: EventEmitter[] = []
  const pool: EventEmitter = Object.create(
    Object.create(EventEmitter.prototype, { constructor: { value: { name: 'FakePool' } } }),
  )

  Object.assign(pool, {
    query,
    connect: () => {
      const client = Object.assign(new EventEmitter(), { query, release: () => {} })

      clients.push(client)
      pool.emit('acquire', client)

      return Promise.resolve(client)
    },
  })

  return { sent, clients, pool, drizzle: drizzle({ client: pool as NodePgClient, schema }) }
}
