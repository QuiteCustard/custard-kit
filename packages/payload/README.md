# @quitecustard/payload

Helpers generic over any Payload v3 project. One module per file — no barrels:

```ts
import { relId } from '@quitecustard/payload/documents/resolve-ref'
import { transactionDb } from '@quitecustard/payload/db/transaction-db'
```

## Install

```
pnpm add @quitecustard/payload
```

Every module is a subpath export, so TypeScript needs `moduleResolution` set to `bundler`,
`node16` or `nodenext` — the legacy `node` resolution can't see subpath exports at all.

Peer dependencies: `payload` (required), `@payloadcms/drizzle` + `drizzle-orm`, `next`, and
`@payloadcms/ui` + `react` (optional — only some modules touch them; the last two only `admin/`). Payload's module augmentation means a consumer's generated types
flow through the `CollectionSlug`-generic helpers automatically.

## Contents

Every module is one subpath: `@quitecustard/payload/<folder>/<module>`. There are no barrels, so
the list below doubles as the import paths. Each export carries JSDoc, which is what your editor
shows on hover — this page is the map, not the reference.

### `documents/` — reading what Payload hands back

- `resolve-ref` — `relId` / `relDoc` / `relDocs` / `firstRelDoc` / `relIds` / `relName` /
  `resolveMedia`: relation narrowing without casts, tolerant of populate depth. Ids are typed as
  Payload's `DefaultDocumentIDType`, so they are `number` or `string` to match your generated types
- `locale-record` — flattens a `locale: 'all'` read into `Partial<Record<Locale, string>>`
- `published-where` — the published clause, stated once so a bypassing read and the access rule
  cannot drift apart
- `redirect-target` — `redirectTarget(row)`: where a `@payloadcms/plugin-redirects` row sends a
  visitor, `{ kind: 'reference', reference }` or `{ kind: 'url', url }`, from the target `to.type`
  names (the URL only on a row without a type, when it has one). `redirectReference(row)` returns
  just the document, and `followsReferenceSql(alias)` is the same rule as a Postgres condition on
  `to_type` and `to_url`, for raw queries that join `redirects_rels`
- `collection-versions` — `draftVersions(maxPerDoc?)`: the autosave + schedulePublish shape
- `lexical-plain-text` — `lexicalPlainText` / `lexicalNodeText`: a rich text value as plain text,
  one block per line, for search indexes and excerpts

### `cache/` — cached reads for Next's `'use cache'`

- `site-payload` — `setSiteConfig` / `sitePayload`: hands the kit the site's Payload config once, for
  reads that run where no Payload instance can be passed in. Call `setSiteConfig(config)` in the
  Payload config, and import the config from `register()` in `instrumentation.ts` (its Node branch)
  so every server process has it: route handlers and OG images load no layout
- `collection-by-where` — `collectionByWhere` (uncached `find` at depth 1), `cachedCollectionByWhere`
  (tagged by `tags`, `tagDocsBy`, `emptyFallback` and `tagEmbedded`; nothing is attached implicitly)
  and `draftAwareCollectionByWhere` (live in draft mode, cached otherwise; neither branch enforces
  access, so every caller states its own filter)
- `collection-by-id` — `collectionByID` (uncached `findByID` at depth 1; a missing doc is null unless
  `disableErrors: false`) and `cachedCollectionByID` (tagged `<collection>_<id>`)
- `embedded-doc-tags` — `embeddedDocTags`: `<collection>_<id>` for the docs populated at dotted paths,
  through arrays and join `docs`
- `tag-cache` — `tagCache`: tags the enclosing cache entry with any number of tags, past Next's 128
  per `cacheTag` call

### `access/`

- `anyone` — `anyone` / `anyoneFieldLevel` / `nobody`
- `role-gate` — `hasRole` / `roleGate` / `roleGateFieldLevel`: the mechanism for reading a role off
  a caller. Which roles exist, and what each one may do, stays in the consuming project.
- `self-access` — `isSameUser` / `isSelfFieldLevel` / `selfOrAdminFieldLevel`, across Payload's
  three field-access argument shapes; takes a `getUserId` resolver for a project with more than one
  auth collection

### `auth/` — sessions outside Payload's own login

- `strategy-user` — `strategyUser(payload, headers)`: who a request's headers sign in as, through
  Payload's auth strategies, without working out every collection's permissions as `payload.auth()`
  does. Returns `TypedUser | null`, so the user is the site's generated type
- `set-auth-cookie` — `setAuthCookie({auth, cookiePrefix, token})`: writes the session cookie into
  Next's cookie store with every flag from the auth collection's config, as Payload's `login` does.
  Needs `next`

