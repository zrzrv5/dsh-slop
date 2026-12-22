import { z } from 'zod'

/** The part of the Machine application service used here. */
export interface MachineDirectory {
  invoke(method: 'machine.list' | 'machine.get', request: unknown, principal: { readonly principalId: 'local-owner'; readonly source: 'browser' }): Promise<{ readonly ok: boolean; readonly value?: unknown }>
}

const machineSchema = z.object({ id: z.string(), name: z.string(), kind: z.string(), connectionState: z.string() })
const OWNER = { principalId: 'local-owner', source: 'browser' } as const

/** Saved SSH Machines whose connection is ready now. Asking does not connect. */
export async function connectedMachines(directory: MachineDirectory): Promise<readonly { readonly id: string; readonly name: string }[]> {
  const listed = await directory.invoke('machine.list', {}, OWNER)
  const machines = z.array(machineSchema).parse(listed.ok ? listed.value : []).filter(machine => machine.kind !== 'local')
  const states = await Promise.all(machines.map(async ({ id }) => {
    const machine = await directory.invoke('machine.get', { machineId: id }, OWNER).catch(() => undefined)
    return machine?.ok === true && machineSchema.parse(machine.value).connectionState === 'ready'
  }))
  return machines.filter((_, index) => states[index])
}
