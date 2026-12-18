import { type BasePayload, createLocalReq, ValidationError } from 'payload'
import { beforeAll, describe, expect, it } from 'vitest'
import { isRecord } from '@quitecustard/core/utils/is-record'
import { startStoragelessPayload } from '@quitecustard/payload/database.fixture.js'
import { colourOptionsField } from './colour-options-field.js'
import { colourPickerComponent } from './colour-picker-field.js'

const component = '@/components/colour-picker/ColourPicker'

const presetOptions = [
  { label: 'Brand', value: 'brand' },
  { label: 'Muted', value: 'muted' },
]

/** A group union hides `name`/`label` behind its unnamed variant; read them off the object. */
const props = (field: unknown): Record<string, unknown> => {
  if (!isRecord(field)) throw new Error('expected a field object')

  return field
}

const childNamed = (field: { fields?: unknown }, name: string): Record<string, unknown> | null => {
  if (!Array.isArray(field.fields)) return null

  return field.fields.find((child) => isRecord(child) && child.name === name) ?? null
}

const conditionOf = (field: Record<string, unknown> | null) => {
  const condition = isRecord(field?.admin) ? field.admin.condition : undefined

  if (typeof condition !== 'function') throw new Error('expected a conditional field')

  return condition
}

describe('colourOptionsField', () => {
  const field = colourOptionsField({ component, presetOptions })

  it('is a group carrying the switch, the presets and the custom input', () => {
    expect(field.type).toBe('group')
    expect(props(field).name).toBe('clr')
    expect(childNamed(field, 'hasCustom')?.type).toBe('checkbox')
    expect(childNamed(field, 'preset')?.options).toEqual(presetOptions)
    expect(childNamed(field, 'custom')?.type).toBe('text')
  })

  it('labels the switch and the custom input in sentence case', () => {
    expect(childNamed(field, 'hasCustom')?.label).toBe('Custom colour')
    expect(childNamed(field, 'custom')?.label).toBe('Custom colour')
  })

  it('names and labels the group as asked', () => {
    const renamed = colourOptionsField({
      component,
      presetOptions,
      name: 'bg',
      label: 'Background',
    })

    expect(props(renamed).name).toBe('bg')
    expect(props(renamed).label).toBe('Background')
  })

  it('wires the custom input to the caller’s component', () => {
    const custom = childNamed(field, 'custom')

    expect(isRecord(custom?.admin) ? custom.admin.components : null).toMatchObject({
      Field: component,
    })
  })

  it('uses this package’s own picker when no component is given', () => {
    const custom = childNamed(colourOptionsField({ presetOptions }), 'custom')

    expect(isRecord(custom?.admin) ? custom.admin.components : null).toMatchObject({
      Field: colourPickerComponent,
    })
  })

  // The two inputs are mutually exclusive: exactly one is shown for any value of the switch, so
  // there is never both a preset and a custom colour in play.
  it('shows exactly one of preset and custom, whichever way the switch is set', () => {
    const preset = conditionOf(childNamed(field, 'preset'))
    const custom = conditionOf(childNamed(field, 'custom'))

    expect(preset({}, { hasCustom: false })).toBe(true)
    expect(custom({}, { hasCustom: false })).toBe(false)

    expect(preset({}, { hasCustom: true })).toBe(false)
    expect(custom({}, { hasCustom: true })).toBe(true)
  })

  it('defaults the switch to off, so the presets are what a new block offers', () => {
    expect(childNamed(field, 'hasCustom')?.defaultValue).toBe(false)
  })

  it('merges caller overrides over the group', () => {
    const merged = colourOptionsField({
      component,
      presetOptions,
      overrides: { admin: { description: 'Panel colour' } },
    })

    expect(isRecord(merged.admin) ? merged.admin.description : null).toBe('Panel colour')
    expect(props(merged).name).toBe('clr')
  })

  it('returns a new object each call, since buildConfig sanitises fields in place', () => {
    expect(colourOptionsField({ component, presetOptions })).not.toBe(
      colourOptionsField({ component, presetOptions }),
    )
  })
})

