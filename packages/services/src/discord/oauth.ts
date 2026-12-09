import { sleep } from '@quitecustard/core/utils/sleep'
import { isRecord } from '@quitecustard/core/utils/is-record'
import { discordApiBase, jsonRequest, retryAfterSeconds } from './api.js'

/** OAuth app credentials, each falling back to its environment variable when omitted. */
export type DiscordAppAuth = { appId?: string; clientSecret?: string }

/** Bot credentials. `botToken` falls back to `DISCORD_APP_TOKEN` when omitted. */
export type DiscordBotAuth = { botToken?: string }

const unreadableUser = 'Discord sent a user without an id or username'
const missingOauthCredentials =
  'No Discord OAuth credentials: pass `appId`/`clientSecret` or set DISCORD_APP_ID / DISCORD_CLIENT_SECRET'

/** The subset of a Discord user this client parses out and guarantees the shape of. */
export interface DiscordUser {
  id: string
  username: string
  global_name: string | null
}

const parseDiscordUser = (data: unknown): DiscordUser => {
  if (!isRecord(data)) throw new Error(unreadableUser)

  const { id, username, global_name: globalName } = data

  if (typeof id !== 'string' || id === '') throw new Error(unreadableUser)
  if (typeof username !== 'string') throw new Error(unreadableUser)

  return { id, username, global_name: typeof globalName === 'string' ? globalName : null }
}

/**
 * Exchanges a Discord OAuth authorization code for an access token.
 * Throws if the exchange fails.
 */
export const exchangeCode = async (
  code: string,
  codeVerifier: string,
  redirectUri: string,
  auth: DiscordAppAuth = {},
): Promise<string> => {
  const clientId = auth.appId ?? process.env.DISCORD_APP_ID
  const clientSecret = auth.clientSecret ?? process.env.DISCORD_CLIENT_SECRET

  if (!clientId || !clientSecret || !redirectUri) throw new Error(missingOauthCredentials)

  const params = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri,
    code_verifier: codeVerifier,
  })

  const response = await fetch(`${discordApiBase}/oauth2/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params,
    signal: AbortSignal.timeout(10_000),
  })

  const status = `${response.status} ${response.statusText}`

  if (!response.ok) throw new Error(`Couldn't exchange the Discord OAuth code: ${status}`)

  const data: unknown = await response.json()
  const token = isRecord(data) && typeof data.access_token === 'string' ? data.access_token : ''

  if (token === '') throw new Error('Discord sent a token response without an access token')

  return token
}

/**
 * A bot-token request to Discord's REST API. `buildRequest` runs per attempt, since a body can only
 * be sent once. Each attempt times out after 10 seconds, and every 429 is logged and retried up to
 * 5 times. Throws without a token, on a Retry-After over 30 seconds, and when the rate limit
 * outlasts the retries.
 */
