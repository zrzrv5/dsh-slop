import type { ByteSource, DirectoryPage, FileStat, HostPath, MachineFiles, MachinePath } from '@dsh-slop/workbench-contract'

/** Whose files: a saved Machine's, or those in a Session's workspace on the Host. */
export type Place = Pick<MachinePath, 'machineId'> | Pick<HostPath, 'sessionId'>

export const isOnMachine = <T extends Place>(place: T): place is Extract<T, { readonly machineId: string }> => 'machineId' in place

/** What a trajectory needs from either. */
export interface PlaceFiles {
  list(path: string, options: { readonly cursor?: string; readonly limit?: number; readonly signal?: AbortSignal }): Promise<DirectoryPage>
  stat(path: string, signal: AbortSignal): Promise<FileStat>
  /** The same for checks that repeat. It leaves no session open. */
  peek(path: string, signal: AbortSignal): Promise<FileStat>
  open(path: string, signal: AbortSignal): Promise<ByteSource>
}

export const machinePlace = (files: MachineFiles, machineId: string): PlaceFiles => ({
  list: async (path, options) => await files.list({ machineId, path }, options),
  stat: async (path, signal) => await files.stat({ machineId, path }, signal),
  peek: async (path, signal) => await files.stat({ machineId, path }, signal, { brief: true }),
  open: async (path, signal) => await files.open({ machineId, path }, signal),
})
