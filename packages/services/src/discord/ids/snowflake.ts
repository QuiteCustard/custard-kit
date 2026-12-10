const snowflakePattern = /^\d{1,20}$/

/** Whether a value is a Discord ID: a string of 1 to 20 digits. */
export const isSnowflake = (value: unknown): value is string =>
  typeof value === 'string' && snowflakePattern.test(value)

/**
 * Orders two Discord IDs by when they were made, as `Array.prototype.sort` takes: negative when `a`
 * is older. IDs are 64-bit, past the range a `number` holds exactly, so they compare as `bigint`.
 */
export const compareSnowflakes = (a: string, b: string): number => {
  const difference = BigInt(a) - BigInt(b)

  return difference === 0n ? 0 : difference > 0n ? 1 : -1
}

/** The most recently made ID in a list. Throws on an empty list. */
export const newestSnowflake = (ids: string[]): string =>
  ids.reduce((newest, id) => (compareSnowflakes(id, newest) > 0 ? id : newest))

/** The earliest made ID in a list. Throws on an empty list. */
export const oldestSnowflake = (ids: string[]): string =>
  ids.reduce((oldest, id) => (compareSnowflakes(id, oldest) < 0 ? id : oldest))
