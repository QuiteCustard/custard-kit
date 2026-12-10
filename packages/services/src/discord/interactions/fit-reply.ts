import { isRecord } from '@quitecustard/core/utils/is-record'
import {
  toInteractionMessage,
  type InteractionMessage,
  type InteractionReply,
} from './interactions.js'

const messageContentLimit = 2000

// An edit keeps every field it doesn't name, so on an update `components: []` is a real change: it
// removes the message's buttons.
const isEmptyMessage = (
  { content, embeds, components, files, poll }: InteractionMessage,
  update: boolean,
) => {
  if (content?.trim() || files?.length || poll) return false
  if (update) return embeds === undefined && components === undefined

  return !embeds?.length && !components?.length
}

// Cutting between the two halves of a surrogate pair leaves half an emoji, which Discord rejects.
const cutContent = (content: string) => {
  const cut = content.slice(0, messageContentLimit - 1)
  const lastCode = cut.charCodeAt(cut.length - 1)
  const endsMidPair = lastCode >= 0xd800 && lastCode <= 0xdbff

  return `${endsMidPair ? cut.slice(0, -1) : cut}…`
}

/**
 * Shapes a handler's reply for Discord: text over 2000 characters is cut, and an empty reply
 * becomes null, since Discord rejects both. So does a reply that is neither text nor a message,
 * which a handler written in JavaScript can return by forgetting its `return`.
 */
export const fitReply = (
  reply: InteractionReply,
  { update = false }: { update?: boolean } = {},
): InteractionMessage | null => {
  const readable: unknown = reply

  if (typeof readable !== 'string' && !isRecord(readable)) return null

  const message = toInteractionMessage(reply)

  if (isEmptyMessage(message, update)) return null
  if (!message.content || message.content.length <= messageContentLimit) return message

  return { ...message, content: cutContent(message.content) }
}
