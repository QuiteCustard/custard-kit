import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { generateKeyPairSync, sign } from 'node:crypto'
import { isRecord } from '@quitecustard/core/utils/is-record'
import type { BotCommand } from '../bot/commands.js'
import type { BotComponent, BotModal } from '../bot/components.js'
import { createInteractionHandler } from './handle-interaction.js'
import { captureConsole, stubFetch, sentBody } from '@quitecustard/services/http.fixture.js'

const { privateKey, publicKey } = generateKeyPairSync('ed25519')

const publicKeyHex = Buffer.from(
  publicKey.export({ format: 'der', type: 'spki' }).subarray(12),
).toString('hex')

const timestamp = '1755777600'

const signedRequest = (body: unknown, { tamper = false } = {}) => {
  const rawBody = JSON.stringify(body)
  const signature = sign(null, Buffer.from(timestamp + rawBody), privateKey).toString('hex')

  return new Request('https://bot.example/api/interactions', {
    method: 'POST',
    headers: { 'x-signature-ed25519': signature, 'x-signature-timestamp': timestamp },
    body: tamper ? rawBody.replace('}', ',"extra":1}') : rawBody,
  })
}

const commandInteraction = (name: string, commandType = 1) => ({
  type: 2,
  id: 'interaction-1',
  token: 'token-abc',
  data: { type: commandType, id: 'cmd-1', name },
  member: { user: { id: 'user-1' } },
})

const setup = (commands: BotCommand[]) => {
  const deferred: (() => Promise<void>)[] = []

  const handle = createInteractionHandler({
    commands,
    defer: (work) => deferred.push(work),
    publicKey: publicKeyHex,
    appId: 'app-1',
  })

  return { handle, deferred }
}

const replying = (name: string, reply: string, type?: 1 | 3): BotCommand => ({
  definition: type === 3 ? { name, type } : { name, description: name },
  run: vi.fn(async () => reply),
})

const sentContent = (body: string | null | undefined) => {
  const sent = sentBody(body)

  return isRecord(sent) ? sent.content : undefined
}

let echo: BotCommand

