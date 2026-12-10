/**
 * Characters as a person counts them: an emoji is one, where `length` counts the two halves of its
 * surrogate pair. Discord's limits on names, descriptions and choices count this way.
 */
export const characterCount = (text: string) => Array.from(text).length

/**
 * The first `limit` characters of `text`, never cutting an emoji in half. `fit-reply` cuts message
 * text by UTF-16 units instead, which stays under Discord's 2000 whichever way Discord counts.
 */
export const firstCharacters = (text: string, limit: number) =>
  Array.from(text).slice(0, limit).join('')