export const fetchBotApi = async (
  path: string,
  what: string,
  auth: DiscordBotAuth = {},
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

    if (attempt === 4) break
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

/**
 * NOTE: /users/{id} has one of Discord's stingiest per-route buckets - for bulk lookups, resolve
 * as many ids as possible via fetchGuildMemberUsernames first and keep this as the fallback.
 */
export const fetchDiscordUserById = async (
  userId: string,
  auth: DiscordBotAuth = {},
): Promise<DiscordUser> => {
  const response = await fetchBotApi(`/users/${userId}`, `fetching user ${userId}`, auth)
  const status = `${response.status} ${response.statusText}`

  if (!response.ok) throw new Error(`Couldn't fetch Discord user ${userId}: ${status}`)

  return parseDiscordUser(await response.json())
}

/**
 * Fetches every member of a guild as a Discord-user-id → username map via List Guild Members
 * (1000 per request), so a bulk lookup costs a handful of calls instead of one /users/{id} call
 * per person against that route's far stricter bucket. Requires the bot to be in the guild AND
 * the GUILD_MEMBERS privileged intent enabled for the app (Developer Portal toggle) - either
 * missing surfaces as a thrown 403. Entries that don't parse are skipped rather than failing the
 * whole list: the map is a positive cache, anyone absent just falls back to a per-id fetch.
 */
export const fetchGuildMemberUsernames = async (
  guildId: string,
  auth: DiscordBotAuth = {},
): Promise<Map<string, string>> => {
  const usernames = new Map<string, string>()
  let after = '0'

  // The page cap only guards against a cursor bug looping forever (100 pages = 100k members).
  for (let page = 0; page < 100; page++) {
    const cursorBefore = after

    const response = await fetchBotApi(
      `/guilds/${guildId}/members?limit=1000&after=${after}`,
      `listing members of guild ${guildId}`,
      auth,
    )

    const status = `${response.status} ${response.statusText}`

    if (!response.ok) throw new Error(`Couldn't list the members of guild ${guildId}: ${status}`)

    const data: unknown = await response.json()

    const notList = `Discord sent guild ${guildId}'s members as a non-list`

    if (!Array.isArray(data)) throw new Error(notList)

    for (const entry of data) {
      if (!isRecord(entry) || !isRecord(entry.user)) continue

      // Pages are sorted ascending by user id, so the cursor advances on ANY entry carrying an id -
      // not only the ones that parse. Advancing only on success would re-request the same page
      // forever when a whole page fails to parse.
      if (typeof entry.user.id === 'string') after = entry.user.id

      try {
        const user = parseDiscordUser(entry.user)
        usernames.set(user.id, user.username)
      } catch {
        // Unparseable member - leave them out, the caller's per-id fallback covers them.
      }
    }

    // A full page that moved no cursor would repeat forever; stop rather than spin.
    if (data.length < 1000 || after === cursorBefore) break
  }

  return usernames
}

/**
 * Parses a comma-separated guild list - members can be spread across several servers, and each is
 * queried in turn. Deduped, trimmed, empties removed. Defaults to `DISCORD_GUILD_IDS`.
 */
export const discordGuildIds = (raw = process.env.DISCORD_GUILD_IDS): string[] => [
  ...new Set(
    (raw ?? '')
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean),
  ),
]

/**
 * Resolves Discord ids to usernames by sweeping several guild member lists and merging them.
 *
 * Each guild is queried independently and its results merged (first hit wins), so a guild the bot
 * can't read - not a member, or the GUILD_MEMBERS intent is off - contributes nothing rather than
 * sinking the others (its error goes to `onGuildError`). Every guild list is a full paginated pull, so
 * the sweep stops as soon as every needed id is resolved. Ids still unresolved are the caller's to
 * cover with per-id `fetchDiscordUserById` fallbacks.
 *
 * @param guildIds Guilds to sweep, in preference order (see `discordGuildIds`).
 * @param neededIds The Discord ids to resolve.
 * @param onGuildError Called with the guild id and the error when one guild's list can't be read.
 * @returns A map of the resolved Discord ids to their usernames.
 */
export const resolveUsernamesAcrossGuilds = async (
  guildIds: string[],
  neededIds: Set<string>,
  onGuildError?: (guildId: string, err: unknown) => void,
  auth: DiscordBotAuth = {},
): Promise<Map<string, string>> => {
  const resolved = new Map<string, string>()

  for (const guildId of guildIds) {
    if (resolved.size >= neededIds.size) break

    try {
      const guildUsernames = await fetchGuildMemberUsernames(guildId, auth)

      for (const id of neededIds) {
        if (resolved.has(id)) continue

        const username = guildUsernames.get(id)

        if (username) resolved.set(id, username)
      }
    } catch (err) {
      onGuildError?.(guildId, err)
    }
  }

  return resolved
}

/**
 * The user behind an OAuth access token, from `/users/@me` - the identity step after `exchangeCode`.
 * Throws on a non-200 or an unexpected response shape.
 */
export const fetchDiscordUserByAccessToken = async (accessToken: string): Promise<DiscordUser> => {
  const response = await fetch(`${discordApiBase}/users/@me`, {
    headers: { Authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(10_000),
  })

  const status = `${response.status} ${response.statusText}`

  if (!response.ok) throw new Error(`Couldn't fetch the signed-in Discord user: ${status}`)

  return parseDiscordUser(await response.json())
}
