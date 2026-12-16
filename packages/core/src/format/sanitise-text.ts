const zwnj = 0x200c
const zwj = 0x200d

// True for characters that have no place in a display name and only serve abuse: C0/C1 controls
// and DEL, zero-width and invisible formatting chars, every bidi control (the embeddings,
// overrides, isolates and marks used for name spoofing), and the blank-looking fillers that make a
// name render as nothing. ZWNJ and ZWJ are absent: `keepsJoiner` decides those. Some invisible
// characters stay because they carry spelling: U+034F combining grapheme joiner (blocks mark
// reordering in Hebrew), the variation selectors and the tag characters (emoji forms and
// subdivision flags).
const isStrippableChar = (code: number): boolean =>
  (code >= 0x00 && code <= 0x1f) || // C0 controls
  (code >= 0x7f && code <= 0x9f) || // DEL + C1 controls
  code === 0x00ad || // soft hyphen
  code === 0x061c || // Arabic letter mark
  code === 0x115f || // Hangul choseong filler
  code === 0x1160 || // Hangul jungseong filler
  code === 0x17b4 || // Khmer inherent vowel aq
  code === 0x17b5 || // Khmer inherent vowel aa
  code === 0x180e || // Mongolian vowel separator
  code === 0x200b || // zero-width space
  code === 0x200e || // left-to-right mark
  code === 0x200f || // right-to-left mark
  (code >= 0x202a && code <= 0x202e) || // bidi embedding/override controls
  (code >= 0x2060 && code <= 0x2064) || // word joiner + invisible operators
  (code >= 0x2066 && code <= 0x2069) || // bidi isolates
  code === 0x2800 || // braille pattern blank
  code === 0x3164 || // Hangul filler
  code === 0xfeff || // zero-width no-break space / BOM
  code === 0xffa0 || // halfwidth Hangul filler
  (code >= 0xfff0 && code <= 0xfff8) // unassigned specials

// Scripts whose spelling depends on ZWNJ and ZWJ: the cursive ones (joining forms) and the Brahmic
// ones (conjuncts, half forms, explicit viramas). Matched on Script_Extensions so the Arabic
// harakat, which are Script=Inherited, count as Arabic.
const joiningScripts = [
  'Arabic',
  'Syriac',
  'Nko',
  'Mongolian',
  'Mandaic',
  'Manichaean',
  'Psalter_Pahlavi',
  'Hanifi_Rohingya',
  'Sogdian',
  'Adlam',
  'Phags_Pa',
  'Devanagari',
  'Bengali',
  'Gurmukhi',
  'Gujarati',
  'Oriya',
  'Tamil',
  'Telugu',
  'Kannada',
  'Malayalam',
  'Sinhala',
  'Khmer',
  'Myanmar',
].map((script) => new RegExp(`^\\p{Script_Extensions=${script}}$`, 'u'))

const letterOrMark = /^[\p{L}\p{M}]$/u

const pictographic = /^\p{Extended_Pictographic}$/u

// Virama + ZWJ spells a Malayalam chillu, or a Brahmic half form, at the end of a word, so a ZWJ
// after one of these is kept even with no letter after it.
const viramas = new Set([
  0x094d, 0x09cd, 0x0a4d, 0x0acd, 0x0b4d, 0x0bcd, 0x0c4d, 0x0ccd, 0x0d4d, 0x0dca, 0x1039, 0x103a,
  0x17d2,
])

const isJoiner = (char: string | undefined): boolean =>
  char === String.fromCodePoint(zwnj) || char === String.fromCodePoint(zwj)

const shareJoiningScript = (left: string, right: string): boolean =>
  letterOrMark.test(left) &&
  letterOrMark.test(right) &&
  joiningScripts.some((script) => script.test(left) && script.test(right))

const graphemes = new Intl.Segmenter('en', { granularity: 'grapheme' })

// Code-point indexes, into `chars`, where a grapheme cluster starts.
const clusterStarts = (chars: string[]): Set<number> => {
  const starts = new Set<number>()
  let index = 0

  for (const { segment } of graphemes.segment(chars.join(''))) {
    starts.add(index)
    index += [...segment].length
  }

  return starts
}

