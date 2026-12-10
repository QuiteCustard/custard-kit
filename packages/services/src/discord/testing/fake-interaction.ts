// For a bot's own tests: builds the payloads Discord sends, so a test can call a command's,
// component's or form's `run` directly. The enums are value imports from the v10 barrel, which only
// a test loads.
import {
  GuildMemberFlags,
  Locale,
  type APIApplicationCommandAutocompleteInteraction,
  type APIApplicationCommandInteraction,
  type APIApplicationCommandInteractionDataOption,
  type APIChatInputApplicationCommandInteraction,
  type APIInteractionDataResolved,
  type APIMessage,
  type APIMessageComponentButtonInteraction,
  type APIMessageComponentInteraction,
  type APIMessageComponentSelectMenuInteraction,
  type APIModalSubmissionComponent,
  type APIModalSubmitInteraction,
  type APIUserApplicationCommandInteraction,
} from 'discord-api-types/v10'
import { commandLabel, isSlashCommand, type BotCommand } from '../bot/commands.js'
import type { BotComponent, BotModal } from '../bot/components.js'
import { fitReply } from '../interactions/fit-reply.js'
import { isOriginalReply, type InteractionReply } from '../interactions/interactions.js'
import type { InteractionContext, InteractionRun } from '../interactions/responder.js'

/** Who used the interaction, and where. Everything else gets a fixed value. */
export type FakeInteractionSource = {
  userId?: string
  /** The member's permission bits as a decimal string. Defaults to none. */
  permissions?: string
  /** Leaves out the server and member, as in a DM. */
  directMessage?: boolean
}

/** What {@link fakeCommandInteraction} lets a test set. */
export type FakeCommandInteractionOptions = FakeInteractionSource & {
  name: string
  /** As Discord sends them: `{ type: 3, name: 'text', value: 'hi' }` for a string option. */
  options?: APIApplicationCommandInteractionDataOption[]
  /** For ATTACHMENT, USER, ROLE and CHANNEL options, which arrive as IDs. */
  resolved?: APIInteractionDataResolved
}

const fakeUser = (id: string) => ({
  id,
  username: 'mr.example',
  discriminator: '0',
  global_name: 'Mr Example',
  avatar: null,
})

const fakeSource = ({
  userId = '100000000000000001',
  permissions = '0',
  directMessage = false,
}: FakeInteractionSource): Omit<APIChatInputApplicationCommandInteraction, 'type' | 'data'> => {
  const user = fakeUser(userId)

  return {
    id: '200000000000000001',
    application_id: '300000000000000001',
    token: 'fake-interaction-token',
    version: 1,
    app_permissions: '0',
    locale: Locale.EnglishGB,
    entitlements: [],
    authorizing_integration_owners: {},
    attachment_size_limit: 20_971_520,
    channel: { id: '400000000000000001', type: directMessage ? 1 : 0 },
    channel_id: '400000000000000001',
    ...(directMessage
      ? { user }
      : {
          guild_id: '600000000000000001',
          member: {
            user,
            roles: [],
            permissions,
            joined_at: '2026-01-01T00:00:00.000Z',
            deaf: false,
            mute: false,
            flags: GuildMemberFlags.CompletedOnboarding,
          },
        }),
  }
}

const commandId = '500000000000000001'

/** A slash-command interaction as Discord sends it, from a server unless `directMessage` is set. */
export const fakeCommandInteraction = ({
  name,
  options,
  resolved,
  ...source
}: FakeCommandInteractionOptions): APIChatInputApplicationCommandInteraction => ({
  ...fakeSource(source),
  type: 2,
  data: {
    id: commandId,
    name,
    type: 1,
    ...(options && { options }),
    ...(resolved && { resolved }),
  },
})

/**
 * An autocomplete interaction for a slash command. One string or number option carries
 * `focused: true`: `{ type: 3, name: 'game', value: 'hal', focused: true }`.
 */
