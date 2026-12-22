import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { Cell, TrajectoryReader } from '@dsh-slop/workbench-contract'
import { z } from 'zod'
import { CARD_KEY, STRUCTURE_TOOL, type StructureCard, type StructureView } from '../structure.ts'
import { path } from './file-routes.ts'
import type { MachineDirectory } from './connected-machines.ts'
import { OutsideWorkspaceError } from './host-files.ts'
import { MachineOffError } from './http.ts'
import type { Place } from './trajectory/place.ts'
import { describeTrajectoryFailure, type Trajectories } from './trajectory/trajectories.ts'

const hostPath = z.string().min(1).max(4096).refine(value => !value.includes('\0'))
const shared = {
  frame: z.number().int().refine(value => value === -1 || value >= 1, 'frame counts from 1; -1 is the last frame').default(1),
  elements: z.array(z.string().min(1).max(3)).max(200).exactOptional(),
  caption: z.string().trim().min(1).max(300).exactOptional(),
}
const onMachine = z.object({ machineId: z.string().min(1).max(128), path, parts: z.array(path).max(100).exactOptional(), ...shared })
const onHost = z.object({ path: hostPath, parts: z.array(hostPath).max(100).exactOptional(), ...shared })

const name = (path: string): string => path.slice(path.lastIndexOf('/') + 1)
const round = (value: number): number => Number(value.toFixed(4))

export interface StructureServices {
  readonly trajectories: Trajectories
  readonly directory: () => MachineDirectory | undefined
}

/** Who asks. DSH names the Session of a call; the arguments cannot. */
export interface StructureCaller {
  readonly sessionId: string | undefined
  readonly signal: AbortSignal
}

/** Open a structure and say what the file states about one frame. It measures nothing and never judges the structure. */
export async function viewStructure({ trajectories, directory }: StructureServices, args: unknown, { sessionId, signal }: StructureCaller): Promise<StructureCard> {
  const remote = typeof args === 'object' && args !== null && 'machineId' in args && args.machineId !== undefined
  const request: z.output<typeof onHost> & { readonly machineId?: string } = remote ? onMachine.parse(args) : onHost.parse(args)
  const { machineId, path: asked, parts: askedParts, frame: wanted, elements, caption } = request
  let place: Place, path = asked, parts = askedParts, machine: StructureCard['machine']
  if (machineId !== undefined) {
    place = { machineId }
    machine = { id: machineId, name: await machineName(directory(), machineId) }
  } else {
    if (sessionId === undefined) throw new OutsideWorkspaceError('Files on the Host can be shown only from a Session.')
    place = { sessionId }
    const files = trajectories.hostFiles(sessionId)
    path = await files.absolute(asked, signal)
    if (askedParts !== undefined) parts = await Promise.all(askedParts.map(async part => await files.absolute(part, signal)))
  }
  const extras = { ...(parts === undefined ? {} : { parts }), ...(elements === undefined ? {} : { elements }) }
  const lease = await trajectories.open({ ...place, path, ...extras }, { signal })
  try {
    const { reader } = lease, { header } = reader
    if (wanted === -1) await indexed(reader, signal)
    const index = wanted === -1 ? reader.progress.indexedFrames - 1 : wanted - 1
    const frame = await reader.frame(index, signal).catch((error: unknown) => {
      const { complete, indexedFrames } = reader.progress
      throw complete && index >= indexedFrames ? new RangeError(`Frame ${wanted} does not exist; the last frame is ${indexedFrames}.`) : error
    })
    const { atomCount, species, types } = frame.topology ?? header.topology, counts = species.map(() => 0)
    for (const type of types) counts[type]!++
    const { progress } = reader
    return {
      view: {
        path, frame: index + 1, ...(frame.step === undefined ? {} : { step: frame.step }),
        frames: { found: progress.indexedFrames, complete: progress.complete },
        atomCount, types: species.flatMap(({ label }, type) => counts[type] === 0 ? [] : [{ label, count: counts[type]! }]),
        ...(frame.cell === undefined ? {} : { cell: parameters(frame.cell) }), lengthUnit: header.lengthUnit,
        notices: [...new Set(progress.notices.map(({ code }) => code))],
      },
      ...(machine === undefined ? {} : { machine }), ...extras,
      folder: lease.files.some(file => name(file) === name(path)) ? path.slice(0, path.lastIndexOf('/')) || '/' : path,
      ...(caption === undefined ? {} : { caption }), snapshot: lease.snapshot,
    }
  } finally { lease.release() }
}

async function machineName(machines: MachineDirectory | undefined, machineId: string): Promise<string> {
  if (machines === undefined) throw new MachineOffError()
  const machine = await machines.invoke('machine.get', { machineId }, { principalId: 'local-owner', source: 'browser' })
  return machine.ok ? z.object({ name: z.string() }).parse(machine.value).name : machineId
}

