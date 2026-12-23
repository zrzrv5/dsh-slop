import { describe, expect, it } from 'vitest'
// @ts-expect-error A plain script without types.
import { bundledIn } from '../scripts/third-party-notices.mjs'

describe('packages inside a built file', () => {
  it('are found by the list our build writes and by the comments a bundler leaves', async () => {
    const versions: Record<string, string> = { '@lezer+common@1.5.7': '1.5.7', 'zod@4.6.6_peer@1.0.0': '4.6.6', '@deepseek-ai+dsh-typert-pro_753bc55e': '0.3.0' }
    const code = [
      '//#region ../../node_modules/.pnpm/@lezer+common@1.5.7/node_modules/@lezer/common/dist/index.js',
      '//#region node_modules/.pnpm/zod@4.6.6_peer@1.0.0/node_modules/zod/index.js',
      // As pnpm shortens it on Windows.
      '//#region node_modules/.pnpm/@deepseek-ai+dsh-typert-pro_753bc55e/node_modules/@deepseek-ai/dsh-typert-protocol/lib/index.mjs',
      '//#region src/index.ts',
      '/*! Bundled packages: clsx@2.1.1 three@0.187.0 */',
    ].join('\n')
    expect([...await bundledIn(code, async (folder: string) => versions[folder]) as Set<string>].sort()).toEqual(['@deepseek-ai/dsh-typert-protocol@0.3.0', '@lezer/common@1.5.7', 'clsx@2.1.1', 'three@0.187.0', 'zod@4.6.6'])
    expect([...await bundledIn('/*! Bundled packages: none */') as Set<string>]).toEqual([])
  })
})
