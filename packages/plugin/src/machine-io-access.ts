import { Service, type Context } from '@deepseek-ai/cordis'
import type { MachineHost } from '@dsh-slop/execution'

type MachineIo = MachineHost['machineIo']

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Files and terminals on already connected Machines; gone while the Machine component is off. */
    slopMachineIo: Pick<MachineIo, 'files' | 'terminals'>
  }
}

/** Unloading the Machine component closes the underlying terminals and file sources. */
export class MachineIoAccess extends Service {
  readonly files: MachineIo['files']
  readonly terminals: MachineIo['terminals']

  constructor(ctx: Context, io: MachineIo) {
    super(ctx, 'slopMachineIo')
    this.files = io.files
    this.terminals = io.terminals
  }
}
