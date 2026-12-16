import { APIError, type BasePayload } from 'payload'

/** The error for work reaching a transaction that has ended. */
export const transactionEnded = () =>
  new APIError('The transaction ended before the work running in it finished', 503)

// Registry entries of transactions Payload tried to end while `withTransaction`'s work ran. Each
// stays registered until the work settles, refusing every statement.
const refusedSessions = new WeakSet<object>()

/** Marks a registry entry as ended while it stays registered. */
export const refuseSession = (entry: object): void => {
  refusedSessions.add(entry)
}

/** Whether `transactionID` names a transaction in the adapter's registry that still takes work. */
export const isOpenSession = (
  payload: BasePayload,
  transactionID: number | string | null | undefined,
): boolean => {
  const session = transactionID == null ? undefined : payload.db.sessions?.[transactionID]

  return session !== undefined && !refusedSessions.has(session)
}
