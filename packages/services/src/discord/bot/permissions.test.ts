import { describe, expect, it } from 'vitest'
import { PermissionFlagsBits } from 'discord-api-types/v10'
import { hasPermission, permissionBits } from './permissions.js'

describe('permissionBits', () => {
  it('matches Discord’s flag values', () => {
    expect(permissionBits.kickMembers).toBe(PermissionFlagsBits.KickMembers)
    expect(permissionBits.banMembers).toBe(PermissionFlagsBits.BanMembers)
    expect(permissionBits.administrator).toBe(PermissionFlagsBits.Administrator)
    expect(permissionBits.manageChannels).toBe(PermissionFlagsBits.ManageChannels)
    expect(permissionBits.manageGuild).toBe(PermissionFlagsBits.ManageGuild)
    expect(permissionBits.manageMessages).toBe(PermissionFlagsBits.ManageMessages)
    expect(permissionBits.manageRoles).toBe(PermissionFlagsBits.ManageRoles)
    expect(permissionBits.moderateMembers).toBe(PermissionFlagsBits.ModerateMembers)
  })
})

describe('hasPermission', () => {
  it('finds a bit in the resolved set', () => {
    const permissions = String(permissionBits.kickMembers | permissionBits.manageRoles)

    expect(hasPermission(permissions, permissionBits.manageRoles)).toBe(true)
    expect(hasPermission(permissions, permissionBits.banMembers)).toBe(false)
  })

  it('treats administrator as every permission', () => {
    expect(hasPermission(String(permissionBits.administrator), permissionBits.banMembers)).toBe(
      true,
    )
  })

  // Bits above 2^53 lose precision as a Number, so the parse has to stay in bigint.
  it('reads bits beyond Number precision', () => {
    const high = 1n << 60n

    expect(hasPermission(String(high), high)).toBe(true)
  })

  it('refuses a DM (no permissions) and a malformed string', () => {
    expect(hasPermission(undefined, permissionBits.kickMembers)).toBe(false)
    expect(hasPermission('', permissionBits.kickMembers)).toBe(false)
    expect(hasPermission('0x8', permissionBits.administrator)).toBe(false)
  })
})