describe('colourOptionsField custom colour', () => {
  const message = 'Enter a colour as a hex code, such as #1a2b3c, or as rgb(), hsl() or oklch()'

  let payload: BasePayload
  let stored: Record<string, unknown>[]

  beforeAll(async () => {
    ;({ payload, stored } = await startStoragelessPayload({
      key: 'colour-options-field',
      collections: [
        {
          slug: 'panels',
          fields: [
            colourOptionsField({ presetOptions, name: 'bg' }),
            colourOptionsField({
              presetOptions,
              name: 'bdr',
              overrides: { label: 'Border', admin: { description: 'Drawn on every side.' } },
            }),
          ],
        },
      ],
    }))
  })

  const create = (bg: Record<string, unknown>, bdr: Record<string, unknown> = {}) =>
    payload.create({ collection: 'panels', data: { bg, bdr } })

  /** The field errors `payload.create` refuses a panel with; none when it stores the panel. */
  const createErrors = async (bg: Record<string, unknown>, bdr: Record<string, unknown> = {}) => {
    try {
      await create(bg, bdr)

      return []
    } catch (error) {
      if (!(error instanceof ValidationError)) throw error

      return error.data.errors.map(({ message, path }) => ({ message, path }))
    }
  }

  /** The custom colour `payload.create` hands the database for the background group. */
  const storedCustom = async (custom: string) => {
    await create({ hasCustom: true, custom })

    const bg = stored.at(-1)?.bg

    return isRecord(bg) ? bg.custom : undefined
  }

  // Each of these, written into an inline style, sets something besides one colour: a second
  // declaration, a request to another origin, or a script in old IE. The border group is built with
  // `overrides`, which deepMerge lays over the base group, and keeps the check.
  it.each([
    'red;background-image:url(https://example.test/x.png)',
    '#123456;position:fixed',
    'url(https://example.test/x.png)',
    'red',
    'rgb(1 2 3) , blue',
    'expression(alert(1))',
  ])('refuses %s in either group', async (value) => {
    expect(await createErrors({ hasCustom: true, custom: value })).toEqual([
      { message, path: 'bg.custom' },
    ])
    expect(
      await createErrors(
        { hasCustom: true, custom: '#123456' },
        { hasCustom: true, custom: value },
      ),
    ).toEqual([{ message, path: 'bdr.custom' }])
  })

  it.each([
    '#abc',
    '#abcd',
    '#a1b2c3',
    '#a1b2c3d4',
    'rgb(10, 20, 30)',
    'rgba(10, 20, 30, 0.5)',
    'rgb(10 20 30 / 50%)',
    'hsl(120deg, 50%, 40%)',
    'hsla(120, 50%, 40%, 0.5)',
    'hsl(120 50% 40% / 0.5)',
    'oklch(70% 0.1 200)',
    'oklch(0.7 0.1 200deg / 0.5)',
  ])('accepts %s', async (value) => {
    expect(await createErrors({ hasCustom: true, custom: value })).toEqual([])
  })

  it('still requires a custom colour once the switch is on', async () => {
    const [empty] = await createErrors({ hasCustom: true, custom: '' })
    const [missing] = await createErrors({ hasCustom: true })

    expect(empty?.path).toBe('bg.custom')
    expect(empty?.message).not.toBe(message)
    expect(missing?.path).toBe('bg.custom')
  })

  // The trim runs before the required check, which passes any non-empty string.
  it('treats a custom colour of only spaces as missing', async () => {
    const [blank] = await createErrors({ hasCustom: true, custom: '   ' })

    expect(blank?.path).toBe('bg.custom')
    expect(blank?.message).not.toBe(message)
  })

  it('stores the custom colour trimmed', async () => {
    expect(await storedCustom(' #abc ')).toBe('#abc')
    expect(await storedCustom(`${'\t'}rgb(1 2 3)${'\n'}`)).toBe('rgb(1 2 3)')
    expect(await storedCustom('#a1b2c3')).toBe('#a1b2c3')
  })

  // A padded injection is still one value once trimmed, and still refused.
  it('refuses a padded value that is not one colour', async () => {
    expect(await createErrors({ hasCustom: true, custom: ' red;top:0 ' })).toEqual([
      { message, path: 'bg.custom' },
    ])
  })

  // The custom input is hidden while the switch is off, and Payload skips a hidden field's check:
  // a leftover value there blocks nothing.
  it('skips the check while the switch is off', async () => {
    expect(await createErrors({ hasCustom: false, preset: 'brand', custom: 'red;top:0' })).toEqual(
      [],
    )
  })

  // A request body can put any JSON value in the field. Each one is refused with the field's
  // message rather than a TypeError from calling trim on it.
  it.each([[['#abc']], [123], [{ colour: '#abc' }], [true]])(
    'refuses the non-string %j',
    async (value) => {
      expect(await createErrors({ hasCustom: true, custom: value })).toEqual([
        { message, path: 'bg.custom' },
      ])
    },
  )

  // The admin form runs validate on the untrimmed input, before any hook. It has to give the same
  // message for blanks as the API, which trims first.
  it('gives the required message for blanks in the admin form too', async () => {
    const panels = payload.collections.panels.config
    const bg: unknown = panels.fields.find((field) => 'name' in field && field.name === 'bg')
    const custom = isRecord(bg) ? childNamed(bg, 'custom') : null
    const validate = custom?.validate

    if (typeof validate !== 'function') throw new Error('expected the custom field to validate')

    const req = await createLocalReq({}, payload)
    const options = { ...custom, req, data: {}, siblingData: {}, preferences: { fields: {} } }
    const [apiBlank] = await createErrors({ hasCustom: true, custom: '   ' })

    expect(await validate('   ', options)).toBe(apiBlank?.message)
    expect(await validate(' red ', options)).toBe(message)
    expect(await validate(' #abc ', options)).toBe(true)
  })

  // The check reads the switch from the stored document when the update leaves it out.
  it('refuses an update that sends only the custom colour', async () => {
    const { id } = await create({ hasCustom: true, custom: '#abc' })
    const update = (bg: Record<string, unknown>) =>
      payload.update({ collection: 'panels', id, data: { bg } })

    await expect(update({ custom: 'red;top:0' })).rejects.toMatchObject({
      data: { errors: [{ message, path: 'bg.custom' }] },
    })
    await expect(update({ custom: ' #def ' })).resolves.toMatchObject({ bg: { custom: '#def' } })
  })
})

