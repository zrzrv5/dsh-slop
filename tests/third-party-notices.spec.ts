import { describe, expect, it } from 'vitest'
// @ts-expect-error A plain script without types.
import { bundledIn } from '../scripts/third-party-notices.mjs'

describe('packages inside a built file', () => {
  it('are found by the list our build writes and by the comments a bundler leaves', () => {
    const code = [
      '//#region ../../node_modules/.pnpm/@lezer+common@1.5.7/node_modules/@lezer/common/dist/index.js',
      '//#region node_modules/.pnpm/zod@4.6.6_peer@1.0.0/node_modules/zod/index.js',
      '//#region src/index.ts',
      '/*! Bundled packages: clsx@2.1.1 three@0.187.0 */',
    ].join('\n')
    expect([...bundledIn(code) as Set<string>].sort()).toEqual(['@lezer/common@1.5.7', 'clsx@2.1.1', 'three@0.187.0', 'zod@4.6.6'])
    expect([...bundledIn('/*! Bundled packages: none */') as Set<string>]).toEqual([])
  })
})
