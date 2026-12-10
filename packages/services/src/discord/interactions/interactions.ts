import type {
  APIApplicationCommandAutocompleteInteraction,
  APIApplicationCommandInteraction,
  APIApplicationCommandInteractionDataBasicOption,
  APIApplicationCommandInteractionDataOption,
  APIAttachment,
  APIModalSubmitInteraction,
  ComponentType,
  InteractionResponseType,
  InteractionType,
  MessageFlags,
  ModalSubmitComponent,
  RESTPostAPIWebhookWithTokenJSONBody,
} from 'discord-api-types/v10'
import { isRecord } from '@quitecustard/core/utils/is-record'
import { sleep } from '@quitecustard/core/utils/sleep'
import { discordApiBase, jsonRequest, retryAfterSeconds } from '../rest/api.js'

// discord-api-types declares its enums as plain `enum`, so a value import pulls the whole v10
// barrel into the function. The literals are written out instead, and each `satisfies` pins one to
// its exact enum member: `ping: 3` fails to compile although 3 is a valid InteractionType.
/** Incoming interaction types this flow handles, each pinned to its `InteractionType` member. */
export const interactionType = {
  /** Discord's liveness probe - fired on every Developer Portal endpoint save, and in Discord's routine checks. */
  ping: 1,
  applicationCommand: 2,
  /** A button press or a select-menu choice on a message the bot sent. */
  messageComponent: 3,
  /**
   * Fired on every keystroke in an autocomplete option. Cannot be deferred: the only valid answer
   * is the choice list itself, within the 3s window.
   */
  autocomplete: 4,
  modalSubmit: 5,
} satisfies {
  ping: InteractionType.Ping
  applicationCommand: InteractionType.ApplicationCommand
  messageComponent: InteractionType.MessageComponent
  autocomplete: InteractionType.ApplicationCommandAutocomplete
  modalSubmit: InteractionType.ModalSubmit
}

/** Response types to answer with, each pinned to its `InteractionResponseType` member. */
export const interactionResponseType = {
  pong: 1,
  /** An immediate reply, for an answer that needs no work behind it. */
  channelMessage: 4,
  /** "Bot is thinking..." - buys 15 minutes to edit the reply in, instead of the 3s ack deadline. */
  deferredChannelMessage: 5,
  /** For a component: acknowledges without a new message, so the edit lands on the message itself. */
  deferredMessageUpdate: 6,
  autocompleteResult: 8,
  /** Opens a form. Only valid as the first response, so a modal is never deferred. */
  modal: 9,
} satisfies {
  pong: InteractionResponseType.Pong
  channelMessage: InteractionResponseType.ChannelMessageWithSource
  deferredChannelMessage: InteractionResponseType.DeferredChannelMessageWithSource
  deferredMessageUpdate: InteractionResponseType.DeferredMessageUpdate
  autocompleteResult: InteractionResponseType.ApplicationCommandAutocompleteResult
  modal: InteractionResponseType.Modal
}

/** Component types the handler tells apart, each pinned to its `ComponentType` member. */
export const componentType = { button: 2, textDisplay: 10 } satisfies {
  button: ComponentType.Button
  textDisplay: ComponentType.TextDisplay
}

/** Message flags for a reply's `data.flags`, each pinned to its `MessageFlags` member. */
export const messageFlags = {
  suppressEmbeds: 4,
  /** Shown to the invoking user only. */
  ephemeral: 64,
  componentsV2: 32768,
} satisfies {
  suppressEmbeds: MessageFlags.SuppressEmbeds
  ephemeral: MessageFlags.Ephemeral
  componentsV2: MessageFlags.IsComponentsV2
}

/** Discord's hard caps on an autocomplete response. Exceed any of them and the whole reply is rejected. */
export const autocompleteLimits = Object.freeze({ choices: 25, nameLength: 100, valueLength: 100 })

type DataOptions = readonly APIApplicationCommandInteractionDataOption[] | undefined

