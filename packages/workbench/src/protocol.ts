/** Shapes shared by the Host routes and the browser. Paths travel in JSON bodies only, because a name may hold bytes that no URL can carry. */
import type { DirectoryPage, FileStat, FileVersion, HostPath, MachineIoErrorCode, MachinePath, TextFile, TrajectoryHeader, TrajectoryProgress } from '@dsh-slop/workbench-contract'

export const WORKBENCH_PATH = '/dsh-slop/workbench'

/** Which parts the owner left on. */
export interface WorkbenchFeatures {
  readonly files: boolean
  readonly terminal: boolean
  readonly viewer: boolean
}

/** Text files larger than this are not opened for editing. */
export const MAX_EDIT_BYTES = 8 * 1024 * 1024

/** `machine-off` means that the Machine component is disabled or restarting. */
export type WorkbenchErrorCode = MachineIoErrorCode | 'machine-off' | 'request'

export interface WorkbenchFailure {
  readonly error: string
  readonly code: WorkbenchErrorCode
}

interface Target {
  readonly machineId: string
  readonly path: string
}

/** Every operation is a POST to `${WORKBENCH_PATH}/<name>`. */
export interface WorkbenchOperations {
  readonly features: { readonly request: Record<string, never>; readonly response: WorkbenchFeatures }
  readonly home: { readonly request: { readonly machineId: string }; readonly response: { readonly path: string } }
  readonly list: { readonly request: Target & { readonly cursor?: string }; readonly response: DirectoryPage }
  readonly stat: { readonly request: Target; readonly response: FileStat }
  readonly read: { readonly request: Target; readonly response: TextFile }
  readonly save: { readonly request: Target & Omit<TextFile, 'version'> & { readonly expected: FileVersion | null }; readonly response: FileStat }
  readonly mkdir: { readonly request: Target; readonly response: { readonly ok: true } }
  readonly rename: { readonly request: Target & { readonly destination: string }; readonly response: { readonly ok: true } }
  readonly remove: { readonly request: Target & { readonly expected: FileVersion }; readonly response: { readonly ok: true } }
  /** Choose what the Session's next Machine terminal opens. Used once, within a minute. */
  readonly terminal: { readonly request: { readonly sessionId: string; readonly machineId: string; readonly machineName: string; readonly cwd?: string }; readonly response: { readonly shellPath: string } }
}

export type WorkbenchOperation = keyof WorkbenchOperations
export type FileOperation = Exclude<WorkbenchOperation, 'features' | 'terminal'>

/** One WebSocket per page carries every open trajectory. The nonce travels as its subprotocol. */
export const TRAJECTORY_PATH = `${WORKBENCH_PATH}/trajectory`
export const trajectoryProtocol = (nonce: string): string => `dsh-slop.v1.${nonce}`

export type ViewerFailureCode = MachineIoErrorCode | 'machine-off'
  | 'unreadable' // Recognised as a trajectory, but its contents do not parse.
  | 'no-frames'
  | 'outside-workspace' // A Host file that does not belong to the Session's workspace.

/** Files of a saved Machine, or files on the Host inside a Session's workspace. */
export type TrajectoryRequest = (MachinePath | HostPath) & {
  readonly parts?: readonly string[]
  readonly elements?: readonly string[]
}

/** One file as it was when it was opened. Bytes that were added later do not count. */
export interface FileSnapshot {
  readonly size: number
  readonly version: FileVersion
  /** Digest of its first and last bytes. It tells a file that grew from one that was replaced. */
  readonly ends?: string
}

/** `id` names a trajectory and `request` one frame of it; the page chooses both and never uses one twice. */
export type TrajectoryAsk =
  /** With `known`, open the files as they were then or fail with `stale-version`. */
  | { readonly type: 'open'; readonly id: number; readonly trajectory: TrajectoryRequest; readonly known?: readonly FileSnapshot[] }
  /** Look whether a file grew or was replaced. Only news is answered. */
  | { readonly type: 'check'; readonly id: number }
  | { readonly type: 'frame'; readonly id: number; readonly request: number; readonly index: number }
  | { readonly type: 'cancel'; readonly id: number; readonly request: number }
  | { readonly type: 'close'; readonly id: number }

export type TrajectoryNews =
  | { readonly type: 'opening'; readonly id: number; readonly bytesRead: number; readonly bytesTotal: number }
  /** Frame 0 follows as `request` 0 and carries the topology. */
  | { readonly type: 'opened'; readonly id: number; readonly header: Omit<TrajectoryHeader, 'topology'>; readonly progress: TrajectoryProgress; readonly snapshot: readonly FileSnapshot[]; readonly grown: boolean }
  | { readonly type: 'progress'; readonly id: number; readonly progress: TrajectoryProgress }
  /** The files only have more bytes than when they were opened. */
  | { readonly type: 'grown'; readonly id: number }
  /** Without `request` the whole trajectory is gone. */
  | { readonly type: 'failed'; readonly id: number; readonly request?: number; readonly code: ViewerFailureCode; readonly message: string }

/** A frame message: `id` and `request` as little-endian uint32, then `encodeFrame`. */
export const FRAME_PREFIX = 8
