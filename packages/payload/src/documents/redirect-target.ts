import { isRecord } from '@quitecustard/core/utils/is-record'

/** The stored reference of a `@payloadcms/plugin-redirects` row: a document, or its id at depth 0. */
export type RedirectReference = { relationTo: string; value: unknown }

/** What a redirect row sends a visitor to. */
export type FollowedTarget =
  { kind: 'reference'; reference: RedirectReference } | { kind: 'url'; url: string }

const nonEmpty = (value: unknown): value is string => typeof value === 'string' && value !== ''

/**
 * Where a `@payloadcms/plugin-redirects` row sends a visitor: the target its `to.type` names. The
 * admin form keeps the URL or the reference its type hides, so only the named one counts. A row
 * with no type follows its URL when it has one, else its reference. Null when the named target is
 * empty, or the type is one the plugin doesn't write.
 *
 * `row` is the redirect document, or anything shaped `{ to }` such as a hook's merged data.
 */
export const redirectTarget = (row: unknown): FollowedTarget | null => {
  const to = isRecord(row) ? row.to : undefined

  if (!isRecord(to)) return null

  const { reference, type, url } = to
  const untyped = type == null || type === ''
  const followsUrl = type === 'custom' || (untyped && nonEmpty(url))

  if (followsUrl) return nonEmpty(url) ? { kind: 'url', url } : null

  if (!untyped && type !== 'reference') return null

  if (!isRecord(reference) || !nonEmpty(reference.relationTo)) return null

  return {
    kind: 'reference',
    reference: { relationTo: reference.relationTo, value: reference.value },
  }
}

/** The document a redirect row sends a visitor to, or null when it follows a URL or nothing. */
export const redirectReference = (row: unknown): RedirectReference | null => {
  const target = redirectTarget(row)

  return target?.kind === 'reference' ? target.reference : null
}

/**
 * The Postgres condition, on the `redirects` row aliased `alias`, that holds when the row follows
 * its reference: `redirectReference` for a raw query that joins `redirects_rels`. It reads the
 * columns the plugin's `to` group stores, `to_type` and `to_url`. `to_type` is a Postgres enum,
 * which rejects a comparison with `''`, so it is read as text. `alias` is spliced into the SQL, so
 * anything but a bare identifier throws.
 */
export const followsReferenceSql = (alias: string): string => {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(alias)) throw new Error(`Not an SQL alias: ${alias}`)

  return `(${alias}.to_type::text = 'reference' OR (COALESCE(${alias}.to_type::text, '') = '' AND COALESCE(${alias}.to_url, '') = ''))`
}