// A subcommand or subcommand group carries no `value`: it wraps the next level of options. Discord
// sends at most one of them per level, always first, so the chosen path is a straight walk down.
const isBasicOption = (
  option: APIApplicationCommandInteractionDataOption,
): option is APIApplicationCommandInteractionDataBasicOption => 'value' in option

const leafOptions = (options: DataOptions): APIApplicationCommandInteractionDataBasicOption[] => {
  const [first] = options ?? []

  if (first && !isBasicOption(first)) return leafOptions(first.options)

  return (options ?? []).filter(isBasicOption)
}

// Context-menu (user/message) command data has no `options` key at all, only chat-input data does.
const topOptions = (interaction: APIApplicationCommandInteraction): DataOptions =>
  'options' in interaction.data ? interaction.data.options : undefined

const commandOption = (interaction: APIApplicationCommandInteraction, name: string) =>
  leafOptions(topOptions(interaction)).find((option) => option.name === name)

/**
 * The subcommand that was run, as typed after the command name: `add`, or `group add` for one
 * inside a group. Null for a command without subcommands. The option readers below already look
 * inside the chosen subcommand.
 */
export const subcommandName = (interaction: APIApplicationCommandInteraction): string | null => {
  const names: string[] = []
  let options = topOptions(interaction)

  while (options?.[0] && !isBasicOption(options[0])) {
    names.push(options[0].name)
    options = options[0].options
  }

  return names.length > 0 ? names.join(' ') : null
}

/** The Discord user behind any interaction, whichever surface it came from: guilds send `member`, DMs `user`. */
export const interactionUserId = (interaction: {
  member?: { user: { id: string } }
  user?: { id: string }
}): string | null => interaction.member?.user.id ?? interaction.user?.id ?? null

/**
 * A string-valued command option (USER, ROLE, CHANNEL and MENTIONABLE options arrive as the
 * target's snowflake, which is a string), or null when it is absent, not a string, or empty - one
 * "no value" for a caller to handle rather than two.
 */
export const stringOption = (
  interaction: APIApplicationCommandInteraction,
  name: string,
): string | null => {
  const value = commandOption(interaction, name)?.value

  return typeof value === 'string' && value ? value : null
}

/** An INTEGER or NUMBER option, or null when it is absent. */
export const numberOption = (
  interaction: APIApplicationCommandInteraction,
  name: string,
): number | null => {
  const value = commandOption(interaction, name)?.value

  return typeof value === 'number' ? value : null
}

/** A BOOLEAN option, or null when it is absent, so "not given" stays distinct from `false`. */
export const booleanOption = (
  interaction: APIApplicationCommandInteraction,
  name: string,
): boolean | null => {
  const value = commandOption(interaction, name)?.value

  return typeof value === 'boolean' ? value : null
}

/**
 * An ATTACHMENT option's file: its `url`, `filename`, `content_type` and `size`. The option's value
 * is only an ID; the file itself is in the interaction's resolved data.
 */
export const attachmentOption = (
  interaction: APIApplicationCommandInteraction,
  name: string,
): APIAttachment | null => {
  const id = commandOption(interaction, name)?.value
  const resolved = 'resolved' in interaction.data ? interaction.data.resolved : undefined

  if (typeof id !== 'string' || !resolved || !('attachments' in resolved)) return null

  return resolved.attachments?.[id] ?? null
}

/**
 * The option currently being typed, on an autocomplete interaction. Its value is whatever the user
 * has entered so far - usually a fragment, and empty on the very first keystroke. Exactly one option
 * carries `focused: true`, and only string/number options can carry it at all.
 */
export const focusedOption = (
  interaction: APIApplicationCommandAutocompleteInteraction,
): { name: string; value: string } | null => {
  const option = leafOptions(interaction.data.options).find(
    (candidate) => 'focused' in candidate && candidate.focused,
  )

  if (!option) return null

  return { name: option.name, value: typeof option.value === 'string' ? option.value : '' }
}

