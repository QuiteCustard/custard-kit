import { describe, expect, it } from 'vitest'
import { requestTransactionID, transactionDb } from './transaction-db.js'
import { payloadFixture, requestFixture } from '@quitecustard/payload/payload.fixture.js'

const rootHandle = { name: 'root' }
const sessionHandle = { name: 'session' }

const payload = payloadFixture({
  db: { drizzle: rootHandle, sessions: { 42: { db: sessionHandle }, abc: { db: sessionHandle } } },
})

describe('transactionDb', () => {
  // The whole point: a statement on the root handle runs on a DIFFERENT connection from the open
  // transaction, so it cannot see the uncommitted parent row (foreign key violation) and can
  // deadlock against locks the outer transaction already holds.
  it('returns the session handle for an open transaction', () => {
    expect(transactionDb(payload, 42)).toBe(sessionHandle)
    expect(transactionDb(payload, 'abc')).toBe(sessionHandle)
  })

  it('falls back to the pooled root handle with no transaction id', () => {
    expect(transactionDb(payload)).toBe(rootHandle)
    expect(transactionDb(payload, undefined)).toBe(rootHandle)
    expect(transactionDb(payload, null)).toBe(rootHandle)
  })

  // An id that names no open session must not silently return undefined for a caller to call
  // .execute on.
  it('falls back to the root handle for an unknown transaction id', () => {
    expect(transactionDb(payload, 999)).toBe(rootHandle)
    expect(transactionDb(payload, 'nope')).toBe(rootHandle)
  })

  it('falls back to the root handle when the adapter tracks no sessions at all', () => {
    const sessionless = payloadFixture({ db: { drizzle: rootHandle } })

    expect(transactionDb(sessionless, 42)).toBe(rootHandle)
  })
})

describe('requestTransactionID', () => {
  it('reads a string or number id, awaiting a promise of one', async () => {
    expect(await requestTransactionID(requestFixture({ transactionID: 'abc' }))).toBe('abc')
    expect(await requestTransactionID(requestFixture({ transactionID: 42 }))).toBe(42)
    expect(await requestTransactionID(requestFixture({ transactionID: Promise.resolve(42) }))).toBe(
      42,
    )
  })

  // Payload's population loader writes `{}` back where the id was a promise: a truthy value that
  // names no transaction, so a `!= null` check reads it as one that has ended.
  it('reads no transaction from {}, null, a promise of null, no id and no request', async () => {
    const held = [
      requestFixture({ transactionID: {} }),
      requestFixture({ transactionID: Promise.resolve(null) }),
      requestFixture({}),
      undefined,
    ]

    expect(await Promise.all(held.map(requestTransactionID))).toEqual([null, null, null, null])
  })
})
