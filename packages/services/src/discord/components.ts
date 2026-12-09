import type {
  APIMessageComponentInteraction,
  APIModalSubmitInteraction,
} from 'discord-api-types/v10'
import type { InteractionReply } from './interactions.js'
import type { InteractionContext, InteractionResponder } from './responder.js'

type ComponentReplyOptions = {
  /**
   * Routes every custom ID that is this ID, or starts with it and a colon: `vote` answers `vote`
   * and `vote:42`. Read the part after the colon with `customIdState`. Can't contain a colon.
   */
  id: string
  /**
   * Edits the message the component is on instead of sending a new one. When `run` fails, the
   * message stays as it was and the person gets a private retry message.
   */
  update?: boolean
  /** A new reply is shown to the person who used the component only. Ignored when updating. */
  ephemeral?: boolean
}

/** A button or select menu on a message the bot sent. It answers with `run`, or opens a form with `modal`. */
export type BotComponent = ComponentReplyOptions &
  InteractionResponder<APIMessageComponentInteraction>

/**
 * A submitted form. Read its fields with `modalText` and `modalSelection`. `update` edits the
 * message of the component that opened the form; a form opened from a command sends a new reply.
 */
export type BotModal = ComponentReplyOptions & {
  run: (
    interaction: APIModalSubmitInteraction,
    context: InteractionContext,
  ) => Promise<InteractionReply>
}