/**
 * Custom IDs route as `<id>:<state>`: the part before the first colon picks the handler, and this
 * returns the rest (`vote:42` gives `42`), or an empty string when there is no colon. Discord caps
 * a whole custom ID at 100 characters.
 */
export const customIdState = (interaction: { data: { custom_id: string } }): string => {
  const customId = interaction.data.custom_id
  const colon = customId.indexOf(':')

  return colon === -1 ? '' : customId.slice(colon + 1)
}

// Fields arrive wrapped: a Label holds one component, a legacy action row holds text inputs.
const modalFields = (interaction: APIModalSubmitInteraction): ModalSubmitComponent[] =>
  interaction.data.components.flatMap((component) => {
    if ('component' in component) return [component.component]
    if ('components' in component) return component.components

    return []
  })

const modalField = (interaction: APIModalSubmitInteraction, customId: string) =>
  modalFields(interaction).find((field) => field.custom_id === customId)

/**
 * A text input's value, or a radio group's chosen value, from a submitted form. Null when the
 * field is missing, left empty or has nothing chosen.
 */
export const modalText = (
  interaction: APIModalSubmitInteraction,
  customId: string,
): string | null => {
  const field = modalField(interaction, customId)

  return field && 'value' in field && typeof field.value === 'string' && field.value
    ? field.value
    : null
}

/**
 * The values chosen in a form's select menu (string, user, role, mentionable or channel) or
 * checkbox group, or an empty list when the field is missing or nothing was chosen.
 */
export const modalSelection = (
  interaction: APIModalSubmitInteraction,
  customId: string,
): string[] => {
  const field = modalField(interaction, customId)

  return field && 'values' in field ? field.values : []
}

/** Whether a form's single checkbox is ticked; false when the field is missing. */
export const modalChecked = (interaction: APIModalSubmitInteraction, customId: string): boolean => {
  const field = modalField(interaction, customId)

  return field !== undefined && 'value' in field && field.value === true
}

/**
 * The files uploaded to a form's file upload field: their `url`, `filename`, `content_type` and
 * `size`. The field's values are only IDs; the files themselves are in the resolved data.
 */
export const modalFiles = (
  interaction: APIModalSubmitInteraction,
  customId: string,
): APIAttachment[] => {
  const attachments = interaction.data.resolved?.attachments ?? {}

  return modalSelection(interaction, customId).flatMap((id) => attachments[id] ?? [])
}

/** A file sent with a reply. `data` is a `Blob`: `new Blob([buffer], { type: 'image/png' })`. */
export type InteractionFile = { name: string; data: Blob; description?: string }

/**
 * A full reply. `components` takes action rows of buttons and select menus, or Components V2
 * layouts with `componentsV2`. Whether a reply is private is set by the command or component's
 * `ephemeral`, since an edit can't change it.
 */
export type InteractionMessage = Pick<
  RESTPostAPIWebhookWithTokenJSONBody,
  'content' | 'embeds' | 'components' | 'poll'
> & {
  /** On an edit, these replace the message's files, and `[]` removes them. */
  files?: InteractionFile[]
  /**
   * Lays the message out from `components` alone: `content` goes in a text display above them,
   * and `embeds` aren't allowed. A message stays V2 once it is, so an edit that sets
   * `suppressEmbeds` on one passes `componentsV2: true` as well.
   */
  componentsV2?: boolean
  /** Hides the previews of links in `content`. */
  suppressEmbeds?: boolean
  /**
   * The users and roles, by ID, that a mention in the message notifies. Every other mention,
   * including @everyone and @here, shows without notifying anyone.
   */
  mentions?: { users?: string[]; roles?: string[] }
}

/** What a handler returns: plain text, or a message with embeds, components and files. */
export type InteractionReply = string | InteractionMessage

