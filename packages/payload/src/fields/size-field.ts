import type { SelectField } from 'payload'

/**
 * A fractional-column-width select: quarter/one-third/half/two-thirds/full, default one-third.
 *
 * A factory rather than a constant because `buildConfig` sanitises fields in place - see the note
 * in `layout-fields`.
 */
export const sizeField = (): SelectField => ({
  name: 'size',
  type: 'select',
  defaultValue: 'one-third',
  required: true,
  options: [
    { label: 'One quarter', value: 'quarter' },
    { label: 'One third', value: 'one-third' },
    { label: 'Half', value: 'half' },
    { label: 'Two thirds', value: 'two-thirds' },
    { label: 'Full', value: 'full' },
  ],
})
