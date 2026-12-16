import {
  commitTransaction,
  createLocalReq,
  initTransaction,
  killTransaction,
  type CollectionSlug,
  type Payload,
  type PayloadRequest,
} from 'payload'
import { isOpenSession, transactionEnded } from '../internal/open-session.js'
import { requestTransactionID } from './transaction-db.js'
import { hasDrizzleTransactions, withTransaction } from './transaction.js'

/**
 * Bulk-deletes rows AND their draft-version snapshots.
 *
 * `payload.db.deleteMany` removes a collection's own rows, plus whatever its FKs cascade, but not
 * its versions: a draft-enabled collection's `_<coll>_v.parent_id -> <coll>` FK is ON DELETE SET
 * NULL, so the version rows survive with a NULL parent and then surface in the admin's draft-aware
 * `join` fields as phantom relations to a doc that no longer exists.
 *
 * Only for the raw DB path - a cascade's bulk delete, a migration or a script - where no hooks
 * fire; `payload.delete` already purges a doc's versions itself. Versions go first, then the main
 * rows, both in one `withTransaction` transaction: the caller's when `req` holds an open one (its
 * owner commits or rolls it back), otherwise one of its own that commits once both deletes land.
 * On Postgres it throws, committing nothing, when either delete fails, when a statement failed
 * even though the adapter caught it, and when the COMMIT fails.
 *
 * Without drizzle transactions (any other adapter, such as MongoDB's or SQLite's) both deletes run
 * in Payload's own transaction instead (`initTransaction`): the caller's when `req` holds one, else
 * one begun here, committed once both land and rolled back when either fails. A failed COMMIT
 * there is reported or not as the adapter's `commitTransaction` does; SQLite's swallows it. An
 * adapter with transactions off runs them one after the other.
 *
 * On every adapter it throws, deleting nothing, when `req` names a transaction that has ended, and
 * a request holding no string or number id (Payload's `{}` included) gets a transaction of its own.
 * On a version-free collection this is exactly `db.deleteMany`.
 */
export const deleteManyWithVersions = async ({
  payload,
  collection,
  ids,
  req,
}: {
  payload: Payload
  collection: CollectionSlug
  ids: (number | string)[]
  req?: PayloadRequest
}): Promise<void> => {
  if (ids.length === 0) return

  const purge = async (on: Partial<PayloadRequest>) => {
    if (payload.collections[collection]?.config.versions)
      await payload.db.deleteVersions({ collection, where: { parent: { in: ids } }, req: on })

    await payload.db.deleteMany({ collection, where: { id: { in: ids } }, req: on })
  }

  if (hasDrizzleTransactions(payload)) return await withTransaction(payload, purge, { req })

  const callerTransactionID = await requestTransactionID(req)

  if (callerTransactionID !== null && !isOpenSession(payload, callerTransactionID))
    throw transactionEnded()

  // A request of its own: createLocalReq hands back the caller's request itself, and
  // initTransaction writes its pending id onto whatever it is given, where a concurrent call
  // sharing the caller's request would take it for the caller's. It carries the caller's id only
  // once normalised, as initTransaction takes any truthy id, `{}` included, for the caller's.
  const local = await createLocalReq(
    { user: req?.user ?? undefined, locale: req?.locale ?? undefined },
    payload,
  )

  if (callerTransactionID !== null) local.transactionID = callerTransactionID

  const owned = await initTransaction(local)

  try {
    await purge(local)
  } catch (error) {
    if (owned) await killTransaction(local)

    throw error
  }

  if (owned) await commitTransaction(local)
}
