import type {
  APIApplicationCommandOptionChoice,
  APIInteraction,
  APIModalInteractionResponseCallbackData,
} from 'discord-api-types/v10'
import { isRecord } from '@quitecustard/core/utils/is-record'
import { characterCount, firstCharacters } from './character-count.js'
import { commandKey, commandLabel, type BotCommand } from '../bot/commands.js'
import type { BotComponent, BotModal } from '../bot/components.js'
import { fitReply } from './fit-reply.js'
import {
  autocompleteLimits,
  componentType,
  deleteInteractionReply,
  editInteractionReply,
  isOriginalReply,
  interactionResponseType,
  interactionType,
  messageFlags,
  sendFollowUp,
  toInteractionMessage,
  type InteractionMessage,
  type InteractionReply,
} from './interactions.js'
import type { InteractionContext, InteractionRun } from './responder.js'
import { signatureRefusal } from './verify-interaction.js'

/** Options for {@link createInteractionHandler}. */
export type InteractionHandlerOptions = {
  commands: BotCommand[]
  /** Buttons and select menus, routed by custom ID. */
  components?: BotComponent[]
  /** Submitted forms, routed by custom ID. */
  modals?: BotModal[]
  /**
   * Runs work in the background, keeping the function alive until it ends: `after` from
   * `next/server`, or `(work) => ctx.waitUntil(work())` where the host offers `waitUntil`. On
   * serverless, a plain `work()` stops when the instance freezes after the response.
   */
  defer: (work: () => Promise<void>) => void
  /** Falls back to `DISCORD_APP_PUBLIC_KEY`. */
  publicKey?: string
  /** Falls back to `DISCORD_APP_ID`. */
  appId?: string
}

// Checks only the fields every interaction carries, plus `data` on everything but a ping. The
// predicate still claims the full shape, so it runs only on a body whose signature has verified.
const isInteraction = (value: unknown): value is APIInteraction =>
  isRecord(value) &&
  typeof value.type === 'number' &&
  typeof value.id === 'string' &&
  typeof value.token === 'string' &&
  (value.type === interactionType.ping || isRecord(value.data))

const parseInteraction = (rawBody: string): APIInteraction | null => {
  try {
    const parsed: unknown = JSON.parse(rawBody)

    return isInteraction(parsed) ? parsed : null
  } catch {
    return null
  }
}

type SignatureRefusal = NonNullable<ReturnType<typeof signatureRefusal>>

const refusalMessage = (refusal: SignatureRefusal, keySource: string) => {
  const wrongKeyHint = 'If every request is refused, check the key belongs to this app.'

  const setKey = `Set ${keySource} to the 64-character Public Key from the Developer Portal.`
  const stale = "The request's timestamp is over 5 minutes from this server's clock."

  if (refusal === 'missing-key') return setKey
  if (refusal === 'malformed-key') return `${setKey} It holds another value.`
  if (refusal === 'stale') return stale

  return `The signature doesn't match ${keySource}. ${wrongKeyHint}`
}

// A custom ID routes on the part before its first colon; the rest is state for the handler.
const routeKey = (customId: string) => customId.split(':', 1)[0] ?? customId

const idProblem = (id: string) => {
  if (id === '') return 'A component or form has an empty ID'
  if (id.includes(':')) return `The ID "${id}" has a colon, which separates an ID from its state`

  return null
}

const indexBy = <Item>(
  items: Item[],
  key: (item: Item) => string,
  describe: (item: Item) => string,
) => {
  const index = new Map<string, Item>()

  for (const item of items) {
    const itemKey = key(item)

    if (index.has(itemKey)) throw new Error(`Two ${describe(item)} are in the list`)

    index.set(itemKey, item)
  }

  return index
}

// An edit keeps every field it doesn't name, so the failure clears what a progress edit showed.
const failureMessage = (failure: string, componentsV2: boolean): InteractionMessage => ({
  content: failure,
  embeds: [],
  components: [],
  files: [],
  ...(componentsV2 && { componentsV2 }),
})

