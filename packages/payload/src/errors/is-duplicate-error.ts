import { isRecord } from '@quitecustard/core/utils/is-record'
import { fieldErrorMessages } from './field-errors.js'

const uniqueViolation = '23505'

/** The driver's error code on `e` or on the error it wraps, as Drizzle wraps the driver's. */
const codeOf = (e: unknown) => {
  if (!isRecord(e)) return null
  if (typeof e.code === 'string') return e.code

  return isRecord(e.cause) && typeof e.cause.code === 'string' ? e.cause.code : null
}

/** Whether `e` is a ValidationError Payload's Drizzle adapter made from a unique violation. */
const isConvertedViolation = (e: unknown) =>
  isRecord(e) &&
  isRecord(e.data) &&
  Array.isArray(e.data.errors) &&
  e.data.errors.some((entry) => isRecord(entry) && typeof entry.tableName === 'string')

/**
 * Detects Postgres unique constraint violations (code 23505) caused by concurrent writes.
 * Only these warrant a recovery lookup - other errors (network, permissions, etc.) should fail fast.
 *
 * Payload surfaces the violation in two shapes: the raw driver error, its code on the error or on
 * the `cause` Drizzle wraps it in, or a `ValidationError` the adapter converts it to. The adapter's
 * field error is in the admin's language ("Value must be unique", "Wert muss einzigartig sein"), so
 * it is read by its shape: only the conversion gives an entry a `tableName`. The English words are
 * matched too, for a copy that lost its fields (a REST body, a stringified error).
 *
 * `ValidationError`'s top-level message ("The following field is invalid: <field>") names whichever
 * field failed for ANY reason, not only uniqueness - matching on it here would misclassify an
 * unrelated failure (a required field left blank, say) as a duplicate.
 */
export const isDuplicateError = (e: unknown): boolean => {
  if (codeOf(e) === uniqueViolation || isConvertedViolation(e)) return true
  if (fieldErrorMessages(e).some((message) => message.toLowerCase().includes('unique'))) return true

  const message = e instanceof Error ? e.message : String(e)

  return (
    message.includes('duplicate key') ||
    message.includes('unique constraint') ||
    message.includes(uniqueViolation)
  )
}
