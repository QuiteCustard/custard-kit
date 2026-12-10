import type {
  APIApplicationCommandAutocompleteInteraction,
  APIApplicationCommandInteraction,
  APIApplicationCommandOptionChoice,
  RESTPutAPIApplicationCommandsJSONBody,
} from 'discord-api-types/v10'
import { jsonRequest } from '../rest/api.js'
import { characterCount } from '../interactions/character-count.js'
import { fetchBotApi } from '../rest/bot-api.js'
import type { InteractionResponder } from '../interactions/responder.js'

/** One command's registration payload, as Discord's bulk-overwrite route takes it. */
export type CommandDefinition = RESTPutAPIApplicationCommandsJSONBody[number]

/** A command's name and type, from its definition or from an interaction's data. */
type CommandIdentity = { type?: number; name: string }

/** Whether a command is typed after a slash, as opposed to picked from a right-click menu. */
export const isSlashCommand = ({ type }: { type?: number }) => type === undefined || type === 1

/** How a person sees the command: `/greet` for a slash command, the bare name for a menu. */
export const commandLabel = (command: CommandIdentity) =>
  isSlashCommand(command) ? `/${command.name}` : command.name

/** Discord allows one name across command types, so the type is part of the key. */
export const commandKey = ({ type = 1, name }: CommandIdentity) => `${type}:${name}`

/**
 * A slash command or a right-click menu command: what Discord registers, plus what runs when
 * someone uses it. The registration script and the interaction route both read the same list of
 * these. It answers with `run`, or opens a form with `modal`.
 */
export type BotCommand = {
  definition: CommandDefinition
  /** The reply is shown to the invoking user only. */
  ephemeral?: boolean
  /**
   * Answers an autocomplete option within Discord's 3-second window; after 2.5 seconds the answer
   * is an empty list. Choices past Discord's cap of 25 are dropped, names are cut to 100
   * characters, and a choice whose string value is over 100 characters is left out.
   */
  autocomplete?: (
    interaction: APIApplicationCommandAutocompleteInteraction,
  ) => Promise<APIApplicationCommandOptionChoice[]>
} & InteractionResponder<APIApplicationCommandInteraction>

/** Bot credentials and scope for registration, each falling back to its environment variable. */
export type RegisterCommandsOptions = {
  appId?: string
  botToken?: string
  /** Registers to one guild instead of globally. Guild commands update at once. */
  guildId?: string
}

const entryPointType = 4
const missingCredentials = 'Set DISCORD_APP_ID and DISCORD_APP_TOKEN, or pass appId and botToken'
const emptyServerId = 'The server ID is empty. Leave it out to register everywhere.'
const guildEntryPoint = 'Entry point commands register everywhere. Leave out the server ID.'

/**
 * Replaces the app's whole command set with `definitions` (Discord's bulk overwrite): a command
 * missing from the list is deleted, so pass every command, not only the new one.
 *
 * Throws without sending on a missing credential, an empty `guildId`, an entry point command sent
 * to a guild, or a definition that {@link commandDefinitionProblems} finds a problem in. Throws on
 * a refused request with Discord's error body, which names the field it rejected.
 */
export const registerCommands = async (
  definitions: CommandDefinition[],
  {
    appId = process.env.DISCORD_APP_ID,
    botToken = process.env.DISCORD_APP_TOKEN,
    guildId,
  }: RegisterCommandsOptions = {},
): Promise<void> => {
  const hasEntryPoint = definitions.some(({ type }) => type === entryPointType)

  if (!appId || !botToken) throw new Error(missingCredentials)
  if (guildId === '') throw new Error(emptyServerId)
  if (guildId !== undefined && hasEntryPoint) throw new Error(guildEntryPoint)

  const problems = commandDefinitionProblems(definitions)
  const refused = problems.length > 0

  if (refused) throw new Error(`Discord would refuse these commands:\n${problems.join('\n')}`)

  const scope = guildId ? `/guilds/${guildId}` : ''

  const response = await fetchBotApi(
    `/applications/${appId}${scope}/commands`,
    'registering commands',
    { botToken },
    () => jsonRequest('PUT', definitions),
  )

  if (response.ok) return

  const body = await response.text()

  throw new Error(`Couldn't register commands: ${response.status} ${response.statusText} ${body}`)
}