// One bad choice makes Discord reject the whole list. A name can be cut; a value can't, since it
// is what comes back as the option's value.
const fitChoices = (choices: APIApplicationCommandOptionChoice[]) =>
  choices
    .filter(
      (choice) =>
        choice.name !== '' &&
        (typeof choice.value !== 'string' ||
          characterCount(choice.value) <= autocompleteLimits.valueLength),
    )
    .slice(0, autocompleteLimits.choices)
    .map((choice) => ({
      ...choice,
      name: firstCharacters(choice.name, autocompleteLimits.nameLength),
    }))

const ephemeralReply = (content: string) =>
  Response.json({
    type: interactionResponseType.channelMessage,
    data: { content, flags: messageFlags.ephemeral, allowed_mentions: { parse: [] } },
  })

// Discord waits 3 seconds for a form or an autocomplete answer.
const answerDeadlineMs = 2500

// Resolves to what `work` returns, or null when it throws or misses the deadline.
const withinDeadline = async <Result>(
  work: () => Promise<Result>,
  label: string,
): Promise<Result | null> => {
  let timer: ReturnType<typeof setTimeout> | undefined

  const running = async () => {
    try {
      return await work()
    } catch (error) {
      console.error(`[discord] ${label} failed`, error)

      return null
    }
  }

  const late = new Promise<'late'>((resolve) => {
    timer = setTimeout(() => resolve('late'), answerDeadlineMs)
  })

  const result = await Promise.race([running(), late])

  clearTimeout(timer)

  if (result !== 'late') return result

  console.error(`[discord] ${label} took over ${answerDeadlineMs}ms`)

  return null
}

// Waits for a promise without passing on its rejection; the caller holding it gets that.
const settle = async (promise: Promise<unknown>) => {
  try {
    await promise
  } catch {
    return
  }
}

const messageFlagsOf = (interaction: object) =>
  'message' in interaction &&
  isRecord(interaction.message) &&
  typeof interaction.message.flags === 'number'
    ? interaction.message.flags
    : 0

type Responder<Interaction> = {
  run?: InteractionRun<Interaction>
  modal?: (interaction: Interaction) => Promise<APIModalInteractionResponseCallbackData>
  ephemeral?: boolean
  update?: boolean
}

/**
 * Builds the whole Interactions Endpoint as one `(request) => Response` function: verifies the
 * signature against the raw body, answers Discord's ping, routes autocomplete, opens forms, and
 * defers each command, button, menu and form submission so `run` can take longer than the
 * 3-second acknowledgement window.
 *
 * ```ts
 * // app/api/interactions/route.ts
 * export const POST = createInteractionHandler({ commands, components, modals, defer: after })
 * ```
 *
 * Every request with a missing or wrong signature gets a 401, which is what the Developer Portal
 * checks for before it accepts the endpoint URL. Each kind of refusal is logged once per instance,
 * naming a missing or malformed public key. Throws at once when two commands, components or
 * modals share a name or ID, an ID is empty or has a colon, or one has neither `run` nor `modal`.
 */
