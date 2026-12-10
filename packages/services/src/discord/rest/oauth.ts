import { isRecord } from '@quitecustard/core/utils/is-record'
import { discordApiBase } from './api.js'
import { parseDiscordUser, type DiscordUser } from './users.js'

/** OAuth app credentials, each falling back to its environment variable when omitted. */
export type DiscordAppAuth = { appId?: string; clientSecret?: string }

const missingOauthCredentials =
  'No Discord OAuth credentials: pass `appId`/`clientSecret` or set DISCORD_APP_ID / DISCORD_CLIENT_SECRET'

/**
 * Exchanges a Discord OAuth authorization code for an access token.
 * Throws if the exchange fails.
 */
export const exchangeCode = async (
  code: string,
  codeVerifier: string,
  redirectUri: string,
  auth: DiscordAppAuth = {},
): Promise<string> => {
  const clientId = auth.appId ?? process.env.DISCORD_APP_ID
  const clientSecret = auth.clientSecret ?? process.env.DISCORD_CLIENT_SECRET

  if (!clientId || !clientSecret || !redirectUri) throw new Error(missingOauthCredentials)

  const params = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri,
    code_verifier: codeVerifier,
  })

  const response = await fetch(`${discordApiBase}/oauth2/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params,
    signal: AbortSignal.timeout(10_000),
  })

  const status = `${response.status} ${response.statusText}`

  if (!response.ok) throw new Error(`Couldn't exchange the Discord OAuth code: ${status}`)

  const data: unknown = await response.json()
  const token = isRecord(data) && typeof data.access_token === 'string' ? data.access_token : ''

  if (token === '') throw new Error('Discord sent a token response without an access token')

  return token
}

/**
 * The user behind an OAuth access token, from `/users/@me` - the identity step after `exchangeCode`.
 * Throws on a non-200 or an unexpected response shape.
 */
export const fetchDiscordUserByAccessToken = async (accessToken: string): Promise<DiscordUser> => {
  const response = await fetch(`${discordApiBase}/users/@me`, {
    headers: { Authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(10_000),
  })

  const status = `${response.status} ${response.statusText}`

  if (!response.ok) throw new Error(`Couldn't fetch the signed-in Discord user: ${status}`)

  return parseDiscordUser(await response.json())
}