// Discord's limits on a command set. Breaking any one makes Discord refuse the whole registration.
// The apostrophe Discord allows in a name is U+02BC, which \p{L} covers; a plain ' is refused.
const commandNamePattern = /^[-_\p{L}\p{N}\p{sc=Deva}\p{sc=Thai}]{1,32}$/u
const menuNameLength = 32
const descriptionLength = 100
const optionsPerLevel = 25
const choicesPerOption = 25
const choiceLength = 100
const stringOptionLength = 6000
const commandTextLength = 8000
const subcommandType = 1
const groupType = 2
const textTotal = `names, descriptions and choices total over ${commandTextLength} characters`

const commandsPerType = new Map([
  [1, 100],
  [2, 15],
  [3, 15],
  [entryPointType, 1],
])

type Localisations = Partial<Record<string, string | null>> | null | undefined

type ChoiceShape = { name: string; name_localizations?: Localisations; value: string | number }

type OptionShape = {
  type: number
  name: string
  name_localizations?: Localisations
  description: string
  description_localizations?: Localisations
  required?: boolean
  autocomplete?: boolean
  options?: readonly OptionShape[]
  choices?: readonly ChoiceShape[]
  min_length?: number
  max_length?: number
  min_value?: number
  max_value?: number
}

// A field's text in every language it has, the default first.
const translations = (text: string | undefined, localisations: Localisations) => [
  ...(text === undefined ? [] : [text]),
  ...Object.values(localisations ?? {}).filter((value) => typeof value === 'string'),
]

const longest = (texts: string[]) => Math.max(0, ...texts.map(characterCount))

// Keeps the messages whose rule broke: each entry is a message or `false`.
const broken = (checks: (string | false | undefined)[]) =>
  checks.filter((check) => typeof check === 'string')

const nameProblems = (label: string, names: string[]): string[] =>
  broken([
    names.some((name) => !commandNamePattern.test(name)) &&
      `${label}: names are 1-32 letters, numbers, hyphens or underscores`,
    names.some((name) => name !== name.toLowerCase()) && `${label}: names are lowercase`,
  ]).slice(0, 1)

const descriptionProblems = (label: string, descriptions: string[]): string[] =>
  descriptions.length > 0 &&
  descriptions.every((text) => text !== '' && characterCount(text) <= descriptionLength)
    ? []
    : [`${label}: descriptions are 1-${descriptionLength} characters`]

const choiceProblems = (label: string, option: OptionShape): string[] => {
  const choices = option.choices ?? []

  const badChoice = choices.some(
    (choice) =>
      translations(choice.name, choice.name_localizations).some(
        (name) => name === '' || characterCount(name) > choiceLength,
      ) ||
      (typeof choice.value === 'string' && characterCount(choice.value) > choiceLength),
  )

  return broken([
    choices.length > choicesPerOption && `${label}: at most ${choicesPerOption} choices`,
    option.autocomplete &&
      choices.length > 0 &&
      `${label}: an option has choices or autocomplete, not both`,
    badChoice && `${label}: choice names and values are 1-${choiceLength} characters`,
  ])
}

const rangeProblems = (label: string, option: OptionShape): string[] => {
  const { min_length: minLength, max_length: maxLength } = option
  const { min_value: minValue, max_value: maxValue } = option

  const lengthOutOfRange =
    (minLength !== undefined && (minLength < 0 || minLength > stringOptionLength)) ||
    (maxLength !== undefined && (maxLength < 1 || maxLength > stringOptionLength))

  return broken([
    lengthOutOfRange && `${label}: lengths are 0-${stringOptionLength}`,
    minLength !== undefined &&
      maxLength !== undefined &&
      minLength > maxLength &&
      `${label}: the minimum length is over the maximum`,
    minValue !== undefined &&
      maxValue !== undefined &&
      minValue > maxValue &&
      `${label}: the minimum value is over the maximum`,
  ])
}

// A group sits only at the top level and holds only subcommands. A subcommand sits at the top
// level or inside a group.
const nestingProblems = (label: string, type: number, parentType: number | undefined) => {
  const nested = parentType !== undefined

  return broken([
    type === groupType && nested && `${label}: subcommand groups only go at the top level`,
    type === subcommandType &&
      nested &&
      parentType !== groupType &&
      `${label}: subcommands go at the top level or in a group`,
    type !== groupType &&
      type !== subcommandType &&
      parentType === groupType &&
      `${label}: a subcommand group holds only subcommands`,
  ]).slice(0, 1)
}