### `admin/` — client components for Payload's admin

Referenced by import path from a field's `admin.components`, as Payload's import map resolves them
(`@quitecustard/payload/admin/<module>#<Export>`). Run `payload generate:importmap` once after
adding one. Needs the `@payloadcms/ui` and `react` peers.

- `colour-picker` — `ColourPicker`: the browser's colour input over a text field, with the value
  shown beside it and a Clear button. Stays empty until a colour is picked, so an empty value can
  mean "use the default". No transparency: keep an `rgba(…)` field as plain text.

### `fields/` — field and admin-config factories

The colour fields render `admin/colour-picker` unless given another component's path. The phone
and height fields take their component's import path as a **required** parameter — pass your own.
Each is a factory, never a shared constant: `buildConfig` sanitises field objects in place, so two
collections must not receive one.

- `link-field` — polymorphic link (internal reference, custom URL, optional static route, dropdown,
  in-page anchor, phone, email); each type appears only if its collection or component was supplied
- `hero-field` — the image/video/poster banner group, parameterised on the two upload collections
- `owner-field` — a relationship auto-stamped to the creating user, refused on update by field-level
  access rather than by `admin.readOnly`, which Payload never consults on a write
- `seo-tab` — over `@payloadcms/plugin-seo`'s field factories
- `link-url` — `validateLinkField`: the link protocol allowlist as a field's `validate`, which
  also asks for a link when the field is `required` and empty or only spaces
- `social-url` — `normaliseSocialUrl` (bare host → `https://…`) plus `validateSocialUrl`
- `colour-options-field` — a preset or custom colour. From 0.9.0 the custom value is stored
  trimmed and must be one hex, `rgb()`, `rgba()`, `hsl()`, `hsla()` or `oklch()` colour (core's
  `utils/css-colour`). Anything else is refused with "Enter a colour as a hex code, such as
  #1a2b3c, or as rgb(), hsl() or oklch()", on draft saves, autosaves and `locale: 'all'` writes
  too. A colour stored before 0.9.0 is kept through saves that leave it unchanged, such as trash,
  restore and unpublish. Render it through `cssColour` as well: a row written past field
  validation reaches the page unchecked
- `colour-picker-field`, `phone-field`, `height-field`, `size-field`,
  `spacing-select-field`, `layout-fields`, `media-content-fields`

### `db/` — raw SQL, transactions and bulk operations

Postgres only (an adapter whose `name` is `'postgres'`; SQLite's drizzle adapter does not
count), and the only folder needing the `@payloadcms/drizzle` + `drizzle-orm` peers.

