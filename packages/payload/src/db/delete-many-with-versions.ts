import type { CollectionSlug, Payload, PayloadRequest } from 'payload'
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
 * Throws, committing nothing, when either delete fails, when a statement failed even though the
 * adapter caught it, when the COMMIT fails, and when `req` names a transaction that has ended.
 * Without drizzle transactions (a non-Postgres adapter) both deletes run on `req` as they are. On a
 * version-free collection this is exactly `db.deleteMany`.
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

  if (!hasDrizzleTransactions(payload)) return await purge(req ?? { payload })

  await withTransaction(payload, purge, { req })
}
