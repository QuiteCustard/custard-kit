import { describe, expect, it } from 'vitest'
import { fitReply } from './fit-reply.js'

describe('fitReply', () => {
  it('cuts text over 2000 characters, ending it with an ellipsis', () => {
    const fitted = fitReply('x'.repeat(2500))

    expect(fitted?.content).toHaveLength(2000)
    expect(fitted?.content?.endsWith('…')).toBe(true)
  })

  // An emoji is two UTF-16 code units, and half of one is a broken character.
  it('never cuts an emoji in half', () => {
    const fitted = fitReply(`${'x'.repeat(1998)}🙂🙂`)

    expect(fitted?.content).toBe(`${'x'.repeat(1998)}…`)
  })

  it('keeps a reply that is only a poll', () => {
    const poll = { question: { text: 'Map?' }, answers: [{ poll_media: { text: 'Dust' } }] }

    expect(fitReply({ poll })).toEqual({ poll })
  })

  // A JavaScript handler can resolve undefined, a number or anything else.
  it('reads a reply that is neither text nor a message as empty', () => {
    expect(fitReply(JSON.parse('0'))).toBeNull()
    expect(fitReply(JSON.parse('null'))).toBeNull()
  })

  it('treats blank text and empty lists as an empty reply', () => {
    expect(fitReply(' ')).toBeNull()
    expect(fitReply({ content: '', embeds: [], components: [] })).toBeNull()
  })

  // An edit keeps what it doesn't name, so an empty list on an update removes what was there.
  it('keeps an update that only empties a list', () => {
    expect(fitReply({ components: [] }, { update: true })).toEqual({ components: [] })
    expect(fitReply({ embeds: [] }, { update: true })).toEqual({ embeds: [] })
    expect(fitReply({ content: ' ' }, { update: true })).toBeNull()
  })
})