beforeEach(() => {
  echo = replying('echo', 'Echoed')
  vi.useFakeTimers()
  vi.setSystemTime(Number(timestamp) * 1000)
  captureConsole()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('createInteractionHandler', () => {
  // The Developer Portal sends deliberately bad signatures and only accepts the endpoint if each
  // one gets a 401.
  it('refuses a missing or tampered signature with a 401', async () => {
    const { handle } = setup([echo])

    const unsigned = new Request('https://bot.example/api/interactions', {
      method: 'POST',
      body: '{"type":1}',
    })

    expect((await handle(unsigned)).status).toBe(401)
    expect((await handle(signedRequest({ type: 1 }, { tamper: true }))).status).toBe(401)
  })

  // A refusal is expected from the Developer Portal's checks; a key that can't work is not.
  it('logs a missing or malformed public key by name', async () => {
    const { lines } = captureConsole()
    const request = () => signedRequest({ type: 1, id: 'p', token: 't' })

    const withKey = (publicKey: string) =>
      createInteractionHandler({ commands: [], defer: () => undefined, publicKey })

    vi.stubEnv('DISCORD_APP_PUBLIC_KEY', '')
    await createInteractionHandler({ commands: [], defer: () => undefined })(request())
    await withKey('app-id-not-key')(request())
    vi.unstubAllEnvs()

    expect(lines.map(([line]) => String(line))).toEqual([
      '[discord] refused a request. Set DISCORD_APP_PUBLIC_KEY to the 64-character Public Key from the Developer Portal.',
      '[discord] refused a request. Set the publicKey option to the 64-character Public Key from the Developer Portal. It holds another value.',
    ])
  })

  it('logs a missing public key as missing on a request without signature headers', async () => {
    const { lines } = captureConsole()

    vi.stubEnv('DISCORD_APP_PUBLIC_KEY', '')
    await createInteractionHandler({ commands: [], defer: () => undefined })(
      new Request('https://bot.example/api/interactions', { method: 'POST', body: '{}' }),
    )
    vi.unstubAllEnvs()

    expect(String(lines[0]?.[0])).toContain('Set DISCORD_APP_PUBLIC_KEY')
  })

  // Scanners send bad requests to any public URL, so each kind is logged once per instance.
  it('logs each kind of refused request once, and a stale one as a clock problem', async () => {
    const { lines } = captureConsole()
    const { handle } = setup([echo])

    await handle(signedRequest({ type: 1 }, { tamper: true }))
    await handle(signedRequest({ type: 1 }, { tamper: true }))
    vi.setSystemTime(Number(timestamp) * 1000 + 600_000)
    await handle(signedRequest({ type: 1 }))

    expect(lines.map(([line]) => String(line))).toEqual([
      expect.stringContaining("The signature doesn't match the publicKey option."),
      expect.stringContaining('over 5 minutes from'),
    ])
  })

  it('answers Discord’s ping with a pong', async () => {
    const { handle } = setup([echo])
    const response = await handle(signedRequest({ type: 1, id: 'p', token: 't' }))

    expect(await response.json()).toEqual({ type: 1 })
  })

  it('rejects a signed body that is not an interaction', async () => {
    const { handle } = setup([echo])

    expect((await handle(signedRequest({ type: 'ping' }))).status).toBe(400)
  })

  it('defers a command, then edits the reply with what it returned', async () => {
    const { requests } = stubFetch([{ body: {} }])
    const { handle, deferred } = setup([echo])
    const response = await handle(signedRequest(commandInteraction('echo')))

    expect(await response.json()).toEqual({ type: 5 })
    expect(requests).toHaveLength(0)

    await deferred[0]?.()

    expect(echo.run).toHaveBeenCalledOnce()
    expect(requests[0]?.url).toBe(
      'https://discord.com/api/v10/webhooks/app-1/token-abc/messages/@original',
    )
    expect(sentContent(requests[0]?.body)).toBe('Echoed')
  })

  // Discord rejects an empty or over-long edit, which leaves "thinking" in the channel.
  it('cuts a long reply to 2000 characters and replaces an empty one', async () => {
    const { requests } = stubFetch([{ body: {} }])
    const { handle, deferred } = setup([replying('long', 'x'.repeat(2500)), replying('blank', ' ')])

    await handle(signedRequest(commandInteraction('long')))
    await handle(signedRequest(commandInteraction('blank')))
    await deferred[0]?.()
    await deferred[1]?.()

    expect(sentContent(requests[0]?.body)).toHaveLength(2000)
    expect(sentContent(requests[1]?.body)).toBe("Couldn't run /blank. Try again.")
  })

  // Discord allows one name across command types.
  it('routes a slash command and a context menu of the same name separately', async () => {
    const { requests } = stubFetch([{ body: {} }])
    const slash = replying('report', 'From slash')
    const menu = replying('report', 'From menu', 3)
    const { handle, deferred } = setup([slash, menu])

    await handle(signedRequest(commandInteraction('report', 3)))
    await deferred[0]?.()

    expect(menu.run).toHaveBeenCalledOnce()
    expect(slash.run).not.toHaveBeenCalled()
    expect(sentContent(requests[0]?.body)).toBe('From menu')
  })

  it('names a missing context menu without a slash', async () => {
    const { handle } = setup([echo])
    const body = await (await handle(signedRequest(commandInteraction('Report', 3)))).json()

    expect(body.data.content).toBe("Report isn't available on this bot any more")
  })

  it('marks an ephemeral command’s deferred reply as ephemeral', async () => {
    const { handle } = setup([{ ...echo, ephemeral: true }])
    const response = await handle(signedRequest(commandInteraction('echo')))

    expect(await response.json()).toEqual({ type: 5, data: { flags: 64 } })
  })

  it('replaces a throwing command’s reply with a retry message', async () => {
    const { requests } = stubFetch([{ body: {} }])

    const broken: BotCommand = {
      definition: { name: 'broken', description: 'Throws' },
      run: async () => {
        throw new Error('boom')
      },
    }

    const { handle, deferred } = setup([broken])

    await handle(signedRequest(commandInteraction('broken')))
    await deferred[0]?.()

    expect(sentContent(requests[0]?.body)).toBe("Couldn't run /broken. Try again.")
  })

  it('answers an unknown command at once, privately, without deferring', async () => {
    const { handle, deferred } = setup([echo])
    const response = await handle(signedRequest(commandInteraction('gone')))
    const body = await response.json()

    expect(body.type).toBe(4)
    expect(body.data.flags).toBe(64)
    expect(deferred).toHaveLength(0)
  })

  it('returns autocomplete choices capped at 25, and none when the handler throws', async () => {
    const choices = Array.from({ length: 30 }, (_, index) => ({
      name: `n${index}`,
      value: `v${index}`,
    }))

    const search: BotCommand = {
      ...echo,
      definition: { name: 'search', description: 'Search' },
      autocomplete: async () => choices,
    }

    const failing: BotCommand = {
      ...echo,
      definition: { name: 'failing', description: 'Fails' },
      autocomplete: async () => {
        throw new Error('down')
      },
    }

    const { handle } = setup([search, failing])

    const autocomplete = (name: string) => ({
      type: 4,
      id: 'a',
      token: 't',
      data: { type: 1, id: 'c', name, options: [] },
    })

    const capped = await (await handle(signedRequest(autocomplete('search')))).json()
    const empty = await (await handle(signedRequest(autocomplete('failing')))).json()

    expect(capped.type).toBe(8)
    expect(capped.data.choices).toHaveLength(25)
    expect(empty.data.choices).toEqual([])
  })

  it('answers autocomplete with no choices when it takes too long', async () => {
    const slow: BotCommand = {
      ...echo,
      definition: { name: 'slow', description: 'Slow' },
      autocomplete: async () => {
        await new Promise((resolve) => setTimeout(resolve, 5000))

        return [{ name: 'Late', value: 'late' }]
      },
    }

    const { handle } = setup([slow])

    const pending = handle(
      signedRequest({ type: 4, id: 'a', token: 't', data: { type: 1, id: 'c', name: 'slow' } }),
    )

    await vi.advanceTimersByTimeAsync(2500)

    expect(await (await pending).json()).toEqual({ type: 8, data: { choices: [] } })
  })

  // One over-long choice makes Discord reject the whole list.
  it('leaves out a choice with an empty name, and counts an emoji as one character', async () => {
    const lookup: BotCommand = {
      ...echo,
      definition: { name: 'lookup', description: 'Lookup' },
      autocomplete: async () => [
        { name: '', value: 'blank' },
        { name: '🎮'.repeat(150), value: 'games' },
      ],
    }

    const { handle } = setup([lookup])

    const body = await (
      await handle(
        signedRequest({ type: 4, id: 'a', token: 't', data: { type: 1, id: 'c', name: 'lookup' } }),
      )
    ).json()

    expect(body.data.choices).toEqual([{ name: '🎮'.repeat(100), value: 'games' }])
  })

  it('cuts long choice names and leaves out choices with a long value', async () => {
    const lookup: BotCommand = {
      ...echo,
      definition: { name: 'lookup', description: 'Lookup' },
      autocomplete: async () => [
        { name: 'n'.repeat(150), value: 'short' },
        { name: 'too long', value: 'v'.repeat(101) },
        { name: 'number', value: 7 },
      ],
    }

    const { handle } = setup([lookup])

    const body = await (
      await handle(
        signedRequest({ type: 4, id: 'a', token: 't', data: { type: 1, id: 'c', name: 'lookup' } }),
      )
    ).json()

    expect(body.data.choices).toEqual([
      { name: 'n'.repeat(100), value: 'short' },
      { name: 'number', value: 7 },
    ])
  })

  it('rejects an interaction type it does not route, and one without data', async () => {
    const { handle } = setup([echo])

    expect((await handle(signedRequest({ type: 99, id: 'b', token: 't', data: {} }))).status).toBe(
      400,
    )
    expect((await handle(signedRequest({ type: 3, id: 'b', token: 't' }))).status).toBe(400)
  })

  it('refuses two commands with the same type and name', () => {
    expect(() => setup([echo, replying('echo', 'Again')])).toThrow(
      'Two commands named /echo are in the list',
    )
  })

  it('sends embeds and files from a reply that has no text', async () => {
    const { requests } = stubFetch([{ body: {} }])

    const card: BotCommand = {
      definition: { name: 'card', description: 'Card' },
      run: async () => ({
        embeds: [{ title: 'Standings' }],
        files: [{ name: 'table.csv', data: new Blob(['a,b']) }],
      }),
    }

    const { handle, deferred } = setup([card])

    await handle(signedRequest(commandInteraction('card')))
    await deferred[0]?.()

    expect(sentBody(requests[0]?.body)).toMatchObject({
      embeds: [{ title: 'Standings' }],
      attachments: [{ id: 0, filename: 'table.csv' }],
    })
  })

  // Discord refuses an edit with a broken embed, which would leave "thinking" in the channel.
  it('replaces a reply Discord refuses with the retry message', async () => {
    const { requests } = stubFetch([{ status: 400, text: '{"embeds":["bad"]}' }, { body: {} }])

    const broken: BotCommand = {
      definition: { name: 'bad', description: 'Bad' },
      run: async () => ({ embeds: [{ title: 'x'.repeat(300) }] }),
    }

    const { handle, deferred } = setup([broken])

    await handle(signedRequest(commandInteraction('bad')))
    await deferred[0]?.()

    expect(requests).toHaveLength(2)
    expect(sentContent(requests[1]?.body)).toBe("Couldn't run /bad. Try again.")
  })

  it('lets run send a follow-up through its context once the reply is edited', async () => {
    const { requests } = stubFetch([{ body: { id: 'message-2' } }])

    const twice: BotCommand = {
      definition: { name: 'twice', description: 'Twice' },
      run: async (_interaction, { editReply, followUp }) => {
        await editReply('First')
        await expect(followUp('Second', { ephemeral: true })).resolves.toBe('message-2')

        return 'First, done'
      },
    }

    const { handle, deferred } = setup([twice])

    await handle(signedRequest(commandInteraction('twice')))
    await deferred[0]?.()

    expect(requests[1]?.url).toBe('https://discord.com/api/v10/webhooks/app-1/token-abc')
    expect(sentBody(requests[1]?.body)).toMatchObject({ content: 'Second', flags: 64 })
    expect(sentContent(requests[2]?.body)).toBe('First, done')
  })

  // Discord puts a follow-up sent before the first edit in place of the loading message, and
  // drops its ephemeral flag.
  it('refuses a follow-up sent before the reply is edited, and logs it', async () => {
    const { requests } = stubFetch([{ body: {} }])
    const { lines } = captureConsole()

    const early: BotCommand = {
      definition: { name: 'early', description: 'Early' },
      run: async (_interaction, { followUp }) => {
        await expect(followUp('Secret', { ephemeral: true })).resolves.toBeNull()

        return 'Done'
      },
    }

    const { handle, deferred } = setup([early])

    await handle(signedRequest(commandInteraction('early')))
    await deferred[0]?.()

    expect(requests).toHaveLength(1)
    expect(sentContent(requests[0]?.body)).toBe('Done')
    expect(lines).toContainEqual([expect.stringContaining('/early sent a follow-up before')])
  })

  it('clears a progress edit’s embeds, buttons and files from the retry message', async () => {
    const { requests } = stubFetch([{ body: {} }])

    const progress: BotCommand = {
      definition: { name: 'progress', description: 'Progress' },
      run: async (_interaction, { editReply }) => {
        await editReply({ content: 'Pick a map', embeds: [{ title: 'Maps' }] })

        throw new Error('boom')
      },
    }

    const { handle, deferred } = setup([progress])

    await handle(signedRequest(commandInteraction('progress')))
    await deferred[0]?.()

    expect(sentBody(requests[1]?.body)).toMatchObject({
      content: "Couldn't run /progress. Try again.",
      embeds: [],
      components: [],
      attachments: [],
    })
  })

  // JSON.parse stands in for JavaScript, whose edits aren't checked.
  it('keeps later edits and the final reply going after an edit that throws', async () => {
    const { requests } = stubFetch([{ body: {} }])

    const careless: BotCommand = {
      definition: { name: 'careless', description: 'Careless' },
      run: async (_interaction, { editReply }) => {
        await editReply(JSON.parse('null'))

        return 'Finished'
      },
    }

    const { handle, deferred } = setup([careless])

    await handle(signedRequest(commandInteraction('careless')))
    await deferred[0]?.()

    expect(sentContent(requests.at(-1)?.body)).toBe('Finished')
  })

  it('sends nothing more once run deletes its reply, unless it then fails', async () => {
    const { requests } = stubFetch([{ status: 204 }])

    const quiet: BotCommand = {
      definition: { name: 'quiet', description: 'Quiet' },
      run: async (_interaction, { deleteReply }) => {
        await deleteReply()

        return ''
      },
    }

    const failing: BotCommand = {
      definition: { name: 'failing', description: 'Failing' },
      run: async (_interaction, { deleteReply }) => {
        await deleteReply()

        throw new Error('boom')
      },
    }

    const { handle, deferred } = setup([quiet, failing])

    await handle(signedRequest(commandInteraction('quiet')))
    await deferred[0]?.()

    expect(requests.map(({ method }) => method)).toEqual(['DELETE'])

    await handle(signedRequest(commandInteraction('failing')))
    await deferred[1]?.()

    expect(requests.map(({ method }) => method)).toEqual(['DELETE', 'DELETE', 'POST'])
    expect(sentBody(requests[2]?.body)).toMatchObject({
      content: "Couldn't run /failing. Try again.",
      flags: 64,
    })
  })

  it('removes the loading message when run returns null without editing', async () => {
    const { requests } = stubFetch([{ status: 204 }])
    const silent: BotCommand = {
      definition: { name: 'silent', description: 'Silent' },
      run: async () => null,
    }
    const { handle, deferred } = setup([silent])

    await handle(signedRequest(commandInteraction('silent')))
    await deferred[0]?.()

    expect(requests.map(({ method, url }) => [method, url.split('/').pop()])).toEqual([
      ['DELETE', '@original'],
    ])
  })

  it('keeps the last edit when run returns null after editing', async () => {
    const { requests } = stubFetch([{ body: {} }])

    const progress: BotCommand = {
      definition: { name: 'progress', description: 'Progress' },
      run: async (_interaction, { editReply }) => {
        await editReply('Done: 3 of 3')

        return null
      },
    }

    const { handle, deferred } = setup([progress])

    await handle(signedRequest(commandInteraction('progress')))
    await deferred[0]?.()

    expect(requests.map(({ method }) => method)).toEqual(['PATCH'])
    expect(sentContent(requests[0]?.body)).toBe('Done: 3 of 3')
  })

  const poll = { question: { text: 'Map?' }, answers: [{ poll_media: { text: 'Dust' } }] }

  it('sends a reply that is only a poll', async () => {
    const { requests } = stubFetch([{ body: {} }])
    const asking: BotCommand = {
      definition: { name: 'ask', description: 'Ask' },
      run: async () => ({ poll }),
    }
    const { handle, deferred } = setup([asking])

    await handle(signedRequest(commandInteraction('ask')))
    await deferred[0]?.()

    expect(requests[0]?.method).toBe('PATCH')
    expect(sentBody(requests[0]?.body)).toMatchObject({ poll: poll })
  })

  // Discord takes a poll only on the first edit of a deferred reply.
  it('sends a poll after a progress edit as a new message, and removes the progress', async () => {
    const { requests } = stubFetch([{ body: {} }, { body: { id: 'message-2' } }, { status: 204 }])

    const asking: BotCommand = {
      definition: { name: 'ask', description: 'Ask' },
      run: async (_interaction, { editReply }) => {
        await editReply('Building the poll…')

        return { poll }
      },
    }

    const { handle, deferred } = setup([asking])

    await handle(signedRequest(commandInteraction('ask')))
    await deferred[0]?.()

    expect(requests.map(({ method }) => method)).toEqual(['PATCH', 'POST', 'DELETE'])
    expect(sentBody(requests[1]?.body)).toMatchObject({ poll: poll })
  })

  it('lands edits in the order run made them, awaited or not', async () => {
    let releaseFirst: () => void = () => undefined

    const { requests } = stubFetch([{ body: {} }])
    const fetchSpy = vi.mocked(fetch)

    fetchSpy.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        releaseFirst = resolve
      })

      return new Response('{}')
    })

    const racing: BotCommand = {
      definition: { name: 'race', description: 'Race' },
      run: async (_interaction, { editReply }) => {
        void editReply('Working…')

        return 'Done'
      },
    }

    const { handle, deferred } = setup([racing])

    await handle(signedRequest(commandInteraction('race')))

    const work = deferred[0]?.()

    await vi.advanceTimersByTimeAsync(0)

    // The final reply waits for the progress edit still in flight.
    expect(fetchSpy).toHaveBeenCalledTimes(1)

    releaseFirst()
    await work

    expect(fetchSpy).toHaveBeenCalledTimes(2)
    expect(requests).toHaveLength(1)
    expect(sentContent(requests[0]?.body)).toBe('Done')
  })

  it('treats a delete of @original as deleting the reply', async () => {
    const { requests } = stubFetch([{ status: 204 }])

    const quiet: BotCommand = {
      definition: { name: 'quiet', description: 'Quiet' },
      run: async (_interaction, { deleteReply }) => {
        await deleteReply({ messageId: '@original' })

        return ''
      },
    }

    const { handle, deferred } = setup([quiet])

    await handle(signedRequest(commandInteraction('quiet')))
    await deferred[0]?.()

    expect(requests.map(({ method }) => method)).toEqual(['DELETE'])
  })

  // A forgotten return in JavaScript resolves undefined.
  it('shows the retry message for a reply that is neither text nor a message', async () => {
    const { requests } = stubFetch([{ body: {} }])

    // JSON.parse stands in for JavaScript: its result is unchecked, like an untyped handler's.
    const forgetful: BotCommand = {
      definition: { name: 'forgetful', description: 'Forgets' },
      run: async () => JSON.parse('0'),
    }

    const { handle, deferred } = setup([forgetful])

    await handle(signedRequest(commandInteraction('forgetful')))
    await expect(deferred[0]?.()).resolves.toBeUndefined()
    expect(sentContent(requests[0]?.body)).toBe("Couldn't run /forgetful. Try again.")
  })

  it('answers privately when a form takes too long to build', async () => {
    const slow: BotCommand = {
      definition: { name: 'slow', description: 'Slow' },
      modal: async () => {
        await new Promise((resolve) => setTimeout(resolve, 5000))

        return { custom_id: 'slow', title: 'Slow', components: [] }
      },
    }

    const { handle } = setup([slow])
    const pending = handle(signedRequest(commandInteraction('slow')))

    await vi.advanceTimersByTimeAsync(2500)

    const body = await (await pending).json()

    expect(body).toMatchObject({ type: 4, data: { content: "Couldn't run /slow. Try again." } })
  })

  it('opens a command’s form at once, without deferring', async () => {
    const form = {
      custom_id: 'feedback',
      title: 'Send feedback',
      components: [],
    }

    const feedback: BotCommand = {
      definition: { name: 'feedback', description: 'Feedback' },
      modal: async () => form,
    }

    const { handle, deferred } = setup([feedback])
    const body = await (await handle(signedRequest(commandInteraction('feedback')))).json()

    expect(body).toEqual({ type: 9, data: form })
    expect(deferred).toHaveLength(0)
  })

  it('answers privately when a form fails to open', async () => {
    const failing: BotCommand = {
      definition: { name: 'feedback', description: 'Feedback' },
      modal: async () => {
        throw new Error('down')
      },
    }

    const { handle } = setup([failing])
    const body = await (await handle(signedRequest(commandInteraction('feedback')))).json()

    expect(body.type).toBe(4)
    expect(body.data).toMatchObject({ content: "Couldn't run /feedback. Try again.", flags: 64 })
  })
})

