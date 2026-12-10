import { isRecord } from '@quitecustard/core/utils/is-record'
import { fetchBotApi, type DiscordBotAuth } from './bot-api.js'

const unreadableUser = 'Discord sent a user without an id or username'

/** The subset of a Discord user this client parses out and guarantees the shape of. */
export interface DiscordUser {
  id: string
  username: string
  global_name: string | null
}

/** Reads a Discord user object, throwing when it has no ID or username. */
export const parseDiscordUser = (data: unknown): DiscordUser => {
  if (!isRecord(data)) throw new Error(unreadableUser)

  const { id, username, global_name: globalName } = data

  if (typeof id !== 'string' || id === '') throw new Error(unreadableUser)
  if (typeof username !== 'string') throw new Error(unreadableUser)

  return { id, username, global_name: typeof globalName === 'string' ? globalName : null }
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
