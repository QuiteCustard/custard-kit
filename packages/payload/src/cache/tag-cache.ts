import { cacheTag } from 'next/cache.js'

// Next keeps the first 128 tags of one `cacheTag` call and drops the rest, so a long list goes in
// as several calls.
const tagsPerCall = 128

/** Tags the enclosing `'use cache'` entry with every one of `tags`, however many. */
export const tagCache = (tags: Iterable<string>): void => {
  const list = [...new Set(tags)]

  for (let start = 0; start < list.length; start += tagsPerCall)
    cacheTag(...list.slice(start, start + tagsPerCall))
}
