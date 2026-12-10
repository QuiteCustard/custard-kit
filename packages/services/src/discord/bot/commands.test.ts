import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  commandDefinitionProblems,
  commandLabel,
  isSlashCommand,
  registerCommands,
  type CommandDefinition,
} from './commands.js'
import { stubFetch } from '@quitecustard/services/http.fixture.js'

const ping: CommandDefinition = { name: 'ping', description: 'Check the bot is up' }

beforeEach(() => {
  vi.stubEnv('DISCORD_APP_ID', 'app-1')
  vi.stubEnv('DISCORD_APP_TOKEN', 'token-1')
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('registerCommands', () => {
  it('overwrites the global command set from the environment credentials', async () => {
    const { requests } = stubFetch([{ body: [] }])

    await registerCommands([ping])

    expect(requests).toHaveLength(1)
    expect(requests[0]?.method).toBe('PUT')
    expect(requests[0]?.url).toBe('https://discord.com/api/v10/applications/app-1/commands')
    expect(requests[0]?.headers.authorization).toBe('Bot token-1')
    expect(requests[0]?.body).toBe(JSON.stringify([ping]))
  })

  it('scopes to one guild, with explicit credentials winning over the environment', async () => {
    const { requests } = stubFetch([{ body: [] }])

    await registerCommands([ping], { appId: 'app-2', botToken: 'token-2', guildId: 'guild-9' })

    expect(requests[0]?.url).toBe(
      'https://discord.com/api/v10/applications/app-2/guilds/guild-9/commands',
    )
    expect(requests[0]?.headers.authorization).toBe('Bot token-2')
  })

  // Without the guard the request goes out as `Bot undefined`, and Discord's 401 reads as a
  // revoked token rather than a missing one.
  it('throws before sending when a credential is missing', async () => {
    vi.stubEnv('DISCORD_APP_TOKEN', '')
    const { requests } = stubFetch([{ body: [] }])

    await expect(registerCommands([ping])).rejects.toThrow('DISCORD_APP_TOKEN')
    expect(requests).toHaveLength(0)
  })

  it('surfaces Discord’s error body, which names the rejected field', async () => {
    stubFetch([
      { status: 400, statusText: 'Bad Request', text: '{"errors":{"0":{"name":"invalid"}}}' },
    ])

    await expect(registerCommands([ping])).rejects.toThrow('"name":"invalid"')
  })

  // An unset variable passed as the server would otherwise replace the commands everywhere.
  it('refuses an empty server ID without sending', async () => {
    const { requests } = stubFetch([{ body: [] }])

    await expect(registerCommands([ping], { guildId: '' })).rejects.toThrow('server ID is empty')
    expect(requests).toHaveLength(0)
  })

  it('refuses an entry point command sent to one server, without sending', async () => {
    const { requests } = stubFetch([{ body: [] }])
    const launch: CommandDefinition = { name: 'Launch', type: 4, handler: 2 }

    await expect(registerCommands([launch], { guildId: 'guild-9' })).rejects.toThrow(
      'Leave out the server ID',
    )
    expect(requests).toHaveLength(0)
  })

  it('refuses a command set Discord would reject, without sending', async () => {
    const { requests } = stubFetch([{ body: [] }])

    await expect(registerCommands([{ name: 'Ping', description: 'x' }])).rejects.toThrow(
      '/Ping: names are lowercase',
    )
    expect(requests).toHaveLength(0)
  })
})

describe('commandLabel and isSlashCommand', () => {
  it('puts a slash before slash commands only', () => {
    expect(commandLabel({ name: 'greet' })).toBe('/greet')
    expect(commandLabel({ name: 'greet', type: 1 })).toBe('/greet')
    expect(commandLabel({ name: 'Look up', type: 2 })).toBe('Look up')
    expect(isSlashCommand({ type: 3 })).toBe(false)
  })
})

describe('commandDefinitionProblems', () => {
  const fromJson = (definitions: unknown[]): CommandDefinition[] =>
    JSON.parse(JSON.stringify(definitions))

  it('passes a valid set, including names Discord allows beyond plain ASCII', () => {
    expect(
      commandDefinitionProblems([
        ping,
        { name: 'whoʼs-on', description: 'Who is on' },
        { name: 'नमस्ते', description: 'Greet in Hindi' },
        { name: 'Look up', type: 2 },
      ]),
    ).toEqual([])
  })

  it('names each broken rule, down to options and choices', () => {
    const problems = commandDefinitionProblems([
      {
        name: 'report',
        description: 'x'.repeat(101),
        options: [
          { type: 3, name: 'note', description: 'Note' },
          { type: 3, name: 'Player', description: 'Who', required: true },
          {
            type: 3,
            name: 'map',
            description: 'Map',
            choices: [{ name: 'Dust', value: 'v'.repeat(101) }],
          },
          { type: 4, name: 'score', description: '' },
        ],
      },
      { name: 'ping', description: 'Again' },
    ])

    expect(problems).toEqual([
      '/report: descriptions are 1-100 characters',
      '/report option Player: names are lowercase',
      '/report option Player: required options come before optional ones',
      '/report option map: choice names and values are 1-100 characters',
      '/report option score: descriptions are 1-100 characters',
    ])

    expect(commandDefinitionProblems([ping, ping])).toEqual([
      '/ping: two commands of this type share the name',
    ])
  })

  it('checks every translation of a name and description', () => {
    expect(
      commandDefinitionProblems([
        {
          name: 'play',
          name_localizations: { fr: 'Jouer Maintenant' },
          description: 'Play',
          description_localizations: { fr: 'x'.repeat(101) },
        },
      ]),
    ).toEqual([
      '/play: names are 1-32 letters, numbers, hyphens or underscores',
      '/play: descriptions are 1-100 characters',
    ])
  })

  // An emoji is two UTF-16 units but one character.
  it('counts an emoji as one character', () => {
    expect(commandDefinitionProblems([{ name: 'games', description: '🎮'.repeat(60) }])).toEqual([])
  })

  // Definitions from JSON or untyped JavaScript can hold shapes the types rule out.
  it('finds duplicate options, choices with autocomplete, and bad ranges', () => {
    expect(
      commandDefinitionProblems(
        fromJson([
          {
            name: 'find',
            description: 'Find',
            options: [
              { type: 3, name: 'game', description: 'Game' },
              { type: 3, name: 'game', description: 'Again' },
              {
                type: 3,
                name: 'map',
                description: 'Map',
                autocomplete: true,
                choices: [{ name: 'Dust', value: 'dust' }],
              },
              { type: 3, name: 'note', description: 'Note', min_length: 10, max_length: 5 },
              { type: 4, name: 'score', description: 'Score', min_value: 9, max_value: 1 },
            ],
          },
        ]),
      ),
    ).toEqual([
      '/find option game: two options at this level share the name',
      '/find option map: an option has choices or autocomplete, not both',
      '/find option note: the minimum length is over the maximum',
      '/find option score: the minimum value is over the maximum',
    ])
  })

  it('finds subcommands mixed with options, and groups nested too deep', () => {
    expect(
      commandDefinitionProblems(
        fromJson([
          {
            name: 'tags',
            description: 'Tags',
            options: [
              { type: 1, name: 'add', description: 'Add' },
              { type: 3, name: 'tag', description: 'Tag' },
            ],
          },
          {
            name: 'admin',
            description: 'Admin',
            options: [
              {
                type: 1,
                name: 'add',
                description: 'Add',
                options: [{ type: 2, name: 'inner', description: 'Inner' }],
              },
            ],
          },
        ]),
      ),
    ).toEqual([
      "/tags: subcommands and other options can't share a level",
      '/admin option add option inner: subcommand groups only go at the top level',
    ])
  })

  it('finds a plain option inside a group, a plain apostrophe, and an entry point without a description', () => {
    expect(
      commandDefinitionProblems(
        fromJson([
          {
            name: 'admin',
            description: 'Admin',
            options: [
              {
                type: 2,
                name: 'roles',
                description: 'Roles',
                options: [{ type: 3, name: 'role', description: 'Role' }],
              },
            ],
          },
          { name: "who's-on", description: 'Who is on' },
          { name: 'Launch', type: 4, handler: 2, description: '' },
        ]),
      ),
    ).toEqual([
      '/admin option roles option role: a subcommand group holds only subcommands',
      "/who's-on: names are 1-32 letters, numbers, hyphens or underscores",
      'Launch: descriptions are 1-100 characters',
    ])
  })

  it('counts the longest translation toward the 8000-character total', () => {
    const long = 'x'.repeat(100)

    const options = Array.from({ length: 25 }, (_, index) => ({
      type: 3,
      name: `option-${index}`,
      description: 'Short',
      description_localizations: { fr: long },
      choices: Array.from({ length: 3 }, (_, choice) => ({ name: `c${choice}`, value: long })),
    }))

    expect(commandDefinitionProblems([{ name: 'big', description: 'Big', options }])).toEqual([
      '/big: names, descriptions and choices total over 8000 characters',
    ])
  })

  it('checks options inside subcommands, and the per-type caps', () => {
    const nested = commandDefinitionProblems([
      {
        name: 'tags',
        description: 'Tags',
        options: [
          {
            type: 1,
            name: 'add',
            description: 'Add',
            options: [{ type: 3, name: 'Tag', description: 'Tag' }],
          },
        ],
      },
    ])

    const menus = Array.from({ length: 16 }, (_, index): CommandDefinition => ({
      name: `Menu ${index}`,
      type: 2,
    }))

    expect(nested).toEqual(['/tags option add option Tag: names are lowercase'])
    expect(commandDefinitionProblems(menus)).toEqual(['16 commands of type 2: Discord allows 15'])
  })
})
