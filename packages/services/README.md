# @quitecustard/services

Standalone API clients for Discord, Steam, start.gg and Twitch, plus Claude-vision OCR that reads an
image into whatever shape the caller declares. One module per file, with no barrels:

```ts
import { verifyInteractionSignature } from '@quitecustard/services/discord/interactions/verify-interaction'
import { isSteamID } from '@quitecustard/services/steam/id'
```

These are deliberately not wrappers around `discord.js` or `@twurple`. Those libraries are built
around a long-lived stateful client with a cache and a gateway connection, which a serverless
function can't keep alive between invocations. Everything here is request-shaped: verify, fetch,
answer, done. If a project needs the gateway (presence, voice, live events), use discord.js
directly rather than extending this package.

## Install

```
pnpm add @quitecustard/services
```

Every module is a subpath export, so TypeScript needs `moduleResolution` set to `bundler`,
`node16` or `nodenext`. The legacy `node` resolution can't see subpath exports at all.

Optional peer dependency: `@anthropic-ai/sdk` (only `ocr/scan` needs it).

## Credentials

Every credential is a parameter that falls back to an environment variable, so the common case needs
no wiring and a caller that has to be explicit (two Discord apps, a key from a secret store, a test
double) can be:

```ts
await getLiveStreams(channels) // reads TWITCH_CLIENT_ID / TWITCH_CLIENT_SECRET
await getLiveStreams(channels, { clientId, clientSecret }) // explicit wins
```

`process.env` is global to the Node process, so a variable set by the host (Next.js loading
`.env.local`, a platform injecting config) is visible here with nothing to connect. Each module
reads only its own, and at call time rather than import time:

| Variable                                                 | Used by                                                                                                                      |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `DISCORD_APP_ID`                                         | `discord/interactions/interactions`, `discord/interactions/handle-interaction`, `discord/bot/commands`, `discord/rest/oauth` |
| `DISCORD_APP_TOKEN`                                      | `discord/rest/bot-api` and everything built on it                                                                            |
| `DISCORD_CLIENT_SECRET`                                  | `discord/rest/oauth` (code exchange)                                                                                         |
| `DISCORD_APP_PUBLIC_KEY`                                 | `discord/interactions/verify-interaction`, `discord/interactions/handle-interaction`                                         |
| `DISCORD_GUILD_IDS`                                      | `discord/rest/users` — comma-separated, for multi-guild username sweeps                                                      |
| `DISCORD_DELIVERY`                                       | `discord/rest/bot-api` and `discord/rest/channel-messages` send nothing unless it is `true`                                  |
| `STARTGG_TOKEN`                                          | `startgg/fetch-start-gg-graphql` (personal access token)                                                                     |
| `STARTGG_OAUTH_CLIENT_ID`, `STARTGG_OAUTH_CLIENT_SECRET` | `startgg/oauth`                                                                                                              |
| `STEAM_WEB_API_KEY`                                      | `steam/api`                                                                                                                  |
| `TWITCH_CLIENT_ID`, `TWITCH_CLIENT_SECRET`               | `twitch/live-streams`                                                                                                        |

`ocr/scan` is the exception with no fallback at all: its Anthropic key is a required parameter,
since the caller already owns that client's lifetime.

Two caching notes, both keyed so separate credentials can't collide: `twitch/live-streams` caches
its app token per client id, and `discord/interactions/verify-interaction` caches the parsed Ed25519 key per key
string. A malformed key is cached as a failure and fails every request closed. Correcting it takes
effect on the next call, because the cache is keyed by the key string rather than held in one slot.
A missing key is never cached at all.

## Upgrading from 0.4

0.5.0 moves every `discord/` module into a folder by job, so each import path changes:

| 0.4 path                                                                                                                                                | 0.5 path                           |
| ------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| `discord/handle-interaction`, `discord/verify-interaction`, `discord/interactions`, `discord/responder`, `discord/fit-reply`, `discord/character-count` | `discord/interactions/<same name>` |
| `discord/commands`, `discord/components`, `discord/permissions`                                                                                         | `discord/bot/<same name>`          |
| `discord/api`, `discord/channel-messages`                                                                                                               | `discord/rest/<same name>`         |
| `discord/fake-interaction`                                                                                                                              | `discord/testing/fake-interaction` |
| `discord/invite-url`, `discord/webhook-url`                                                                                                             | `discord/ids/<same name>`          |

