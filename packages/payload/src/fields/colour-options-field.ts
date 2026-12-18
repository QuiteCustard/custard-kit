import {
  deepMerge,
  type FieldHook,
  type GroupField,
  type Option,
  type PayloadRequest,
  type TextFieldSingleValidation,
  ValidationError,
} from 'payload'
import { text } from 'payload/shared'
import { cssColour } from '@quitecustard/core/utils/css-colour'
import { isRecord } from '@quitecustard/core/utils/is-record'
import { colourPickerComponent, colourPickerField } from './colour-picker-field.js'

const customLabel = 'Custom Colour'

const customColourMessage =
  'Enter a colour as a hex code, such as #1a2b3c, or as rgb(), hsl() or oklch()'

const trimmed = (value: unknown): unknown => (typeof value === 'string' ? value.trim() : value)

// Blanks count as empty and are left to the required check. Anything else, strings and the
// non-strings a request body can carry, must be one colour.
const unparsed = (value: unknown): boolean => {
  const blank = value === null || value === undefined || trimmed(value) === ''

  return !blank && !cssColour(value)
}

// Only a value the write changes is checked here. Trash, restore and unpublish carry the stored
// colour through unchanged, and must not be blocked by one stored before this check.
const refusesNew = (siblingData: unknown, value: unknown, previousValue: unknown): boolean =>
  isRecord(siblingData) &&
  Boolean(siblingData.hasCustom) &&
  value !== previousValue &&
  unparsed(value)

// A field label as Payload's own error labels render it: translated, then capitalised.
const labelText = (label: unknown, req: PayloadRequest): string => {
  const translate = (): unknown => {
    if (typeof label === 'function') return label({ i18n: req.i18n, t: req.t })
    if (!isRecord(label)) return label

    return label[req.i18n?.language ?? ''] ?? Object.values(label)[0]
  }
  const text = typeof translate() === 'string' ? String(translate()) : ''

  return text.charAt(0).toUpperCase() + text.slice(1)
}

type GroupLabel = { label: unknown; name: unknown }

// Payload labels a field error with every parent's label. A field hook is told only its own field,
// so the label carries this group's and the custom input's, without any parent above the group.
const customColourError = (
  group: GroupLabel,
  { path, req, collection, global }: Parameters<FieldHook>[0],
  custom: { label: unknown; path: (number | string)[] },
) => {
  const groupText = group.label === false ? '' : labelText(group.label || group.name, req)
  const label = [groupText, labelText(custom.label, req)].filter(Boolean).join(' > ')

  return new ValidationError(
    {
      collection: collection?.slug,
      global: global?.slug,
      errors: [{ label, message: customColourMessage, path: [...path, ...custom.path].join('.') }],
      req,
    },
    req.t,
  )
}

// Payload skips field validation on draft saves, autosaves, trash, restore and unpublish unless
// the collection sets versions.drafts.validate, and a field hook can't tell which of those is
// running. Hooks always run, and run before validate, so this hook refuses a changed non-colour
// whatever the save, and trims what is stored.
const checkCustomColour =
  (group: GroupLabel): FieldHook =>
  (args) => {
    const label = 'label' in args.field ? args.field.label : undefined

    if (refusesNew(args.siblingData, args.value, args.previousValue))
      throw customColourError(group, args, { label: label || args.field.name, path: [] })

    return trimmed(args.value)
  }

// A `locale: 'all'` write hands a localised group its value keyed by locale code, and Payload then
// runs neither the custom input's hook nor its validate. The group checks and trims each locale.
const checkEveryLocale =
  (group: GroupLabel): FieldHook =>
  (args) => {
    const { value, previousValue, req } = args

    if (req.locale !== 'all' || !isRecord(value)) return value

    const entries = Object.entries(value).map(([locale, entry]) => {
      if (!isRecord(entry)) return [locale, entry]

      const previous = isRecord(previousValue) ? previousValue[locale] : undefined
      const previousCustom = isRecord(previous) ? previous.custom : undefined

      if (refusesNew(entry, entry.custom, previousCustom))
        throw customColourError(group, args, {
          label: `${customLabel} (${locale})`,
          path: ['custom'],
        })

      return [locale, 'custom' in entry ? { ...entry, custom: trimmed(entry.custom) } : entry]
    })

    return Object.fromEntries(entries)
  }

// The admin form validates the untrimmed input before any hook runs, so blanks are trimmed here to
// reach Payload's required check with the same message the API gives.
const validateCustomColour: TextFieldSingleValidation = (value, options) => {
  if (unparsed(value)) return customColourMessage

  return text(typeof value === 'string' ? value.trim() : value, options)
}

/**
 * A colour choice that is either one of `presetOptions` or a free custom value, entered through
 * the colour picker (see `colourPickerField`). The shared shape a "background colour" and a
 * "border colour" picker both are - just with different presets.
 *
 * The custom value must be one CSS colour in hex, rgb(), rgba(), hsl(), hsla() or oklch() notation
 * (see `cssColour` in `@quitecustard/core/utils/css-colour`), so it can't carry a second
 * declaration into an inline `style`. Draft saves and autosaves are checked too. A colour stored
 * before the check is kept through saves that leave it unchanged. Render the stored value through
 * `cssColour` as well: a row written past field validation (raw SQL, `payload.db`) reaches the
 * renderer unchecked.
 *
 * ```ts
 * colourOptionsField({ presetOptions })
 * ```
 */
export const colourOptionsField = ({
  component = colourPickerComponent,
  presetOptions,
  name = 'clr',
  label = 'Colour',
  overrides = {},
}: {
  /** Admin component path for the custom-colour text field; this package's own picker by default. */
  component?: string
  presetOptions: Option[]
  name?: string
  label?: string
  overrides?: Partial<GroupField>
}): GroupField => {
  const overridden: unknown = overrides
  const group: GroupLabel = {
    label: isRecord(overridden) && 'label' in overridden ? overridden.label : label,
    name: isRecord(overridden) && typeof overridden.name === 'string' ? overridden.name : name,
  }
  const base: GroupField = {
    type: 'group',
    name,
    label,
    hooks: { beforeChange: [checkEveryLocale(group)] },
    fields: [
      {
        name: 'hasCustom',
        label: 'Custom Colour',
        type: 'checkbox',
        defaultValue: false,
      },
      {
        name: 'preset',
        label: 'Colour',
        type: 'select',
        options: presetOptions,
        admin: {
          condition: (_, siblingData) => !siblingData.hasCustom,
        },
      },
      colourPickerField(
        {
          name: 'custom',
          label: customLabel,
          required: true,
          validate: validateCustomColour,
          hooks: { beforeChange: [checkCustomColour(group)] },
          admin: {
            condition: (_, siblingData) => !!siblingData.hasCustom,
          },
        },
        component,
      ),
    ],
  }

  return deepMerge(base, overrides)
}
