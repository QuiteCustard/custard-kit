import { fileURLToPath } from 'node:url'
import type { AuthStrategy, TypedUser } from 'payload'
import ts from 'typescript'
import { describe, expect, expectTypeOf, it, vi } from 'vitest'
import { isRecord } from '@quitecustard/core/utils/is-record'
import { strategyUser } from './strategy-user.js'
import { payloadFixture } from '../payload.fixture.js'

const slashed = (file: string) => file.replaceAll('\\', '/')
const packageRoot = slashed(fileURLToPath(new URL('../..', import.meta.url)))
const modulePath = slashed(fileURLToPath(new URL('./strategy-user.ts', import.meta.url)))

/** The options the package's build compiles with. */
const buildOptions = (): ts.CompilerOptions => {
  const { config: json } = ts.readConfigFile(`${packageRoot}tsconfig.build.json`, ts.sys.readFile)

  return ts.parseJsonConfigFileContent(json, ts.sys, packageRoot).options
}

/** This module's `.d.ts`, as the package's build emits it. */
const emittedDeclaration = () => {
  const program = ts.createProgram([modulePath], { ...buildOptions(), emitDeclarationOnly: true })
  let declaration = ''

  program.emit(program.getSourceFile(modulePath), (fileName, text) => {
    if (fileName.endsWith('.d.ts')) declaration = text
  })

  return declaration
}

/**
 * The errors in `consumer`, a site's module compiled against `declaration` (imported as
 * `./emitted.js`) the way a site compiles against the published package. Both files exist only in
 * memory.
 */
const consumerErrors = (declaration: string, consumer: string) => {
  const directory = `${packageRoot}src/auth/`
  const consumerPath = `${directory}consumer.ts`
  const files = new Map([
    [`${directory}emitted.d.ts`, declaration],
    [consumerPath, consumer],
  ])
  const options = { ...buildOptions(), noEmit: true }
  const host = ts.createCompilerHost(options)
  const getSourceFile = host.getSourceFile

  host.fileExists = (file) => files.has(slashed(file)) || ts.sys.fileExists(file)
  host.readFile = (file) => files.get(slashed(file)) ?? ts.sys.readFile(file)
  host.getSourceFile = (file, language, ...rest) => {
    const text = files.get(slashed(file))

    return text === undefined
      ? getSourceFile(file, language, ...rest)
      : ts.createSourceFile(file, text, language)
  }

  const program = ts.createProgram([consumerPath], options, host)

  return ts
    .getPreEmitDiagnostics(program)
    .filter((diagnostic) => diagnostic.file && slashed(diagnostic.file.fileName) === consumerPath)
    .map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'))
}

/** A site whose generated payload-types make its user a union across two auth collections. */
const siteModule = (assignment: string) => `
import type { BasePayload } from 'payload'
import { strategyUser } from './emitted.js'

type Member = { id: number; collection: 'users'; email: string; role: 'admin' | 'member' }
type Partner = { id: number; collection: 'third-party-access'; name: string }

declare module 'payload' {
  export interface GeneratedTypes {
    user: Member | Partner
  }
}

declare const payload: BasePayload

${assignment}
`

describe('strategyUser types', () => {
  // Inferred, the return type is spelt out in the emitted .d.ts as it is in this package's own
  // build, where nothing augments TypedUser, so a site's typed user no longer fits it.
  it('returns the site’s own user type through the published declaration', () => {
    const declaration = emittedDeclaration()

    expect(declaration).toContain('Promise<TypedUser | null>')
    expect(
      consumerErrors(
        declaration,
        siteModule(
          'export const user: Member | Partner | null = await strategyUser(payload, new Headers())',
        ),
      ),
    ).toEqual([])
    expect(
      consumerErrors(
        declaration,
        siteModule(
          'export const user: { role: "owner" } | null = await strategyUser(payload, new Headers())',
        ),
      ),
    ).not.toEqual([])
  }, 120_000)

  it('is Payload’s base user, or null, without generated types', () => {
    expectTypeOf(strategyUser).returns.resolves.toEqualTypeOf<TypedUser | null>()
    expectTypeOf<NonNullable<Awaited<ReturnType<typeof strategyUser>>>['id']>().toEqualTypeOf<
      number | string
    >()
  })
})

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
