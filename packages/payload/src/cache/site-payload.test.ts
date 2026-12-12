import { describe, expect, it, vi } from 'vitest'
import { siteConfigFixture } from '../payload.fixture.js'

const getPayload = vi.fn(async () => ({ found: true }))

vi.mock('payload', () => ({ getPayload }))

const { setSiteConfig, sitePayload } = await import('./site-payload.js')

describe('sitePayload', () => {
  it('asks for the config when the site never handed it over', async () => {
    globalThis.__custardKitSiteConfig = undefined

    await expect(sitePayload()).rejects.toThrow(/call setSiteConfig\(config\).*instrumentation\.ts/)
  })

  it('opens Payload with the config the site handed over', async () => {
    setSiteConfig(siteConfigFixture)

    await expect(sitePayload()).resolves.toEqual({ found: true })
    expect(getPayload).toHaveBeenCalledWith({ config: siteConfigFixture })
  })
})
