import { describe, expect, it, vi } from 'vitest'
import type { AuthStrategy } from 'payload'
import { isRecord } from '@quitecustard/core/utils/is-record'
import { strategyUser } from './strategy-user.js'
import { payloadFixture } from '../payload.fixture.js'

const member = { id: 7, collection: 'users' }

const headerStrategy = (name: string, header: string): AuthStrategy => ({
  name,
  authenticate: async ({ headers }) => ({ user: headers.get(header) ? member : null }),
})

const payloadWith = (authStrategies: AuthStrategy[], permissions = vi.fn()) =>
  payloadFixture({
    authStrategies,
    auth: permissions,
    config: {
      admin: { user: 'users' },
      i18n: {
        fallbackLanguage: 'en',
        supportedLanguages: { en: { dateFNSKey: 'en-US', translations: {} } },
        translations: {},
      },
      loggingLevels: {},
      serverURL: 'https://example.test',
    },
    logger: { error: vi.fn() },
  })

describe('strategyUser', () => {
  it('signs in as whoever the first recognising strategy returns', async () => {
    const payload = payloadWith([
      headerStrategy('key', 'x-api-key'),
      headerStrategy('session', 'cookie'),
    ])

    expect(await strategyUser(payload, new Headers({ cookie: 'payload-token=abc' }))).toEqual(
      member,
    )
  })

  it('is null when no strategy recognises the headers', async () => {
    const payload = payloadWith([headerStrategy('session', 'cookie')])

    expect(await strategyUser(payload, new Headers())).toBeNull()
  })

  it('hands each strategy the request headers and a request carrying them', async () => {
    const authenticate = vi.fn<AuthStrategy['authenticate']>(async () => ({ user: null }))
    const payload = payloadWith([{ name: 'probe', authenticate }])

    await strategyUser(payload, new Headers({ authorization: 'users API-Key abc' }))

    const args: unknown = authenticate.mock.calls[0]?.[0]
    const req = isRecord(args) ? args.req : undefined
    const reqHeaders = isRecord(req) ? req.headers : undefined

    expect(isRecord(args) && args.headers instanceof Headers).toBe(true)
    expect(reqHeaders instanceof Headers && reqHeaders.get('authorization')).toBe(
      'users API-Key abc',
    )
  })

  // The point of the helper: `payload.auth()` would also work out every collection's permissions,
  // each access rule a possible database query.
  it('never works out permissions', async () => {
    const permissions = vi.fn()
    const payload = payloadWith([headerStrategy('session', 'cookie')], permissions)

    await strategyUser(payload, new Headers({ cookie: 'payload-token=abc' }))

    expect(permissions).not.toHaveBeenCalled()
  })

  it('reads a strategy that throws as signed out and keeps going', async () => {
    const payload = payloadWith([
      {
        name: 'broken',
        authenticate: async () => {
          throw new Error('strategy failed')
        },
      },
      headerStrategy('session', 'cookie'),
    ])

    expect(await strategyUser(payload, new Headers({ cookie: 'payload-token=abc' }))).toEqual(
      member,
    )
  })
})
