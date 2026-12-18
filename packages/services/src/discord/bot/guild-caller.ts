import { hasPermission } from './permissions.js'

/** The fields of any interaction that say where it came from and who used it. */
type CallerSource = {
  guild_id?: string
  member?: { user: { id: string }; permissions: string }
}

/** A permission the member must hold, and the reply for someone without it. */
export type GuildCallerRequirement = {
  /** A bit from `permissionBits`. Administrator counts as holding every bit. */
  permission: bigint
  /** Says who can do it: "Only server administrators can use /prune". */
  refusal: string
}

/** The server and member, or the reply refusing them, with `refusal` null when allowed. */
export type GuildCaller = { guildId: string; userId: string; refusal: null } | { refusal: string }

/**
 * The server an interaction came from and the member who used it, or the reply that refuses it:
 * "Use this command in a server" for a DM, or `requirement.refusal` for a member without the
 * permission. `default_member_permissions` hides a command from members without a permission, but a
 * server can override that, so a command that needs one checks it here too.
 *
 * ```ts
 * const caller = guildCaller(interaction, {
 *   permission: permissionBits.manageGuild,
 *   refusal: 'Only members with Manage Server can use /setup',
 * })
 *
 * if (caller.refusal !== null) return caller.refusal
 * ```
 */
export const guildCaller = (
  { guild_id: guildId, member }: CallerSource,
  requirement?: GuildCallerRequirement,
): GuildCaller => {
  if (!guildId || !member) return { refusal: 'Use this command in a server' }

  const refused = requirement && !hasPermission(member.permissions, requirement.permission)

  if (refused) return { refusal: requirement.refusal }

  return { guildId, userId: member.user.id, refusal: null }
}
