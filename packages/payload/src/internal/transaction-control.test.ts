import { describe, expect, it } from 'vitest'
import { sendsTransactionControl } from './transaction-control.js'

describe('sendsTransactionControl', () => {
  it.each([
    'COMMIT',
    'commit',
    'COMMIT AND CHAIN',
    'COMMIT WORK',
    'END',
    'END TRANSACTION',
    'ABORT',
    'ROLLBACK',
    'ROLLBACK AND CHAIN',
    'ROLLBACK WORK',
    "ROLLBACK PREPARED 'tx-1'",
    'BEGIN',
    'BEGIN ISOLATION LEVEL SERIALIZABLE',
    'START TRANSACTION',
    'start  transaction read only',
    "PREPARE TRANSACTION 'tx-1'",
    '  \n\tCOMMIT',
    '/* note */ COMMIT',
    '-- note\nCOMMIT',
    'SELECT 1; COMMIT',
    'COMMIT; BEGIN',
    "SELECT 'a;b'; ROLLBACK",
    'SELECT $$ ; $$; END',
  ])('counts %j', (text) => {
    expect(sendsTransactionControl(text)).toBe(true)
  })

  it.each([
    'SELECT 1',
    'SAVEPOINT sp1',
    'RELEASE SAVEPOINT sp1',
    'RELEASE sp1',
    'ROLLBACK TO SAVEPOINT sp1',
    'ROLLBACK TO sp1',
    'rollback to savepoint sp1',
    'ROLLBACK WORK TO SAVEPOINT sp1',
    'ROLLBACK TRANSACTION TO sp1',
    "SELECT 'COMMIT'",
    "SELECT 'x'; SELECT 'COMMIT; BEGIN'",
    "SELECT E'it\\'s; COMMIT'",
    "SELECT 'it''s; COMMIT'",
    'SELECT "commit" FROM t',
    'SELECT 1 AS "x; COMMIT"',
    'SELECT $$; COMMIT$$',
    'SELECT $body$ ; END $body$',
    'DO $$ BEGIN PERFORM 1; END $$',
    '/* COMMIT */ SELECT 1',
    '/* outer /* COMMIT */ still comment; END */ SELECT 1',
    'SELECT 1 -- ; COMMIT',
    'SELECT $1::text',
    'PREPARE plan AS SELECT 1',
    'SET TRANSACTION ISOLATION LEVEL SERIALIZABLE',
    'SET LOCAL lock_timeout = 1',
    'UPDATE t SET committed = true',
    "INSERT INTO t (note) VALUES ('BEGIN')",
    '',
  ])('does not count %j', (text) => {
    expect(sendsTransactionControl(text)).toBe(false)
  })

  it('reads an unterminated literal, identifier, dollar body or comment to the end', () => {
    for (const text of [
      "SELECT 'COMMIT",
      'SELECT "COMMIT',
      'SELECT $$ COMMIT',
      '/* COMMIT',
      '-- COMMIT',
    ])
      expect(sendsTransactionControl(text)).toBe(false)
  })
})
