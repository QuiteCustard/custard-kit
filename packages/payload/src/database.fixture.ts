import { vercelPostgresAdapter } from '@payloadcms/db-vercel-postgres'
import {
  type BasePayload,
  buildConfig,
  type CollectionConfig,
  type Config,
  type DatabaseAdapterObj,
  getPayload,
} from 'payload'
import { isRecord } from '@quitecustard/core/utils/is-record'
import { type TransactionSettings, withTransactionSettings } from './db/transaction.js'

const readDatabaseUrl = () => {
  try {
    process.loadEnvFile('.env.test')
  } catch {
    // No .env.test: the database tests skip unless the variable is set some other way.
  }

  return process.env.CUSTARD_KIT_TEST_DATABASE_URL
}

/**
 * `CUSTARD_KIT_TEST_DATABASE_URL`, from the environment or the repo root's `.env.test`. Database
 * tests skip without it, so CI and a clean checkout run the rest.
 */
export const databaseUrl = readDatabaseUrl()

const localHosts = ['localhost', '127.0.0.1']

/** How the test adapter is built. */
export type TestAdapterOptions = {
  /** Settings the adapter applies to every transaction, through `withTransactionSettings`. */
  transactionSettings?: TransactionSettings
  /** The adapter's own `transactionOptions`, as Payload passes them to every transaction. */
  transactionOptions?: { isolationLevel?: 'read committed' | 'repeatable read' | 'serializable' }
  /** Wraps the finished adapter, as a site's config might. */
  wrapAdapter?: (adapter: DatabaseAdapterObj) => DatabaseAdapterObj
  /** Collections the sanitised config carries, for a test that runs Payload's own field pass. */
  collections?: CollectionConfig[]
  /** The config's locales, for a test of localised fields. */
  localization?: Config['localization']
}

/**
 * A sanitised config with no collections unless given some, on a Postgres adapter that connects
 * only once `getPayload` initialises it: what `createLocalReq` reads, for a test that fakes the
 * database.
 */
export const testConfig = async (
  connectionString = 'postgres://localhost/unused',
  {
    transactionSettings,
    transactionOptions,
    wrapAdapter,
    collections,
    localization,
  }: TestAdapterOptions = {},
) => {
  const adapter = vercelPostgresAdapter({
    pool: { connectionString },
    push: false,
    disableCreateDatabase: true,
    transactionOptions,
  })
  const withSettings = transactionSettings
    ? withTransactionSettings(adapter, transactionSettings)
    : adapter

  return await buildConfig({
    collections,
    localization,
    db: wrapAdapter ? wrapAdapter(withSettings) : withSettings,
    secret: 'custard-kit-database-tests',
    telemetry: false,
    typescript: { autoGenerate: false },
  })
}

/**
 * Payload on the local test Postgres, with no collections of its own, no schema push and no
 * database creation: a real pool and real transactions for helpers that need no tables. Refuses a
 * host that is not local. A second instance in one test file needs its own `key`: `getPayload`
 * caches one instance per key.
 */
export const startTestPayload = async ({
  key,
  ...adapterOptions
}: TestAdapterOptions & { key?: string } = {}): Promise<BasePayload> => {
  if (!databaseUrl) throw new Error('database tests: no CUSTARD_KIT_TEST_DATABASE_URL')

  const url = new URL(databaseUrl)
  const local = localHosts.includes(url.hostname)

  if (!local) throw new Error(`database tests: "${url.hostname}" is not a local host`)

  console.info(`database tests: connecting to ${url.host}${url.pathname}`)

  return getPayload({
    config: await testConfig(databaseUrl, adapterOptions),
    disableOnInit: true,
    key,
  })
}

type Row = Record<string, unknown>

/** The value at a dotted path such as `version._status`. */
const valueAt = (row: unknown, path: string): unknown =>
  path.split('.').reduce<unknown>((value, key) => (isRecord(value) ? value[key] : undefined), row)

/**
 * Whether a row matches a `where` clause: `and`, `or`, and the `equals`, `not_equals`, `in`,
 * `not_in` and `exists` operators. Any other operator throws, so a test never passes on a filter
 * this ignored.
 */
const matches = (row: unknown, where: unknown): boolean => {
  if (!isRecord(where)) return true

  return Object.entries(where).every(([key, condition]) => {
    if (key === 'and') return Array.isArray(condition) && condition.every((c) => matches(row, c))
    if (key === 'or') return Array.isArray(condition) && condition.some((c) => matches(row, c))
    if (!isRecord(condition)) throw new Error(`storageless where: no operator for ${key}`)

    const value = valueAt(row, key)
    const present = value !== undefined && value !== null

    return Object.entries(condition).every(([operator, operand]) => {
      if (operator === 'equals') return value === operand
      if (operator === 'not_equals') return value !== operand
      if (operator === 'in') return Array.isArray(operand) && operand.includes(value)
      if (operator === 'not_in') return Array.isArray(operand) && !operand.includes(value)
      if (operator === 'exists') return present === (operand === true || operand === 'true')

      throw new Error(`storageless where: unsupported operator ${operator} on ${key}`)
    })
  })
}

