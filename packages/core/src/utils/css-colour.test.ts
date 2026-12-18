import { describe, expect, it } from 'vitest'
import { cssColour } from './css-colour.js'

const char = (codePoint: number) => String.fromCodePoint(codePoint)

const accepted = [
  '#abc',
  '#abcd',
  '#a1b2c3',
  '#a1b2c3d4',
  'rgb(10, 20, 30)',
  'rgba(10, 20, 30, 0.5)',
  'rgb(10%, 20%, 30%)',
  'rgba(10%, 20%, 30%, 50%)',
  'rgb(10 20 30)',
  'rgb(10 20 30 / 50%)',
  'rgb(10% 20 30% / 0.5)',
  'hsl(120deg, 50%, 40%)',
  'hsla(120, 50%, 40%, 0.5)',
  'hsl(0.5turn, 50%, 40%)',
  'hsl(120 50% 40%)',
  'hsl(120 50 40)',
  'hsl(120 50% 40% / 0.5)',
  'hsl(2rad 50% 40%)',
  'oklch(70% 0.1 200)',
  'oklch(0.7 40% 200grad)',
  'oklch(0.7 0.1 200deg / 0.5)',
  `rgb(${'\t'}10${'\n'}20${'\r'}30${'\f'}/ 1)`,
]

describe('cssColour', () => {
  it.each(accepted)('accepts %s', (value) => {
    expect(cssColour(value)).toBe(value)
  })

  it('trims surrounding whitespace and ignores case', () => {
    expect(cssColour('  #ABCDEF\n')).toBe('#ABCDEF')
    expect(cssColour('RGB(1, 2, 3)')).toBe('RGB(1, 2, 3)')
    expect(cssColour('OKLCH(70% 0.1 200)')).toBe('OKLCH(70% 0.1 200)')
  })

  // Each of these, written into `style="background-color: …"`, sets something other than one
  // colour: a second declaration, a request to another origin, or a script in old IE.
  it.each([
    'red;background-image:url(https://example.test/x.png)',
    '#123456;position:fixed',
    `#123456${'\n'}position:fixed`,
    '#123456}body{display:none',
    'url(https://example.test/x.png)',
    'rgb(1 2 3) , blue',
    'rgb(1, 2, 3) rgb(4, 5, 6)',
    'expression(alert(1))',
    'var(--accent)',
    'rgb(calc(1), 2, 3)',
  ])('refuses %s', (value) => {
    expect(cssColour(value)).toBeNull()
  })

  it('refuses a colour name, which has no notation to check', () => {
    expect(cssColour('red')).toBeNull()
    expect(cssColour('transparent')).toBeNull()
  })

  it('refuses a malformed hex or a mixed comma and space list', () => {
    expect(cssColour('#abcde')).toBeNull()
    expect(cssColour('#ggg')).toBeNull()
    expect(cssColour('abc123')).toBeNull()
    expect(cssColour('rgb(1, 2 3)')).toBeNull()
    expect(cssColour('rgb(1 2 3, 0.5)')).toBeNull()
    expect(cssColour('oklch(70%, 0.1, 200)')).toBeNull()
  })

  // CSS Color 4: the legacy comma syntax takes rgb() channels as all numbers or all percentages,
  // and hsl() saturation and lightness as percentages only. A browser drops either declaration.
  it('refuses legacy comma lists the grammar does not allow', () => {
    expect(cssColour('rgb(10%, 20, 30)')).toBeNull()
    expect(cssColour('rgb(10, 20%, 30)')).toBeNull()
    expect(cssColour('hsl(120, 50, 40)')).toBeNull()
    expect(cssColour('hsl(120, 50%, 40)')).toBeNull()
    expect(cssColour('hsl(50%, 50%, 40%)')).toBeNull()
    expect(cssColour('rgb(1, 2, 3 / 0.5)')).toBeNull()
  })

  it('refuses a percentage hue and the none keyword', () => {
    expect(cssColour('hsl(50% 50% 40%)')).toBeNull()
    expect(cssColour('oklch(70% 0.1 50%)')).toBeNull()
    expect(cssColour('rgb(none 20 30)')).toBeNull()
    expect(cssColour('oklch(70% 0.1 none)')).toBeNull()
  })

  // JS `\s` matches these, but CSS whitespace is only space, tab, LF, CR and form feed.
  it.each([
    ['a no-break space', 0xa0],
    ['a line separator', 0x2028],
    ['a byte order mark', 0xfeff],
    ['an ideographic space', 0x3000],
    ['a vertical tab', 0x0b],
  ])('refuses %s between channels', (_, codePoint) => {
    expect(cssColour(`rgb(1${char(codePoint)}2 3)`)).toBeNull()
    expect(cssColour(`rgb(1,${char(codePoint)}2, 3)`)).toBeNull()
  })

  it('returns null for an empty or missing value', () => {
    expect(cssColour('')).toBeNull()
    expect(cssColour('   ')).toBeNull()
    expect(cssColour(null)).toBeNull()
    expect(cssColour(undefined)).toBeNull()
  })

  // A request body can put any JSON value where a colour string is expected.
  it.each([[['#abc']], [123], [{ toString: () => '#abc' }], [true]])(
    'returns null for the non-string %j',
    (value) => {
      expect(cssColour(value)).toBeNull()
    },
  )
})
