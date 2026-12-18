import { describe, expect, it } from 'vitest'
import { fakeCommandInteraction } from '../testing/fake-interaction.js'
import { guildCaller } from './guild-caller.js'
import { permissionBits } from './permissions.js'

const manageGuild = {
  permission: permissionBits.manageGuild,
  refusal: 'Only members with Manage Server can use /setup',
}

describe('guildCaller', () => {
  it('returns the server and member when no permission is needed', () => {
    expect(guildCaller(fakeCommandInteraction({ name: 'setup', userId: '42' }))).toEqual({
      guildId: '600000000000000001',
      userId: '42',
      refusal: null,
    })
  })

  it('refuses a DM', () => {
    const interaction = fakeCommandInteraction({ name: 'setup', directMessage: true })

    expect(guildCaller(interaction, manageGuild)).toEqual({
      refusal: 'Use this command in a server',
    })
  })

  it('refuses a member without the permission, with the given reply', () => {
    const interaction = fakeCommandInteraction({ name: 'setup', permissions: '0' })

    expect(guildCaller(interaction, manageGuild)).toEqual({ refusal: manageGuild.refusal })
  })

  it('lets the permission or Administrator through', () => {
    const withBit = fakeCommandInteraction({
      name: 'setup',
      permissions: permissionBits.manageGuild.toString(),
    })

    const admin = fakeCommandInteraction({
      name: 'setup',
      permissions: permissionBits.administrator.toString(),
    })

    expect(guildCaller(withBit, manageGuild).refusal).toBeNull()
    expect(guildCaller(admin, manageGuild).refusal).toBeNull()
  })
})