// Whether the joiner at `chars[index]` sits between two characters it joins. Judged on its
// immediate neighbours only, so a joiner beside another joiner, whitespace, or either end of the
// text always goes; that makes the pass idempotent, since a kept joiner's neighbours are kept too.
// - ZWJ inside an emoji ZWJ sequence: the next char is a pictograph and the segmenter puts it in
//   the joiner's cluster, which is grapheme rule GB11 (pictograph, Extend*, ZWJ, pictograph).
// - ZWNJ or ZWJ between two letters or marks of one script in `joiningScripts`.
// - ZWJ after a Brahmic virama, unless another joiner follows.
const keepsJoiner = (chars: string[], index: number, starts: Set<number>): boolean => {
  const char = chars[index]
  const before = chars[index - 1]
  const after = chars[index + 1]

  if (before === undefined || isJoiner(before) || isJoiner(after)) return false

  const isZwj = char === String.fromCodePoint(zwj)

  if (isZwj && viramas.has(before.codePointAt(0) ?? 0)) return true

  if (after === undefined) return false

  if (isZwj && pictographic.test(after) && !starts.has(index + 1)) return true

  return shareJoiningScript(before, after)
}

const pruneJoiners = (value: string): string => {
  const chars = [...value]
  const starts = clusterStarts(chars)

  return chars
    .filter((char, index) => !isJoiner(char) || keepsJoiner(chars, index, starts))
    .join('')
}

// The whole graphemes that fit in `maxLength` UTF-16 units.
const capGraphemes = (value: string, maxLength: number): string => {
  if (value.length <= maxLength) return value

  let out = ''

  for (const { segment } of graphemes.segment(value)) {
    if (out.length + segment.length > maxLength) break

    out += segment
  }

  return out
}

/**
 * Default storage cap for user-facing profile text (display names, aliases), in UTF-16 units. Give
 * a collection's field `maxLength` this same constant so the schema and the sanitiser can't drift
 * apart; a form is free to enforce a stricter cap of its own on top.
 */
export const maxProfileTextLength = 100

/**
 * Strips control, zero-width, bidi-control and blank-filler characters from user-supplied text,
 * collapses whitespace, trims, and caps the length.
 *
 * The escape below is the point: a literal zero-width space would be invisible here, making the
 * example look like it only trims.
 *
 * ```ts
 * sanitiseProfileText('  Ana​Lyst  ') // 'AnaLyst'
 * ```
 *
 * ZWNJ (U+200C) and ZWJ (U+200D) stay only where they join the characters either side: inside an
 * emoji ZWJ sequence, between two letters of a script that spells with them (Arabic and Persian,
 * Syriac, Mongolian, the Brahmic scripts such as Devanagari, Bengali, Malayalam and Sinhala), and
 * a ZWJ after a Brahmic virama. A leading, trailing or repeated joiner, or one between characters
 * it cannot affect, is stripped.
 *
 * `maxLength` counts UTF-16 units, as a Payload text field's `maxLength` does, and the cut keeps
 * whole graphemes: it never splits an emoji, a flag or a letter from its accent. Pass `Infinity`
 * for no cap.
 *
 * Returns `''` when nothing is left, including for a name made only of invisible or blank-looking
 * characters, so a caller refuses it as it refuses an empty name.
 *
 * Defence-in-depth for what gets STORED - RTL-override spoofing, invisible padding, layout-breaking
 * controls - not an XSS boundary. Output encoding is still the renderer's job.
 */
export const sanitiseProfileText = (value: string, maxLength = maxProfileTextLength): string => {
  let out = ''

  for (const char of value) {
    const code = char.codePointAt(0) ?? 0

    // Tab, newline and carriage return are C0 controls, but they are whitespace to whoever typed
    // them: dropping one outright would join the words either side ("Ada\tLovelace" reading as
    // "AdaLovelace"). They become a space, which the collapse below then folds into any run.
    if (code === 0x09 || code === 0x0a || code === 0x0d) out += ' '
    else if (!isStrippableChar(code)) out += char
  }

  // Joiners are judged before the collapse, so one beside a space goes with it rather than being
  // left at the edge of the trimmed text.
  const cleaned = pruneJoiners(out).replace(/\s+/g, ' ').trim()

  // The cut can leave a joiner at the new end (a ZWNJ belongs to the grapheme before it), so the
  // capped text is judged again.
  return pruneJoiners(capGraphemes(cleaned, maxLength)).trimEnd()
}
