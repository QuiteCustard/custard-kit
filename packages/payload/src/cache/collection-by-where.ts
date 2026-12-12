import {
  CollectionSlug,
  JoinQuery,
  PaginatedDocs,
  PopulateType,
  Sort,
  TransformCollectionWithSelect,
  TypedCollectionSelect,
  TypedLocale,
  Where,
} from 'payload'
import { cacheTag, cacheLife } from 'next/cache.js'
import { embeddedDocTags, type EmbeddedTags } from './embedded-doc-tags.js'
import { sitePayload } from './site-payload.js'
import { tagCache } from './tag-cache.js'

type SelectFromCollectionSlug<TSlug extends CollectionSlug> = TypedCollectionSelect[TSlug]

// Stated, not inferred: an inferred return type is resolved when the kit builds, against Payload
// with no generated collection types, and the declaration file would hand every site generic docs.
type FoundDocs<TSlug extends CollectionSlug> = Promise<
  PaginatedDocs<TransformCollectionWithSelect<TSlug, SelectFromCollectionSlug<TSlug>>>
>

export type CollectionByWhere<TSlug extends CollectionSlug> = {
  collection: TSlug
  limit?: number
  page?: number
  pagination?: boolean
  where?: Where
  select?: SelectFromCollectionSlug<TSlug>
  depth?: number
  sort?: Sort
  draft?: boolean
  overrideAccess?: boolean
  // Per-join options (where/limit/sort). A join is a query in its own right, run under the parent
  // read's access, so the joined collection's own read rule filters it only while the parent
  // enforces. A bypassing read states that filter here instead.
  joins?: JoinQuery<TSlug>
  // Which fields come back on POPULATED docs, keyed by the populated collection's slug. Without it a
  // depth>0 read returns every field of every relation it touches.
  populate?: PopulateType
  // Pass ONLY for reads that surface localised fields: it rides through the args into the cached
  // variants' cache key, so on unlocalised reads it forks identical entries per locale. Omitted =
  // default locale.
  locale?: TypedLocale
}

/** How a cached read is tagged. */
export type CacheTagging = {
  tags?: string[]
  tagDocsBy?: 'id' | 'slug'
  emptyFallback?: boolean
  tagEmbedded?: EmbeddedTags
}

/** `payload.find` through the site's instance (`setSiteConfig`), at depth 1 unless told otherwise. */
export const collectionByWhere = async <T extends CollectionSlug>({
  collection,
  limit,
  page,
  pagination,
  where,
  select,
  depth,
  sort,
  draft,
  overrideAccess,
  joins,
  populate,
  locale,
}: CollectionByWhere<T>): FoundDocs<T> => {
  const payload = await sitePayload()

  return payload.find({
    collection,
    where,
    page,
    limit,
    select,
    pagination,
    depth: depth ?? 1,
    sort,
    draft,
    overrideAccess,
    joins,
    populate,
    locale,
  })
}

/**
 * Cached `collectionByWhere`. The query args form the cache key.
 *
 * `tags` is the whole truth: nothing is attached implicitly, so a read that wants the bare
 * collection tag names it (`tags: ['posts']`). List reads generally do, since membership changes
 * can't be expressed per doc. Detail and nested reads generally don't: at prerender every executed
 * read's tags attach to the page shell, so a bare tag on a nested read purges every shell that ran
 * it.
 *
 * `tagDocsBy` tags each returned doc `<collection>_<id|slug>` after the query, for reads whose
 * members are only known then. It covers edits to the returned docs only; membership changes need a
 * tag the caller passes. A by-slug detail read passes `tagDocsBy: 'id'` with `limit: 1`, so the
 * id-keyed revalidate hooks reach it (slugs are unique only within a parent). A read that finds
 * nothing has no per-doc tags, so it takes the bare collection tag, which create paths fire;
 * `emptyFallback: false` leaves that off a read whose `tags` already fire when a matching doc
 * appears.
 *
 * `tagEmbedded` maps a dotted field path to the collection of the docs populated there, and each
 * one gets `<collection>_<id>` (see `embeddedDocTags`). Without it a populated doc stays as cached
 * until this entry's own tags fire. The tags sit on this entry: a nested entry's tags reach the
 * render around it, but purging them re-runs that render against this entry, which is still a hit.
 */
export const cachedCollectionByWhere = async <T extends CollectionSlug>({
  tags = [],
  tagDocsBy,
  emptyFallback = true,
  tagEmbedded,
  ...args
}: CollectionByWhere<T> & CacheTagging): FoundDocs<T> => {
  'use cache'

  tagCache(tags)
  cacheLife('max')
  const result = await collectionByWhere(args)

  if (tagDocsBy) {
    const docTags = result.docs.flatMap((doc) => {
      // `slug` is narrowed with `in` because not every collection has one; `id` is universal.
      const key = tagDocsBy === 'slug' ? ('slug' in doc ? doc.slug : null) : doc.id

      return typeof key === 'string' || typeof key === 'number' ? [`${args.collection}_${key}`] : []
    })

    if (docTags.length > 0) tagCache(docTags)
    else if (emptyFallback) cacheTag(args.collection)
  }

  if (tagEmbedded) tagCache(embeddedDocTags(result.docs, tagEmbedded))

  return result
}

/**
 * The draft/published policy for every preview-capable detail read. Draft mode reads live
 * (uncached) so unpublished versions resolve; otherwise the read goes through the cache, with
 * `draft` stripped so the cache key is the same for every caller.
 *
 * Neither branch enforces access, so every caller states its own filter, guarded by `!draft` (a
 * published clause, say). A cache scope has no user, and a collection that gives anonymous readers
 * nothing returns no rows to an enforced read.
 */
export const draftAwareCollectionByWhere = async <T extends CollectionSlug>({
  draft = false,
  tags,
  tagDocsBy,
  emptyFallback,
  tagEmbedded,
  ...args
}: CollectionByWhere<T> & CacheTagging): FoundDocs<T> =>
  draft
    ? // The tagging options are destructured out of `args`: this branch spreads straight into
      // payload.find, where an unknown key would leak into the call.
      collectionByWhere({ ...args, draft: true })
    : cachedCollectionByWhere({
        ...args,
        tags,
        // Conditional spreads: the `use cache` key derives from the serialised args, and a key
        // passed as `undefined` is part of them.
        ...(tagDocsBy !== undefined && { tagDocsBy }),
        ...(emptyFallback !== undefined && { emptyFallback }),
        ...(tagEmbedded !== undefined && { tagEmbedded }),
      })
