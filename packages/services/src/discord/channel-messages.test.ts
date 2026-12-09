import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  deleteChannelMessage,
  editChannelMessage,
  sendChannelMessage,
  sendDirectMessage,
} from './channel-messages.js'
import { captureConsole, stubFetch, sentBody } from '@quitecustard/services/http.fixture.js'

const auth = { botToken: 'bot-token' }

beforeEach(() => {
  captureConsole()
  vi.stubEnv('DISCORD_DELIVERY', 'true')
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('sendChannelMessage', () => {
  it('posts as the bot and resolves to the new message’s ID', async () => {
    const { requests } = stubFetch([{ body: { id: 'message-1' } }])

    await expect(sendChannelMessage('channel-1', 'Weekly standings', auth)).resolves.toBe(
      'message-1',
    )
    expect(requests[0]?.url).toBe('https://discord.com/api/v10/channels/channel-1/messages')
    expect(requests[0]?.method).toBe('POST')
    expect(requests[0]?.headers.authorization).toBe('Bot bot-token')
    expect(sentBody(requests[0]?.body)).toEqual({
      content: 'Weekly standings',
      allowed_mentions: { parse: [] },
    })
  })

  // A test run or a local session can hold production's token and channel IDs.
  it('sends nothing while delivery is off', async () => {
    vi.stubEnv('DISCORD_DELIVERY', '')
    const { calls } = stubFetch([{ body: { id: 'message-1' } }])

    await expect(sendChannelMessage('channel-1', 'x', auth)).resolves.toBeNull()
    expect(calls()).toBe(0)
  })

  it('resolves null instead of throwing when Discord refuses it or the token is missing', async () => {
    stubFetch([{ status: 403, statusText: 'Forbidden' }])
    await expect(sendChannelMessage('channel-1', 'x', auth)).resolves.toBeNull()

    vi.stubEnv('DISCORD_APP_TOKEN', '')
    await expect(sendChannelMessage('channel-1', 'x')).resolves.toBeNull()
  })
})

describe('editChannelMessage and deleteChannelMessage', () => {
  it('edits and deletes a message by its channel and ID', async () => {
    const { requests } = stubFetch([{ body: {} }, { status: 204 }])

    await expect(editChannelMessage('channel-1', 'message-1', 'Final', auth)).resolves.toBe(true)
    await expect(deleteChannelMessage('channel-1', 'message-1', auth)).resolves.toBe(true)
    expect(requests.map(({ method, url }) => `${method} ${url}`)).toEqual([
      'PATCH https://discord.com/api/v10/channels/channel-1/messages/message-1',
      'DELETE https://discord.com/api/v10/channels/channel-1/messages/message-1',
    ])
  })
})

describe('sendDirectMessage', () => {
  it('opens a DM channel with the user, then posts to it', async () => {
    const { requests } = stubFetch([{ body: { id: 'dm-1' } }, { body: { id: 'message-1' } }])

    await expect(sendDirectMessage('user-1', 'Your match is ready', auth)).resolves.toBe(
      'message-1',
    )
    expect(sentBody(requests[0]?.body)).toEqual({ recipient_id: 'user-1' })
    expect(requests[1]?.url).toBe('https://discord.com/api/v10/channels/dm-1/messages')
  })

  // Discord refuses a DM to a user who shares no server with the bot, or has server DMs off.
  it('resolves null when Discord won’t open the DM', async () => {
    const { calls } = stubFetch([{ status: 403, statusText: 'Forbidden' }])

    await expect(sendDirectMessage('user-1', 'x', auth)).resolves.toBeNull()
    expect(calls()).toBe(1)
  })
})
