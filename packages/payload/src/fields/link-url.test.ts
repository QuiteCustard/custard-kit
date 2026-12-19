import { type BasePayload, type Field, type TextField, ValidationError } from 'payload'
import { beforeAll, describe, expect, it } from 'vitest'
import { isRecord } from '@quitecustard/core/utils/is-record'
import { startStoragelessPayload } from '@quitecustard/payload/database.fixture.js'
import { validateLinkField } from './link-url.js'

describe('validateLinkField', () => {
  it('accepts the link shapes an href may hold', () => {
    expect(validateLinkField('https://example.test/page')).toBe(true)
    expect(validateLinkField('/about')).toBe(true)
    expect(validateLinkField('#section')).toBe(true)
    expect(validateLinkField('mailto:hello@example.test')).toBe(true)
  })

  it('judges a value with the spaces around it stripped, as a browser reads the href', () => {
    expect(validateLinkField(' /about')).toBe(true)
    expect(validateLinkField(' //evil.test')).toBe('Enter a path on this site, such as /about')
  })

  it('refuses a scheme that executes', () => {
    expect(validateLinkField('javascript:alert(1)')).not.toBe(true)
    expect(validateLinkField('data:text/html,x')).not.toBe(true)
  })

  it('passes an empty value on a field that is not required', () => {
    expect(validateLinkField('')).toBe(true)
    expect(validateLinkField(null)).toBe(true)
    expect(validateLinkField(undefined)).toBe(true)
    expect(validateLinkField('   ', { required: false })).toBe(true)
  })

  it('asks for a link on a required field that is empty or only spaces', () => {
    expect(validateLinkField('', { required: true })).toBe('Enter a link')
    expect(validateLinkField(null, { required: true })).toBe('Enter a link')
    expect(validateLinkField(undefined, { required: true })).toBe('Enter a link')
    expect(validateLinkField('   ', { required: true })).toBe('Enter a link')
    expect(validateLinkField('\t\n', { required: true })).toBe('Enter a link')
  })

  it('judges a required field that holds a link as it judges any other', () => {
    expect(validateLinkField(' /about', { required: true })).toBe(true)
    expect(validateLinkField(' //evil.test', { required: true })).toBe(
      'Enter a path on this site, such as /about',
    )
  })

  // Payload hands `validate` the incoming data as `siblingData`, keys of no field included, so a
  // sibling value that switched the check off would let any client store any url.
  it('judges the url whatever its siblings hold', () => {
    const internal = { required: true, siblingData: { linkType: 'internal' } }

    expect(validateLinkField('', internal)).toBe('Enter a link')
    expect(validateLinkField('javascript:alert(1)', internal)).not.toBe(true)
  })

  // Payload calls validate(value, options), with the field's own config spread into options. This
  // validator reads only `required` from it, so it stays assignable to a text field's `validate`.
  it('is a text field validate', () => {
    const field: TextField = { name: 'website', type: 'text', validate: validateLinkField }

    expect(field.validate).toBe(validateLinkField)
  })
})

describe('validateLinkField on save', () => {
  let payload: BasePayload

  beforeAll(async () => {
    ;({ payload } = await startStoragelessPayload({
      key: 'link-url',
      collections: [
        {
          slug: 'profiles',
          fields: [
            { name: 'website', type: 'text', required: true, validate: validateLinkField },
            { name: 'blog', type: 'text', validate: validateLinkField },
          ],
        },
      ],
    }))
  })

  /** The field errors `payload.create` refuses a profile with; none when it stores the profile. */
  const createErrors = async (data: Record<string, unknown>) => {
    try {
      await payload.create({ collection: 'profiles', data })

      return []
    } catch (error) {
      if (!(error instanceof ValidationError)) throw error

      return error.data.errors.map(({ message, path }) => ({ message, path }))
    }
  }

  it('asks for a link when a required field holds only spaces', async () => {
    expect(await createErrors({ website: '   ' })).toEqual([
      { message: 'Enter a link', path: 'website' },
    ])
  })

  it('asks for a link when a required field is empty', async () => {
    expect(await createErrors({ website: '' })).toEqual([
      { message: 'Enter a link', path: 'website' },
    ])
    expect(await createErrors({})).toEqual([{ message: 'Enter a link', path: 'website' }])
  })

  it('stores an empty value in a field that is not required', async () => {
    expect(await createErrors({ website: '/about', blog: '' })).toEqual([])
    expect(await createErrors({ website: '/about', blog: '   ' })).toEqual([])
  })

  it('stores a valid link', async () => {
    expect(await createErrors({ website: 'https://example.test/page' })).toEqual([])
  })
})

// The fields a Lexical LinkFeature edits for one link, with its default url field's validate
// swapped for this one, as a host's `fields` option does. With relations enabled, Lexical puts
// `internal` among the link types and hides the url behind a condition; with none (an editor whose
// `enabledCollections` is empty) the url has no condition at all.
const lexicalLinkFields = (relations: boolean): Field[] => [
  { name: 'text', type: 'text', required: true },
  {
    name: 'linkType',
    type: 'radio',
    defaultValue: 'custom',
    required: true,
    options: relations ? ['custom', 'internal'] : ['custom'],
  },
  {
    name: 'url',
    type: 'text',
    required: true,
    validate: validateLinkField,
    ...(relations && {
      admin: { condition: (_: unknown, siblingData: unknown) => !isInternal(siblingData) },
    }),
  },
  ...(relations
    ? [{ name: 'doc', type: 'relationship', relationTo: 'links', required: false } satisfies Field]
    : []),
]

const isInternal = (siblingData: unknown) =>
  isRecord(siblingData) && siblingData.linkType === 'internal'

describe('validateLinkField in Lexical link fields on save', () => {
  let payload: BasePayload

  beforeAll(async () => {
    ;({ payload } = await startStoragelessPayload({
      key: 'link-url-lexical',
      collections: [
        {
          slug: 'links',
          fields: [
            { name: 'withRelations', type: 'group', fields: lexicalLinkFields(true) },
            { name: 'withoutRelations', type: 'group', fields: lexicalLinkFields(false) },
          ],
        },
      ],
    }))
  })

  const createErrors = async (data: Record<string, unknown>) => {
    try {
      await payload.create({ collection: 'links', data })

      return []
    } catch (error) {
      if (!(error instanceof ValidationError)) throw error

      return error.data.errors.map(({ message, path }) => ({ message, path }))
    }
  }

  const custom = { text: 'Home', linkType: 'custom', url: '/home' }

  it('stores an internal link with no url', async () => {
    expect(
      await createErrors({
        withRelations: { text: 'Rules', linkType: 'internal', url: '' },
        withoutRelations: custom,
      }),
    ).toEqual([])
  })

  // Without relations `internal` isn't one of the link types, so Payload refuses the link by the
  // radio's own check whatever the url holds.
  it('refuses an internal link without relations by its link type', async () => {
    expect(
      await createErrors({
        withRelations: custom,
        withoutRelations: { text: 'Rules', linkType: 'internal', url: '' },
      }),
    ).toEqual([
      { message: 'This field has an invalid selection.', path: 'withoutRelations.linkType' },
      { message: 'Enter a link', path: 'withoutRelations.url' },
    ])
  })

  it('asks for a link when a custom link has no url', async () => {
    expect(
      await createErrors({
        withRelations: custom,
        withoutRelations: { text: 'Rules', linkType: 'custom', url: '' },
      }),
    ).toEqual([{ message: 'Enter a link', path: 'withoutRelations.url' }])
  })
})
