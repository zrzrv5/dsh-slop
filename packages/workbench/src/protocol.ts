/** Shapes shared by the Host routes and the browser. Paths travel in JSON bodies only, because a name may hold bytes that no URL can carry. */
import type { DirectoryPage, FileStat, FileVersion, MachineIoErrorCode, TextFile } from '@dsh-slop/workbench-contract'

export const WORKBENCH_PATH = '/dsh-slop/workbench'

/** Which parts the owner left on. */
export interface WorkbenchFeatures {
  readonly files: boolean
  readonly terminal: boolean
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