// Payload skips field validation on a draft save or an autosave unless the collection sets
// versions.drafts.validate, so the check has to hold without it.
describe('colourOptionsField custom colour on drafts', () => {
  const message = 'Enter a colour as a hex code, such as #1a2b3c, or as rgb(), hsl() or oklch()'

  let payload: BasePayload
  let stored: Record<string, unknown>[]

  beforeAll(async () => {
    ;({ payload, stored } = await startStoragelessPayload({
      key: 'colour-options-field-drafts',
      collections: [
        {
          slug: 'drafts',
          versions: { drafts: { autosave: true } },
          fields: [
            colourOptionsField({ presetOptions, name: 'bg' }),
            { name: 'layers', type: 'array', fields: [colourOptionsField({ presetOptions })] },
          ],
        },
      ],
    }))
  })

  const fieldErrors = async (write: () => Promise<unknown>) => {
    try {
      await write()

      return []
    } catch (error) {
      if (!(error instanceof ValidationError)) throw error

      return error.data.errors.map(({ message, path }) => ({ message, path }))
    }
  }

  const saveDraft = (data: Record<string, unknown>) =>
    payload.create({ collection: 'drafts', data, draft: true })

  const autosave = async (data: Record<string, unknown>) => {
    const { id } = await saveDraft({ bg: { hasCustom: true, custom: '#abc' } })

    return payload.update({ collection: 'drafts', id, data, draft: true, autosave: true })
  }

  it.each(['red;top:0', 'url(https://example.test/x.png)', ' red ', 42])(
    'refuses %j on a draft save and an autosave',
    async (custom) => {
      const before = stored.length

      expect(await fieldErrors(() => saveDraft({ bg: { hasCustom: true, custom } }))).toEqual([
        { message, path: 'bg.custom' },
      ])
      expect(await fieldErrors(() => autosave({ bg: { hasCustom: true, custom } }))).toEqual([
        { message, path: 'bg.custom' },
      ])
      // Only the valid draft each autosave starts from was written.
      expect(stored.length).toBe(before + 2)
    },
  )

  it('names the row of a custom colour inside an array', async () => {
    const layers = [
      { clr: { hasCustom: true, custom: '#abc' } },
      { clr: { hasCustom: true, custom: 'red;top:0' } },
    ]

    expect(await fieldErrors(() => saveDraft({ layers }))).toEqual([
      { message, path: 'layers.1.clr.custom' },
    ])
  })

  it('stores a draft colour trimmed, and a draft with the switch on but no colour yet', async () => {
    await saveDraft({ bg: { hasCustom: true, custom: ' #abc ' } })

    expect(isRecord(stored.at(-1)?.bg) ? stored.at(-1)?.bg : null).toMatchObject({
      custom: '#abc',
    })
    expect(await fieldErrors(() => saveDraft({ bg: { hasCustom: true, custom: '  ' } }))).toEqual(
      [],
    )
    expect(await fieldErrors(() => autosave({ bg: { hasCustom: true } }))).toEqual([])
  })

  it('refuses an autosave that sends only the custom colour', async () => {
    expect(await fieldErrors(() => autosave({ bg: { custom: 'red;top:0' } }))).toEqual([
      { message, path: 'bg.custom' },
    ])
  })

  it('leaves a draft alone while the switch is off', async () => {
    expect(
      await fieldErrors(() => saveDraft({ bg: { hasCustom: false, custom: 'red;top:0' } })),
    ).toEqual([])
  })

  it('still refuses on publish', async () => {
    expect(
      await fieldErrors(() =>
        payload.create({
          collection: 'drafts',
          data: { bg: { hasCustom: true, custom: 'red' }, _status: 'published' },
        }),
      ),
    ).toEqual([{ message, path: 'bg.custom' }])
  })

  // The toast names the field by label, as it does for Payload's own errors, not by dotted path.
  it('labels a refused draft the way Payload labels the same field', async () => {
    const labelOf = async (write: () => Promise<unknown>) => {
      try {
        await write()
      } catch (error) {
        if (error instanceof ValidationError) return error.data.errors[0]?.label
      }

      return undefined
    }
    const payloadLabel = await labelOf(() =>
      payload.create({ collection: 'drafts', data: { bg: { hasCustom: true, custom: '' } } }),
    )

    expect(payloadLabel).toBe('Colour > Custom colour')
    expect(await labelOf(() => saveDraft({ bg: { hasCustom: true, custom: 'red;top:0' } }))).toBe(
      payloadLabel,
    )
  })
})