/**
 * An edit to a message that already exists. It can't add a poll: Discord takes one only on a new
 * message, or on an edit of a deferred reply, which is what `run` returns.
 */
export type InteractionEdit = string | Omit<InteractionMessage, 'poll'>

/** A reply as a message: text becomes its `content`, and anything but text or an object is empty. */
export const toInteractionMessage = (reply: InteractionReply): InteractionMessage =>
  typeof reply === 'string' ? { content: reply } : typeof reply === 'object' && reply ? reply : {}

/**
 * Builds the request that sends or edits a message, for the interaction webhook and the bot's
 * channel routes alike. Mentions notify only the users and roles in `mentions`. An edit keeps every
 * field it doesn't name, so turning a message into V2 clears its text, embeds and poll. Files go as
 * multipart, with each one listed in `attachments` by the index of its `files[n]` part. Throws on
 * a value JSON can't hold or a file that isn't a Blob.
 */
export const messageRequest = (
  method: 'PATCH' | 'POST',
  reply: InteractionReply,
  ephemeral = false,
): RequestInit => {
  const {
    files,
    componentsV2 = false,
    suppressEmbeds,
    mentions = {},
    content,
    ...fields
  } = toInteractionMessage(reply)

  const textDisplay = componentsV2 && content ? [{ type: componentType.textDisplay, content }] : []
  const uploads = files ?? []
  const sendsAttachments = files !== undefined && (files.length > 0 || method === 'PATCH')

  const flags =
    (componentsV2 ? messageFlags.componentsV2 : 0) |
    (suppressEmbeds ? messageFlags.suppressEmbeds : 0) |
    (ephemeral ? messageFlags.ephemeral : 0)

  // On an edit, `suppressEmbeds: false` has to send flags to turn the suppression off.
  const sendsFlags = flags !== 0 || (method === 'PATCH' && suppressEmbeds !== undefined)

  const payload = {
    ...fields,
    ...(!componentsV2 && content !== undefined && { content }),
    ...(textDisplay.length > 0 && { components: [...textDisplay, ...(fields.components ?? [])] }),
    ...(componentsV2 && method === 'PATCH' && { content: null, embeds: null, poll: null }),
    ...(sendsFlags && { flags }),
    allowed_mentions: {
      parse: [],
      ...(mentions.users && { users: mentions.users }),
      ...(mentions.roles && { roles: mentions.roles }),
    },
    ...(sendsAttachments && {
      attachments: uploads.map((file, index) => ({
        id: index,
        filename: file.name,
        description: file.description,
      })),
    }),
  }

  const jsonOnly = uploads.length === 0

  if (jsonOnly) return { ...jsonRequest(method, payload), signal: AbortSignal.timeout(10_000) }

  const form = new FormData()

  form.append('payload_json', JSON.stringify(payload))

  for (const [index, file] of uploads.entries())
    form.append(`files[${index}]`, file.data, file.name)

  return { method, body: form, signal: AbortSignal.timeout(60_000) }
}

// Discord answers 404 to a webhook call that reaches it before the interaction's response does.
// Hosts other than Next's `after` start deferred work while the response is still on its way. A
// 429 waits out its Retry-After. Each call waits 10 seconds at most in total.
const notFoundRetryDelays = [250, 1000]
const maxRetries = 4
const maxTotalWaitMs = 10_000

// Milliseconds before the next attempt, or null to give up.
const retryDelay = (response: Response, attempt: number, waitedMs: number): number | null => {
  if (attempt >= maxRetries) return null

  const delay =
    response.status === 404
      ? notFoundRetryDelays[attempt]
      : response.status === 429
        ? retryAfterSeconds(response.headers.get('Retry-After')) * 1000
        : undefined

  return delay !== undefined && waitedMs + delay <= maxTotalWaitMs ? delay : null
}

