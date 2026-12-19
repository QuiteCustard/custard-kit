// Twitch logins are 4-25 characters of letters, digits and underscore; 3+ is accepted to stay in
// step with the looser pattern `@quitecustard/core/url/stream-target` uses.
const twitchLoginPattern = /^\w{3,25}$/

/**
 * Field validator returning `true` or an error message, for a channel-login input - the bare login,
 * not a URL.
 *
 * A value of spaces alone counts as empty. A name with spaces around it is refused rather than
 * trimmed, because a field's `validate` can't change what is stored; when the name inside the
 * spaces is a valid login, the message asks only for the spaces to go.
 *
 * Free of server-only imports (no fetch, no `process.env`), so it can be bundled into a CMS admin
 * for client-side validation without dragging an API client along with it.
 */
export const validateTwitchChannel = (value: string | null | undefined): true | string => {
  const trimmed = value?.trim()

  if (!trimmed) return 'Enter a Twitch channel name'
  if (!twitchLoginPattern.test(trimmed))
    return 'Enter only the channel name: 3-25 of the letters a-z, numbers or underscores'
  if (trimmed !== value) return 'Remove the spaces around the channel name'

  return true
}
