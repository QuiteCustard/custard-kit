import { describe, expect, it } from 'vitest'
import type { BotCommand } from '../bot/commands.js'
import type { BotComponent, BotModal } from '../bot/components.js'
import {
  fakeAutocompleteInteraction,
  fakeButtonInteraction,
  fakeCommandInteraction,
  fakeInteractionContext,
  fakeModalInteraction,
  fakeSelectInteraction,
  fakeUserMenuInteraction,
  runFakeCommand,
  runFakeComponent,
  runFakeModal,
} from './fake-interaction.js'
import {
  customIdState,
  focusedOption,
  interactionUserId,
  modalText,
  stringOption,
} from '../interactions/interactions.js'
import { hasPermission, permissionBits } from '../bot/permissions.js'

describe('fakeCommandInteraction', () => {
  it('builds a server slash command the option readers can read', () => {
    const interaction = fakeCommandInteraction({
      name: 'greet',
      options: [{ name: 'name', type: 3, value: 'abc.7' }],
      userId: '42',
    })

    expect(interaction.data.name).toBe('greet')
    expect(stringOption(interaction, 'name')).toBe('abc.7')
    expect(interactionUserId(interaction)).toBe('42')
    expect(interaction.guild_id).toBeDefined()
  })

  it('gives the member no permissions unless asked', () => {
    const plain = fakeCommandInteraction({ name: 'ban' })
    const moderator = fakeCommandInteraction({ name: 'ban', permissions: '4' })

    expect(hasPermission(plain.member?.permissions, permissionBits.banMembers)).toBe(false)
    expect(hasPermission(moderator.member?.permissions, permissionBits.banMembers)).toBe(true)
  })

  it('sends the user without a server or member for a DM', () => {
    const interaction = fakeCommandInteraction({ name: 'ping', userId: '7', directMessage: true })

    expect(interaction.member).toBeUndefined()
    expect(interaction.guild_id).toBeUndefined()
    expect(interactionUserId(interaction)).toBe('7')
  })
})

describe('fakeInteractionContext', () => {
  it('records edits and follow-ups and reports them delivered', async () => {
    const { context, edits, followUps } = fakeInteractionContext()

    await expect(context.editReply('Working…')).resolves.toBe(true)
    await expect(context.followUp('Done', { ephemeral: true })).resolves.toBe('follow-up-1')
    await context.followUp({ content: 'Public' })

    expect(edits).toEqual(['Working…'])
    expect(followUps).toEqual([
      { id: 'follow-up-1', reply: 'Done', ephemeral: true, edits: [], deleted: false },
      {
        id: 'follow-up-2',
        reply: { content: 'Public' },
        ephemeral: false,
        edits: [],
        deleted: false,
      },
    ])
  })

  // Discord puts a follow-up sent before the first edit in place of the reply.
  it('refuses a follow-up before the first edit, unless the interaction updates a message', async () => {
    await expect(fakeInteractionContext().context.followUp('Early')).rejects.toThrow(
      'followUp before the first editReply',
    )
    await expect(fakeInteractionContext({ update: true }).context.followUp('Early')).resolves.toBe(
      'follow-up-1',
    )
  })

  it('records edits and deletes of a follow-up, and of the reply', async () => {
    const { context, followUps, state } = fakeInteractionContext({ update: true })
    const id = await context.followUp('Draft')

    await context.editReply('Final', { messageId: id ?? '' })
    await context.deleteReply({ messageId: id ?? '' })

    expect(followUps[0]).toMatchObject({ edits: ['Final'], deleted: true })
    expect(state.replyDeleted).toBe(false)
    await expect(context.deleteReply({ messageId: 'unknown' })).resolves.toBe(false)

    await context.deleteReply()

    expect(state.replyDeleted).toBe(true)
  })

  // The handler reads `@original` as the reply, so the fake does too.
  it('treats @original as the reply', async () => {
    const { context, edits, state } = fakeInteractionContext()

    await expect(context.editReply('Working…', { messageId: '@original' })).resolves.toBe(true)
    await expect(context.deleteReply({ messageId: '@original' })).resolves.toBe(true)
    expect(edits).toEqual(['Working…'])
    expect(state.replyDeleted).toBe(true)
  })
})

