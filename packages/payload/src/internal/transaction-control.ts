// Characters that can continue an identifier or keyword, so a `$` or `E` after one is part of it.
const identifierChar = /[A-Za-z0-9_$]$/

/** The index just past the quoted run opening at `start`, a doubled quote standing for itself. */
const skipQuoted = (text: string, start: number, quote: string, backslashEscapes: boolean) => {
  let index = start + 1

  while (index < text.length) {
    const char = text[index]

    if (backslashEscapes && char === '\\') index += 2
    else if (char !== quote) index++
    else if (text[index + 1] === quote) index += 2
    else return index + 1
  }

  return text.length
}

/** The index just past the block comment opening at `start`; block comments nest. */
const skipBlockComment = (text: string, start: number) => {
  let depth = 0
  let index = start

  while (index < text.length) {
    if (text.startsWith('/*', index)) {
      depth++
      index += 2
    } else if (text.startsWith('*/', index)) {
      depth--
      index += 2

      if (depth === 0) return index
    } else index++
  }

  return text.length
}

/**
 * The top-level statements in `text`, split on `;`, with comments, string literals, quoted
 * identifiers and dollar-quoted bodies blanked out, so only the statements' own words are left.
 * A quoted identifier stands in as `x`, so it still reads as a word.
 */
const topLevelStatements = (text: string): string[] => {
  const statements: string[] = []
  let current = ''
  let index = 0

  while (index < text.length) {
    const rest = text.slice(index, index + 2)
    const char = text[index] ?? ''
    const dollarTag = char === '$' ? /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(text.slice(index)) : null

    if (rest === '--') {
      const end = text.indexOf('\n', index)

      index = end === -1 ? text.length : end + 1
      current += ' '
    } else if (rest === '/*') {
      index = skipBlockComment(text, index)
      current += ' '
    } else if (char === "'") {
      const escapeString = /[Ee]$/.test(current) && !identifierChar.test(current.slice(0, -1))

      index = skipQuoted(text, index, "'", escapeString)
      current += ' '
    } else if (char === '"') {
      index = skipQuoted(text, index, '"', false)
      current += ' x '
    } else if (dollarTag && !identifierChar.test(current)) {
      const close = text.indexOf(dollarTag[0], index + dollarTag[0].length)

      index = close === -1 ? text.length : close + dollarTag[0].length
      current += ' '
    } else if (char === ';') {
      statements.push(current)
      current = ''
      index++
    } else {
      current += char
      index++
    }
  }

  statements.push(current)

  return statements
}

/** Whether one statement, comments and literals blanked, begins or ends a transaction block. */
const isTransactionControl = (statement: string): boolean => {
  const [first, second, third] = statement.trim().toUpperCase().split(/\s+/, 3)

  switch (first) {
    case 'COMMIT':
    case 'END':
    case 'ABORT':
    case 'BEGIN':
      return true
    case 'ROLLBACK': {
      const toSavepoint =
        second === 'TO' || ((second === 'WORK' || second === 'TRANSACTION') && third === 'TO')

      return !toSavepoint
    }
    case 'START':
    case 'PREPARE':
      return second === 'TRANSACTION'
    default:
      return false
  }
}

/**
 * Whether `text` holds a top-level statement that ends a transaction block or begins one: COMMIT,
 * END, ABORT, ROLLBACK (not ROLLBACK TO a savepoint), BEGIN, START TRANSACTION or PREPARE
 * TRANSACTION, chained or not. Savepoints, and those words inside a comment, a string literal, a
 * quoted identifier or a dollar-quoted body, don't count. Literals are read as
 * `standard_conforming_strings` reads them by default.
 */
export const sendsTransactionControl = (text: string): boolean =>
  topLevelStatements(text).some(isTransactionControl)
