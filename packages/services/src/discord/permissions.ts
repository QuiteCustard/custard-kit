/**
 * Permission bits for the checks a bot command most often needs, as `bigint` because Discord's
 * permission field is a 53+-bit integer sent as a decimal string.
 */
export const permissionBits = Object.freeze({
  kickMembers: 1n << 1n,
  banMembers: 1n << 2n,
  administrator: 1n << 3n,
  manageChannels: 1n << 4n,
  manageGuild: 1n << 5n,
  manageMessages: 1n << 13n,
  manageRoles: 1n << 28n,
  moderateMembers: 1n << 40n,
})

/**
 * Whether a member's resolved permissions include `bit`. Administrator implies every permission,
 * matching what Discord itself enforces.
 *
 * `permissions` is `interaction.member.permissions`: already resolved by Discord against the
 * member's roles and the channel's overwrites. It is absent on a DM, where this returns false.
 */
export const hasPermission = (permissions: string | undefined, bit: bigint): boolean => {
  if (!permissions || !/^\d+$/.test(permissions)) return false

  const resolved = BigInt(permissions)

  return (resolved & permissionBits.administrator) !== 0n || (resolved & bit) === bit
}
