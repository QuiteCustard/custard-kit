import type { APIModalInteractionResponseCallbackData } from 'discord-api-types/v10'
import type { InteractionEdit, InteractionReply } from './interactions.js'

/** What a running handler can do besides returning its reply. */
export type InteractionContext = {
  /**
   * Edits the reply now, before `run` returns: a progress message, say. What `run` returns is
   * another edit of it. Each edit keeps the fields it doesn't name, so clear an embed or buttons
   * with `embeds: []` or `components: []`; `files` replace the message's files. Edits reach
   * Discord in the order they were made, awaited or not. With `messageId`, edits that follow-up
   * instead; on a V2 follow-up, an edit that sets `suppressEmbeds` passes `componentsV2: true` too.
   * An edit can't add a poll: return it from `run`, or send it with `followUp`. Resolves false when
   * Discord refuses the edit.
   */
  editReply: (reply: InteractionEdit, options?: { messageId?: string }) => Promise<boolean>
  /**
   * Sends another message after the reply, and resolves to its ID for `editReply` and
   * `deleteReply`. Discord puts a follow-up sent before the reply's first edit in place of the
   * reply, so until `editReply` has run, this sends nothing, logs it and resolves null. A component
   * with `update` can follow up at once. Resolves null when Discord refuses it.
   */
  followUp: (reply: InteractionReply, options?: { ephemeral?: boolean }) => Promise<string | null>
  /**
   * Deletes the reply, or with `messageId` that follow-up. Once the reply is deleted, what `run`
   * returns is not sent. Resolves false when Discord refuses it.
   */
  deleteReply: (options?: { messageId?: string }) => Promise<boolean>
}

/**
 * Runs after the interaction is deferred, until the host's time limit for work after a response,
 * and never past the 15 minutes Discord's token lasts. The returned reply replaces the placeholder,
 * or after `editReply` edits the reply like any other edit: text is cut to Discord's 2000
 * characters, and an empty reply counts as a failure. A throw is logged and the person sees a retry
 * message.
 *
 * Null sends nothing more. The reply stays as `editReply` last left it, an update leaves the
 * component's message as it was, and a loading message that was never edited is deleted.
 */
export type InteractionRun<Interaction> = (
  interaction: Interaction,
  context: InteractionContext,
) => Promise<InteractionReply | null>

/**
 * How a command or component answers: `run` after a deferral, or `modal` to open a form at once.
 * `modal` must resolve within Discord's 3-second window, since a form can't follow a deferral.
 */
export type InteractionResponder<Interaction> =
  | {
      /** Answers after the deferral: see {@link InteractionRun}. */
      run: InteractionRun<Interaction>
      modal?: never
    }
  | {
      /** Opens a form. Its `custom_id` routes the submission to the `BotModal` with that ID. */
      modal: (interaction: Interaction) => Promise<APIModalInteractionResponseCallbackData>
      run?: never
    }