export const fakeAutocompleteInteraction = ({
  name,
  options = [],
  ...source
}: FakeInteractionSource & {
  name: string
  options?: APIApplicationCommandInteractionDataOption[]
}): APIApplicationCommandAutocompleteInteraction => ({
  ...fakeSource(source),
  type: 4,
  data: { id: commandId, name, type: 1, options },
})

/** A user context-menu interaction, used on the user with `targetId`. */
export const fakeUserMenuInteraction = ({
  name,
  targetId = '700000000000000001',
  ...source
}: FakeInteractionSource & {
  name: string
  targetId?: string
}): APIUserApplicationCommandInteraction => ({
  ...fakeSource(source),
  type: 2,
  data: {
    id: commandId,
    name,
    type: 2,
    target_id: targetId,
    resolved: { users: { [targetId]: fakeUser(targetId) } },
  },
})

const messageId = '800000000000000001'

// The bot's message the component is on.
const fakeMessage = (channelId: string): APIMessage => ({
  id: messageId,
  channel_id: channelId,
  author: { ...fakeUser('300000000000000001'), username: 'example.bot', bot: true },
  content: '',
  timestamp: '2026-01-01T00:00:00.000Z',
  edited_timestamp: null,
  tts: false,
  mention_everyone: false,
  mentions: [],
  mention_roles: [],
  attachments: [],
  embeds: [],
  pinned: false,
  type: 0,
})

/** A button press on a message the bot sent. `customId` is the button's whole custom ID. */
export const fakeButtonInteraction = ({
  customId,
  ...source
}: FakeInteractionSource & { customId: string }): APIMessageComponentButtonInteraction => {
  const base = fakeSource(source)

  return {
    ...base,
    type: 3,
    message: fakeMessage(base.channel_id ?? ''),
    data: { custom_id: customId, component_type: 2 },
  }
}

/** A choice in a string select menu on a message the bot sent. */
export const fakeSelectInteraction = ({
  customId,
  values,
  ...source
}: FakeInteractionSource & {
  customId: string
  values: string[]
}): APIMessageComponentSelectMenuInteraction => {
  const base = fakeSource(source)

  return {
    ...base,
    type: 3,
    message: fakeMessage(base.channel_id ?? ''),
    data: { custom_id: customId, component_type: 3, values },
  }
}

/**
 * A submitted form. `components` are its fields as Discord sends them back:
 * `{ type: 18, id: 1, component: { type: 4, id: 2, custom_id: 'text', value: 'Hi' } }` for a text
 * input. `fromComponent` marks a form opened from a button, which can update that button's message.
 */
export const fakeModalInteraction = ({
  customId,
  components = [],
  resolved,
  fromComponent = false,
  ...source
}: FakeInteractionSource & {
  customId: string
  components?: APIModalSubmissionComponent[]
  /** For file upload fields, whose values are attachment IDs. */
  resolved?: APIInteractionDataResolved
  fromComponent?: boolean
}): APIModalSubmitInteraction => {
  const base = fakeSource(source)

  return {
    ...base,
    type: 5,
    data: { custom_id: customId, components, ...(resolved && { resolved }) },
    ...(fromComponent && { message: fakeMessage(base.channel_id ?? '') }),
  }
}

/** A follow-up as {@link fakeInteractionContext} records it, with any later edits to it. */
export type FakeFollowUp = {
  id: string
  reply: InteractionReply
  ephemeral: boolean
  edits: InteractionReply[]
  deleted: boolean
}

/**
 * A context for calling `run` outside the handler. It records what `run` sends instead of sending
 * it, and reports every call as delivered: `edits` to the reply, `followUps` with their own edits
 * and deletion, and whether the reply was deleted. Follow-ups get the IDs `follow-up-1` and up.
 * Like the handler, it refuses a follow-up before the reply's first edit unless `update` is set,
 * and throws there so the test names the mistake.
 */