- `transaction` — `withTransaction(payload, work, {req, retryTransient, retryDeadline})`: runs
  `work` in one transaction on a view of the caller's request (headers, method, user, context;
  the view keeps its top-level properties to itself, while the objects under them, such as `user`,
  `context` and `query`, stay the caller's), or in the caller's transaction when `req` holds one.
  A transaction of its own opens with the adapter's `transactionOptions` (isolation level), as
  Payload's own do, then sets a savepoint under a random name and reads when the transaction
  started. Throws instead of reporting success when a statement inside `work` failed and was
  caught (Postgres rolls that back at COMMIT without an error), including one `work` left running
  when it returned. Only the block that opened the savepoint holds it, and a block `work` opens
  starts later, so releasing the savepoint at the close, or rolling back to it after a failure,
  and reading the start again tells whether `work` ended the block with a COMMIT, ROLLBACK, END or
  PREPARE TRANSACTION of its own, chained or followed by a BEGIN: then it throws, what that
  committed stays, and it never reruns. The check reads no SQL, so it holds however the statement
  reached the connection, and `work`'s own savepoints, a stray BEGIN (a Postgres warning) and a
  RESET ALL leave the block as it was. When the connection closes under the transaction, it
  throws and never reruns, as whether `work` ended the block can't be read. `work` that joins a
  caller's transaction gets no savepoint of its own: a COMMIT it sends there is caught by a
  `withTransaction` owner's close, and goes unnoticed in a transaction Payload began. `work` runs
  inside the savepoint's subtransaction: its first write takes a subtransaction id as well as the
  transaction's, and Postgres refuses `SET TRANSACTION` there for a change of isolation level and
  for `[NOT] DEFERRABLE` (25001), so the isolation level comes from `transactionOptions`. Once
  `work` settles, the transaction takes nothing more from it: every await of the request's
  transaction and every statement on a handle taken from it (`transactionDb`'s result, the
  adapter's session, a query builder, a prepared query) throws a 503 (as the `cause` of drizzle's
  query error), so a late statement never autocommits on the pool, runs inside the next request's
  transaction on the same connection, or lands between the close and the COMMIT. That refusal only
  catches mistakes and decides nothing about reruns: code that digs the driver's client out of the
  connection or the pool gets past it, and a literal `commit` or `rollback` that `work` sends after
  returning can take drizzle's closing answer, so a committed transaction is reported as failed.
  While it holds the connection, `withTransaction` takes the client's `'error'` events, so a
  closed connection fails the transaction instead of the process. `retryTransient` reruns database-only `work` on a refused
  lock wait (55P03), a deadlock (40P01) or a serialisation failure (40001) for up to 30s, also when
  `work` caught it. `hasDrizzleTransactions(payload)` says whether the adapter can run it.
  `withTransactionSettings(adapter, { lock_timeout: '10s' })` wraps the site's database adapter so
  every transaction begins with those settings as `SET LOCAL`s: Payload's own `beginTransaction`
  (whose transaction can still open with `SET TRANSACTION`) and every `withTransaction`, and so
  the advisory locks, the sync lock and `deleteManyWithVersions`. A list-valued parameter takes
  an array (`{ search_path: ['app', 'public'] }`) of exact, case-sensitive names (`['PUBLIC']`
  doesn't name the `public` schema); a comma-separated string for one is refused. A joined
  caller's transaction is left as its owner set it.
  Wrapping twice applies both sets (the outer wins a shared name), and another wrapper may spread
  the adapter instance. A `lock_timeout` is what gives `retryTransient` a 55P03 to rerun
- `transaction-db` — the drizzle handle bound to an open transaction, so raw SQL commits with the
  local-API writes around it instead of running on a separate connection, and
  `requestTransactionID(req)`: the request's id awaited, or null for anything that is not a string
  or number (the `{}` Payload's population loader can leave there included)
- `sessions` — `appendUserSession`: a race-safe INSERT onto an auth collection's session array
- `advisory-lock` — Postgres advisory locks on a named key (`team-record:12`):
  `holdAdvisoryLock(payload, transactionID, key)` on the caller's transaction,
  `withAdvisoryLock(payload, key, run)` in a `withTransaction` transaction of its own that retries
  a busy lock and is handed to `run(transactionID, req)`: pass `req` to every Local API call to keep
  `run`'s work on the lock's connection (a request built around `transactionID` loses it to
  Payload's rollback on the first Local API error, and the next write escapes the lock);
  `await transactionID` gives `transactionDb` its plain id,
  `withAdvisoryLocks(payload, keys, run)`, the same for a set of keys taken in sorted order, and
  `advisoryLockSql(key)` for a raw drizzle transaction
- `sync-lock` — `createSyncLock({slug, table, staleMs})`: single-flight locking for a long job, as a
  conditional UPDATE rather than a read-then-write
- `orphan-cleanup` — `findDeletableIds`, with guard rails that refuse rather than return everything,
  and `fkTablesReferencing`, the foreign-key reflection it is built on
- `delete-many-with-versions` — bulk delete that also purges the version snapshots the FK leaves behind,
  both in one `withTransaction` transaction (the caller's when `req` holds one); on an adapter
  without drizzle transactions (MongoDB), in Payload's own transaction instead. Either way a `req`
  naming a transaction that has ended is refused
- `sql-result` — `resultRows` / `rowCount` across driver response shapes
- `external-ref` — provenance fields plus the partial-unique index that lets an importer upsert on
  `(source, id)` instead of duplicating docs on every run, and per-parent slug uniqueness for
  nested trees

### `errors/`

- `field-errors` — the one reader for Payload's per-field error messages
- `is-duplicate-error` — detects a unique-constraint violation in both shapes Payload surfaces it in
- `public-error` — a message safe to show a user, or a fallback for anything that could leak internals

### `operations/` — write-path and job helpers

- `publish-transition` — autosave-vs-unpublish disambiguation, cheap and exact variants. The exact
  one reads the published row and never trusts the request's query flags
- `suppress-context` — ref-counted `req.context` flags, safe under a bulk operation's shared context
- `after-response` — defer non-critical work past the response, falling back to inline outside a request
- `run-queued-jobs` — drains the Payload job queue, which nothing else does
- `upsert-redirect` — points an old address at a document by reference in a
  `@payloadcms/plugin-redirects` collection, never redirecting a live address to itself. A row it
  repoints loses its custom URL, so it holds one target, and it reads a row's target through
  `redirectReference`; and
  `claimRedirectPath`, which clears every redirect out of an address a page now answers on
- `redirect-on-slug-change` — `redirectOnSlugChange({path, hasPage, skip, redirects})`: an
  afterChange hook that keeps a page's old address alive when its document's slug changes
- `unique-slug`, `unique-username` — collision-free values, each candidate checked exactly.
  `resolveUniqueUsername` takes an `isTaken` hook for a name that is unavailable for a reason the
  collection cannot see
- `accent-colour-hook` — `accentColourHook({field, source, extract})`: an afterChange hook that
  keeps a colour field in step with the document's picture, deferred past the response. The decode
  is the caller's `extract`. Outside a Next request (a script, a seed) it runs inline on the save's
  own `req`, since the save's open transaction holds the document's row.

`src/internal/` holds implementation detail and is not importable: `"./internal/*": null` sits ahead
of the wildcard in `exports`.

## Import provenance — `external-ref`

For a collection whose docs can arrive from an external platform as well as being typed by hand: a
product catalogue synced from Stripe or Shopify, a post archive migrated from WordPress or an RSS
feed, an events listing pulled from a ticketing API, a tournament tree imported from a bracket
service.

The doc records which platform it came from and that platform's own id, so the importer upserts on
the pair — a second run corrects the docs it already created instead of creating a duplicate of
each. Hand-made docs set neither field, and no import touches them.

```ts
import {
  externalRefFields,
  externalRefIndex,
  slugPerParentIndex,
} from '@quitecustard/payload/db/external-ref'

export const lessons: CollectionConfig = {
  slug: 'lessons',
  fields: [
    // …your fields
    ...externalRefFields([{ label: 'Stripe', value: 'stripe' }]),
  ],
}

export const lessonsImportIndex = externalRefIndex({ table: 'lessons', prefix: 'lessons' })
export const lessonsSlugIndex = slugPerParentIndex({
  table: 'lessons',
  parent: 'module',
  prefix: 'lessons',
})
```

```ts
// payload.config.ts
db: postgresAdapter({ afterSchemaInit: [lessonsImportIndex, lessonsSlugIndex] })
```

Two hooks, because they answer to different needs and a collection rarely wants both:

- `externalRefIndex` — unique `(externalSource, externalRef)`, partial to imported rows. This is
  what makes the upsert safe under concurrency: without it, two overlapping import runs both find no
  doc for a source id and both create one. Only for a collection carrying `externalRefFields`, since
  it indexes those columns.
- `slugPerParentIndex` — unique `(parent, slug)`. Nothing to do with imports: it's for a tree whose
  slugs legitimately repeat across parents — `getting-started` under every docs section, `lesson-1`
  under every module — and whose lookups always AND on the parent.

Payload's `afterSchemaInit` hooks compose, each wrapping the previous config builder rather than
replacing it, so registering both on one table is safe.

## Contracts to know

- `sync-lock` — `createSyncLock()` expects a global with `isRunning`, `startedBy` and `startedAt`
  fields, defaulting to slug `sync-lock` on table `sync_lock`; pass `{ slug, table, staleMs }` for
  anything else.
- `orphan-cleanup` — `findDeletableIds` reflects foreign keys from `pg_constraint`, so the caller
  names the tables that count as the row's own data via `ignore`. Non-`public` schemas pass
  `{ schema }`.
- `sessions` — `appendUserSession` defaults `table` to `users_sessions`, Payload's own naming for a
  `users` collection; pass `table` for any other auth collection. It is a raw INSERT rather than a
  `payload.update` on purpose — the module header has the FOR UPDATE / FOR KEY SHARE deadlock
  reason.
- Everything under `db/` needs **a Postgres adapter built on `@payloadcms/drizzle`** —
  `@payloadcms/db-postgres` and `@payloadcms/db-vercel-postgres` both qualify, since they differ
  only in the connection driver. They talk to the shared drizzle layer, never to an adapter
  directly. What they can't run on is SQLite or Mongo: the raw SQL uses `pg_constraint`,
  `timestamptz` and data-modifying CTEs. No module outside `db/` imports drizzle at all, so the
  other five folders work on any adapter.
- `fields/seo-tab` assumes `@payloadcms/plugin-seo`, and `operations/after-response` assumes `next`,
  as does `operations/accent-colour-hook`, which defers through it. Those are the only modules
  touching either peer. `operations/upsert-redirect` and `operations/redirect-on-slug-change` write
  rows shaped for `@payloadcms/plugin-redirects` (`from`, and `to` as a reference) without
  importing it.

MIT licensed. Source: [custard-kit](https://github.com/QuiteCustard/custard-kit).