describe('runFakeCommand', () => {
  it('runs the command with no options, and returns its reply and follow-ups', async () => {
    const ping = {
      definition: { name: 'ping', description: 'Ping' },
      run: async (interaction, { editReply, followUp }) => {
        await editReply('Pinging…')
        await followUp('Also')

        return `Pong from ${interaction.data.name}`
      },
    } satisfies BotCommand

    const { reply, followUps } = await runFakeCommand(ping)

    expect(reply).toBe('Pong from ping')
    expect(followUps).toMatchObject([{ reply: 'Also', ephemeral: false }])
  })

  it('accepts an empty reply from a command that deleted its reply', async () => {
    const quiet = {
      definition: { name: 'quiet', description: 'Quiet' },
      run: async (_interaction, { deleteReply }) => {
        await deleteReply()

        return ''
      },
    } satisfies BotCommand

    expect((await runFakeCommand(quiet)).replyDeleted).toBe(true)
  })

  it('runs with the interaction it is given', async () => {
    const echo = {
      definition: { name: 'echo', description: 'Echo' },
      run: async (interaction) => stringOption(interaction, 'text') ?? '',
    } satisfies BotCommand

    const interaction = fakeCommandInteraction({
      name: 'echo',
      options: [{ name: 'text', type: 3, value: 'hi' }],
    })

    expect((await runFakeCommand(echo, interaction)).reply).toBe('hi')
  })

  it('throws for a command that opens a form', async () => {
    const form = {
      definition: { name: 'form', description: 'Form' },
      modal: async () => ({ custom_id: 'form', title: 'Form', components: [] }),
    } satisfies BotCommand

    await expect(runFakeCommand(form)).rejects.toThrow('/form opens a form instead of running')
  })

  // The handler shows an empty reply as a failure, so the test fails on one too.
  it('throws for an empty reply', async () => {
    const blank = {
      definition: { name: 'blank', description: 'Blank' },
      run: async () => ' ',
    } satisfies BotCommand

    await expect(runFakeCommand(blank)).rejects.toThrow('/blank returned an empty reply')
  })

  it('runs a user menu on a fake user, and needs an interaction for a message menu', async () => {
    const lookUp = {
      definition: { name: 'Look up', type: 2 },
      run: async (interaction) =>
        interaction.data.type === 2 ? `Looked up ${interaction.data.target_id}` : 'Wrong type',
    } satisfies BotCommand

    const quote = {
      definition: { name: 'Quote', type: 3 },
      run: async () => 'Quoted',
    } satisfies BotCommand

    expect((await runFakeCommand(lookUp)).reply).toBe('Looked up 700000000000000001')
    await expect(runFakeCommand(quote)).rejects.toThrow(
      'Pass runFakeCommand an interaction for Quote',
    )
  })
})

describe('fakeAutocompleteInteraction and fakeUserMenuInteraction', () => {
  it('build interactions the readers can read', () => {
    const typing = fakeAutocompleteInteraction({
      name: 'game',
      options: [{ name: 'title', type: 3, value: 'hal', focused: true }],
    })

    const menu = fakeUserMenuInteraction({ name: 'Look up', targetId: '9' })

    expect(focusedOption(typing)).toEqual({ name: 'title', value: 'hal' })
    expect(menu.data.target_id).toBe('9')
    expect(menu.data.resolved.users['9']?.id).toBe('9')
  })
})

describe('runFakeComponent and runFakeModal', () => {
  it('runs a button and a select menu with their custom IDs and values', async () => {
    const vote = {
      id: 'vote',
      run: async (interaction) =>
        'values' in interaction.data
          ? `Picked ${interaction.data.values.join(', ')}`
          : `Voted ${customIdState(interaction)}`,
    } satisfies BotComponent

    const pressed = await runFakeComponent(vote, fakeButtonInteraction({ customId: 'vote:yes' }))

    const picked = await runFakeComponent(
      vote,
      fakeSelectInteraction({ customId: 'vote', values: ['a', 'b'] }),
    )

    expect(pressed.reply).toBe('Voted yes')
    expect(picked.reply).toBe('Picked a, b')
  })

  // On an update, an empty list is a real edit: it removes the buttons.
  it('accepts an update that only clears components', async () => {
    const cancel = {
      id: 'cancel',
      update: true,
      run: async () => ({ components: [] }),
    } satisfies BotComponent

    const { reply } = await runFakeComponent(cancel, fakeButtonInteraction({ customId: 'cancel' }))

    expect(reply).toEqual({ components: [] })
  })

  it('returns a null reply from a run that sends nothing', async () => {
    const busy = { id: 'busy', update: true, run: async () => null } satisfies BotComponent
    const { reply, edits } = await runFakeComponent(
      busy,
      fakeButtonInteraction({ customId: 'busy' }),
    )

    expect(reply).toBeNull()
    expect(edits).toEqual([])
  })

  it('reports the loading message removed when a command sends nothing without editing', async () => {
    const silent = {
      definition: { name: 'silent', description: 'Silent' },
      run: async () => null,
    } satisfies BotCommand

    const progress = {
      definition: { name: 'progress', description: 'Progress' },
      run: async (_interaction, { editReply }) => {
        await editReply('Done')

        return null
      },
    } satisfies BotCommand

    expect((await runFakeCommand(silent)).replyDeleted).toBe(true)
    expect((await runFakeCommand(progress)).replyDeleted).toBe(false)
  })

  it('runs a form with the fields it was submitted with', async () => {
    const feedbackForm = {
      id: 'feedback',
      run: async (interaction) => `Got: ${modalText(interaction, 'text')}`,
    } satisfies BotModal

    const interaction = fakeModalInteraction({
      customId: 'feedback',
      components: [
        { type: 18, id: 1, component: { type: 4, id: 2, custom_id: 'text', value: 'Looks good' } },
      ],
    })

    expect((await runFakeModal(feedbackForm, interaction)).reply).toBe('Got: Looks good')
    expect(interaction.message).toBeUndefined()
    expect(
      fakeModalInteraction({ customId: 'feedback', fromComponent: true }).message,
    ).toBeDefined()
  })
})
