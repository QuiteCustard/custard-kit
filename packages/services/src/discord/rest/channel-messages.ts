import { jsonRequest } from './api.js'
import {
  createdId,
  messageRequest,
  type InteractionEdit,
  type InteractionReply,
} from '../interactions/interactions.js'
import {
  deliveryOffMessage,
  discordDeliveryAllowed,
  fetchBotApi,
  type DiscordBotAuth,
} from './bot-api.js'

// Every call here posts as the bot without anyone having asked, so each one checks
// `discordDeliveryAllowed` first. Delivery is off in tests and local sessions, so that is logged as
// information, not an error.
const sendBotRequest = async (
  path: string,
  what: string,
  auth: DiscordBotAuth,
  buildRequest: () => RequestInit,
): Promise<Response | null> => {
  if (!discordDeliveryAllowed()) {
    console.info(`[discord] ${deliveryOffMessage(what)}`)

    return null
  }

  try {
    const response = await fetchBotApi(path, what, auth, buildRequest)

    if (response.ok) return response

    console.error(
      `[discord] ${what} failed: ${response.status} ${response.statusText} ${await response.text()}`,
    )

    return null
  } catch (error) {
    console.error(`[discord] ${what} threw`, error)

    return null
  }
}

/**
 * Posts a message to a channel as the bot, outside any interaction: a scheduled post or an
 * announcement. It takes the same messages as a reply, apart from `ephemeral`. Resolves to the new
 * message's ID, or null when delivery is off or Discord refuses it.
 *
 * Posts only when `DISCORD_DELIVERY` is `true`, so a test run or a local session doesn't post into a
 * real channel. Never throws; logs Discord's error body.
 */
export const sendChannelMessage = async (
  channelId: string,
  message: InteractionReply,
  auth: DiscordBotAuth = {},
): Promise<string | null> => {
  const response = await sendBotRequest(
    `/channels/${channelId}/messages`,
    `posting to channel ${channelId}`,
    auth,
    () => messageRequest('POST', message),
  )

  return response ? createdId(response) : null
}

/**
 * Edits a message the bot posted. The edit keeps the fields it doesn't name, and can't add a poll.
 * On a V2 message, an edit that sets `suppressEmbeds` passes `componentsV2: true` too. Resolves
 * false when delivery is off or Discord refuses it.
 */
export const editChannelMessage = async (
  channelId: string,
  messageId: string,
  message: InteractionEdit,
  auth: DiscordBotAuth = {},
): Promise<boolean> =>
  (await sendBotRequest(
    `/channels/${channelId}/messages/${messageId}`,
    `editing message ${messageId}`,
    auth,
    () => messageRequest('PATCH', message),
  )) !== null

/** Deletes a message the bot posted. Resolves false when delivery is off or Discord refuses it. */
export const deleteChannelMessage = async (
  channelId: string,
  messageId: string,
  auth: DiscordBotAuth = {},
): Promise<boolean> =>
  (await sendBotRequest(
    `/channels/${channelId}/messages/${messageId}`,
    `deleting message ${messageId}`,
    auth,
    () => ({ method: 'DELETE' }),
  )) !== null

/**
 * Sends a user a direct message from the bot, and resolves to its ID. Null when delivery is off,
 * or when Discord refuses it, which it does for a user who shares no server with the bot or has
 * DMs from server members turned off.
 */
export const sendDirectMessage = async (
  userId: string,
  message: InteractionReply,
  auth: DiscordBotAuth = {},
): Promise<string | null> => {
  const opened = await sendBotRequest(
    '/users/@me/channels',
    `opening a DM with ${userId}`,
    auth,
    () => jsonRequest('POST', { recipient_id: userId }),
  )

  const channelId = opened && (await createdId(opened))

  return channelId ? sendChannelMessage(channelId, message, auth) : null
}
