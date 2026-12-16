import { describe, expect, it } from 'vitest'
import { createProfanityChecker } from './profanity.js'
import { maxProfileTextLength, sanitiseProfileText } from './sanitise-text.js'

// Stripped characters are composed from their code point rather than pasted in. A literal control
// or zero-width character is invisible in the file, so a test can silently assert on the wrong one
// - or, once an editor has normalised it away, on no character at all.
const between = (code: number) => `Ada${String.fromCodePoint(code)}Lovelace`

const hex = (code: number) => `U+${code.toString(16).toUpperCase().padStart(4, '0')}`

const cp = (...codes: number[]) => String.fromCodePoint(...codes)

const zwnj = 0x200c
const zwj = 0x200d

const graphemes = (value: string) => [
  ...new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(value),
]

// Emoji ZWJ sequences, each one grapheme. Covers a bare pictograph on the left, a skin-tone
// modifier and a VS16 between the pictograph and the joiner, and a VS16 after the last one.
const technologist = cp(0x1f469, zwj, 0x1f4bb)
const family = cp(0x1f468, zwj, 0x1f469, zwj, 0x1f467, zwj, 0x1f466)
const toneTechnologist = cp(0x1f469, 0x1f3fd, zwj, 0x1f4bb)
const heartOnFire = cp(0x2764, 0xfe0f, zwj, 0x1f525)
const rainbowFlag = cp(0x1f3f3, 0xfe0f, zwj, 0x1f308)
const womanRunning = cp(0x1f3c3, zwj, 0x2640, 0xfe0f)

// Persian "mi-khaham" (I want): the ZWNJ after the prefix keeps it unjoined from the verb.
const persian = cp(0x645, 0x6cc, zwnj, 0x62e, 0x648, 0x627, 0x647, 0x645)
// Devanagari ksha with ZWJ (half form) and with ZWNJ (explicit virama).
const devanagariHalf = cp(0x915, 0x94d, zwj, 0x937)
const devanagariVirama = cp(0x915, 0x94d, zwnj, 0x937)
// Bengali ra + ZWJ + virama + ya: the ya-phala spelling, joiner between a letter and a mark.
const bengaliYaPhala = cp(0x9b0, zwj, 0x9cd, 0x9af)
// Malayalam "avan" written with the virama + ZWJ chillu, which sits at the end of the word.
const malayalamChillu = cp(0xd05, 0xd35, 0xd28, 0xd4d, zwj)
// Sinhala "shri": sha + al-lakuna + ZWJ + ra + i, the rakaransaya conjunct.
const sinhalaShri = cp(0xdc1, 0xdca, zwj, 0xdbb, 0xdd3)

