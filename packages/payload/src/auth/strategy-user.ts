import { createLocalReq, executeAuthStrategies, type BasePayload, type TypedUser } from 'payload'

/**
 * Who a request's headers sign in as, through Payload's auth strategies: the session cookie, a JWT
 * header or an API key. Unlike `payload.auth()`, it does not calculate every collection's and
 * global's permissions, whose access rules may each query the database. Null when no strategy
 * recognises the headers. Typed as the site's user: `TypedUser`, which the site's generated
 * `payload-types.ts` sets (a union across its auth collections).
 *
 * ```ts
 * const user = await strategyUser(payload, request.headers)
 * ```
 */
export const strategyUser = async (
  payload: BasePayload,
  headers: Headers,
): Promise<TypedUser | null> => {
  // `req` is a strategy argument only in later Payload 3 releases, so it travels in a variable: an
  // inline literal fails the excess-property check against the older types.
  const args = { headers, payload, req: await createLocalReq({ req: { headers } }, payload) }
  const { user } = await executeAuthStrategies(args)

  return user
}
