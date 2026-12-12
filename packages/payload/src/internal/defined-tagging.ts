import type { CacheTagging } from '../cache/collection-by-where.js'

/**
 * The tagging options the caller set, with every unset one left out rather than passed as
 * `undefined`: a `'use cache'` key derives from the serialised args, and a key present as
 * `undefined` is part of it.
 */
export const definedTagging = ({
  tags,
  tagDocsBy,
  emptyFallback,
  tagEmbedded,
}: CacheTagging): CacheTagging => ({
  ...(tags !== undefined && { tags }),
  ...(tagDocsBy !== undefined && { tagDocsBy }),
  ...(emptyFallback !== undefined && { emptyFallback }),
  ...(tagEmbedded !== undefined && { tagEmbedded }),
})
