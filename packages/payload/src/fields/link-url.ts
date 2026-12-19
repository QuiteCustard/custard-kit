import { trimLinkUrl, validateLinkUrl } from '@quitecustard/core/url/link-protocol'

/**
 * The link protocol allowlist as a text field's `validate`: root-relative paths, in-page anchors,
 * http(s), mailto: and tel:, never javascript:/data:. The value is judged with the spaces around it
 * stripped, as a browser reads an href; to store it that way too, trim it with `trimLinkUrl` from
 * `@quitecustard/core/url/link-protocol` in a `beforeChange` hook.
 *
 * A custom `validate` replaces Payload's own `required` check, so this one makes it: on a field
 * with `required: true`, a value that is empty or only spaces gets "Enter a link". On any other
 * field an empty value passes.
 *
 * ```ts
 * { name: 'website', type: 'text', required: true, validate: validateLinkField }
 * ```
 *
 * Use this, not `validateLinkUrl` from `@quitecustard/core/url/link-protocol`, as the `validate`
 * itself. Payload calls `validate(value, options)`, and `validateLinkUrl`'s second parameter is a
 * protocol allowlist - the options object would land in that slot.
 */
export const validateLinkField = (
  value: string | null | undefined,
  { required = false }: { required?: boolean } = {},
): true | string => {
  if (required && !trimLinkUrl(value ?? '')) return 'Enter a link'

  return validateLinkUrl(value)
}
