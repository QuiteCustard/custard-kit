// The grammar is CSS Color 4's, less `none`, exponents and the relative colour syntax. `\s` is not
// used: JS counts no-break and other Unicode spaces as whitespace, and CSS does not.
const ws = String.raw`[ \t\n\r\f]`
const number = String.raw`[+-]?(?:\d+(?:\.\d+)?|\.\d+)`
const percent = `${number}%`
const numberOrPercent = `${number}%?`
const hue = `${number}(?:deg|grad|rad|turn)?`

const legacyAlpha = `(?:${ws}*,${ws}*${numberOrPercent})?`
const modernAlpha = `(?:${ws}*/${ws}*${numberOrPercent})?`

// Legacy: comma-separated, every argument of one rgb() the same type, hsl() taking percentages.
const commaList = (first: string, rest: string) =>
  `\\(${ws}*${first}${ws}*,${ws}*${rest}${ws}*,${ws}*${rest}${legacyAlpha}${ws}*\\)`
// Modern: space-separated, numbers and percentages mixed freely.
const spaceList = (first: string, second: string, third: string) =>
  `\\(${ws}*${first}${ws}+${second}${ws}+${third}${modernAlpha}${ws}*\\)`

// Anchored without the `m` flag, so `$` matches only at the very end and a second declaration on
// a following line cannot ride along.
const colourPatterns = [
  /^#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/i,
  new RegExp(`^rgba?${commaList(number, number)}$`, 'i'),
  new RegExp(`^rgba?${commaList(percent, percent)}$`, 'i'),
  new RegExp(`^rgba?${spaceList(numberOrPercent, numberOrPercent, numberOrPercent)}$`, 'i'),
  new RegExp(`^hsla?${commaList(hue, percent)}$`, 'i'),
  new RegExp(`^hsla?${spaceList(hue, numberOrPercent, numberOrPercent)}$`, 'i'),
  new RegExp(`^oklch${spaceList(numberOrPercent, numberOrPercent, hue)}$`, 'i'),
]

/**
 * `value` trimmed when it is exactly one CSS colour in hex, rgb(), rgba(), hsl(), hsla() or
 * oklch() notation, else null. Both the legacy comma syntax and the modern space syntax with an
 * optional `/ alpha` are accepted; hues take deg, grad, rad or turn. Colour names, `none`,
 * `var()`, `calc()`, `url()`, anything after the colour and any non-string are refused, so the
 * result is safe to put in an inline `style` as a property's whole value.
 *
 * ```ts
 * cssColour(' #1a2b3c ') // '#1a2b3c'
 * cssColour('red;background-image:url(x)') // null
 * ```
 */
export const cssColour = (value: unknown): string | null => {
  if (typeof value !== 'string') return null

  const trimmed = value.trim()

  return colourPatterns.some((pattern) => pattern.test(trimmed)) ? trimmed : null
}