export const createInteractionHandler = ({
  commands,
  components = [],
  modals = [],
  defer,
  publicKey,
  appId,
}: InteractionHandlerOptions) => {
  const commandsByKey = indexBy(
    commands,
    ({ definition }) => commandKey(definition),
    ({ definition }) => `commands named ${commandLabel(definition)}`,
  )

  for (const { id } of [...components, ...modals]) {
    const problem = idProblem(id)

    if (problem) throw new Error(problem)
  }

  const responders: { label: string; run?: unknown; modal?: unknown }[] = [
    ...commands.map((command) => ({ label: commandLabel(command.definition), ...command })),
    ...components.map((component) => ({ label: `component ${component.id}`, ...component })),
    ...modals.map((modal) => ({ label: `form ${modal.id}`, ...modal })),
  ]

  for (const { label, run, modal } of responders) {
    const answers = run !== undefined || modal !== undefined

    if (!answers) throw new Error(`${label} has neither run nor modal`)
  }

  const componentsById = indexBy(
    components,
    ({ id }) => id,
    ({ id }) => `components with the ID "${id}"`,
  )

  const modalsById = indexBy(
    modals,
    ({ id }) => id,
    ({ id }) => `forms with the ID "${id}"`,
  )

  const keySource = publicKey === undefined ? 'DISCORD_APP_PUBLIC_KEY' : 'the publicKey option'
  const loggedRefusals = new Set<SignatureRefusal>()

  const logRefusal = (refusal: SignatureRefusal) => {
    if (loggedRefusals.has(refusal)) return

    loggedRefusals.add(refusal)

    const line = `[discord] refused a request. ${refusalMessage(refusal, keySource)}`

    if (refusal === 'missing-key' || refusal === 'malformed-key') console.error(line)
    else console.warn(line)
  }

  const openForm = async <Interaction>(
    interaction: Interaction,
    modal: (interaction: Interaction) => Promise<APIModalInteractionResponseCallbackData>,
    label: string,
    failure: string,
  ): Promise<Response> => {
    const data = await withinDeadline(() => modal(interaction), `${label} opening its form`)

    if (data === null) return ephemeralReply(failure)

    return Response.json({ type: interactionResponseType.modal, data })
  }

  const respond = async <Interaction extends { token: string }>(
    interaction: Interaction,
    { run, modal, ephemeral = false, update = false }: Responder<Interaction>,
    label: string,
    failure: string,
  ): Promise<Response> => {
    if (modal) return openForm(interaction, modal, label, failure)
    if (!run) throw new Error(`${label} has neither run nor modal`)

    const { token } = interaction

    // Only an interaction on a message can update it: a form opened from a slash command can't.
    const updatesMessage = update && 'message' in interaction && interaction.message !== undefined
    const startsAsV2 = (messageFlagsOf(interaction) & messageFlags.componentsV2) !== 0
    let shownAsV2 = updatesMessage && startsAsV2
    let replyEdited = false
    let replyDeleted = false
    let pending: Promise<unknown> = Promise.resolve()

    // Edits, deletes and follow-ups reach Discord one at a time, in the order they were made, so a
    // progress edit `run` didn't await can't land after the final reply.
    const inOrder = async <Result>(work: () => Promise<Result>): Promise<Result> => {
      const previous = pending

      const current = (async () => {
        await previous

        return work()
      })()

      pending = settle(current)

      return current
    }

    // Flags sent on an edit replace the message's own, and V2 can't be turned off, so an edit of a
    // V2 reply stays V2; its text goes in a text display.
    const keepV2 = (reply: InteractionReply): InteractionReply => {
      const message = toInteractionMessage(reply)

      return shownAsV2 && message.componentsV2 === undefined
        ? { ...message, componentsV2: true }
        : reply
    }

    const editReply = (reply: InteractionReply, messageId?: string) =>
      inOrder(async () => {
        const original = isOriginalReply(messageId)
        const edit = original ? keepV2(reply) : reply
        const edited = await editInteractionReply(token, edit, { appId, messageId })

        if (edited && original) {
          replyEdited = true

          if (toInteractionMessage(edit).componentsV2) shownAsV2 = true
        }

        return edited
      })

    const followUp = (reply: InteractionReply, ephemeralFollowUp = false) =>
      inOrder(async () => {
        // Discord puts a follow-up sent before the first edit of a deferred reply in its place.
        const replacesReply = !updatesMessage && !replyEdited && !replyDeleted
        const options = { appId, ephemeral: ephemeralFollowUp }

        if (!replacesReply) return sendFollowUp(token, reply, options)

        console.error(`[discord] ${label} sent a follow-up before editing its reply; none was sent`)

        return null
      })

    const context: InteractionContext = {
      editReply: (reply, options) => editReply(reply, options?.messageId),
      followUp: (reply, options) => followUp(reply, options?.ephemeral),
      deleteReply: (options) =>
        inOrder(async () => {
          const messageId = options?.messageId
          const deleted = await deleteInteractionReply(token, { appId, messageId })

          if (deleted && isOriginalReply(messageId)) replyDeleted = true

          return deleted
        }),
    }

    defer(async () => {
      let reply: InteractionReply | null = null
      let failed = false

      try {
        reply = await run(interaction, context)
      } catch (error) {
        failed = true
        console.error(`[discord] ${label} failed`, error)
      }

      await pending

      // With the reply gone, only a failure has somewhere to go.
      if (replyDeleted) {
        if (failed) await followUp(failure, true)

        return
      }

      // Null sends nothing. Only a loading message nothing has replaced is left to remove.
      if (!failed && reply === null) {
        if (!updatesMessage && !replyEdited) await context.deleteReply()

        return
      }

      const message = reply === null ? null : fitReply(reply, { update: updatesMessage })

      const unreadable = reply !== null && !message

      if (unreadable) console.error(`[discord] ${label} returned an empty or unreadable reply`)

      // Discord takes a poll only when editing a deferred reply. After an update or a progress
      // edit, the poll goes out as a new message, and the progress message goes.
      if (message?.poll !== undefined && (updatesMessage || replyEdited)) {
        const sent = await followUp(message, ephemeral && !updatesMessage)

        if (sent !== null) {
          if (!updatesMessage) await context.deleteReply()

          return
        }
      } else if (message && (await editReply(message))) {
        return
      }

      // An update leaves the component's message as it was and tells the person privately.
      if (updatesMessage) await followUp(failure, true)
      else await editReply(failureMessage(failure, shownAsV2))
    })

    const deferredType = interactionResponseType.deferredMessageUpdate

    if (updatesMessage) return Response.json({ type: deferredType })

    return Response.json({
      type: interactionResponseType.deferredChannelMessage,
      ...(ephemeral && { data: { flags: messageFlags.ephemeral } }),
    })
  }

  return async (request: Request): Promise<Response> => {
    const signature = request.headers.get('x-signature-ed25519') ?? ''
    const timestamp = request.headers.get('x-signature-timestamp') ?? ''
    const rawBody = await request.text()
    const refusal = signatureRefusal(rawBody, signature, timestamp, { publicKey })

    if (refusal) {
      logRefusal(refusal)

      return new Response("Signature doesn't match", { status: 401 })
    }

    const interaction = parseInteraction(rawBody)

    if (!interaction) return new Response('Malformed interaction', { status: 400 })

    const isPing = interaction.type === interactionType.ping

    if (isPing) return Response.json({ type: interactionResponseType.pong })

    if (interaction.type === interactionType.autocomplete) {
      const { type, name } = interaction.data
      const autocomplete = commandsByKey.get(commandKey({ type, name }))?.autocomplete

      const choices = autocomplete
        ? await withinDeadline(
            () => autocomplete(interaction),
            `autocomplete for ${commandLabel({ type, name })}`,
          )
        : null

      return Response.json({
        type: interactionResponseType.autocompleteResult,
        data: { choices: fitChoices(choices ?? []) },
      })
    }

    if (interaction.type === interactionType.applicationCommand) {
      const { type, name } = interaction.data
      const command = commandsByKey.get(commandKey({ type, name }))
      const label = commandLabel({ type, name })

      // A command still registered with Discord but gone from this deployment's list.
      if (!command) return ephemeralReply(`${label} isn't available on this bot any more`)

      return respond(interaction, command, label, `Couldn't run ${label}. Try again.`)
    }

    if (interaction.type === interactionType.messageComponent) {
      const { custom_id: customId, component_type: type } = interaction.data
      const noun = type === componentType.button ? 'button' : 'menu'
      const component = componentsById.get(routeKey(customId))

      // A message sent by an earlier deployment can still carry a component this one dropped.
      if (!component) return ephemeralReply(`This ${noun} isn't available any more`)

      return respond(
        interaction,
        component,
        `component ${customId}`,
        `Couldn't respond to that ${noun}. Try again.`,
      )
    }

    if (interaction.type === interactionType.modalSubmit) {
      const { custom_id: customId } = interaction.data
      const modal = modalsById.get(routeKey(customId))

      if (!modal) return ephemeralReply("This form isn't available any more")

      return respond(interaction, modal, `form ${customId}`, "Couldn't send that form. Try again.")
    }

    return new Response('Unsupported interaction type', { status: 400 })
  }
}
