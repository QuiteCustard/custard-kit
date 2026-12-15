import { cookies } from 'next/headers.js'
import { generatePayloadCookie, type SanitizedCollectionConfig } from 'payload'

// Payload spells sameSite with the config's own casing ('Lax'); Next's cookie store accepts only the
// lowercase forms. Mapped arm by arm rather than lowercased so the union stays exhaustive and a new
// value fails to compile here instead of silently becoming undefined.
const nextSameSite = (
  value: 'Lax' | 'None' | 'Strict' | undefined,
): 'lax' | 'none' | 'strict' | undefined => {
  if (value === 'Lax') return 'lax'
  if (value === 'None') return 'none'
  if (value === 'Strict') return 'strict'

  return undefined
}

/**
 * Writes the Payload session cookie into Next's cookie store the way Payload's own `login`
 * operation does, for a session minted outside `login` (an OAuth callback, a re-issued token).
 *
 * No flag is named at the call site: `secure`, `sameSite`, `domain` and the expiry all come from the
 * auth collection's `auth` config, so changing that config moves every login path at once. Payload
 * also turns `secure` on whenever `sameSite` is 'None', which a hand-written flag list misses, and
 * the browser then drops the cookie. Call it from a server action or route handler.
 *
 * ```ts
 * await setAuthCookie({
 *   auth: payload.collections.users.config.auth,
 *   cookiePrefix: payload.config.cookiePrefix,
 *   token,
 * })
 * ```
 */
export const setAuthCookie = async ({
  auth,
  cookiePrefix,
  token,
}: {
  auth: SanitizedCollectionConfig['auth']
  cookiePrefix: string
  token: string
}): Promise<void> => {
  const cookie = generatePayloadCookie<{
    collectionAuthConfig: SanitizedCollectionConfig['auth']
    cookiePrefix: string
    returnCookieAsObject: true
    token: string
  }>({
    collectionAuthConfig: auth,
    cookiePrefix,
    returnCookieAsObject: true,
    token,
  })

  const cookieStore = await cookies()

  cookieStore.set({
    name: cookie.name,
    value: cookie.value ?? '',
    // Payload hands back the expiry pre-formatted as a UTC string; the cookie store wants a Date.
    expires: cookie.expires ? new Date(cookie.expires) : undefined,
    domain: cookie.domain,
    path: cookie.path,
    httpOnly: cookie.httpOnly,
    secure: cookie.secure,
    sameSite: nextSameSite(cookie.sameSite),
  })
}