export const fakeInteractionContext = ({ update = false }: { update?: boolean } = {}) => {
  const edits: InteractionReply[] = []
  const followUps: FakeFollowUp[] = []
  const state = { replyDeleted: false }
  const findFollowUp = (id: string) => followUps.find((candidate) => candidate.id === id)

  const context: InteractionContext = {
    editReply: async (reply, options) => {
      if (isOriginalReply(options?.messageId)) {
        edits.push(reply)

        return true
      }

      const target = findFollowUp(options?.messageId ?? '')

      target?.edits.push(reply)

      return target !== undefined
    },
    followUp: async (reply, options) => {
      const replacesReply = !update && edits.length === 0 && !state.replyDeleted

      if (replacesReply) throw new Error('followUp before the first editReply replaces the reply')

      const id = `follow-up-${followUps.length + 1}`

      followUps.push({
        id,
        reply,
        ephemeral: options?.ephemeral ?? false,
        edits: [],
        deleted: false,
      })

      return id
    },
    deleteReply: async (options) => {
      if (isOriginalReply(options?.messageId)) {
        state.replyDeleted = true

        return true
      }

      const target = findFollowUp(options?.messageId ?? '')

      if (target) target.deleted = true

      return target !== undefined
    },
  }

  return { context, edits, followUps, state }
}

const defaultInteraction = ({ definition }: BotCommand): APIApplicationCommandInteraction => {
  const { name, type } = definition

  if (isSlashCommand(definition)) return fakeCommandInteraction({ name })
  if (type === 2) return fakeUserMenuInteraction({ name })

  throw new Error(`Pass runFakeCommand an interaction for ${name}`)
}

// Runs `run` as the handler would, with a recording context.
const runFake = async <Interaction>(
  label: string,
  run: InteractionRun<Interaction> | undefined,
  interaction: Interaction,
  update: boolean,
) => {
  if (!run) throw new Error(`${label} opens a form instead of running`)

  const { context, edits, followUps, state } = fakeInteractionContext({ update })
  const reply = await run(interaction, context)

  const empty = reply !== null && !state.replyDeleted && !fitReply(reply, { update })

  if (empty) throw new Error(`${label} returned an empty reply`)

  // The handler removes a loading message that a null reply leaves unedited.
  const loadingRemoved = reply === null && !update && edits.length === 0

  return { reply, edits, followUps, replyDeleted: state.replyDeleted || loadingRemoved }
}

/**
 * Calls a command's `run` as the handler would, with a recording context, and returns its reply
 * alongside what it sent on the way: see {@link fakeInteractionContext}. The interaction defaults
 * to a slash command with no options, or a user menu used on a fake user; a message menu needs one
 * passed. Throws for a command that opens a form, and for an empty reply, which the handler shows
 * as a failure, unless `run` deleted the reply. A `run` that sends nothing returns a null reply,
 * with `replyDeleted` true when the handler would remove the unedited loading message.
 */
export const runFakeCommand = async (
  command: BotCommand,
  interaction: APIApplicationCommandInteraction = defaultInteraction(command),
) => runFake(commandLabel(command.definition), command.run, interaction, false)

/**
 * {@link runFakeCommand} for a button or select menu, with an interaction from
 * {@link fakeButtonInteraction} or {@link fakeSelectInteraction}.
 */
export const runFakeComponent = async (
  component: BotComponent,
  interaction: APIMessageComponentInteraction,
) => runFake(`component ${component.id}`, component.run, interaction, component.update ?? false)

/** {@link runFakeCommand} for a submitted form, with an interaction from {@link fakeModalInteraction}. */
export const runFakeModal = async (modal: BotModal, interaction: APIModalSubmitInteraction) =>
  runFake(
    `form ${modal.id}`,
    modal.run,
    interaction,
    (modal.update ?? false) && interaction.message !== undefined,
  )