/** Lengths of a, b, c and the angles α, β, γ in degrees. */
function parameters({ vectors: v }: Cell): NonNullable<StructureView['cell']> {
  const rows = [v.slice(0, 3), v.slice(3, 6), v.slice(6, 9)], lengths = rows.map(row => Math.hypot(...row))
  const angle = (i: number, j: number): number => Math.acos(Math.max(-1, Math.min(1, rows[i]!.reduce((sum, value, axis) => sum + value * rows[j]![axis]!, 0) / (lengths[i]! * lengths[j]! || 1)))) * 180 / Math.PI
  return { lengths: lengths.map(round), angles: [angle(1, 2), angle(0, 2), angle(0, 1)].map(round) }
}

/** Wait until nothing more will be found. */
async function indexed(reader: TrajectoryReader, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  await new Promise<void>((resolve, reject) => {
    const settle = (finish: () => void): void => { off(); signal.removeEventListener('abort', abort); finish() }
    const abort = (): void => { settle(() => { reject(signal.reason as Error) }) }
    const check = (): void => { if (reader.progress.complete || reader.progress.failure !== undefined) settle(resolve) }
    const off = reader.onProgress(check)
    signal.addEventListener('abort', abort, { once: true })
    check()
  })
}

const NEXT: Partial<Record<string, string>> = {
  'not-connected': 'Connect it with slop_machine_connect, then call this again.',
  busy: 'The Machine accepts no further session right now. Try again in a moment.',
  'no-frames': 'The file has no complete frame yet.',
  'machine-off': 'Files on saved Machines need the Machine component. Omit machineId for a file in this workspace.',
  'outside-workspace': 'For a file on a saved Machine, pass its machineId.',
}
/** Worth asking again without changing anything. */
const RETRYABLE = new Set(['not-connected', 'busy', 'transport', 'stale-version', 'no-frames'])

type Outcome = { readonly ok: true; readonly value: StructureCard } | { readonly ok: false; readonly error: { readonly code: string; readonly message: string; readonly retryable: boolean } }

/** What the model reads, without the bookkeeping of the card. */
export function modelText(outcome: Outcome): string {
  return JSON.stringify(outcome.ok ? { schemaVersion: 1, ok: true, value: outcome.value.view } : { schemaVersion: 1, ...outcome })
}

export function registerStructureTool(ctx: Context, services: StructureServices, warn: (error: unknown) => void): () => void {
  return ctx.tools.register(defineTool({
    name: STRUCTURE_TOOL,
    description: 'Show a structure or trajectory to the user as a picture in this Chat, from a saved Machine or from this Session’s workspace. Reads LAMMPS dump and data, VASP POSCAR, CONTCAR, XDATCAR and OUTCAR, and DeePMD systems, text formats also as .gz, without copying or unpacking anything. Use it after building or changing a structure, or when a run has new frames, so that the user can look at it. Returns what the file states about the frame: atom count, count per type, cell lengths and angles, and the frames found so far. You do not see the picture and nothing is checked, so never state that the structure is correct or was looked at; when you need distances or other numbers, analyse the file yourself. The card already shows the atom counts and a link to the folder; do not repeat them. Check result.ok first.',
    parameters: {
      machineId: { type: 'string', description: 'Exact saved Machine id. Omit it for a file in the workspace of this Session on the Host' },
      path: { type: 'string', description: 'Absolute path on the Machine, or a path in this Session’s workspace: a file, a DeePMD system folder (with type.raw), or a folder with numbered NEB images (00/POSCAR, 01/POSCAR, …)', required: true },
      parts: { type: 'array', items: { type: 'string' }, description: 'Paths of the other restart parts of the same run, in any order' },
      frame: { type: 'integer', description: 'Frame number counted from 1. Default 1. Use -1 for the last frame, which reads the whole file first' },
      elements: { type: 'array', items: { type: 'string' }, description: 'Element symbols in the order of the LAMMPS atom types, when the file has only type numbers and you know them from the input' },
      caption: { type: 'string', description: 'One short line for the user that says what this structure is' },
    },
    output: {
      schema: { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean', required: true } } },
      render: (_args, value) => [{ type: 'text', text: modelText(value as unknown as Outcome) }],
      presentationMeta: (_args, value) => (value.ok ? { [CARD_KEY]: (value as { readonly value?: never }).value ?? null } : {}),
    },
    presentCall: args => ({ card: 'generic', title: `View structure · ${String(args.path ?? '').split('/').at(-1) ?? ''}`, kind: 'read' }),
    async execute(args, execution) {
      let outcome: Outcome
      try { outcome = { ok: true, value: await viewStructure(services, args, { sessionId: execution.agent?.session.id, signal: execution.signal }) } } catch (error) {
        execution.signal.throwIfAborted()
        const failure = error instanceof z.ZodError
          ? { code: 'invalid-request', message: error.issues.slice(0, 4).map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; ') }
          : describeTrajectoryFailure(error)
        if (failure === undefined) warn(error)
        const { code, message } = failure ?? { code: 'unreadable', message: 'The Host could not read this structure.' }
        outcome = { ok: false, error: { code, message: [message, NEXT[code]].filter(Boolean).join(' '), retryable: RETRYABLE.has(code) } }
      }
      return JSON.parse(JSON.stringify(outcome)) as { ok: boolean }
    },
  }))
}
