/**
 * Matches a Discord webhook URL and nothing else, including the canary and ptb hosts. Spaces, tabs
 * and line breaks around the URL are allowed: `fetch` strips them before it sends, so a pasted value
 * with a space either side still reaches the same webhook, and a field that stores it as typed
 * passes this check again at send time.
 *
 * These URLs embed a credential token - never log one in full.
 */
export const discordWebhookRe =
  /^[\t\n\f\r ]*https:\/\/(discord\.com|canary\.discord\.com|ptb\.discord\.com)\/api\/webhooks\/\d+\/[\w-]+[\t\n\f\r ]*$/

/**
 * Field validator returning `true` or an error message, for an editable webhook URL. Check at save
 * time AND skip a non-matching value at send time with `discordWebhookRe`, so a webhook can never be
 * pointed at an internal service by whoever can edit the field. An empty value passes - use
 * `required` for that.
 */
export const validateDiscordWebhookUrl = (value: string | undefined | null): true | string =>
  value && !discordWebhookRe.test(value)
    ? 'Enter a Discord webhook link, such as https://discord.com/api/webhooks/…'
    : true
