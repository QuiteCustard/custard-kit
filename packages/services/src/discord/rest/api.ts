/**
 * Base URL for direct Discord REST calls - bot token, OAuth, interaction responses. Webhook sends
 * don't use it: those post to a full URL that already embeds its own credential token.
 */
export const discordApiBase = 'https://discord.com/api/v10'

/** A request whose body is `body` as JSON. */
export const jsonRequest = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
})

/**
 * Seconds to wait from a 429's Retry-After header: seconds, or an HTTP-date. Anything unreadable
 * reads as one second.
 */
export const retryAfterSeconds = (header: string | null): number => {
  const asNumber = parseFloat(header ?? '')

  if (Number.isFinite(asNumber)) return Math.max(0, asNumber)

  const asDate = Date.parse(header ?? '')

  if (Number.isFinite(asDate)) return Math.max(0, (asDate - Date.now()) / 1000)

  return 1
}
