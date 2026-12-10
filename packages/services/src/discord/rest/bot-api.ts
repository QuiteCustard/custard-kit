import { sleep } from '@quitecustard/core/utils/sleep'
import { discordApiBase, jsonRequest, retryAfterSeconds } from './api.js'

/** Bot credentials. `botToken` falls back to `DISCORD_APP_TOKEN` when omitted. */
export type DiscordBotAuth = { botToken?: string }

/** Bot credentials, plus a time limit for {@link fetchBotApi}. */
export type DiscordBotRequestOptions = DiscordBotAuth & {
  /**
   * Epoch milliseconds. A rate-limit wait that would end after it throws at once instead of
   * sleeping; {@link isPastDeadline} recognises that throw.
   */
  deadline?: number
}

const pastDeadlineName = 'DiscordPastDeadline'

/**
 * Whether {@link fetchBotApi} stopped because a rate-limit wait would end after its `deadline`: work
 * that ran out of time, as opposed to a failed request.
 */
export const isPastDeadline = (error: unknown): boolean =>
  error instanceof Error && error.name === pastDeadlineName

/**
 * A bot-token request to Discord's REST API. `buildRequest` runs per attempt, since a body can only
 * be sent once; set an audit log reason there with an `X-Audit-Log-Reason` header, URL-encoded.
 * Each attempt times out after 10 seconds, and every 429 is logged and retried up to 5 times.
 * Throws without a token, on a Retry-After over 30 seconds or one that would end after `deadline`,
 * and when the rate limit outlasts the retries.
 */
export const fetchBotApi = async (
  path: string,
  what: string,
  { deadline, ...auth }: DiscordBotRequestOptions = {},
  buildRequest: () => RequestInit = () => ({}),
): Promise<Response> => {
  const botToken = auth.botToken ?? process.env.DISCORD_APP_TOKEN

  if (!botToken) throw new Error('No Discord bot token: pass `botToken` or set DISCORD_APP_TOKEN')

  for (let attempt = 0; attempt < 5; attempt++) {
    const request = buildRequest()
    const headers = new Headers(request.headers)

    headers.set('Authorization', `Bot ${botToken}`)

    const response = await fetch(`${discordApiBase}${path}`, {
      signal: AbortSignal.timeout(10_000),
      ...request,
      headers,
    })

    if (response.status !== 429) return response

    const retryAfter = retryAfterSeconds(response.headers.get('Retry-After'))
    console.warn(`[discord] 429 ${what} (attempt ${attempt + 1}/5, retry-after ${retryAfter}s)`)

    const waitTooLong = `Discord asked for a ${retryAfter}s wait, over the 30s limit`
    const endsLate = deadline !== undefined && Date.now() + retryAfter * 1000 > deadline

    if (attempt === 4) break

    // Checked before the 30s cap, so every wait that ends late reads as out of time.
    if (endsLate) {
      const late = new Error(
        `Discord asked for a ${retryAfter}s wait on ${what}, past the deadline`,
      )

      late.name = pastDeadlineName
      throw late
    }

    if (retryAfter > 30) throw new Error(waitTooLong)

    await sleep(retryAfter * 1000)
  }

  throw new Error(`Discord rate-limited ${what} 5 times in a row`)
}

/**
 * Whether this process may deliver to Discord - the calls that reach people, as opposed to a read
 * or a reply to a request Discord itself made. Off unless `DISCORD_DELIVERY` is `true`.
 *
 * Production sets it. A test run, a script, and a development session pointed at a copy of
 * production data (which carries production's bot token and channel ids) do not, so nothing they
 * run posts into a real channel.
 */
export const discordDeliveryAllowed = (flag = process.env.DISCORD_DELIVERY): boolean =>
  flag === 'true'

/** What a skipped delivery reports, as a throw or a log line. */
export const deliveryOffMessage = (what: string) =>
  `Discord delivery is off (DISCORD_DELIVERY isn't true): skipped ${what}`

/**
 * A bot-token POST with the same 429/timeout discipline as the GET path - for the routes this
 * module doesn't wrap, such as opening a DM channel and posting to it.
 *
 * Throws without sending unless {@link discordDeliveryAllowed}: set `DISCORD_DELIVERY=true` in the
 * environment that is meant to post.
 */
export const postBotApi = async (
  path: string,
  body: Record<string, unknown>,
  what: string,
  auth: DiscordBotAuth = {},
): Promise<Response> => {
  if (!discordDeliveryAllowed()) throw new Error(deliveryOffMessage(what))

  return fetchBotApi(path, what, auth, () => jsonRequest('POST', body))
}
