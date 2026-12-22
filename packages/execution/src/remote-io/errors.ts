import { MachineIoError, type MachineIoErrorCode } from '@dsh-slop/workbench-contract'
import { ChannelRefusedError } from './channels.ts'
import { SftpStatus, SftpStatusError } from './sftp-client.ts'
import { displayPath } from './remote-path.ts'

/** Name the contract code for a failure at `path`. SFTP's generic failure takes `generic`, chosen by the caller. */
export function toMachineIoError(error: unknown, path: string | Buffer, generic: { readonly code: MachineIoErrorCode; readonly message: string }): MachineIoError {
  if (error instanceof MachineIoError) return error
  if (error instanceof ChannelRefusedError) return new MachineIoError('transport', 'The Machine refused another session on this connection. Close a terminal or wait for a running command, then retry.', { cause: error })
  if (error instanceof SftpStatusError) {
    const name = displayPath(path)
    switch (error.status) {
      case SftpStatus.noSuchFile: return new MachineIoError('not-found', `${name} does not exist.`, { cause: error })
      case SftpStatus.permissionDenied: return new MachineIoError('permission-denied', `The Machine account may not access ${name}.`, { cause: error })
      case SftpStatus.badMessage: return new MachineIoError('unsupported', `The Machine does not accept the name ${name}.`, { cause: error })
      case SftpStatus.unsupported: return new MachineIoError('unsupported', `The Machine's SFTP server does not support this operation on ${name}.`, { cause: error })
      default: return new MachineIoError(generic.code, `${generic.message} (${error.message})`, { cause: error })
    }
  }
  return new MachineIoError('transport', 'The Machine connection failed during the operation.', { cause: error })
}

export function hasStatus(error: unknown, status: number): boolean {
  return error instanceof SftpStatusError && error.status === status
}
