import type { MachineId } from '@dsh-slop/core'
import type { MachineFiles, MachineTerminals } from '@dsh-slop/workbench-contract'
import type { MachineChannels } from './channels.ts'
import { SftpMachineFiles } from './machine-files.ts'
import { ChannelMachineTerminals, type MachineTerminalsOptions } from './machine-terminals.ts'
import { SftpPool, type SftpPoolOptions } from './sftp-pool.ts'

export { OpenSshChannels, type OpenSshChannelsOptions } from './openssh-channels.ts'
export { NativeChannels } from './native-channels.ts'
export type { MachineChannels } from './channels.ts'
export { decodeRemoteName, encodeRemoteName } from './remote-path.ts'

export interface MachineIo {
  readonly files: MachineFiles
  readonly terminals: MachineTerminals
  /** Close file channels that nobody is using, to free server sessions. */
  releaseIdle(machineId: MachineId): void
  /** Close every channel opened here. The connections stay up. */
  close(): Promise<void>
}

/** Files and terminals for all Machines, over whichever transport `channels` represents. */
export function createMachineIo(channels: MachineChannels, options: SftpPoolOptions & Omit<MachineTerminalsOptions, 'makeRoom'> = {}): MachineIo {
  const pool = new SftpPool(channels, options)
  const files = new SftpMachineFiles(pool)
  const terminals = new ChannelMachineTerminals(channels, { ...options, makeRoom: machineId => pool.releaseIdle(machineId) })
  return { files, terminals, releaseIdle: machineId => { pool.releaseIdle(machineId) }, close: async () => { await terminals.close(); files.close(); pool.close() } }
}