// The request is built per attempt, inside the try: a body can only be sent once, and building
// one throws on a value JSON can't hold or a file that isn't a Blob.
const sendWebhook = async (
  path: string,
  buildRequest: () => RequestInit,
  appId: string | undefined,
  action: string,
): Promise<Response | null> => {
  if (!appId) {
    console.error('[discord] no app id: pass `appId` or set DISCORD_APP_ID')

    return null
  }

  let waitedMs = 0

  try {
    for (let attempt = 0; ; attempt++) {
      const response = await fetch(`${discordApiBase}/webhooks/${appId}/${path}`, buildRequest())

      if (response.ok) return response

      const delay = retryDelay(response, attempt, waitedMs)

      if (delay === null) {
        console.error(
          `[discord] ${action} failed: ${response.status} ${response.statusText} ${await response.text()}`,
        )

        return null
      }

      // An unread body holds its connection open.
      await response.body?.cancel()
      waitedMs += delay
      await sleep(delay)
    }
  } catch (error) {
    console.error(`[discord] ${action} threw`, error)

    return null
  }
}

/** Whether a message ID names the first reply: no ID, or Discord's `@original`. */
export const isOriginalReply = (messageId: string | undefined) =>
  messageId === undefined || messageId === '@original'

/** Options for the interaction webhook calls, each falling back to its environment variable. */
export type InteractionWebhookOptions = {
  appId?: string
  /** A follow-up's ID, from `sendFollowUp`. Defaults to the first reply. */
  messageId?: string
}

/**
 * Replaces the deferred "thinking" placeholder with the real reply; after a component's deferred
 * update, edits the message the component is on instead. With `messageId`, edits that follow-up.
 * The interaction token is itself the credential for this route, so it carries no Authorization
 * header, and it stays valid for 15 minutes. A poll can only be added to a deferred first reply.
 *
 * Never throws: returns false when Discord refuses the edit, and logs Discord's error body, which
 * names the rejected field.
 */
export const editInteractionReply = async (
  token: string,
  reply: InteractionReply,
  { appId = process.env.DISCORD_APP_ID, messageId = '@original' }: InteractionWebhookOptions = {},
): Promise<boolean> =>
  (await sendWebhook(
    `${token}/messages/${messageId}`,
    () => messageRequest('PATCH', reply),
    appId,
    'interaction edit',
  )) !== null

/**
 * Deletes the first reply, or with `messageId` that follow-up. After an update, the first reply is
 * the message the component is on.
 *
 * Never throws: returns false when Discord refuses it, and logs Discord's error body.
 */
export const deleteInteractionReply = async (
  token: string,
  { appId = process.env.DISCORD_APP_ID, messageId = '@original' }: InteractionWebhookOptions = {},
): Promise<boolean> =>
  (await sendWebhook(
    `${token}/messages/${messageId}`,
    () => ({ method: 'DELETE', signal: AbortSignal.timeout(10_000) }),
    appId,
    'interaction delete',
  )) !== null

/** Reads the `id` from Discord's answer to a create call: the new message's, or channel's. */
export const createdId = async (response: Response): Promise<string | null> => {
  try {
    const body: unknown = await response.json()

    return isRecord(body) && typeof body.id === 'string' ? body.id : null
  } catch {
    return null
  }
}

/**
 * Sends another message after the first reply, for up to 15 minutes, and resolves to its ID for
 * `editInteractionReply` and `deleteInteractionReply`. `ephemeral` shows it to the person who used
 * the interaction only.
 *
 * Never throws: resolves null when Discord refuses it, and logs Discord's error body.
 */
export const sendFollowUp = async (
  token: string,
  reply: InteractionReply,
  {
    appId = process.env.DISCORD_APP_ID,
    ephemeral = false,
  }: { appId?: string; ephemeral?: boolean } = {},
): Promise<string | null> => {
  const response = await sendWebhook(
    token,
    () => messageRequest('POST', reply, ephemeral),
    appId,
    'follow-up',
  )

  return response ? createdId(response) : null
}
