import { type BasePayload, ValidationError } from 'payload'
import { beforeAll, describe, expect, it } from 'vitest'
import { isRecord } from '@quitecustard/core/utils/is-record'
import { startStoragelessPayload } from '@quitecustard/payload/database.fixture.js'
import { linkField } from './link-field.js'

// Payload nests fields inside rows and groups, so reaching one means walking the tree. Everything
// below narrows structurally - the shape is Payload's, not this test's, so it is tested for.
const findField = (fields: unknown, name: string): Record<string, unknown> | null => {
  if (!Array.isArray(fields)) return null

  for (const entry of fields) {
    if (!isRecord(entry)) continue

    if (entry.name === name) return entry

    const nested = findField(entry.fields, name)

    if (nested) return nested
  }

  return null
}

const fieldIn = (root: unknown, name: string) =>
  findField(isRecord(root) ? root.fields : undefined, name)

const optionValues = (field: Record<string, unknown> | null): string[] => {
  if (!field || !Array.isArray(field.options)) return []

  return field.options.flatMap((option) => {
    if (typeof option === 'string') return [option]

    return isRecord(option) && typeof option.value === 'string' ? [option.value] : []
  })
}

const hasValidate = (
  field: unknown,
): field is {
  validate: (value: unknown, options: { required: boolean }) => true | string | undefined
} => isRecord(field) && typeof field.validate === 'function'

// Payload passes the field's own `required` to its `validate`.
const required = { required: true }

const hasFilterOptions = (
  field: unknown,
): field is { filterOptions: (args: { id?: number | string }) => unknown } =>
  isRecord(field) && typeof field.filterOptions === 'function'

