import type { BasePayload, PayloadRequest } from 'payload'
import type { BasePostgresAdapter } from '@payloadcms/drizzle/postgres'
import { isEndedTransactionID, transactionEnded } from '../internal/open-session.js'

// Every Payload Postgres adapter augments core's `DatabaseAdapter` with `drizzle` and `sessions`,
// and the augmentation only loads if the adapter is imported. This package must not depend on one,
// so it borrows the declaration from a devDependency to compile: a consumer's own adapter supplies
// the identical augmentation in their build, whichever Postgres adapter that is.
import type {} from '@payloadcms/db-vercel-postgres'

/** The drizzle handle bound to one open transaction session. */
export type SessionDb = BasePostgresAdapter['sessions'][string]['db']

const isTransactionID = (value: unknown): value is number | string =>
  typeof value === 'string' || typeof value === 'number'

/**
 * The transaction id a request holds, awaited: a string or a number, else null. Anything else is no
 * transaction, the `{}` included that Payload's population loader writes back onto a request whose
 * id was a promise (its cache keys are JSON, and a promise serialises as `{}`), as it is with
 * transactions off.
 */
export const requestTransactionID = async (
  req: Partial<PayloadRequest> | undefined,
): Promise<number | string | null> => {
  const id: unknown = await req?.transactionID

  return isTransactionID(id) ? id : null
}

/**
 * The raw-SQL handle for an open Payload transaction, so a statement commits or rolls back with the
 * local-API writes on the same `transactionID`. Without one, the pooled root handle - a statement
 * there runs in autocommit.
 *
 * Throws a 503 `APIError` for the id of a transaction `withTransaction` has closed (the last 10,000
 * of them), which would otherwise fall back to the pool.
 *
 * Payload core erases `sessions[id].db` to `unknown` (it doesn't know the ORM); the adapter's own
 * declaration is the real type, so the assertion is to that rather than a hand-rolled shape.
 */
export const transactionDb = (
  payload: BasePayload,
  transactionID?: number | string | null,
): SessionDb | BasePayload['db']['drizzle'] => {
  if (isEndedTransactionID(transactionID)) throw transactionEnded()

  const session = isTransactionID(transactionID) ? payload.db.sessions?.[transactionID] : undefined

  return session ? (session.db as SessionDb) : payload.db.drizzle
}