const isSubcommand = (type: number) => type === subcommandType || type === groupType

const optionProblems = (
  label: string,
  options: readonly OptionShape[],
  parentType?: number,
): string[] => {
  const names = new Set<string>()
  const subcommandCount = options.filter(({ type }) => isSubcommand(type)).length
  let optionalSeen = false

  const problems = broken([
    options.length > optionsPerLevel &&
      `${label}: at most ${optionsPerLevel} options at each level`,
    subcommandCount > 0 &&
      subcommandCount < options.length &&
      `${label}: subcommands and other options can't share a level`,
  ])

  for (const option of options) {
    const at = `${label} option ${option.name}`
    const ordered = isSubcommand(option.type) || !option.required || !optionalSeen

    problems.push(
      ...broken([names.has(option.name) && `${at}: two options at this level share the name`]),
      ...nameProblems(at, translations(option.name, option.name_localizations)),
      ...descriptionProblems(
        at,
        translations(option.description, option.description_localizations),
      ),
      ...nestingProblems(at, option.type, parentType),
      ...choiceProblems(at, option),
      ...rangeProblems(at, option),
      ...broken([!ordered && `${at}: required options come before optional ones`]),
      ...optionProblems(at, option.options ?? [], option.type),
    )

    names.add(option.name)

    if (!isSubcommand(option.type) && !option.required) optionalSeen = true
  }

  return problems
}

// Discord counts each name, description and choice at its longest translation, across a command
// and all its options together.
const optionTextLength = (option: OptionShape): number =>
  longest(translations(option.name, option.name_localizations)) +
  longest(translations(option.description, option.description_localizations)) +
  (option.choices ?? []).reduce(
    (total, choice) =>
      total +
      longest(translations(choice.name, choice.name_localizations)) +
      characterCount(String(choice.value)),
    0,
  ) +
  (option.options ?? []).reduce((total, nested) => total + optionTextLength(nested), 0)

/**
 * Every rule in `definitions` that Discord would refuse the registration for, one line each, or an
 * empty list. Checks:
 * - names and descriptions, in every language given
 * - duplicate command names per type, and duplicate option names per level
 * - option and choice counts and lengths, option order, choices alongside autocomplete
 * - how subcommands and groups nest, and that they don't share a level with other options
 * - string length and number ranges
 * - the 8000-character total per command, and the cap on commands of each type
 *
 * Lengths count characters as a person does, so an emoji is one.
 */
export const commandDefinitionProblems = (definitions: CommandDefinition[]): string[] => {
  const problems: string[] = []
  const seen = new Set<string>()
  const counts = new Map<number, number>()

  for (const definition of definitions) {
    const label = commandLabel(definition)
    const key = commandKey(definition)
    const type = definition.type ?? 1
    const names = translations(definition.name, definition.name_localizations)
    const description = 'description' in definition ? definition.description : undefined

    const descriptionLocalisations =
      'description_localizations' in definition ? definition.description_localizations : undefined

    const descriptions = translations(description, descriptionLocalisations)

    problems.push(
      ...broken([seen.has(key) && `${label}: two commands of this type share the name`]),
    )
    seen.add(key)
    counts.set(type, (counts.get(type) ?? 0) + 1)

    if (!isSlashCommand(definition)) {
      problems.push(
        ...broken([
          names.some((name) => name === '' || characterCount(name) > menuNameLength) &&
            `${label}: names are 1-${menuNameLength} characters`,
        ]),
        ...(type === entryPointType && descriptions.length > 0
          ? descriptionProblems(label, descriptions)
          : []),
      )

      continue
    }

    const options = 'options' in definition ? (definition.options ?? []) : []

    const textLength =
      longest(names) +
      longest(descriptions) +
      options.reduce((total, option) => total + optionTextLength(option), 0)

    problems.push(
      ...nameProblems(label, names),
      ...descriptionProblems(label, descriptions),
      ...optionProblems(label, options),
      ...broken([textLength > commandTextLength && `${label}: ${textTotal}`]),
    )
  }

  for (const [type, count] of counts) {
    const cap = commandsPerType.get(type) ?? Infinity

    problems.push(
      ...broken([count > cap && `${count} commands of type ${type}: Discord allows ${cap}`]),
    )
  }

  return problems
}
