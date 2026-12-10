import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ComponentType,
  InteractionResponseType,
  InteractionType,
  MessageFlags,
} from 'discord-api-types/v10'
import type {
  APIApplicationCommandInteractionDataOption,
  APIModalSubmissionComponent,
  APIModalSubmitInteraction,
} from 'discord-api-types/v10'
import {
  fakeAutocompleteInteraction,
  fakeCommandInteraction,
  fakeUserMenuInteraction,
} from '../testing/fake-interaction.js'
import {
  attachmentOption,
  autocompleteLimits,
  booleanOption,
  componentType,
  customIdState,
  deleteInteractionReply,
  editInteractionReply,
  focusedOption,
  interactionResponseType,
  interactionType,
  interactionUserId,
  messageFlags,
  modalChecked,
  modalFiles,
  modalSelection,
  modalText,
  numberOption,
  sendFollowUp,
  stringOption,
  subcommandName,
} from './interactions.js'
import { captureConsole, stubFetch, sentBody } from '@quitecustard/services/http.fixture.js'

const chatInput = (options?: APIApplicationCommandInteractionDataOption[]) =>
  fakeCommandInteraction({ name: 'link', options })

const autocomplete = (options: APIApplicationCommandInteractionDataOption[]) =>
  fakeAutocompleteInteraction({ name: 'link', options })