// Trash, restore and unpublish skip field validation, and a save of another field leaves the colour
// as it was. A colour stored before the check existed must not block any of them.
describe('colourOptionsField custom colour already stored', () => {
  const message = 'Enter a colour as a hex code, such as #1a2b3c, or as rgb(), hsl() or oklch()'
  const stale = 'red;top:0'

  let payload: BasePayload

  beforeAll(async () => {
    ;({ payload } = await startStoragelessPayload({
      key: 'colour-options-field-stored',
      collections: [
        {
          slug: 'archive',
          trash: true,
          versions: { drafts: { autosave: true } },
          fields: [
            { name: 'title', type: 'text' },
            colourOptionsField({ presetOptions, name: 'bg' }),
          ],
        },
      ],
    }))
  })

  /** A published document whose colour was written past field validation. */
  const staleDocument = async () => {
    const { id } = await payload.create({
      collection: 'archive',
      data: { title: 'Old', bg: { hasCustom: true, custom: '#abc' }, _status: 'published' },
    })

    const data = { title: 'Old', bg: { hasCustom: true, custom: stale }, _status: 'published' }
    const now = new Date().toISOString()

    await payload.db.updateOne({ collection: 'archive', id, data })
    await payload.db.createVersion({
      collectionSlug: 'archive',
      parent: id,
      versionData: { ...data, id },
      autosave: false,
      createdAt: now,
      updatedAt: now,
    })

    return id
  }

  const customOf = (doc: unknown) => (isRecord(doc) && isRecord(doc.bg) ? doc.bg.custom : undefined)

  it('trashes and restores it', async () => {
    const id = await staleDocument()
    const trashed = await payload.update({
      collection: 'archive',
      id,
      data: { deletedAt: new Date().toISOString() },
    })
    const restored = await payload.update({
      collection: 'archive',
      id,
      data: { deletedAt: null },
      trash: true,
    })

    expect(customOf(trashed)).toBe(stale)
    expect(customOf(restored)).toBe(stale)
  })

  it('unpublishes it', async () => {
    const id = await staleDocument()

    await expect(
      payload.update({ collection: 'archive', id, data: {}, unpublishAllLocales: true }),
    ).resolves.toMatchObject({ id })
  })

  it('saves a draft of another field', async () => {
    const id = await staleDocument()

    await expect(
      payload.update({ collection: 'archive', id, data: { title: 'New' }, draft: true }),
    ).resolves.toMatchObject({ title: 'New', bg: { custom: stale } })
  })

  it('still refuses a new bad colour sent with a trash', async () => {
    const id = await staleDocument()

    await expect(
      payload.update({
        collection: 'archive',
        id,
        data: { deletedAt: new Date().toISOString(), bg: { hasCustom: true, custom: 'blue;x:y' } },
      }),
    ).rejects.toMatchObject({ data: { errors: [{ message, path: 'bg.custom' }] } })
  })
})

