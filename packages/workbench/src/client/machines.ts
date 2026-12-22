import type { Store } from './store.ts'

/** The parts of the shared SLOP browser runtime used here (`ctx.slopUi`). */
export interface SlopUi {
  readonly client: { call(method: 'slop.machine.list', request: Record<string, never>): Promise<{ readonly ok: true; readonly value: readonly ListedMachine[] } | { readonly ok: false; readonly error: { readonly message: string } }> }
  readonly store: { subscribe(listener: () => void): () => void; getSnapshot(): SlopState }
}

interface ListedMachine {
  readonly id: string
  readonly name: string
  readonly kind: string
  readonly username?: string
  readonly host?: string
  readonly target?: string
  readonly sshAlias?: string
}

interface SlopState {
  /** False while the Machine component is off. */
  readonly enabled?: boolean
  readonly snapshot?: { readonly machineConnections: readonly { readonly machineId: string; readonly freshness: string; readonly connection: { readonly state: string; readonly expiresAt?: string } }[] }
}

export type MachineStatus = 'ready' | 'connecting' | 'blocked' | 'disconnected'
export interface MachineChoice {
  readonly id: string
  readonly name: string
  readonly endpoint: string
  readonly status: MachineStatus
  /** Changes with each new connection. */
  readonly connection?: string
}
export interface MachinesState {
  readonly phase: 'loading' | 'off' | 'ready' | 'failed'
  readonly machines: readonly MachineChoice[]
}

function statusOf(state: SlopState, id: string, now: number): Pick<MachineChoice, 'status' | 'connection'> {
  const connections = state.snapshot?.machineConnections.filter(item => item.machineId === id && item.freshness === 'current').map(item => item.connection) ?? []
  const ready = connections.find(connection => connection.state === 'ready' && Date.parse(connection.expiresAt ?? '') > now)
  if (ready !== undefined) return { status: 'ready', connection: ready.expiresAt! }
  if (connections.some(connection => connection.state === 'blocked')) return { status: 'blocked' }
  return { status: connections.some(connection => connection.state === 'connecting' || connection.state === 'checking') ? 'connecting' : 'disconnected' }
}

/** Follow the saved SSH Machines. Returns the function that stops following. */
export function followMachines(slop: SlopUi, target: Store<MachinesState>, intervalMs = 15_000): () => void {
  let listed: readonly ListedMachine[] | undefined
  let failed = false
  let stopped = false
  const publish = (): void => {
    const state = slop.store.getSnapshot()
    if (state.enabled === false) { target.set({ phase: 'off', machines: [] }); return }
    if (listed === undefined) { target.set({ phase: failed ? 'failed' : 'loading', machines: [] }); return }
    const now = Date.now()
    const machines = listed.map(machine => {
      const host = machine.host ?? machine.target ?? machine.sshAlias ?? ''
      return { id: machine.id, name: machine.name, endpoint: machine.username !== undefined && !host.includes('@') ? `${machine.username}@${host}` : host, ...statusOf(state, machine.id, now) }
    })
    const previous = target.getSnapshot()
    if (previous.phase !== 'ready' || JSON.stringify(previous.machines) !== JSON.stringify(machines)) target.set({ phase: 'ready', machines })
  }
  const refresh = async (): Promise<void> => {
    if (slop.store.getSnapshot().enabled === false) { publish(); return }
    try {
      const result = await slop.client.call('slop.machine.list', {})
      failed = !result.ok
      if (result.ok) listed = result.value.filter(machine => machine.kind !== 'local')
    } catch { failed = true }
    if (!stopped) publish()
  }
  let enabled = slop.store.getSnapshot().enabled
  const unsubscribe = slop.store.subscribe(() => {
    const next = slop.store.getSnapshot().enabled
    if (next !== enabled) { enabled = next; void refresh() } else publish()
  })
  const timer = setInterval(() => { void refresh() }, intervalMs)
  publish()
  void refresh()
  return () => { stopped = true; clearInterval(timer); unsubscribe() }
}