beforeEach(() => {
  captureConsole()
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

// The literals are written out rather than imported as values, because discord-api-types declares
// them as plain enums that cannot be inlined. These assert the numbers still match the enum.
describe('wire constants', () => {
  it('matches Discord’s interaction types', () => {
    expect(interactionType.ping).toBe(InteractionType.Ping)
    expect(interactionType.applicationCommand).toBe(InteractionType.ApplicationCommand)
    expect(interactionType.autocomplete).toBe(InteractionType.ApplicationCommandAutocomplete)
    expect(interactionType.messageComponent).toBe(InteractionType.MessageComponent)
    expect(interactionType.modalSubmit).toBe(InteractionType.ModalSubmit)
  })

  it('matches Discord’s response types', () => {
    expect(interactionResponseType.pong).toBe(InteractionResponseType.Pong)
    expect(interactionResponseType.channelMessage).toBe(
      InteractionResponseType.ChannelMessageWithSource,
    )
    expect(messageFlags.ephemeral).toBe(MessageFlags.Ephemeral)
    expect(interactionResponseType.deferredChannelMessage).toBe(
      InteractionResponseType.DeferredChannelMessageWithSource,
    )
    expect(interactionResponseType.autocompleteResult).toBe(
      InteractionResponseType.ApplicationCommandAutocompleteResult,
    )
    expect(interactionResponseType.deferredMessageUpdate).toBe(
      InteractionResponseType.DeferredMessageUpdate,
    )
    expect(interactionResponseType.modal).toBe(InteractionResponseType.Modal)
    expect(componentType.button).toBe(ComponentType.Button)
    expect(componentType.textDisplay).toBe(ComponentType.TextDisplay)
    expect(messageFlags.suppressEmbeds).toBe(MessageFlags.SuppressEmbeds)
    expect(messageFlags.componentsV2).toBe(MessageFlags.IsComponentsV2)
  })

  // Exceed any of them and the whole reply is rejected, not truncated.
  it('states Discord’s autocomplete caps', () => {
    expect(autocompleteLimits).toEqual({ choices: 25, nameLength: 100, valueLength: 100 })
  })
})

describe('interactionUserId', () => {
  // Guilds send `member`, DMs send `user`.
  it('reads the user from whichever surface the command came from', () => {
    expect(interactionUserId({ member: { user: { id: '1' } } })).toBe('1')
    expect(interactionUserId({ user: { id: '2' } })).toBe('2')
  })

  it('prefers the guild member when both are present', () => {
    expect(interactionUserId({ member: { user: { id: '1' } }, user: { id: '2' } })).toBe('1')
  })

  it('is null when neither is present', () => {
    expect(interactionUserId({})).toBeNull()
  })
})

describe('stringOption', () => {
  it('reads a string option by name', () => {
    const interaction = chatInput([
      { name: 'tag', type: 3, value: 'abc' },
      { name: 'other', type: 3, value: 'xyz' },
    ])

    expect(stringOption(interaction, 'tag')).toBe('abc')
    expect(stringOption(interaction, 'other')).toBe('xyz')
  })

  // A USER option arrives as the target's snowflake, which is a string.
  it('reads a user option’s snowflake', () => {
    const interaction = chatInput([{ name: 'who', type: 6, value: '12345' }])

    expect(stringOption(interaction, 'who')).toBe('12345')
  })

  it('is null for a missing option, or one whose value is not a string', () => {
    const interaction = chatInput([{ name: 'count', type: 4, value: 7 }])

    expect(stringOption(interaction, 'count')).toBeNull()
    expect(stringOption(interaction, 'absent')).toBeNull()
    expect(stringOption(chatInput(), 'tag')).toBeNull()
  })

  it('reads an empty string as no value', () => {
    const interaction = chatInput([{ name: 'tag', type: 3, value: '' }])

    expect(stringOption(interaction, 'tag')).toBeNull()
  })

  it('reads options inside the chosen subcommand and subcommand group', () => {
    const subcommand = fakeCommandInteraction({
      name: 'tags',
      options: [{ name: 'add', type: 1, options: [{ name: 'tag', type: 3, value: 'nested' }] }],
    })

    const grouped = fakeCommandInteraction({
      name: 'tags',
      options: [
        {
          name: 'admin',
          type: 2,
          options: [{ name: 'add', type: 1, options: [{ name: 'tag', type: 3, value: 'deep' }] }],
        },
      ],
    })

    expect(stringOption(subcommand, 'tag')).toBe('nested')
    expect(stringOption(subcommand, 'add')).toBeNull()
    expect(stringOption(grouped, 'tag')).toBe('deep')
  })

  // Context-menu command data has no `options` key at all - only chat-input data does.
  it('survives context-menu data, which has no options key', () => {
    expect(stringOption(fakeUserMenuInteraction({ name: 'Look up' }), 'tag')).toBeNull()
  })
})

describe('numberOption and booleanOption', () => {
  const interaction = fakeCommandInteraction({
    name: 'roll',
    options: [
      { name: 'sides', type: 4, value: 20 },
      { name: 'ratio', type: 10, value: 0.5 },
      { name: 'secret', type: 5, value: false },
      { name: 'label', type: 3, value: '12' },
    ],
  })

  it('reads integer and number options', () => {
    expect(numberOption(interaction, 'sides')).toBe(20)
    expect(numberOption(interaction, 'ratio')).toBe(0.5)
  })

  it('keeps false apart from a missing boolean', () => {
    expect(booleanOption(interaction, 'secret')).toBe(false)
    expect(booleanOption(interaction, 'absent')).toBeNull()
  })

  it('is null for an option of another type', () => {
    expect(numberOption(interaction, 'label')).toBeNull()
    expect(booleanOption(interaction, 'sides')).toBeNull()
  })
})

describe('attachmentOption', () => {
  const file = {
    id: '700',
    filename: 'proof.png',
    size: 1024,
    url: 'https://cdn.discordapp.com/attachments/proof.png',
    proxy_url: 'https://media.discordapp.net/attachments/proof.png',
    content_type: 'image/png',
  }

  it('finds the file in the resolved data by the option’s ID', () => {
    const interaction = fakeCommandInteraction({
      name: 'submit',
      options: [{ name: 'proof', type: 11, value: '700' }],
      resolved: { attachments: { '700': file } },
    })

    expect(attachmentOption(interaction, 'proof')).toEqual(file)
  })

  it('is null when the option or its resolved file is missing', () => {
    const unresolved = fakeCommandInteraction({
      name: 'submit',
      options: [{ name: 'proof', type: 11, value: '700' }],
    })

    expect(attachmentOption(unresolved, 'proof')).toBeNull()
    expect(attachmentOption(unresolved, 'absent')).toBeNull()
  })
})

describe('subcommandName', () => {
  it('names the subcommand, with its group first', () => {
    const subcommand = fakeCommandInteraction({
      name: 'tags',
      options: [{ name: 'add', type: 1, options: [] }],
    })

    const grouped = fakeCommandInteraction({
      name: 'tags',
      options: [{ name: 'admin', type: 2, options: [{ name: 'remove', type: 1 }] }],
    })

    expect(subcommandName(subcommand)).toBe('add')
    expect(subcommandName(grouped)).toBe('admin remove')
  })

  it('is null for a command without subcommands', () => {
    const plain = fakeCommandInteraction({
      name: 'ping',
      options: [{ name: 'tag', type: 3, value: 'x' }],
    })

    expect(subcommandName(plain)).toBeNull()
    expect(subcommandName(fakeCommandInteraction({ name: 'ping' }))).toBeNull()
  })
})

describe('customIdState', () => {
  it('returns what follows the first colon', () => {
    expect(customIdState({ data: { custom_id: 'vote:42' } })).toBe('42')
    expect(customIdState({ data: { custom_id: 'page:2:next' } })).toBe('2:next')
  })

  it('is empty without a colon', () => {
    expect(customIdState({ data: { custom_id: 'refresh' } })).toBe('')
  })
})

describe('modalText and modalSelection', () => {
  const submission = (components: APIModalSubmissionComponent[]): APIModalSubmitInteraction => ({
    ...fakeCommandInteraction({ name: 'unused' }),
    type: 5,
    data: { custom_id: 'feedback', components },
  })

  // A Label wraps one field; a legacy action row wraps text inputs.
  const interaction = submission([
    { type: 18, id: 1, component: { type: 4, id: 2, custom_id: 'title', value: 'Bug' } },
    { type: 1, id: 3, components: [{ type: 4, id: 4, custom_id: 'body', value: '' }] },
    {
      type: 18,
      id: 5,
      component: { type: 3, id: 6, custom_id: 'area', values: ['bot', 'site'] },
    },
  ])

  it('reads a text input from a Label or an action row', () => {
    expect(modalText(interaction, 'title')).toBe('Bug')
  })

  it('reads an empty or missing text input as no value', () => {
    expect(modalText(interaction, 'body')).toBeNull()
    expect(modalText(interaction, 'absent')).toBeNull()
  })

  it('reads the chosen values of a select menu', () => {
    expect(modalSelection(interaction, 'area')).toEqual(['bot', 'site'])
    expect(modalSelection(interaction, 'title')).toEqual([])
  })

  it('reads a checkbox, a radio group and uploaded files', () => {
    const file = {
      id: 'file-1',
      filename: 'clip.mp4',
      size: 10,
      url: 'https://cdn.example/clip.mp4',
      proxy_url: 'https://media.example/clip.mp4',
    }

    const filled: APIModalSubmitInteraction = {
      ...submission([
        { type: 18, id: 1, component: { type: 23, id: 2, custom_id: 'agree', value: true } },
        { type: 18, id: 3, component: { type: 21, id: 4, custom_id: 'size', value: 'large' } },
        { type: 18, id: 5, component: { type: 19, id: 6, custom_id: 'clip', values: ['file-1'] } },
      ]),
    }

    filled.data.resolved = { attachments: { 'file-1': file } }

    expect(modalChecked(filled, 'agree')).toBe(true)
    expect(modalChecked(filled, 'absent')).toBe(false)
    expect(modalText(filled, 'size')).toBe('large')
    expect(modalFiles(filled, 'clip')).toEqual([file])
    expect(modalFiles(filled, 'absent')).toEqual([])
  })
})

describe('focusedOption', () => {
  it('finds the option currently being typed', () => {
    const interaction = autocomplete([
      { name: 'tag', type: 3, value: 'exa', focused: true },
      { name: 'other', type: 3, value: 'x' },
    ])

    expect(focusedOption(interaction)).toEqual({ name: 'tag', value: 'exa' })
  })

  // Empty on the very first keystroke, which must read as a fragment rather than as "no option".
  it('reads an empty fragment as an empty value, not a miss', () => {
    expect(
      focusedOption(autocomplete([{ name: 'tag', type: 3, value: '', focused: true }])),
    ).toEqual({ name: 'tag', value: '' })
  })

  it('reads a focused numeric option’s value as an empty string', () => {
    expect(focusedOption(autocomplete([{ name: 'n', type: 4, value: 7, focused: true }]))).toEqual({
      name: 'n',
      value: '',
    })
  })

  it('is null when nothing is focused', () => {
    expect(focusedOption(autocomplete([{ name: 'tag', type: 3, value: 'x' }]))).toBeNull()
    expect(focusedOption(autocomplete([]))).toBeNull()
    expect(
      focusedOption(autocomplete([{ name: 'tag', type: 3, value: 'x', focused: false }])),
    ).toBeNull()
  })
})

describe('editInteractionReply', () => {
  const appId = 'app-1'

  it('PATCHes the original response with the token as its credential', async () => {
    const { requests } = stubFetch([{ body: {} }])

    await editInteractionReply('token-abc', 'All done', { appId })

    expect(requests[0]?.url).toBe(
      'https://discord.com/api/v10/webhooks/app-1/token-abc/messages/@original',
    )
    expect(requests[0]?.method).toBe('PATCH')
    expect(requests[0]?.headers.authorization).toBeUndefined()
  })

  // A reply can echo user-supplied text, and nothing the bot says should be able to ping a role or
  // @everyone.
  it('suppresses every mention in the reply', async () => {
    const { requests } = stubFetch([{ body: {} }])

    await editInteractionReply('token-abc', '@everyone hello', { appId })

    expect(sentBody(requests[0]?.body)).toEqual({
      content: '@everyone hello',
      allowed_mentions: { parse: [] },
    })
  })

  // A failed edit leaves the placeholder in the channel, which beats an unhandled rejection in an
  // `after()` callback with nowhere to surface.
  it('never throws, and reports whether Discord took the edit', async () => {
    stubFetch([{ body: {} }])
    await expect(editInteractionReply('t', 'x', { appId })).resolves.toBe(true)

    stubFetch([{ status: 400, statusText: 'Bad Request' }])
    await expect(editInteractionReply('t', 'x', { appId })).resolves.toBe(false)

    stubFetch([{ throws: new Error('ECONNRESET') }])
    await expect(editInteractionReply('t', 'x', { appId })).resolves.toBe(false)
  })

  it('resolves false instead of throwing on a reply that can’t be encoded', async () => {
    const { calls } = stubFetch([{ body: {} }])
    const author: { name: string; loop?: object } = { name: 'abc.7' }

    author.loop = author

    await expect(editInteractionReply('t', { embeds: [{ author }] }, { appId })).resolves.toBe(
      false,
    )
    expect(calls()).toBe(0)
  })

  // Off Next's `after`, deferred work can reach Discord before the deferral does.
  it('retries an edit Discord doesn’t know about yet, then gives up', async () => {
    vi.useFakeTimers()

    try {
      const early = stubFetch([{ status: 404 }, { body: {} }])
      const retried = editInteractionReply('t', 'x', { appId })

      await vi.runAllTimersAsync()
      await expect(retried).resolves.toBe(true)
      expect(early.calls()).toBe(2)

      const gone = stubFetch([{ status: 404 }])
      const abandoned = editInteractionReply('t', 'x', { appId })

      await vi.runAllTimersAsync()
      await expect(abandoned).resolves.toBe(false)
      expect(gone.calls()).toBe(3)
    } finally {
      vi.useRealTimers()
    }
  })

  it('waits out a rate limit, but not one longer than the person would wait', async () => {
    vi.useFakeTimers()

    try {
      const limited = stubFetch([{ status: 429, headers: { 'retry-after': '2' } }, { body: {} }])
      const retried = editInteractionReply('t', 'x', { appId })

      await vi.runAllTimersAsync()
      await expect(retried).resolves.toBe(true)
      expect(limited.calls()).toBe(2)

      const throttled = stubFetch([{ status: 429, headers: { 'retry-after': '120' } }])

      await expect(editInteractionReply('t', 'x', { appId })).resolves.toBe(false)
      expect(throttled.calls()).toBe(1)
    } finally {
      vi.useRealTimers()
    }
  })

  // A reply and its failure message both have to fit inside the host's limit for deferred work.
  it('waits at most 10 seconds in total across retries', async () => {
    vi.useFakeTimers()

    try {
      const limited = stubFetch([{ status: 429, headers: { 'retry-after': '6' } }])
      const edit = editInteractionReply('t', 'x', { appId })

      await vi.runAllTimersAsync()
      await expect(edit).resolves.toBe(false)
      expect(limited.calls()).toBe(2)
    } finally {
      vi.useRealTimers()
    }
  })

  // Leaving `flags` out of an edit keeps the message's own, so turning previews back on sends 0.
  it('sends flags when an edit turns link previews back on', async () => {
    const { requests } = stubFetch([{ body: {} }])

    await editInteractionReply('t', { content: 'x', suppressEmbeds: false }, { appId })

    expect(sentBody(requests[0]?.body)).toMatchObject({ flags: 0 })
  })

  // An edit keeps the fields it doesn't name, and a V2 message can't have text or embeds.
  it('clears text and embeds when an edit turns the message into V2', async () => {
    const { requests } = stubFetch([{ body: {} }])

    await editInteractionReply(
      't',
      { componentsV2: true, components: [{ type: 10, content: 'Done' }] },
      { appId },
    )

    expect(sentBody(requests[0]?.body)).toMatchObject({
      content: null,
      embeds: null,
      poll: null,
      flags: 32768,
    })
  })

  it('puts the text of a V2 message in a text display above its components', async () => {
    const { requests } = stubFetch([{ body: {} }])

    await sendFollowUp(
      't',
      { componentsV2: true, content: 'Saved', components: [{ type: 10, content: 'Details' }] },
      { appId },
    )

    const sent = sentBody(requests[0]?.body)

    expect(sent).toMatchObject({
      components: [
        { type: 10, content: 'Saved' },
        { type: 10, content: 'Details' },
      ],
    })
    expect(sent).not.toHaveProperty('content')
  })

  // An edit with files replaces the message's files, so an empty list removes them.
  it('removes a message’s files with an edit that sends no files', async () => {
    const { requests } = stubFetch([{ body: {} }])

    await editInteractionReply('t', { content: 'x', files: [] }, { appId })
    await sendFollowUp('t', { content: 'x', files: [] }, { appId })

    expect(sentBody(requests[0]?.body)).toMatchObject({ attachments: [] })
    expect(sentBody(requests[1]?.body)).not.toHaveProperty('attachments')
  })

  it('logs Discord’s error body, which names the rejected field', async () => {
    const { lines } = captureConsole()

    stubFetch([{ status: 400, statusText: 'Bad Request', text: '{"embeds":["too long"]}' }])
    await editInteractionReply('t', 'x', { appId })

    expect(String(lines[0]?.[0])).toContain('{"embeds":["too long"]}')
  })

  it('sends embeds and components as they are, and files as multipart', async () => {
    const { requests } = stubFetch([{ body: {} }])
    const fetchSpy = vi.mocked(fetch)

    await editInteractionReply(
      't',
      {
        content: 'Report',
        embeds: [{ title: 'Week 3' }],
        files: [{ name: 'week-3.csv', data: new Blob(['a,b']), description: 'Scores' }],
      },
      { appId },
    )

    const body = fetchSpy.mock.calls[0]?.[1]?.body

    expect(body).toBeInstanceOf(FormData)
    expect(body instanceof FormData && body.get('files[0]')).toBeInstanceOf(Blob)
    expect(sentBody(requests[0]?.body)).toEqual({
      content: 'Report',
      embeds: [{ title: 'Week 3' }],
      allowed_mentions: { parse: [] },
      attachments: [{ id: 0, filename: 'week-3.csv', description: 'Scores' }],
    })
  })

  it('gives up without a request when no app id is available', async () => {
    const { calls } = stubFetch([{ body: {} }])
    const previous = process.env.DISCORD_APP_ID

    delete process.env.DISCORD_APP_ID

    await expect(editInteractionReply('t', 'x')).resolves.toBe(false)
    expect(calls()).toBe(0)

    if (previous !== undefined) process.env.DISCORD_APP_ID = previous
  })
})

describe('sendFollowUp', () => {
  it('POSTs a new message to the interaction’s webhook', async () => {
    const { requests } = stubFetch([{ body: { id: 'message-9' } }])

    await expect(sendFollowUp('token-abc', 'Also this', { appId: 'app-1' })).resolves.toBe(
      'message-9',
    )
    expect(requests[0]?.url).toBe('https://discord.com/api/v10/webhooks/app-1/token-abc')
    expect(requests[0]?.method).toBe('POST')
    expect(sentBody(requests[0]?.body)).toEqual({
      content: 'Also this',
      allowed_mentions: { parse: [] },
    })
  })

  it('combines the ephemeral flag with the message’s own', async () => {
    const { requests } = stubFetch([{ body: {} }])

    await sendFollowUp(
      't',
      { content: 'x', suppressEmbeds: true },
      { appId: 'app-1', ephemeral: true },
    )

    expect(sentBody(requests[0]?.body)).toMatchObject({ flags: 68 })
  })

  it('resolves null when Discord refuses it', async () => {
    stubFetch([{ status: 400, statusText: 'Bad Request' }])

    await expect(sendFollowUp('t', 'x', { appId: 'app-1' })).resolves.toBeNull()
  })
})

describe('follow-up edits and deletes', () => {
  it('edits or deletes a follow-up by its ID, and the first reply by default', async () => {
    const { requests } = stubFetch([{ body: {} }, { status: 204 }, { status: 204 }])

    await expect(
      editInteractionReply('t', 'Changed', { appId: 'app-1', messageId: 'message-9' }),
    ).resolves.toBe(true)
    await expect(
      deleteInteractionReply('t', { appId: 'app-1', messageId: 'message-9' }),
    ).resolves.toBe(true)
    await expect(deleteInteractionReply('t', { appId: 'app-1' })).resolves.toBe(true)

    expect(requests.map(({ method, url }) => `${method} ${url}`)).toEqual([
      'PATCH https://discord.com/api/v10/webhooks/app-1/t/messages/message-9',
      'DELETE https://discord.com/api/v10/webhooks/app-1/t/messages/message-9',
      'DELETE https://discord.com/api/v10/webhooks/app-1/t/messages/@original',
    ])
  })
})

describe('mentions and polls', () => {
  it('notifies only the users and roles the message names', async () => {
    const { requests } = stubFetch([{ body: {} }])

    await editInteractionReply(
      't',
      { content: '<@42> <@&7> @everyone', mentions: { users: ['42'], roles: ['7'] } },
      { appId: 'app-1' },
    )

    expect(sentBody(requests[0]?.body)).toMatchObject({
      allowed_mentions: { parse: [], users: ['42'], roles: ['7'] },
    })
  })

  it('sends a poll as Discord takes it', async () => {
    const { requests } = stubFetch([{ body: {} }])
    const poll = { question: { text: 'Map?' }, answers: [{ poll_media: { text: 'Dust' } }] }

    await editInteractionReply('t', { poll }, { appId: 'app-1' })

    expect(sentBody(requests[0]?.body)).toMatchObject({ poll: poll })
  })
})
