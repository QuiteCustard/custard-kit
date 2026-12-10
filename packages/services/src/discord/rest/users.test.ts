import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  discordGuildIds,
  fetchDiscordUserById,
  fetchGuildMemberUsernames,
  resolveUsernamesAcrossGuilds,
} from './users.js'
import { captureConsole, stubFetch } from '@quitecustard/services/http.fixture.js'

vi.mock('@quitecustard/core/utils/sleep', () => ({ sleep: () => Promise.resolve() }))

const botToken = 'bot-abc'
const auth = { botToken }

const user = (id: string, username = `user${id}`) => ({ id, username, global_name: null })

const memberPage = (ids: string[]) => ({ body: ids.map((id) => ({ user: user(id) })) })

/** A full page, so the pager keeps going. */
const fullPage = (start: number) =>
  memberPage(Array.from({ length: 1000 }, (_, i) => String(start + i)))

beforeEach(() => {
  captureConsole()
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('fetchDiscordUserById', () => {
  it('parses the user', async () => {
    stubFetch([{ body: { id: '1', username: 'abc', global_name: 'Abc' } }])

    await expect(fetchDiscordUserById('1', auth)).resolves.toEqual({
      id: '1',
      username: 'abc',
      global_name: 'Abc',
    })
  })

  it('reads a missing or non-string global_name as null', async () => {
    stubFetch([{ body: { id: '1', username: 'abc' } }])

    await expect(fetchDiscordUserById('1', auth)).resolves.toMatchObject({ global_name: null })
  })

  it('throws on a non-200 and on an unexpected shape', async () => {
    stubFetch([{ status: 404, statusText: 'Not Found' }])
    await expect(fetchDiscordUserById('1', auth)).rejects.toThrow(/404/)

    stubFetch([{ body: { id: '1' } }])
    await expect(fetchDiscordUserById('1', auth)).rejects.toThrow(/without an id or username/)
  })
})

describe('fetchGuildMemberUsernames', () => {
  it('maps ids to usernames', async () => {
    stubFetch([memberPage(['1', '2'])])

    const map = await fetchGuildMemberUsernames('guild-1', auth)

    expect(map.get('1')).toBe('user1')
    expect(map.size).toBe(2)
  })

  it('stops once a page comes back short', async () => {
    const { calls } = stubFetch([memberPage(['1', '2'])])

    await fetchGuildMemberUsernames('guild-1', auth)

    expect(calls()).toBe(1)
  })

  it('pages with an after cursor', async () => {
    const { requests } = stubFetch([fullPage(1), memberPage(['2000'])])

    await fetchGuildMemberUsernames('guild-1', auth)

    expect(requests[0]?.url).toContain('after=0')
    expect(requests[1]?.url).toContain('after=1000')
  })

  // Entries that don't parse are skipped rather than failing the whole list - the map is a positive
  // cache, and anyone absent falls back to a per-id fetch.
  it('skips unparseable members instead of failing the list', async () => {
    stubFetch([{ body: [{ user: user('1') }, { user: { id: '2' } }, {}, { user: null }] }])

    const map = await fetchGuildMemberUsernames('guild-1', auth)

    expect([...map.keys()]).toEqual(['1'])
  })

  // THE pagination bug: pages are sorted ascending by id, so the cursor must advance on ANY entry
  // carrying an id. Advancing only on the ones that PARSE re-requests the same page forever when a
  // whole page fails to parse - 100 identical requests before the page cap stops it.
  it('advances the cursor past a page where nothing parses', async () => {
    const unparseable = {
      body: Array.from({ length: 1000 }, (_, i) => ({ user: { id: String(i + 1) } })),
    }
    const { requests, calls } = stubFetch([unparseable, memberPage(['2000'])])

    await fetchGuildMemberUsernames('guild-1', auth)

    expect(calls()).toBe(2)
    expect(requests[1]?.url).toContain('after=1000')
  })

  // A full page that moved no cursor would repeat forever.
  it('stops rather than spinning when a full page moves no cursor', async () => {
    const { calls } = stubFetch([
      { body: Array.from({ length: 1000 }, () => ({ user: { username: 'no-id' } })) },
    ])

    await fetchGuildMemberUsernames('guild-1', auth)

    expect(calls()).toBe(1)
  })

  it('throws on a non-200 and on a non-array body', async () => {
    stubFetch([{ status: 403, statusText: 'Forbidden' }])
    await expect(fetchGuildMemberUsernames('guild-1', auth)).rejects.toThrow(/403/)

    stubFetch([{ body: { message: 'nope' } }])
    await expect(fetchGuildMemberUsernames('guild-1', auth)).rejects.toThrow(/as a non-list/)
  })
})

describe('resolveUsernamesAcrossGuilds', () => {
  it('merges results across guilds, first hit winning', async () => {
    stubFetch([memberPage(['1']), { body: [{ user: user('1', 'other') }, { user: user('2') }] }])

    const map = await resolveUsernamesAcrossGuilds(
      ['g1', 'g2'],
      new Set(['1', '2']),
      undefined,
      auth,
    )

    expect(map.get('1')).toBe('user1')
    expect(map.get('2')).toBe('user2')
  })

  // A guild the bot can't read - not a member, or the GUILD_MEMBERS intent is off - must contribute
  // nothing rather than sinking the others.
  it('reports a guild it cannot read and carries on', async () => {
    const failures: string[] = []

    stubFetch([{ status: 403, statusText: 'Forbidden' }, memberPage(['2'])])

    const map = await resolveUsernamesAcrossGuilds(
      ['g1', 'g2'],
      new Set(['2']),
      (guildId) => failures.push(guildId),
      auth,
    )

    expect(failures).toEqual(['g1'])
    expect(map.get('2')).toBe('user2')
  })

  // Every guild list is a full paginated pull, so the sweep stops as soon as nothing is left to find.
  it('stops sweeping once every needed id is resolved', async () => {
    const { calls } = stubFetch([memberPage(['1'])])

    await resolveUsernamesAcrossGuilds(['g1', 'g2', 'g3'], new Set(['1']), undefined, auth)

    expect(calls()).toBe(1)
  })

  it('is empty for no guilds', async () => {
    stubFetch([memberPage(['1'])])

    await expect(
      resolveUsernamesAcrossGuilds([], new Set(['1']), undefined, auth),
    ).resolves.toEqual(new Map())
  })
})

describe('discordGuildIds', () => {
  it('splits, trims, dedupes and drops empties', () => {
    expect(discordGuildIds(' 1, 2 ,,2, 3 ')).toEqual(['1', '2', '3'])
  })

  it('is empty for a missing or blank list', () => {
    expect(discordGuildIds('')).toEqual([])
    expect(discordGuildIds(undefined)).toEqual([])
    expect(discordGuildIds(' , , ')).toEqual([])
  })
})
