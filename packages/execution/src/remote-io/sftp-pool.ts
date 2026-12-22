import type { MachineId } from '@dsh-slop/core'
import { MachineIoError } from '@dsh-slop/workbench-contract'
import { abortable, throwIfAborted } from './abort.ts'
import { ChannelRefusedError, type MachineChannels } from './channels.ts'
import { SftpClient } from './sftp-client.ts'

/** Listing, attributes and saves use `browse`; file content uses `bulk`, so neither queues behind the other. */
export type ChannelRole = 'browse' | 'bulk'

export interface PinnedClient {
  readonly client: SftpClient
  /** Both roles share one channel now, because the server refused a second one. */
  readonly shared: boolean
  release(): void
}

interface Slot {
  readonly identity: string
  readonly client: Promise<SftpClient>
  live?: SftpClient
  users: number
  /** How long the channel is worth keeping after its last ordinary use. Brief use does not extend it. */
  keepUntil: number
  idle?: ReturnType<typeof setTimeout>
}

interface MachineSlots {
  readonly roles: Partial<Record<ChannelRole, Slot>>
  /** After a refusal, do not ask for a second channel before this time. */
  singleUntil: number
}

export interface PinOptions {
  readonly signal?: AbortSignal | undefined
  /** A check that repeats by itself. It uses a channel that is open, but keeps none open. */
  readonly brief?: boolean
}

export interface SftpPoolOptions {
  /** Unused channels close after this long, freeing server sessions for commands and terminals. */
  readonly idleMs?: number
}

const SINGLE_CHANNEL_MS = 60_000
const REFUSAL_RETRY_MS = [200, 600, 1500]

/** At most two reusable SFTP channels per Machine, opened on demand. */
export class SftpPool {
  private readonly machines = new Map<MachineId, MachineSlots>()
  private readonly idleMs: number
  private closed = false

  constructor(private readonly channels: MachineChannels, options: SftpPoolOptions = {}) {
    this.idleMs = options.idleMs ?? 60_000
  }

  async use<T>(machineId: MachineId, role: ChannelRole, signal: AbortSignal | undefined, operation: (client: SftpClient) => Promise<T>): Promise<T> {
    const pinned = await this.pin(machineId, role, { signal })
    try { return await operation(pinned.client) } finally { pinned.release() }
  }

  async pin(machineId: MachineId, role: ChannelRole, { signal, brief = false }: PinOptions = {}): Promise<PinnedClient> {
    for (let attempt = 0; ; attempt++) {
      throwIfAborted(signal)
      const identity = await this.channels.identity(machineId)
      if (this.closed || identity === undefined) throw new MachineIoError('not-connected', 'This Machine has no connection.')
      const machine = this.machine(machineId)
      const other = role === 'browse' ? 'bulk' : 'browse'
      const wanted = this.current(machine, role, identity)
      const substitute = this.current(machine, other, identity)
      const useOther = wanted === undefined && substitute !== undefined && Date.now() < machine.singleUntil
      const slot = useOther ? substitute : wanted ?? this.openSlot(machineId, machine, role, identity)
      try {
        return await this.hold(machine, slot, brief, signal)
      } catch (error) {
        if (!(error instanceof ChannelRefusedError)) throw error
        machine.singleUntil = Date.now() + SINGLE_CHANNEL_MS
        // The next turn takes the other role's channel. Without one, a session may free up shortly.
        if (this.current(machine, other, identity) !== undefined) { if (attempt < 8) continue } else {
          const wait = REFUSAL_RETRY_MS[attempt]
          if (wait !== undefined) { await abortable(new Promise(resolve => { setTimeout(resolve, wait) }), signal); continue }
        }
        throw error
      }
    }
  }

  /** Free sessions that nobody is using, for example because a terminal was refused one. */
  releaseIdle(machineId: MachineId): boolean {
    let released = false
    for (const slot of Object.values(this.machines.get(machineId)?.roles ?? {})) {
      if (slot.users === 0 && slot.live !== undefined) { slot.live.close(); released = true }
    }
    return released
  }

  close(): void {
    this.closed = true
    for (const { roles } of this.machines.values()) for (const slot of Object.values(roles)) this.discard(slot)
    this.machines.clear()
  }

  private machine(machineId: MachineId): MachineSlots {
    let machine = this.machines.get(machineId)
    if (machine === undefined) this.machines.set(machineId, machine = { roles: {}, singleUntil: 0 })
    return machine
  }

  /** The role's slot, unless its channel ended or belongs to changed connection settings. */
  private current(machine: MachineSlots, role: ChannelRole, identity: string): Slot | undefined {
    const slot = machine.roles[role]
    if (slot === undefined) return undefined
    if (slot.identity === identity && slot.live?.usable !== false) return slot
    delete machine.roles[role]
    this.discard(slot)
    return undefined
  }

  private openSlot(machineId: MachineId, machine: MachineSlots, role: ChannelRole, identity: string): Slot {
    // Shared by every caller, so one caller's cancellation must not end it.
    const client = this.channels.openSftp(machineId).then(async channel => await SftpClient.open(channel))
    const slot: Slot = { identity, client, users: 0, keepUntil: 0 }
    machine.roles[role] = slot
    void client.then(value => { slot.live = value; if (this.closed) value.close() }, () => { if (machine.roles[role] === slot) delete machine.roles[role] })
    return slot
  }

  private async hold(machine: MachineSlots, slot: Slot, brief: boolean, signal?: AbortSignal): Promise<PinnedClient> {
    slot.users += 1
    clearTimeout(slot.idle)
    let held = true
    const release = (): void => {
      if (!held) return
      held = false
      slot.users -= 1
      if (!brief) slot.keepUntil = Date.now() + this.idleMs
      if (slot.users > 0) return
      slot.idle = setTimeout(() => { if (slot.users === 0) this.discard(slot) }, Math.max(0, slot.keepUntil - Date.now()))
      slot.idle.unref()
    }
    try {
      const client = await abortable(slot.client, signal)
      return { client, release, get shared() { return Date.now() < machine.singleUntil } }
    } catch (error) { release(); throw error }
  }

  private discard(slot: Slot): void {
    clearTimeout(slot.idle)
    void slot.client.then(client => client.close(), () => undefined)
  }
}
