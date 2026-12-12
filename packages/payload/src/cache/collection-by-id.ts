import {
  CollectionSlug,
  DefaultDocumentIDType,
  TransformCollectionWithSelect,
  TypedCollectionSelect,
  TypedLocale,
} from 'payload'
import { cacheTag, cacheLife } from 'next/cache.js'
import { sitePayload } from './site-payload.js'

type SelectFromCollectionSlug<TSlug extends CollectionSlug> = TypedCollectionSelect[TSlug]

// Stated, not inferred: an inferred return type is resolved when the kit builds, against Payload
// with no generated collection types, and the declaration file would hand every site generic docs.
type FoundDoc<TSlug extends CollectionSlug> = Promise<TransformCollectionWithSelect<
  TSlug,
  SelectFromCollectionSlug<TSlug>
> | null>

export type CollectionByID<TSlug extends CollectionSlug> = {
  collection: TSlug
  id: DefaultDocumentIDType
  select?: SelectFromCollectionSlug<TSlug>
  depth?: number
  draft?: boolean
  overrideAccess?: boolean
  /**
   * Off by default: a missing or access-filtered doc resolves to null, as for a renderer resolving a
   * reference it holds by id, where a target that is gone is a dropped link or image. Pass `false`
   * to have the read throw Payload's NotFound instead.
   */
  disableErrors?: boolean
  // Pass ONLY for reads that surface localised fields: it rides through the args into the cached
  // variant's cache key. Omitted = default locale.
  locale?: TypedLocale
}

/** `payload.findByID` through the site's instance (`setSiteConfig`), at depth 1 unless told otherwise. */
export const collectionByID = async <T extends CollectionSlug>({
  collection,
  id,
  select,
  depth,
  draft,
  overrideAccess,
  disableErrors,
  locale,
}: CollectionByID<T>): FoundDoc<T> => {
  const payload = await sitePayload()
  const options = { collection, id, select, depth: depth ?? 1, draft, overrideAccess, locale }

  // Two literal calls rather than one with a `boolean` flag: Payload types the result off the
  // flag's literal, and a `boolean` collapses to the non-null shape.
  const doc =
    disableErrors === false
      ? await payload.findByID({ ...options, disableErrors: false })
      : await payload.findByID({ ...options, disableErrors: true })

  if (doc === null) payload.logger.warn({ collection, id }, 'referenced document is missing')

  return doc
}

/** Cached `collectionByID`, tagged `<collection>_<id>`. The args form the cache key. */
export const cachedCollectionByID = async <T extends CollectionSlug>(
  args: CollectionByID<T>,
): FoundDoc<T> => {
  'use cache'

  cacheTag(`${args.collection}_${args.id}`)
  cacheLife('max')

  return collectionByID(args)
}