describe('linkField', () => {
  const base = linkField({ relationTo: ['pages'] })

  it('offers only the types whose collection or component was supplied', () => {
    expect(optionValues(fieldIn(base, 'type'))).toEqual(['reference', 'custom'])
    expect(fieldIn(base, 'dropdown')).toBeNull()
    expect(fieldIn(base, 'phone')).toBeNull()
    expect(fieldIn(base, 'email')).toBeNull()
    expect(fieldIn(base, 'static')).toBeNull()
  })

  it('adds the dropdown type when its collection is supplied', () => {
    const withDropdown = linkField({ relationTo: ['pages'], dropdown: 'menus' })

    expect(optionValues(fieldIn(withDropdown, 'type'))).toContain('dropdown')
    expect(fieldIn(withDropdown, 'dropdown')).not.toBeNull()
  })

  it('adds phone AND email together, since one component serves both', () => {
    const withPhone = linkField({ relationTo: ['pages'], phoneComponent: '@/components/Phone' })

    expect(optionValues(fieldIn(withPhone, 'type'))).toEqual(
      expect.arrayContaining(['phone', 'email']),
    )
    expect(fieldIn(withPhone, 'phone')).not.toBeNull()
    expect(fieldIn(withPhone, 'email')).not.toBeNull()
  })

  it('adds the anchor type, rendered by the caller’s picker, when its component is supplied', () => {
    const picker = '@/components/anchor-picker/AnchorPicker'
    const field = linkField({ relationTo: ['pages'], anchorComponent: picker })
    const anchor = fieldIn(field, 'anchor')

    expect(optionValues(fieldIn(field, 'type'))).toContain('anchor')
    expect(anchor?.type).toBe('text')
    expect(isRecord(anchor?.admin) ? anchor.admin.components : null).toEqual({ Field: picker })
  })

  it('puts the caller’s help text under the anchor picker', () => {
    const field = linkField({
      relationTo: ['pages'],
      anchorComponent: '@/components/anchor-picker/AnchorPicker',
      anchorDescription: 'Markers placed in this document.',
    })

    const anchor = fieldIn(field, 'anchor')

    expect(isRecord(anchor?.admin) ? anchor.admin.description : null).toBe(
      'Markers placed in this document.',
    )
  })

  it('has no anchor type or field without the component', () => {
    const field = linkField({ relationTo: ['pages'] })

    expect(optionValues(fieldIn(field, 'type'))).not.toContain('anchor')
    expect(fieldIn(field, 'anchor')).toBeNull()
  })

  it('adds the static type when routes are supplied', () => {
    const withStatic = linkField({
      relationTo: ['pages'],
      staticOptions: [{ label: 'Home', value: '/' }],
    })

    expect(optionValues(fieldIn(withStatic, 'type'))).toContain('static')
    expect(optionValues(fieldIn(withStatic, 'static'))).toEqual(['/'])
  })

  it('validates the custom URL against the protocol allowlist', () => {
    const url = fieldIn(base, 'url')

    if (!hasValidate(url)) throw new Error('the custom URL field must carry a validator')

    expect(url.validate('https://example.test', required)).toBe(true)
    expect(url.validate('/about', required)).toBe(true)
    expect(url.validate('#anchor', required)).toBe(true)
    expect(url.validate('', required)).toBe('Enter a link')
    expect(url.validate(null, required)).toBe('Enter a link')
    expect(typeof url.validate('javascript:alert(1)', required)).toBe('string')
  })

  // The open-redirect vector: a browser resolves a leading backslash as scheme-relative, so this
  // has to be refused even though it starts with '/'.
  it.each(['//evil.test', '/\\evil.test', '/\t/evil.test', '/\\/evil.test'])(
    'refuses the off-origin redirect %j',
    (value) => {
      const url = fieldIn(base, 'url')

      if (!hasValidate(url)) throw new Error('the custom URL field must carry a validator')

      expect(url.validate(value, required)).toBe('Enter a path on this site, such as /about')
    },
  )

  // Payload leaves `id` undefined on create, and `not_in: [undefined]` compiles to
  // `id NOT IN (NULL)` - which matches no row, emptying the picker on a new document.
  it('does not empty the dropdown picker on a new document', () => {
    const withDropdown = linkField({ relationTo: ['pages'], dropdown: 'menus' })
    const dropdown = fieldIn(withDropdown, 'dropdown')

    if (!hasFilterOptions(dropdown)) throw new Error('the dropdown field must filter options')

    expect(dropdown.filterOptions({ id: undefined })).toBe(true)
    expect(dropdown.filterOptions({})).toBe(true)
    expect(dropdown.filterOptions({ id: 5 })).toEqual({ id: { not_in: [5] } })
    expect(dropdown.filterOptions({ id: 'a1b2' })).toEqual({ id: { not_in: ['a1b2'] } })
  })

  it('drops the label field when asked', () => {
    expect(fieldIn(base, 'label')).not.toBeNull()
    expect(fieldIn(linkField({ relationTo: ['pages'], disableLabel: true }), 'label')).toBeNull()
  })

  it('localises only the label, leaving the link structure shared', () => {
    const localised = linkField({ relationTo: ['pages'], localizedLabel: true })

    expect(fieldIn(localised, 'label')?.localized).toBe(true)
    expect(fieldIn(localised, 'url')?.localized).toBeUndefined()
  })

  it('derives the style default from the options it was given', () => {
    const styled = linkField({
      relationTo: ['pages'],
      styleOptions: [
        { label: 'Primary', value: 'primary' },
        { label: 'Ghost', value: 'ghost' },
      ],
    })

    expect(fieldIn(styled, 'style')?.defaultValue).toBe('primary')
    expect(fieldIn(base, 'style')).toBeNull()
  })

  it('carries the reference relationTo and maxDepth through', () => {
    const deep = linkField({ relationTo: ['pages', 'posts'], maxDepth: 3 })

    expect(fieldIn(deep, 'reference')?.relationTo).toEqual(['pages', 'posts'])
    expect(fieldIn(deep, 'reference')?.maxDepth).toBe(3)
  })

  it('merges caller overrides over the group it builds', () => {
    const renamed = linkField({ relationTo: ['pages'], overrides: { label: 'Call to action' } })

    const group: unknown = renamed

    if (!isRecord(group)) throw new Error('linkField must return a field object')

    expect(group.label).toBe('Call to action')
    expect(group.name).toBe('link')
  })

  it('labels its types and inputs in sentence case', () => {
    const full = linkField({
      relationTo: ['pages'],
      phoneComponent: '@/components/Phone',
      staticOptions: [{ label: 'Home', value: '/' }],
    })
    const type = fieldIn(full, 'type')
    const labels = Array.isArray(type?.options)
      ? type.options.map((option) => (isRecord(option) ? option.label : option))
      : []

    expect(labels).toEqual(['Internal link', 'Custom URL', 'Static link', 'Phone', 'Email'])
    expect(fieldIn(full, 'url')?.label).toBe('Custom URL')
    expect(fieldIn(full, 'email')?.label).toBe('Email address')
    expect(fieldIn(full, 'static')?.label).toBe('Static link')
  })
})

