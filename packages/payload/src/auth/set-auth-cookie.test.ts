import { beforeEach, describe, expect, it, vi } from 'vitest'
import { authConfigFixture } from '../payload.fixture.js'

const set = vi.fn()

vi.mock('next/headers.js', () => ({ cookies: async () => ({ set }) }))

const { setAuthCookie } = await import('./set-auth-cookie.js')

const written = () => set.mock.calls[0]?.[0]

describe('setAuthCookie', () => {
  beforeEach(() => set.mockClear())

  it('writes the token under the prefixed name with every flag from the auth config', async () => {
    await setAuthCookie({
      auth: authConfigFixture({ sameSite: 'Lax', secure: true, domain: 'example.test' }, 7200),
      cookiePrefix: 'site',
      token: 'abc',
    })

    expect(written()).toMatchObject({
      name: 'site-token',
      value: 'abc',
      domain: 'example.test',
      path: '/',
      httpOnly: true,
      secure: true,
      sameSite: 'lax',
    })
  })

  it('turns the expiry into a Date the token lifetime ahead', async () => {
    const before = Date.now()

    await setAuthCookie({
      auth: authConfigFixture({ sameSite: 'Strict' }, 3600),
      cookiePrefix: 'site',
      token: 'abc',
    })

    const expires: unknown = written()?.expires

    expect(expires).toBeInstanceOf(Date)

    const at = expires instanceof Date ? expires.getTime() : 0

    // Payload formats the expiry as a UTC string, which drops the milliseconds.
    expect(at).toBeGreaterThanOrEqual(before + 3600_000 - 1000)
    expect(at).toBeLessThanOrEqual(Date.now() + 3600_000)
  })

  it.each([
    ['Lax', 'lax'],
    ['Strict', 'strict'],
    ['None', 'none'],
  ] as const)('maps sameSite %s to the cookie store spelling %s', async (sameSite, expected) => {
    await setAuthCookie({
      auth: authConfigFixture({ sameSite, secure: true }, 60),
      cookiePrefix: 'site',
      token: 'abc',
    })

    expect(written()?.sameSite).toBe(expected)
  })

  // The trap: a hand-written flag list sets sameSite 'none' without `secure`, and the browser drops
  // the cookie. Payload turns `secure` on for 'None' itself.
  it("sets secure for sameSite 'None' even when the config leaves it off", async () => {
    await setAuthCookie({
      auth: authConfigFixture({ sameSite: 'None', secure: false }, 60),
      cookiePrefix: 'site',
      token: 'abc',
    })

    expect(written()).toMatchObject({ sameSite: 'none', secure: true })
  })

  it('reads sameSite true as Strict and false as unset', async () => {
    await setAuthCookie({
      auth: authConfigFixture({ sameSite: true }, 60),
      cookiePrefix: 'site',
      token: 'abc',
    })
    await setAuthCookie({
      auth: authConfigFixture({ sameSite: false }, 60),
      cookiePrefix: 'site',
      token: 'abc',
    })

    expect(set.mock.calls.map(([cookie]) => cookie.sameSite)).toEqual(['strict', undefined])
  })
})