describe('components and forms', () => {
  const componentInteraction = (customId: string, componentType = 2) => ({
    type: 3,
    id: 'interaction-2',
    token: 'token-abc',
    data: { custom_id: customId, component_type: componentType },
    message: { id: 'message-1' },
  })

  // A form carries `message` only when a component on that message opened it.
  const formInteraction = (customId: string, { fromComponent = false } = {}) => ({
    type: 5,
    id: 'interaction-3',
    token: 'token-abc',
    data: { custom_id: customId, components: [] },
    ...(fromComponent && { message: { id: 'message-1' } }),
  })

  const setupWith = (components: BotComponent[], modals: BotModal[] = []) => {
    const deferred: (() => Promise<void>)[] = []

    const handle = createInteractionHandler({
      commands: [],
      components,
      modals,
      defer: (work) => deferred.push(work),
      publicKey: publicKeyHex,
      appId: 'app-1',
    })

    return { handle, deferred }
  }

  it('routes a custom ID by the part before its first colon', async () => {
    const { requests } = stubFetch([{ body: {} }])
    const run = vi.fn(async () => 'Counted')
    const { handle, deferred } = setupWith([{ id: 'vote', run }])
    const response = await handle(signedRequest(componentInteraction('vote:42')))

    expect(await response.json()).toEqual({ type: 5 })

    await deferred[0]?.()

    expect(run).toHaveBeenCalledOnce()
    expect(sentContent(requests[0]?.body)).toBe('Counted')
  })

  it('edits the component’s own message with update', async () => {
    const { requests } = stubFetch([{ body: {} }])
    const { handle, deferred } = setupWith([
      { id: 'next', update: true, run: async () => 'Page 2' },
    ])
    const response = await handle(signedRequest(componentInteraction('next')))

    expect(await response.json()).toEqual({ type: 6 })

    await deferred[0]?.()

    expect(requests[0]?.method).toBe('PATCH')
    expect(requests[0]?.url).toContain('/messages/@original')
    expect(sentContent(requests[0]?.body)).toBe('Page 2')
  })

  // Another press may own the message; null must not edit it or count as a failure.
  it('sends nothing for an update whose run returns null', async () => {
    const { requests } = stubFetch([{ body: {} }])
    const { handle, deferred } = setupWith([{ id: 'next', update: true, run: async () => null }])

    await handle(signedRequest(componentInteraction('next')))
    await deferred[0]?.()

    expect(requests).toEqual([])
  })

  // `update` is set but there is no message to update, so the loading reply is the one to remove.
  it('removes the loading reply for an update form from a slash command that returns null', async () => {
    const { requests } = stubFetch([{ status: 204 }])
    const { handle, deferred } = setupWith(
      [],
      [{ id: 'rename', update: true, run: async () => null }],
    )

    await handle(signedRequest(formInteraction('rename')))
    await deferred[0]?.()

    expect(requests.map(({ method }) => method)).toEqual(['DELETE'])
  })

  it('keeps the message and tells the person privately when an update fails', async () => {
    const { requests } = stubFetch([{ body: {} }])

    const { handle, deferred } = setupWith([
      {
        id: 'next',
        update: true,
        run: async () => {
          throw new Error('boom')
        },
      },
    ])

    await handle(signedRequest(componentInteraction('next')))
    await deferred[0]?.()

    expect(requests).toHaveLength(1)
    expect(requests[0]?.method).toBe('POST')
    expect(sentBody(requests[0]?.body)).toMatchObject({
      content: "Couldn't respond to that button. Try again.",
      flags: 64,
    })
  })

  it('names a missing button or menu in its private reply', async () => {
    const { handle } = setupWith([])
    const button = await (await handle(signedRequest(componentInteraction('gone')))).json()
    const menu = await (await handle(signedRequest(componentInteraction('gone', 3)))).json()

    expect(button.data.content).toBe("This button isn't available any more")
    expect(menu.data.content).toBe("This menu isn't available any more")
  })

  it('opens a form from a button', async () => {
    const form = { custom_id: 'rename', title: 'Rename', components: [] }
    const { handle } = setupWith([{ id: 'rename', modal: async () => form }])
    const body = await (await handle(signedRequest(componentInteraction('rename')))).json()

    expect(body).toEqual({ type: 9, data: form })
  })

  it('routes a submitted form, and answers privately for one it doesn’t know', async () => {
    const { requests } = stubFetch([{ body: {} }])
    const run = vi.fn(async () => 'Thanks')
    const { handle, deferred } = setupWith([], [{ id: 'feedback', ephemeral: true, run }])
    const response = await handle(signedRequest(formInteraction('feedback:bug')))

    expect(await response.json()).toEqual({ type: 5, data: { flags: 64 } })

    await deferred[0]?.()

    expect(sentContent(requests[0]?.body)).toBe('Thanks')

    const unknown = await (await handle(signedRequest(formInteraction('old')))).json()

    expect(unknown.data.content).toBe("This form isn't available any more")
  })

  it('removes a message’s buttons with an update that returns no components', async () => {
    const { requests } = stubFetch([{ body: {} }])
    const { handle, deferred } = setupWith([
      { id: 'cancel', update: true, run: async () => ({ components: [] }) },
    ])

    await handle(signedRequest(componentInteraction('cancel')))
    await deferred[0]?.()

    expect(requests).toHaveLength(1)
    expect(requests[0]?.method).toBe('PATCH')
    expect(sentBody(requests[0]?.body)).toMatchObject({ components: [] })
  })

  it('updates the message of the button that opened a form', async () => {
    const { handle } = setupWith([], [{ id: 'rename', update: true, run: async () => 'Renamed' }])
    const response = await handle(signedRequest(formInteraction('rename', { fromComponent: true })))

    expect(await response.json()).toEqual({ type: 6 })
  })

  // Only an interaction on a message can update it.
  it('sends a new reply for an update form opened from a slash command', async () => {
    const { requests } = stubFetch([{ body: {} }])

    const { handle, deferred } = setupWith(
      [],
      [{ id: 'rename', update: true, ephemeral: true, run: async () => 'Renamed' }],
    )

    const response = await handle(signedRequest(formInteraction('rename')))

    expect(await response.json()).toEqual({ type: 5, data: { flags: 64 } })

    await deferred[0]?.()

    expect(sentContent(requests[0]?.body)).toBe('Renamed')
  })

  // A V2 message can't hold text, so the failure goes in a text display.
  it('shows a failure on a V2 progress message as a text display', async () => {
    const { requests } = stubFetch([{ body: {} }])

    const { handle, deferred } = setupWith([
      {
        id: 'build',
        run: async (_interaction, { editReply }) => {
          await editReply({ componentsV2: true, components: [{ type: 10, content: 'Building…' }] })

          throw new Error('boom')
        },
      },
    ])

    await handle(signedRequest(componentInteraction('build')))
    await deferred[0]?.()

    expect(sentBody(requests[1]?.body)).toMatchObject({
      flags: 32768,
      components: [{ type: 10, content: "Couldn't respond to that button. Try again." }],
    })
  })

  it('sends a poll from an update as a new message, leaving the component’s message', async () => {
    const { requests } = stubFetch([{ body: { id: 'message-2' } }])
    const poll = { question: { text: 'Map?' }, answers: [{ poll_media: { text: 'Dust' } }] }
    const { handle, deferred } = setupWith([
      { id: 'ask', update: true, run: async () => ({ poll }) },
    ])

    await handle(signedRequest(componentInteraction('ask')))
    await deferred[0]?.()

    expect(requests).toHaveLength(1)
    expect(requests[0]?.method).toBe('POST')
    expect(sentBody(requests[0]?.body)).toMatchObject({ poll: poll })
  })

  // Flags sent on an edit replace the message's own, and a V2 message can't lose its flag.
  it('keeps the V2 flag when an update to a V2 message changes link previews', async () => {
    const { requests } = stubFetch([{ body: {} }])

    const { handle, deferred } = setupWith([
      {
        id: 'quiet',
        update: true,
        run: async () => ({ suppressEmbeds: true, components: [{ type: 10, content: 'x' }] }),
      },
    ])

    await handle(
      signedRequest({ ...componentInteraction('quiet'), message: { id: 'm', flags: 32768 } }),
    )
    await deferred[0]?.()

    expect(sentBody(requests[0]?.body)).toMatchObject({ flags: 32768 | 4 })
  })

  it('refuses a component or form ID with a colon, which routing would never reach', () => {
    const run = async () => 'x'

    expect(() => setupWith([{ id: 'vote:yes', run }])).toThrow('The ID "vote:yes" has a colon')
    expect(() => setupWith([], [{ id: 'form:a', run }])).toThrow('The ID "form:a" has a colon')
  })

  it('wraps text returned for a V2 message in a text display', async () => {
    const { requests } = stubFetch([{ body: {} }])
    const { handle, deferred } = setupWith([{ id: 'save', update: true, run: async () => 'Saved' }])

    await handle(
      signedRequest({ ...componentInteraction('save'), message: { id: 'm', flags: 32768 } }),
    )
    await deferred[0]?.()

    expect(sentBody(requests[0]?.body)).toMatchObject({
      flags: 32768,
      content: null,
      components: [{ type: 10, content: 'Saved' }],
    })
  })

  it('refuses an empty ID, and a component with neither run nor modal', () => {
    const run = async () => 'x'

    // JSON.parse stands in for JavaScript, whose components aren't checked.
    const inert: BotComponent = JSON.parse('{"id":"inert"}')

    expect(() => setupWith([{ id: '', run }])).toThrow('A component or form has an empty ID')
    expect(() => setupWith([inert])).toThrow('component inert has neither run nor modal')
  })

  it('refuses two components with the same ID', () => {
    const run = async () => 'x'

    expect(() =>
      setupWith([
        { id: 'vote', run },
        { id: 'vote', run },
      ]),
    ).toThrow('Two components with the ID "vote" are in the list')
  })
})
