import { type BasePayload, getPayload, type SanitizedConfig } from 'payload'

type SiteConfig = SanitizedConfig | Promise<SanitizedConfig>

declare global {
  // On globalThis, as Payload keeps its own instance: Next can load this module more than once in
  // one server, and every copy must see the config.
  var __custardKitSiteConfig: SiteConfig | undefined
}

/**
 * Hands the kit the site's Payload config, for the reads that run where no Payload instance can be
 * passed in (Next's `'use cache'` functions, whose arguments form the cache key). Call it in the
 * Payload config module, and import that module from `register()` in `instrumentation.ts` (its
 * Node branch), so every server process has it: route handlers and OG images load no layout.
 *
 * ```ts
 * // payload.config.ts
 * import { setSiteConfig } from '@quitecustard/payload/cache/site-payload'
 *
 * const config = buildConfig({ ... })
 *
 * setSiteConfig(config)
 *
 * export default config
 *
 * // instrumentation.ts
 * export const register = async () => {
 *   if (process.env.NEXT_RUNTIME === 'nodejs') await import('@payload-config')
 * }
 * ```
 */
export const setSiteConfig = (config: SiteConfig): void => {
  globalThis.__custardKitSiteConfig = config
}

/** The site's Payload instance, from the config `setSiteConfig` was given. */
export const sitePayload = async (): Promise<BasePayload> => {
  const config = globalThis.__custardKitSiteConfig

  if (!config)
    throw new Error(
      '@quitecustard/payload: call setSiteConfig(config) in the Payload config, and import the config from register() in instrumentation.ts so every server process has it',
    )

  return getPayload({ config })
}