`discord/oauth` splits three ways:

- `discord/rest/bot-api`: `fetchBotApi`, `postBotApi`, `discordDeliveryAllowed`, `deliveryOffMessage`
  and the `DiscordBotAuth` type
- `discord/rest/users`: `fetchDiscordUserById`, `fetchGuildMemberUsernames`, `discordGuildIds`,
  `resolveUsernamesAcrossGuilds` and the `DiscordUser` type
- `discord/rest/oauth`: `exchangeCode` and `fetchDiscordUserByAccessToken`

`run` may now resolve `null`, so code that reads the `reply` from `runFakeCommand` or
`runFakeComponent` handles a null reply.

## Contents

- `discord/` — serverless-shaped; no gateway connection. Grouped by job:
  - `interactions/` — handle-interaction (the whole Interactions Endpoint as one
    `(request) => Response`), verify-interaction (Ed25519, with a 300-second replay window),
    interactions (option and form readers, reply edits, follow-ups, files), responder (the `run`
    context), fit-reply (the length and empty-reply rules a reply meets), character-count
    (Discord's way of counting characters).
  - `bot/` — commands (the `BotCommand` shape and bulk registration), components (`BotComponent`
    for buttons and select menus, `BotModal` for submitted forms), permissions (resolved-permission
    checks), guild-caller (the server and member behind an interaction, with a permission check).
  - `rest/` — bot-api (`fetchBotApi` for bot-token requests: it retries a 429, and with a
    `deadline` throws at once on a wait that would end after it, which `isPastDeadline`
    recognises; `postBotApi` and the `DISCORD_DELIVERY` switch), channel-messages (posting,
    editing and deleting as the bot outside an interaction, and DMs), users (user and guild member
    lookups), oauth (the code exchange and the signed-in user), api.
  - `testing/` — fake-interaction (payload builders and a recording context for a bot's own
    tests).
  - `ids/` — snowflake (Discord ID checks and ordering), invite-url, webhook-url.

  A bot is a list of commands, each holding its registration payload and its handler, read by
  both the interactions route and a registration script:

  ```ts
  export const ping = {
    definition: { name: 'ping', description: 'Check the bot is up' },
    ephemeral: true,
    run: async () => 'Pong',
  } satisfies BotCommand

  // app/api/interactions/route.ts
  export const POST = createInteractionHandler({ commands: [ping], defer: after })

  // a registration script; guildId makes the change appear at once in that server
  await registerCommands(
    [ping].map((command) => command.definition),
    { guildId },
  )
  ```

  `run` returns text or a full message (`embeds`, `components`, `files`), and its second argument
  can `editReply` and `followUp`. A command or button can open a form with `modal` instead of
  `run`. Buttons, menus and forms route on the part of their custom ID before the first colon, so
  `vote:42` reaches the component with `id: 'vote'`, and `customIdState` reads `42`. `run` returns
  `null` to send nothing more. An update leaves the component's message as it was, a reply keeps
  its last `editReply`, and a loading message that was never edited is removed.

- `steam/` — id (SteamID64), api, openid ("Sign in through Steam"). Pass `verifyAssertion` the
  `expectedReturnTo` you gave `buildAuthUrl`: Steam signs `return_to` but has no idea which relying
  party is entitled to the assertion, so without it one minted for a different site's callback
  verifies here too.
- `startgg/` — oauth, fetch-start-gg-graphql (rate-limited client), validate-url
- `twitch/` — channel, live-streams (Helix)
- `ocr/scan` — `readImageJson`: an image and your own prompt in, the reply's JSON object out
  (thinking models and refusals handled). `scanImage` on top of it reads structured data out of an image with Claude vision. The caller supplies
  `subject` (what a valid image is), `shape` (a JSON skeleton of the result) and `parse`, so the
  result can be any shape at all — a receipt, an ID card, a league table, a form. Throws
  `ImageRejectedError` when the image isn't that thing at all, so an upload can be refused rather
  than silently accepted with no data.

MIT licensed. Source: [custard-kit](https://github.com/QuiteCustard/custard-kit).