describe('colourOptionsField custom colour in a bulk update', () => {
  it('refuses a bad colour on each document, by label', async () => {
    const { payload } = await startStoragelessPayload({
      key: 'colour-options-field-bulk',
      collections: [
        { slug: 'panels', fields: [colourOptionsField({ presetOptions, name: 'bg' })] },
      ],
    })
    const ids = await Promise.all(
      ['#abc', '#def'].map(
        async (custom) =>
          (
            await payload.create({
              collection: 'panels',
              data: { bg: { hasCustom: true, custom } },
            })
          ).id,
      ),
    )

    const result = await payload.update({
      collection: 'panels',
      where: { id: { in: ids } },
      data: { bg: { hasCustom: true, custom: 'red;top:0' } },
    })

    expect(result.docs).toEqual([])
    expect(result.errors.map(({ id }) => id).sort()).toEqual([...ids].sort())

    for (const { message } of result.errors) expect(message).toContain('Colour > Custom colour')
  })
})

describe('colourOptionsField custom colour error labels', () => {
  // Each group label shape Payload accepts: translations, a function and none at all.
  it.each([
    [{ en: 'Fond', fr: 'Fond (fr)' }, 'Fond > Custom colour'],
    [() => 'backdrop', 'Backdrop > Custom colour'],
    [false, 'Custom colour'],
  ] as const)('labels a group labelled %s as %s', async (label, expected) => {
    const { payload } = await startStoragelessPayload({
      key: `colour-options-field-label-${expected}`,
      collections: [
        {
          slug: 'panels',
          fields: [colourOptionsField({ presetOptions, name: 'bg', overrides: { label } })],
        },
      ],
    })

    await expect(
      payload.create({
        collection: 'panels',
        data: { bg: { hasCustom: true, custom: 'red;top:0' } },
      }),
    ).rejects.toMatchObject({ data: { errors: [{ label: expected }] } })
  })
})

// A locale: 'all' write hands a localised group its value keyed by locale, so the custom field's
// own hook and validate never see a colour.
describe('colourOptionsField custom colour written to every locale', () => {
  const message = 'Enter a colour as a hex code, such as #1a2b3c, or as rgb(), hsl() or oklch()'

  let payload: BasePayload
  let stored: Record<string, unknown>[]

  beforeAll(async () => {
    ;({ payload, stored } = await startStoragelessPayload({
      key: 'colour-options-field-locales',
      localization: { locales: ['en', 'fr'], defaultLocale: 'en' },
      collections: [
        {
          slug: 'localised',
          fields: [
            colourOptionsField({ presetOptions, name: 'bg', overrides: { localized: true } }),
          ],
        },
      ],
    }))
  })

  const createAll = (bg: Record<string, unknown>) =>
    payload.create({ collection: 'localised', locale: 'all', data: { bg } })

  it('refuses a bad colour in any locale', async () => {
    await expect(
      createAll({
        en: { hasCustom: true, custom: '#abc' },
        fr: { hasCustom: true, custom: 'red;top:0' },
      }),
    ).rejects.toMatchObject({
      data: { errors: [{ message, path: 'bg.custom', label: 'Colour > Custom colour (fr)' }] },
    })
  })

  it('accepts an unchanged or switched-off locale', async () => {
    await expect(
      createAll({ en: { hasCustom: false, custom: 'red;top:0' }, fr: { hasCustom: true } }),
    ).resolves.toMatchObject({ id: expect.anything() })
  })

  it('stores each locale’s colour trimmed', async () => {
    await createAll({ en: { hasCustom: true, custom: ' #abc ' }, fr: { hasCustom: false } })

    expect(stored.at(-1)?.bg).toMatchObject({ en: { custom: '#abc' } })
  })
})