describe('linkField custom URL on save', () => {
  let payload: BasePayload
  let stored: Record<string, unknown>[]

  beforeAll(async () => {
    ;({ payload, stored } = await startStoragelessPayload({
      key: 'link-field',
      collections: [
        { slug: 'buttons', fields: [linkField({ relationTo: ['buttons'], disableLabel: true })] },
      ],
    }))
  })

  const create = (url: string) =>
    payload.create({ collection: 'buttons', data: { link: { type: 'custom', url } } })

  /** The field errors `payload.create` refuses a button with; none when it stores the button. */
  const linkErrors = async (link: Record<string, unknown>) => {
    try {
      await payload.create({ collection: 'buttons', data: { link } })

      return []
    } catch (error) {
      if (!(error instanceof ValidationError)) throw error

      return error.data.errors.map(({ message, path }) => ({ message, path }))
    }
  }

  const createErrors = (url: string) => linkErrors({ type: 'custom', url })

  const storedUrl = async (url: string) => {
    await create(url)

    const link = stored.at(-1)?.link

    return isRecord(link) ? link.url : undefined
  }

  // The check judges the value with its surrounding spaces stripped, so the value stored is that
  // same stripped one, not the raw input the check never saw.
  it('stores the URL with the spaces around it stripped', async () => {
    expect(await storedUrl(' /about ')).toBe('/about')
    expect(await storedUrl('\thttps://example.test/x\n')).toBe('https://example.test/x')
    expect(await storedUrl('#section')).toBe('#section')
  })

  it('asks for a link when the URL is only spaces', async () => {
    expect(await createErrors('   ')).toEqual([{ message: 'Enter a link', path: 'link.url' }])
  })

  it('asks for a link when the URL is empty or missing', async () => {
    expect(await createErrors('')).toEqual([{ message: 'Enter a link', path: 'link.url' }])
    expect(await linkErrors({ type: 'custom' })).toEqual([
      { message: 'Enter a link', path: 'link.url' },
    ])
  })

  // The link field's own type is `type`, never Lexical's `linkType`, so no value skips the check.
  it('judges a URL whatever the other link fields hold', async () => {
    expect(
      await linkErrors({ type: 'custom', linkType: 'internal', url: 'javascript:alert(1)' }),
    ).toEqual([
      {
        message: 'Enter a link starting with https://, mailto:, tel:, a /path or a #anchor',
        path: 'link.url',
      },
    ])
    expect(await linkErrors({ type: 'custom', linkType: 'internal', url: '' })).toEqual([
      { message: 'Enter a link', path: 'link.url' },
    ])
  })

  it('refuses a path that leaves the site, naming what to enter instead', async () => {
    expect(await createErrors(' //evil.test')).toEqual([
      { message: 'Enter a path on this site, such as /about', path: 'link.url' },
    ])
  })

  it('refuses a protocol links never use', async () => {
    expect(await createErrors('javascript:alert(1)')).toEqual([
      {
        message: 'Enter a link starting with https://, mailto:, tel:, a /path or a #anchor',
        path: 'link.url',
      },
    ])
  })
})
