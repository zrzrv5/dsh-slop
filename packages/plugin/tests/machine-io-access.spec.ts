import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import { MachineIoAccess } from '../src/machine-io-access.ts'

type Io = ConstructorParameters<typeof MachineIoAccess>[1]

describe('MachineIoAccess', () => {
  it('follows the Machine component, so a dependent never keeps a stale reference', async () => {
    const ctx = new Context()
    const machine = (io: Io) => ({ name: 'machine', apply(scope: Context) { new MachineIoAccess(scope, io) } })
    const io = () => ({ files: {}, terminals: {}, close: async () => undefined }) as unknown as Io
    const seen: unknown[] = []
    await ctx.plugin({ name: 'dependent', inject: ['slopMachineIo'], apply(scope: Context) {
      seen.push(scope.slopMachineIo.files)
      scope.effect(() => () => { seen.push('gone') })
    } })
    expect(seen).toEqual([])

    const first = io(), second = io()
    const fiber = await ctx.plugin(machine(first))
    await expect.poll(() => seen).toEqual([first.files])
    await fiber.dispose()
    await expect.poll(() => seen).toEqual([first.files, 'gone'])
    expect(ctx.get('slopMachineIo')).toBeUndefined()

    await ctx.plugin(machine(second))
    await expect.poll(() => seen).toEqual([first.files, 'gone', second.files])
    expect('close' in ctx.slopMachineIo).toBe(false)
    await ctx.fiber.dispose()
  })
})
