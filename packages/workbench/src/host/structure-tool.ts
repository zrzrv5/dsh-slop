import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { TrajectoryReader } from '@dsh-slop/workbench-contract'
import { z } from 'zod'
import { CARD_KEY, STRUCTURE_TOOL, type StructureCard, type StructureView } from '../structure.ts'
import { path } from './file-routes.ts'
import type { MachineDirectory } from './connected-machines.ts'
import { MachineOffError } from './http.ts'
import { describeTrajectoryFailure, type Trajectories } from './trajectory/trajectories.ts'

const input = z.object({
  machineId: z.string().min(1).max(128), path,
  parts: z.array(path).max(100).exactOptional(),
  frame: z.number().int().refine(value => value === -1 || value >= 1, 'frame counts from 1; -1 is the last frame').default(1),
  elements: z.array(z.string().min(1).max(3)).max(200).exactOptional(),
  caption: z.string().trim().min(1).max(300).exactOptional(),
})

const name = (path: string): string => path.slice(path.lastIndexOf('/') + 1)
const round = (value: number, digits: number): number => Number(value.toFixed(digits))

export interface StructureServices {
  readonly trajectories: Trajectories
  readonly directory: () => MachineDirectory | undefined
}

/** Open a structure, measure one frame and say what was found. It never judges the structure. */
export async function viewStructure({ trajectories, directory }: StructureServices, args: unknown, signal: AbortSignal): Promise<StructureCard> {
  const { machineId, path, parts, frame: wanted, elements, caption } = input.parse(args)
  const machines = directory()
  if (machines === undefined) throw new MachineOffError()
  const machine = await machines.invoke('machine.get', { machineId }, { principalId: 'local-owner', source: 'browser' })
  const machineName = machine.ok ? z.object({ name: z.string() }).parse(machine.value).name : machineId
  const lease = await trajectories.open({ machineId, path, ...(parts === undefined ? {} : { parts }), ...(elements === undefined ? {} : { elements }) }, signal)
  try {
    const { reader } = lease, { header } = reader
    if (wanted === -1) await indexed(reader, signal)
    const index = wanted === -1 ? reader.progress.indexedFrames - 1 : wanted - 1
    const frame = await reader.frame(index, signal).catch((error: unknown) => {
      const { complete, indexedFrames } = reader.progress
      throw complete && index >= indexedFrames ? new RangeError(`Frame ${wanted} does not exist; the last frame is ${indexedFrames}.`) : error
    })
    const topology = frame.topology ?? header.topology
    const { atomCount, species, cell, density, minimumDistance: closest } = await trajectories.summarize(header.topology, frame, { lengthUnit: header.lengthUnit, signal })
    const { progress } = reader
    const view: StructureView = {
      machineId, machineName, path, ...(parts === undefined ? {} : { parts }), ...(elements === undefined ? {} : { elements }),
      folder: lease.files.some(file => name(file) === name(path)) ? path.slice(0, path.lastIndexOf('/')) || '/' : path,
      ...(caption === undefined ? {} : { caption }),
      format: header.format, files: lease.files, frame: index + 1, ...(frame.step === undefined ? {} : { step: frame.step }),
      frames: { found: progress.indexedFrames, complete: progress.complete },
      atomCount, composition: species.filter(({ count }) => count > 0).map(({ label, element, count }) => ({ label, ...(element === undefined ? {} : { element }), count })),
      lengthUnit: header.lengthUnit,
      ...(cell === undefined ? {} : { cell: {
        lengths: cell.lengths.map(value => round(value, 4)), ...(cell.angles === undefined ? {} : { angles: cell.angles.map(value => round(value, 3)) }),
        volume: round(cell.volume, 3), periodic: [...cell.periodic],
      } }),
      ...(density === undefined ? {} : { density: round(density, 4) }),
      ...(closest === undefined ? {} : { minimumDistance: {
        distance: round(closest.distance, 4), ownImage: closest.ownImage,
        atoms: closest.atoms.map((atom, i) => ({ id: closest.ids[i]!, label: topology.species[topology.types[atom]!]!.label })),
      } }),
      notices: progress.notices,
    }
    return { view, versions: lease.versions }
  } finally { lease.release() }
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
}
/** Worth asking again without changing anything. */
const RETRYABLE = new Set(['not-connected', 'busy', 'transport', 'stale-version', 'no-frames'])

type Outcome = { readonly ok: true; readonly value: StructureCard } | { readonly ok: false; readonly error: { readonly code: string; readonly message: string; readonly retryable: boolean } }

/** What the model reads: the measurements, without the bookkeeping of the card. */
export function modelText(outcome: Outcome): string {
  return JSON.stringify(outcome.ok ? { schemaVersion: 1, ok: true, value: outcome.value.view } : { schemaVersion: 1, ...outcome })
}

export function registerStructureTool(ctx: Context, services: StructureServices, warn: (error: unknown) => void): () => void {
  return ctx.tools.register(defineTool({
    name: STRUCTURE_TOOL,
    description: 'Measure one frame of a structure or trajectory on a saved Machine and show it to the user as a card in this Chat. Reads LAMMPS dump and data, VASP POSCAR, CONTCAR, XDATCAR and OUTCAR, and DeePMD systems, text formats also as .gz, without copying or unpacking anything on the Machine. Use it after building or changing a structure, or when a run has new frames, so that the user can look at it. Returns atom count, composition, cell, density and the smallest interatomic distance. These are measurements and not a verdict: you do not see the picture, so report the numbers and never state that the structure is correct or was checked visually. The card already shows the numbers and a link to the folder; do not repeat them all in your answer. Check result.ok first.',
    parameters: {
      machineId: { type: 'string', description: 'Exact saved Machine id', required: true },
      path: { type: 'string', description: 'Absolute remote path of a file, of a DeePMD system folder (with type.raw), or of a folder with numbered NEB images (00/POSCAR, 01/POSCAR, …)', required: true },
      parts: { type: 'array', items: { type: 'string' }, description: 'Absolute paths of the other restart parts of the same run, in any order' },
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
      try { outcome = { ok: true, value: await viewStructure(services, args, execution.signal) } } catch (error) {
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