const page = (docs: Row[], limit: unknown) => {
  const capped = typeof limit === 'number' && limit > 0 ? docs.slice(0, limit) : docs

  return {
    docs: capped,
    totalDocs: docs.length,
    limit: typeof limit === 'number' ? limit : 0,
    totalPages: 1,
    page: 1,
    pagingCounter: 1,
    hasPrevPage: false,
    hasNextPage: false,
    prevPage: null,
    nextPage: null,
  }
}

type FindArgs = { collection: string; where?: unknown; limit?: unknown }

/**
 * Payload on the real Postgres adapter with no connection. Documents and versions live in memory,
 * per collection, so every field hook and validation of `payload.create` and `payload.update`
 * runs: drafts, autosaves, trash, restore, unpublish and bulk updates included. `stored` holds each
 * document or version body in the order it would have been written. No transactions are opened.
 */
export const startStoragelessPayload = async ({
  key,
  collections,
  localization,
}: {
  key: string
  collections: CollectionConfig[]
  localization?: Config['localization']
}): Promise<{ payload: BasePayload; stored: Row[] }> => {
  const stored: Row[] = []
  const docs = new Map<string, Map<unknown, Row>>()
  const versions = new Map<string, Row[]>()
  let nextId = 1

  const write = (row: Row): Row => {
    stored.push(row)

    return row
  }

  const docsOf = (collection: string) => {
    const held = docs.get(collection) ?? new Map<unknown, Row>()

    docs.set(collection, held)

    return held
  }

  const versionsOf = (collection: string) => {
    const held = versions.get(collection) ?? []

    versions.set(collection, held)

    return held
  }

  // Newest first, as Payload's `-updatedAt` sort asks.
  const findVersions = ({ collection, where, limit }: FindArgs) =>
    page(
      versionsOf(collection)
        .filter((row) => matches(row, where))
        .reverse(),
      limit,
    )

  const wrapAdapter = (adapter: DatabaseAdapterObj): DatabaseAdapterObj => ({
    ...adapter,
    init: (args) =>
      Object.assign(adapter.init(args), {
        beginTransaction: async () => null,
        create: async ({ collection, data }: { collection: string; data: Row }) => {
          const doc = { ...write(data), id: nextId++ }

          docsOf(collection).set(doc.id, doc)

          return doc
        },
        find: async ({ collection, where, limit }: FindArgs) =>
          page(
            [...docsOf(collection).values()].filter((row) => matches(row, where)),
            limit,
          ),
        findOne: async ({ collection, where }: FindArgs) =>
          [...docsOf(collection).values()].find((row) => matches(row, where)) ?? null,
        updateOne: async ({
          collection,
          id,
          where,
          data,
        }: FindArgs & { id?: unknown; data: Row }) => {
          const held = docsOf(collection)
          const current =
            id === undefined ? [...held.values()].find((row) => matches(row, where)) : held.get(id)
          const doc = { ...current, ...write(data), id: current?.id ?? id }

          held.set(doc.id, doc)

          return doc
        },
        deleteMany: async ({ collection, where }: FindArgs) => {
          const held = docsOf(collection)

          for (const [id, row] of held) if (matches(row, where)) held.delete(id)
        },
        createVersion: async ({
          collectionSlug,
          parent,
          versionData,
          createdAt,
          updatedAt,
        }: {
          collectionSlug: string
          parent: unknown
          versionData: Row
          createdAt: string
          updatedAt: string
        }) => {
          const held = versionsOf(collectionSlug)

          for (const row of held) if (row.parent === parent) row.latest = false

          const row = {
            id: nextId++,
            parent,
            latest: true,
            createdAt,
            updatedAt,
            version: write(versionData),
          }

          held.push(row)

          return row
        },
        updateVersion: async ({
          collection,
          id,
          versionData,
        }: {
          collection: string
          id: unknown
          versionData: Row
        }) => {
          const row = versionsOf(collection).find((version) => version.id === id)

          if (row) row.version = write(versionData)

          return row ?? null
        },
        findVersions,
        // Each parent's latest version, read as the document it would publish.
        queryDrafts: async ({ collection, where, limit }: FindArgs) =>
          page(
            versionsOf(collection)
              .filter((row) => row.latest === true && isRecord(row.version))
              .map((row) => ({ ...(isRecord(row.version) ? row.version : {}), id: row.parent }))
              .filter((row) => matches(row, where)),
            limit,
          ),
        deleteVersions: async () => undefined,
      }),
  })

  const payload = await getPayload({
    config: await testConfig(undefined, { collections, localization, wrapAdapter }),
    disableDBConnect: true,
    disableOnInit: true,
    key,
  })

  return { payload, stored }
}
