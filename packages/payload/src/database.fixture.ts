import { vercelPostgresAdapter } from '@payloadcms/db-vercel-postgres'
import { type BasePayload, buildConfig, getPayload } from 'payload'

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

/**
 * A sanitised config with no collections, on a Postgres adapter that connects only once
 * `getPayload` initialises it: what `createLocalReq` reads, for a test that fakes the database.
 */
export const testConfig = async (connectionString = 'postgres://localhost/unused') =>
  await buildConfig({
    db: vercelPostgresAdapter({
      pool: { connectionString },
      push: false,
      disableCreateDatabase: true,
    }),
    secret: 'custard-kit-database-tests',
    telemetry: false,
    typescript: { autoGenerate: false },
  })

/**
 * Payload on the local test Postgres, with no collections of its own, no schema push and no
 * database creation: a real pool and real transactions for helpers that need no tables. Refuses a
 * host that is not local.
 */
export const startTestPayload = async (): Promise<BasePayload> => {
  if (!databaseUrl) throw new Error('database tests: no CUSTARD_KIT_TEST_DATABASE_URL')

  const url = new URL(databaseUrl)
  const local = localHosts.includes(url.hostname)

  if (!local) throw new Error(`database tests: "${url.hostname}" is not a local host`)

  console.info(`database tests: connecting to ${url.host}${url.pathname}`)

  return getPayload({ config: await testConfig(databaseUrl), disableOnInit: true })
}
