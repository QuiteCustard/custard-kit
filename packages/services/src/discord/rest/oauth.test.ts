import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { exchangeCode, fetchDiscordUserByAccessToken } from './oauth.js'
import { captureConsole, stubFetch } from '@quitecustard/services/http.fixture.js'

const user = (id: string, username = `user${id}`) => ({ id, username, global_name: null })

beforeEach(() => {
  captureConsole()
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('exchangeCode', () => {
  const credentials = { appId: 'app-1', clientSecret: 'secret-1' }

  it('posts the code and returns the access token', async () => {
    const { requests } = stubFetch([{ body: { access_token: 'token-abc' } }])

    await expect(
      exchangeCode('code-1', 'verifier-1', 'https://example.test/cb', credentials),
    ).resolves.toBe('token-abc')

    expect(requests[0]?.url).toBe('https://discord.com/api/v10/oauth2/token')
    expect(requests[0]?.body).toContain('code=code-1')
    expect(requests[0]?.body).toContain('code_verifier=verifier-1')
    expect(requests[0]?.body).toContain('client_id=app-1')
  })

  it('throws when credentials or the redirect are missing', async () => {
    stubFetch([{ body: { access_token: 'x' } }])

    await expect(
      exchangeCode('code-1', 'v', 'https://example.test/cb', { appId: '', clientSecret: '' }),
    ).rejects.toThrow(/No Discord OAuth credentials/)

    await expect(exchangeCode('code-1', 'v', '', credentials)).rejects.toThrow(
      /No Discord OAuth credentials/,
    )
  })

  // A failed exchange must never read as a successful link.
  it('throws on a non-200', async () => {
    stubFetch([{ status: 401, statusText: 'Unauthorized' }])

    await expect(
      exchangeCode('code-1', 'v', 'https://example.test/cb', credentials),
    ).rejects.toThrow(/401/)
  })

  it('throws when the response carries no usable token', async () => {
    stubFetch([{ body: { token_type: 'Bearer' } }])

    await expect(
      exchangeCode('code-1', 'v', 'https://example.test/cb', credentials),
    ).rejects.toThrow(/without an access token/)
  })
})

describe('fetchDiscordUserByAccessToken', () => {
  it('reads the user behind an OAuth token', async () => {
    const { requests } = stubFetch([{ body: user('1', 'abc') }])

    await expect(fetchDiscordUserByAccessToken('token-abc')).resolves.toMatchObject({ id: '1' })
    expect(requests[0]?.headers.authorization).toBe('Bearer token-abc')
    expect(requests[0]?.url).toContain('/users/@me')
  })

  it('throws on a non-200', async () => {
    stubFetch([{ status: 401, statusText: 'Unauthorized' }])

    await expect(fetchDiscordUserByAccessToken('bad')).rejects.toThrow(/401/)
  })
})
