import { type BasePayload, getPayload, type SanitizedConfig } from 'payload'

type SiteConfig = SanitizedConfig | Promise<SanitizedConfig>

declare global {
  // On globalThis, as Payload keeps its own instance: Next can load this module more than once in
  // one server, and every copy must see the config.
  var __custardKitSiteConfig: SiteConfig | undefined
}

/**
 * Hands the kit the site's Payload config, for the reads that run where no Payload instance can be
 * passed in (Next's `'use cache'` functions, whose arguments form the cache key). Call it once, in
 * a module the root layout and every route handler import:
 *
 * ```ts
 * import config from '@payload-config'
 * import { setSiteConfig } from '@quitecustard/payload/cache/site-payload'
 *
 * setSiteConfig(config)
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
      '@quitecustard/payload: call setSiteConfig(config) in a module the root layout imports',
    )

  return getPayload({ config })
}
