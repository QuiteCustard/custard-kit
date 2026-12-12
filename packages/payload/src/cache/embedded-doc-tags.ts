import type { CollectionSlug } from 'payload'

/**
 * Where a read's populated docs sit, as a dotted field path to the collection they belong to:
 * `{ team: 'teams', 'hero.image': 'media' }`. A path steps through arrays and join `docs`.
 */
export type EmbeddedTags = Record<string, CollectionSlug>

const joinDocs = (value: unknown): unknown =>
  typeof value === 'object' &&
  value !== null &&
  !Array.isArray(value) &&
  'docs' in value &&
  Array.isArray(value.docs)
    ? value.docs
    : value

const fieldOf = (value: object, field: string): unknown =>
  Object.getOwnPropertyDescriptor(value, field)?.value

const valuesAt = (value: unknown, path: string[]): unknown[] => {
  if (Array.isArray(value)) return value.flatMap((item) => valuesAt(item, path))
  if (path.length === 0) return [value]
  if (typeof value !== 'object' || value === null) return []

  const [field, ...rest] = path

  return valuesAt(joinDocs(fieldOf(value, field)), rest)
}

const docId = (value: unknown): (number | string)[] => {
  if (typeof value !== 'object' || value === null || !('id' in value)) return []

  const { id } = value

  return typeof id === 'number' || typeof id === 'string' ? [id] : []
}

/**
 * `<collection>_<id>` for every populated doc at the given paths: the tag a collection's revalidate
 * hook fires on a save. Always the id, never the slug. A relation still held as a bare id embeds
 * nothing and gets no tag.
 */
export const embeddedDocTags = (docs: readonly unknown[], embedded: EmbeddedTags): string[] => [
  ...new Set(
    Object.entries(embedded).flatMap(([path, collection]) =>
      valuesAt(docs, path.split('.')).flatMap((value) =>
        docId(value).map((id) => `${collection}_${id}`),
      ),
    ),
  ),
]