describe('sanitiseProfileText', () => {
  it('leaves ordinary text alone', () => {
    expect(sanitiseProfileText('Ada Lovelace')).toBe('Ada Lovelace')
  })

  it('collapses space runs and trims', () => {
    expect(sanitiseProfileText('  Ada   Lovelace  ')).toBe('Ada Lovelace')
  })

  // Tab and newline are C0 controls, but they are whitespace to whoever typed them - dropping one
  // outright would read as "AdaLovelace".
  it('folds tabs and newlines into a space rather than dropping them', () => {
    expect(sanitiseProfileText('Ada\tLovelace')).toBe('Ada Lovelace')
    expect(sanitiseProfileText('Ada\nLovelace')).toBe('Ada Lovelace')
    expect(sanitiseProfileText('Ada\r\nLovelace')).toBe('Ada Lovelace')
    expect(sanitiseProfileText('  Ada \t\n Lovelace  ')).toBe('Ada Lovelace')
  })

  it.each([0x00, 0x01, 0x08, 0x0b, 0x0c, 0x1b, 0x1f])(
    'drops the non-whitespace C0 control %s',
    (code) => {
      expect(sanitiseProfileText(between(code))).toBe('AdaLovelace')
    },
  )

  // Both ends of the DEL + C1 range, which is the half of `isStrippableChar` that a "controls are
  // stripped" test reaching only for NUL never touches.
  it.each([0x7f, 0x80, 0x85, 0x9e, 0x9f])('drops DEL/C1 %s', (code) => {
    expect(sanitiseProfileText(between(code))).toBe('AdaLovelace')
  })

  it.each([0x200b, 0x200c, 0x200d, 0x2060, 0x2064, 0xfeff])(
    'strips the zero-width/invisible character %s',
    (code) => {
      expect(sanitiseProfileText(between(code))).toBe('AdaLovelace')
    },
  )

  it.each([0x061c, 0x200e, 0x200f, 0x202a, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069])(
    'strips the bidi control %s, which is what spoofs a name',
    (code) => {
      expect(sanitiseProfileText(between(code))).toBe('AdaLovelace')
    },
  )

  // An isolate left open reorders whatever the page renders after the name, so it goes even when
  // it is the last character.
  it('strips an unclosed isolate at the end of a name', () => {
    expect(sanitiseProfileText(`Ada${cp(0x2067)}`)).toBe('Ada')
    expect(sanitiseProfileText(`${cp(0x2068)}Ada`)).toBe('Ada')
  })

  it.each([0x115f, 0x1160, 0x3164, 0xffa0, 0x2800])(
    'strips the blank-looking filler %s',
    (code) => {
      expect(sanitiseProfileText(between(code))).toBe('AdaLovelace')
    },
  )

  it.each([0x00ad, 0x17b4, 0x17b5, 0x180e, 0xfff0, 0xfff4, 0xfff8])(
    'strips the invisible character %s',
    (code) => {
      expect(sanitiseProfileText(between(code))).toBe('AdaLovelace')
    },
  )

  // A name made only of fillers renders blank, so it has to come back as empty as '' does: that is
  // how a caller learns there is no name left to store.
  it('reports a name of only fillers, isolates and invisible characters as empty', () => {
    expect(sanitiseProfileText(cp(0x3164, 0x3164, 0x3164))).toBe('')
    expect(sanitiseProfileText(cp(0x115f, 0x1160, 0xffa0, 0x2800))).toBe('')
    expect(sanitiseProfileText(` ${cp(0x2066)} ${cp(0x3164)} ${cp(0x2069)} `)).toBe('')
    expect(sanitiseProfileText(cp(zwj, 0x3164, zwnj))).toBe('')
    expect(sanitiseProfileText(cp(0x00ad, 0x17b4, 0x17b5, 0x180e, 0xfff0, 0xfff8))).toBe('')
    expect(sanitiseProfileText(` ${cp(0x00ad)} ${cp(0x180e)} `)).toBe('')
  })

  // The boundary either side of each stripped range: an off-by-one in `isStrippableChar` would
  // start eating ordinary text, and space is the one C0-adjacent character that must survive.
  it.each([
    0x20, 0x21, 0x7e, 0xa0, 0xac, 0xae, 0xe9, 0x061b, 0x061d, 0x115e, 0x1161, 0x17b3, 0x17b6,
    0x180d, 0x180f, 0x200a, 0x2010, 0x2065, 0x206a, 0x205f, 0x2801, 0x3163, 0x3165, 0xff9f, 0xffa1,
    0xfefe, 0xffef, 0xfff9,
  ])('keeps the printable character %s', (code) => {
    expect(sanitiseProfileText(between(code))).toBe(between(code).replace(/\s+/g, ' '))
  })

  // Invisible, but each one carries spelling: CGJ blocks mark reordering (Hebrew), the variation
  // selectors pick an emoji or Mongolian glyph form.
  it.each([0x034f, 0x180b, 0xfe0e, 0xfe0f])('keeps the spelling character %s', (code) => {
    expect(sanitiseProfileText(between(code))).toBe(between(code))
  })

  // The whole stripped set, restated independently of the implementation. Sweeping the BMP is what
  // catches a range widening by accident - a spot check only ever proves the characters it names.
  // ZWNJ and ZWJ are in it because Latin letters never join, so between "Ada" and "Lovelace" they
  // always go.
  it('strips exactly the declared ranges and nothing else', () => {
    const declared = [
      [0x00, 0x1f],
      [0x7f, 0x9f],
      [0x00ad, 0x00ad],
      [0x061c, 0x061c],
      [0x115f, 0x1160],
      [0x17b4, 0x17b5],
      [0x180e, 0x180e],
      [0x200b, 0x200f],
      [0x202a, 0x202e],
      [0x2060, 0x2064],
      [0x2066, 0x2069],
      [0x2800, 0x2800],
      [0x3164, 0x3164],
      [0xfeff, 0xfeff],
      [0xffa0, 0xffa0],
      [0xfff0, 0xfff8],
    ]

    // Folded to a space rather than dropped, so they are in the ranges but not in the outcome.
    const whitespaceControls = [0x09, 0x0a, 0x0d]

    const expected = declared
      .flatMap(([start = 0, end = 0]) =>
        Array.from({ length: end - start + 1 }, (_, i) => start + i),
      )
      .filter((code) => !whitespaceControls.includes(code))

    const actual: number[] = []

    for (let code = 0; code <= 0xffff; code++) {
      // Surrogate halves are not characters on their own and never round-trip; skip the block.
      if (code >= 0xd800 && code <= 0xdfff) continue

      if (sanitiseProfileText(between(code)) === 'AdaLovelace') actual.push(code)
    }

    expect(actual.map(hex)).toEqual(expected.map(hex))
  })

  describe('joiners', () => {
    // Stripping the ZWJ splits one emoji into the several it was built from.
    it.each([
      ['technologist', technologist],
      ['family', family],
      ['technologist with a skin tone', toneTechnologist],
      ['heart on fire', heartOnFire],
      ['rainbow flag', rainbowFlag],
      ['woman running', womanRunning],
    ])('keeps the ZWJ inside the %s emoji', (_, emoji) => {
      expect(sanitiseProfileText(`${emoji} coder`)).toBe(`${emoji} coder`)
      expect(sanitiseProfileText(`coder ${emoji}`)).toBe(`coder ${emoji}`)
      expect(graphemes(sanitiseProfileText(emoji))).toHaveLength(1)
    })

    it.each([
      ['Persian ZWNJ', persian],
      ['Devanagari half-form ZWJ', devanagariHalf],
      ['Devanagari explicit-virama ZWNJ', devanagariVirama],
      ['Bengali ya-phala ZWJ', bengaliYaPhala],
      ['Sinhala rakaransaya ZWJ', sinhalaShri],
    ])('keeps the %s between two letters of its script', (_, word) => {
      expect(sanitiseProfileText(word)).toBe(word)
      expect(sanitiseProfileText(`Ada ${word} Lovelace`)).toBe(`Ada ${word} Lovelace`)
    })

    // The chillu is spelled virama + ZWJ at the end of a word, so this is the one place a trailing
    // joiner changes what is written.
    it('keeps the Malayalam chillu ZWJ after a virama, at the end of a word or of the name', () => {
      expect(sanitiseProfileText(malayalamChillu)).toBe(malayalamChillu)
      expect(sanitiseProfileText(`${malayalamChillu} Ada`)).toBe(`${malayalamChillu} Ada`)
    })

    it.each([zwj, zwnj])('strips a leading or trailing joiner %s', (code) => {
      expect(sanitiseProfileText(`${cp(code)}Ada`)).toBe('Ada')
      expect(sanitiseProfileText(`Ada${cp(code)}`)).toBe('Ada')
      expect(sanitiseProfileText(`${cp(code)}${technologist}`)).toBe(technologist)
      expect(sanitiseProfileText(`${technologist}${cp(code)}`)).toBe(technologist)
      expect(sanitiseProfileText(`${cp(code)}${persian}`)).toBe(persian)
      expect(sanitiseProfileText(`${persian}${cp(code)}`)).toBe(persian)
    })

    it.each([zwj, zwnj])('strips a joiner %s next to whitespace', (code) => {
      expect(sanitiseProfileText(`Ada ${cp(code)}Lovelace`)).toBe('Ada Lovelace')
      expect(sanitiseProfileText(`Ada${cp(code)} Lovelace`)).toBe('Ada Lovelace')
      expect(sanitiseProfileText(` ${cp(code)} Ada`)).toBe('Ada')
      expect(sanitiseProfileText(`${technologist} ${cp(code)}`)).toBe(technologist)
    })

    // A run is padding, not spelling, wherever it sits.
    it('strips a run of joiners entirely', () => {
      expect(sanitiseProfileText(cp(0x1f469, zwj, zwj, 0x1f4bb))).toBe(cp(0x1f469, 0x1f4bb))
      expect(sanitiseProfileText(cp(0x645, 0x6cc, zwnj, zwnj, 0x62e))).toBe(cp(0x645, 0x6cc, 0x62e))
      expect(sanitiseProfileText(cp(0x915, 0x94d, zwnj, zwj, 0x937))).toBe(cp(0x915, 0x94d, 0x937))
      expect(sanitiseProfileText(cp(0xd28, 0xd4d, zwj, zwj))).toBe(cp(0xd28, 0xd4d))
    })

    it('strips a joiner between characters it cannot affect', () => {
      // Latin, Cyrillic and CJK never join.
      expect(sanitiseProfileText(cp(0x61, zwj, 0x62))).toBe('ab')
      expect(sanitiseProfileText(cp(0x430, zwnj, 0x431))).toBe(cp(0x430, 0x431))
      expect(sanitiseProfileText(cp(0x5c71, zwj, 0x7530))).toBe(cp(0x5c71, 0x7530))
      // A ZWJ only joins pictographs when the left side is one.
      expect(sanitiseProfileText(cp(0x61, zwj, 0x1f4bb))).toBe(cp(0x61, 0x1f4bb))
      expect(sanitiseProfileText(cp(0x1f469, zwj, 0x61))).toBe(cp(0x1f469, 0x61))
      // ZWNJ has no part in an emoji sequence.
      expect(sanitiseProfileText(cp(0x1f469, zwnj, 0x1f4bb))).toBe(cp(0x1f469, 0x1f4bb))
      // Two scripts that each use joiners, but not across each other.
      expect(sanitiseProfileText(cp(0x645, zwnj, 0x915))).toBe(cp(0x645, 0x915))
      // A script letter against a digit or punctuation of the same script.
      expect(sanitiseProfileText(cp(0x645, zwnj, 0x661))).toBe(cp(0x645, 0x661))
      expect(sanitiseProfileText(cp(0x915, zwj, 0x964))).toBe(cp(0x915, 0x964))
      // A ZWJ after a Devanagari letter rather than its virama still needs a letter after it.
      expect(sanitiseProfileText(cp(0x915, zwj))).toBe(cp(0x915))
      // ZWNJ after a virama at the end of the name changes nothing.
      expect(sanitiseProfileText(cp(0x915, 0x94d, zwnj))).toBe(cp(0x915, 0x94d))
    })

    // Another stripped character between a letter and a joiner does not shield the joiner: it is
    // judged on what is left around it.
    it('judges a joiner on its neighbours after other characters are stripped', () => {
      expect(sanitiseProfileText(cp(0x645, 0x6cc, 0x200b, zwnj, 0x62e))).toBe(
        cp(0x645, 0x6cc, zwnj, 0x62e),
      )
      expect(sanitiseProfileText(cp(0x61, 0x200b, zwj, 0x62))).toBe('ab')
      expect(sanitiseProfileText(cp(0x1f469, 0x2066, zwj, 0x1f4bb))).toBe(technologist)
    })
  })

  describe('regressions', () => {
    it.each([
      ['plain ASCII', 'Ada Lovelace_99'],
      ['accents', 'Zoë Ångström-Núñez'],
      ['CJK', cp(0x5c71, 0x7530, 0x592a, 0x90ce)],
      ['Hangul', cp(0xd55c, 0xad6d, 0xc5b4)],
      ['an RTL name', cp(0x5d3, 0x5d5, 0x5d3, 0x20, 0x645, 0x62d, 0x645, 0x62f)],
      ['combining marks', `Zoe${cp(0x308)} Ame${cp(0x301)}lie`],
      ['a flag', cp(0x1f1ec, 0x1f1e7)],
      ['a subdivision flag', cp(0x1f3f4, 0xe0067, 0xe0062, 0xe0065, 0xe006e, 0xe0067, 0xe007f)],
      ['a keycap', cp(0x31, 0xfe0f, 0x20e3)],
    ])('leaves %s unchanged', (_, name) => {
      expect(sanitiseProfileText(name)).toBe(name)
    })

    // The profanity check runs on the sanitised name, so a stripped character must close the gap
    // it was put there to open.
    it.each([
      0x200b,
      zwnj,
      zwj,
      0x2060,
      0xfeff,
      0x061c,
      0x2066,
      0x2069,
      0x3164,
      0x2800,
      0x115f,
      0x00ad,
      0x17b4,
      0x17b5,
      0x180e,
      0xfff0,
      0xfff8,
    ])('closes the gap %s leaves inside a blocked word', (code) => {
      const isProfane = createProfanityChecker()
      const name = sanitiseProfileText(`f${cp(code)}u${cp(code)}c${cp(code)}k`)

      expect(name).toBe('fuck')
      expect(isProfane(name)).toBe(true)
    })

    it('gives the same result when run twice', () => {
      const inputs = [
        `  ${technologist}${cp(zwj)} ${persian}${cp(zwnj)} `,
        `${malayalamChillu}${cp(zwj)}`,
        `${cp(0x2067)}${family} ${cp(0x3164)}`,
        `${devanagariHalf}${cp(0x200b)}${bengaliYaPhala}`,
      ]

      for (const input of inputs) {
        const once = sanitiseProfileText(input)

        expect(sanitiseProfileText(once)).toBe(once)
      }
    })
  })

  describe('length cap', () => {
    it('caps length', () => {
      expect(sanitiseProfileText('a'.repeat(200))).toHaveLength(maxProfileTextLength)
      expect(sanitiseProfileText('abcdef', 3)).toBe('abc')
    })

    it('applies no cap when given Infinity', () => {
      expect(sanitiseProfileText('a'.repeat(500), Infinity)).toHaveLength(500)
    })

    // The cap counts UTF-16 units, which is what a Payload text field's `maxLength` counts, so a
    // sanitised value always passes the field that shares the cap.
    it('counts UTF-16 units, as a field maxLength does', () => {
      const emoji = cp(0x1f600)
      const capped = sanitiseProfileText(emoji.repeat(40), 32)

      expect(capped).toBe(emoji.repeat(16))
      expect(capped.length).toBe(32)
    })

    // Slicing by UTF-16 unit can cut an emoji in half, leaving a lone surrogate that no longer
    // round-trips through JSON or a database.
    it('never cuts a surrogate pair in half', () => {
      const cut = sanitiseProfileText(`${'a'.repeat(99)}😀`)

      expect(cut.isWellFormed()).toBe(true)
      expect(cut).toBe('a'.repeat(99))
    })

    // Every one of these is a single grapheme that straddles unit 32: cut by unit or code point it
    // would leave half an emoji, a letter without its accent, or a dangling joiner.
    it.each([
      ['a family emoji', family],
      ['a skin-toned ZWJ emoji', toneTechnologist],
      ['a flag', cp(0x1f1ec, 0x1f1e7)],
      ['a letter and its accent', `e${cp(0x301)}`],
    ])('drops %s that straddles the 32-unit cap whole', (_, grapheme) => {
      const name = `${'a'.repeat(31)}${grapheme}`
      const capped = sanitiseProfileText(name, 32)

      expect(capped).toBe('a'.repeat(31))
      expect(capped.length).toBeLessThanOrEqual(32)
    })

    it('keeps a grapheme that ends exactly on the cap', () => {
      const name = `${'a'.repeat(32 - family.length)}${family}`

      expect(sanitiseProfileText(`${name}zz`, 32)).toBe(name)
    })

    // ZWNJ belongs to the grapheme before it, so the cut can fall between it and the letter it was
    // keeping apart. It is then trailing, and goes.
    it('strips a joiner the cut leaves at the end', () => {
      const name = `${'a'.repeat(28)} ${cp(0x645, 0x6cc, zwnj, 0x62e)}`

      expect(sanitiseProfileText(name, 32)).toBe(`${'a'.repeat(28)} ${cp(0x645, 0x6cc)}`)
    })

    it('trims a space the cut leaves at the end', () => {
      expect(sanitiseProfileText(`${'a'.repeat(31)} bcd`, 32)).toBe('a'.repeat(31))
    })

    it('reports a name whose only grapheme is over the cap as empty', () => {
      expect(sanitiseProfileText(family, 4)).toBe('')
    })
  })

  it('keeps emoji that fit', () => {
    expect(sanitiseProfileText('hi 😀')).toBe('hi 😀')
  })

  it('handles input that sanitises away to nothing', () => {
    expect(sanitiseProfileText('')).toBe('')
    expect(sanitiseProfileText('   ')).toBe('')
    expect(sanitiseProfileText(String.fromCodePoint(0x200b, 0x00, 0x9f))).toBe('')
  })
})
