import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { discordDeliveryAllowed, fetchBotApi, isPastDeadline, postBotApi } from './bot-api.js'
import { fetchDiscordUserById } from './users.js'
import { captureConsole, stubFetch } from '@quitecustard/services/http.fixture.js'

vi.mock('@quitecustard/core/utils/sleep', () => ({ sleep: () => Promise.resolve() }))

const botToken = 'bot-abc'
const auth = { botToken }

const user = (id: string, username = `user${id}`) => ({ id, username, global_name: null })

beforeEach(() => {
  captureConsole()
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('bot token handling', () => {
  // Without this the request goes out as `Bot undefined` and Discord answers 401, which reads as a
  // revoked token rather than a missing one.
  it('throws for a missing bot token instead of sending `Bot undefined`', async () => {
    const { calls } = stubFetch([{ body: user('1') }])
    const previous = process.env.DISCORD_APP_TOKEN

    delete process.env.DISCORD_APP_TOKEN

    await expect(fetchDiscordUserById('1')).rejects.toThrow(/No Discord bot token/)
    expect(calls()).toBe(0)

    if (previous !== undefined) process.env.DISCORD_APP_TOKEN = previous
  })

  it('sends the bot token it was given', async () => {
    const { requests } = stubFetch([{ body: user('1') }])

    await fetchDiscordUserById('1', auth)

    expect(requests[0]?.headers.authorization).toBe(`Bot ${botToken}`)
  })
})

describe('rate limiting', () => {
  it('retries after a 429 and succeeds', async () => {
    const { calls } = stubFetch([
      { status: 429, headers: { 'retry-after': '1' } },
      { body: user('1') },
    ])

    await expect(fetchDiscordUserById('1', auth)).resolves.toMatchObject({ id: '1' })
    expect(calls()).toBe(2)
  })

  it('gives up after five attempts', async () => {
    const { calls } = stubFetch([{ status: 429, headers: { 'retry-after': '1' } }])

    await expect(fetchDiscordUserById('1', auth)).rejects.toThrow(/5 times in a row/)
    expect(calls()).toBe(5)
  })

  it('refuses an outsized Retry-After rather than stalling silently', async () => {
    stubFetch([{ status: 429, headers: { 'retry-after': '600' } }])

    await expect(fetchDiscordUserById('1', auth)).rejects.toThrow(/over the 30s limit/)
  })

  // Retry-After is seconds by spec but MAY be an HTTP-date, which parseFloat reads as NaN - and a
  // NaN slips past both the excessive-backoff refusal and the sleep, turning the policy into an
  // immediate retry storm.
  it('reads an HTTP-date Retry-After rather than turning it into NaN', async () => {
    const soon = new Date(Date.now() + 2000).toUTCString()
    const { calls } = stubFetch([
      { status: 429, headers: { 'retry-after': soon } },
      { body: user('1') },
    ])

    await expect(fetchDiscordUserById('1', auth)).resolves.toMatchObject({ id: '1' })
    expect(calls()).toBe(2)
  })

  it('refuses an HTTP-date that is excessively far out', async () => {
    const later = new Date(Date.now() + 600_000).toUTCString()

    stubFetch([{ status: 429, headers: { 'retry-after': later } }])

    await expect(fetchDiscordUserById('1', auth)).rejects.toThrow(/over the 30s limit/)
  })

  it('falls back to one second for an unreadable Retry-After', async () => {
    const { calls } = stubFetch([
      { status: 429, headers: { 'retry-after': 'soon-ish' } },
      { body: user('1') },
    ])

    await expect(fetchDiscordUserById('1', auth)).resolves.toMatchObject({ id: '1' })
    expect(calls()).toBe(2)
  })

  it('treats a Retry-After date already in the past as no wait', async () => {
    const past = new Date(Date.now() - 60_000).toUTCString()
    const { calls } = stubFetch([
      { status: 429, headers: { 'retry-after': past } },
      { body: user('1') },
    ])

    await expect(fetchDiscordUserById('1', auth)).resolves.toMatchObject({ id: '1' })
    expect(calls()).toBe(2)
  })

  // Work in after() stops at the host's limit, so a wait past the caller's deadline would be cut off
  // mid-sleep with nothing saved.
  it('throws a past-deadline error instead of waiting beyond the deadline', async () => {
    const { calls } = stubFetch([{ status: 429, headers: { 'retry-after': '5' } }])
    const deadline = Date.now() + 2000
    let error: unknown = null

    try {
      await fetchBotApi('/users/1', 'user lookup', { ...auth, deadline })
    } catch (thrown) {
      error = thrown
    }

    expect(isPastDeadline(error)).toBe(true)
    expect(isPastDeadline(new Error('other'))).toBe(false)
    expect(calls()).toBe(1)
  })

  // Over the 30s cap and past the deadline both: the caller should hear "out of time".
  it('reports a wait over the 30s cap as past the deadline when it ends after it', async () => {
    stubFetch([{ status: 429, headers: { 'retry-after': '600' } }])
    let error: unknown = null

    try {
      await fetchBotApi('/users/1', 'user lookup', { ...auth, deadline: Date.now() + 2000 })
    } catch (thrown) {
      error = thrown
    }

    expect(isPastDeadline(error)).toBe(true)
  })

  it('waits out a 429 that ends before the deadline', async () => {
    const { calls } = stubFetch([
      { status: 429, headers: { 'retry-after': '1' } },
      { body: user('1') },
    ])

    const response = await fetchBotApi('/users/1', 'user lookup', {
      ...auth,
      deadline: Date.now() + 5000,
    })

    expect(response.ok).toBe(true)
    expect(calls()).toBe(2)
  })
})

describe('discordDeliveryAllowed', () => {
  it('is on only for the exact value true', () => {
    expect(discordDeliveryAllowed('true')).toBe(true)
    expect(discordDeliveryAllowed('TRUE')).toBe(false)
    expect(discordDeliveryAllowed('1')).toBe(false)
    expect(discordDeliveryAllowed('')).toBe(false)
    expect(discordDeliveryAllowed(undefined)).toBe(false)
  })
})

describe('postBotApi', () => {
  beforeEach(() => {
    vi.stubEnv('DISCORD_DELIVERY', 'true')
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  // The trap: a test run or a script holding a real bot token posts into a real channel. Nothing
  // may leave unless the environment has said this process is the one that sends.
  it('refuses to send, and makes no request, unless delivery is switched on', async () => {
    vi.stubEnv('DISCORD_DELIVERY', '')

    const { calls } = stubFetch([{ body: {} }])

    await expect(
      postBotApi('/channels/1/messages', { content: 'hi' }, 'sending a message', auth),
    ).rejects.toThrow(/delivery is off/)

    expect(calls()).toBe(0)
  })

  it('posts JSON with the bot token', async () => {
    const { requests } = stubFetch([{ body: {} }])

    await postBotApi('/channels/1/messages', { content: 'hi' }, 'sending a message', auth)

    expect(requests[0]?.method).toBe('POST')
    expect(requests[0]?.headers['content-type']).toBe('application/json')
    expect(requests[0]?.body).toBe('{"content":"hi"}')
  })

  it('shares the 429 discipline with the GET path', async () => {
    const { calls } = stubFetch([{ status: 429, headers: { 'retry-after': '1' } }, { body: {} }])

    await postBotApi('/channels/1/messages', { content: 'hi' }, 'sending a message', auth)

    expect(calls()).toBe(2)
  })
})
