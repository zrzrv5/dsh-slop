import type { ClientChannel } from 'ssh2'
import { LOCAL_OWNER_PRINCIPAL_ID as OWNER, type MachineId } from '@dsh-slop/core'
import { MachineIoError } from '@dsh-slop/workbench-contract'
import type { NativeSshBroker } from '../native-ssh-broker.ts'
import { SshConnectionError } from '../ssh-broker.ts'
import { leaseChannel } from './channel-lease.ts'
import { ChannelRefusedError, type MachineChannels, type SftpChannel, type ShellChannel, type ShellRequest } from './channels.ts'

/** A server confirms a closed terminal only once its shell has ended, which may be never. */
const CLOSE_GRACE_MS = 1_000

type NativeBroker = Pick<NativeSshBroker, 'leaseReady' | 'renewReadyLease' | 'currentIdentity' | 'reconcileStatus' | 'status' | 'release' | 'openSession'>

/** Sessions on the persistent `ssh2` connection, used on Windows. No local process or terminal. */
export class NativeChannels implements MachineChannels {
  constructor(private readonly broker: NativeBroker) {}

  async identity(machineId: MachineId): Promise<string | undefined> { return await this.broker.currentIdentity(machineId) }
  async isReady(machineId: MachineId): Promise<boolean> { return (await this.broker.reconcileStatus(machineId)).state === 'ready' }

  async openSftp(machineId: MachineId, signal?: AbortSignal): Promise<SftpChannel> {
    const { channel, release } = await this.open(machineId, { kind: 'subsystem', name: 'sftp' }, signal)
    channel.stderr.resume()
    const closed = new Promise<{ refused: boolean; detail: string }>(resolve => { channel.once('close', () => resolve({ refused: false, detail: '' })) })
    void closed.then(release)
    return { readable: channel, writable: channel, closed, close: () => { channel.close() } }
  }

  async openShell(machineId: MachineId, { command, cols, rows }: ShellRequest, signal?: AbortSignal): Promise<ShellChannel> {
    const { channel, release } = await this.open(machineId, { kind: 'terminal', cols, rows, ...(command === undefined ? {} : { command }) }, signal)
    channel.stderr.resume()
    channel.on('error', () => undefined)
    let closing = false, giveUp = (): void => undefined
    const done = new Promise<{ exitCode: number | null; signal?: string }>((resolve, reject) => {
      giveUp = () => { resolve({ exitCode: null }) }
      channel.once('exit', (code: number | null, name?: string) => resolve({ exitCode: code, ...(name === undefined || name === null ? {} : { signal: name }) }))
      channel.once('close', () => {
        if (closing) resolve({ exitCode: null })
        else reject(new MachineIoError('transport', 'The Machine connection was lost. The shell may still be running there.'))
      })
    })
    void done.then(release, release)
    return {
      output: channel, done, confirmed: true,
      write: async data => await new Promise<void>((resolve, reject) => {
        channel.write(data, error => { if (error) reject(new MachineIoError('transport', 'The remote shell no longer accepts input.', { cause: error })); else resolve() })
      }),
      resize: async (nextCols, nextRows) => { channel.setWindow(nextRows, nextCols, 0, 0) },
      close: async () => {
        closing = true
        channel.close()
        // The close event waits for unread output, which nobody wants now.
        channel.resume()
        const timer = setTimeout(giveUp, CLOSE_GRACE_MS)
        await done.catch(() => undefined)
        clearTimeout(timer)
      },
    }
  }

  private async open(machineId: MachineId, session: Parameters<NativeBroker['openSession']>[2], signal?: AbortSignal): Promise<{ readonly channel: ClientChannel; release(): Promise<void> }> {
    const { lease, release } = await leaseChannel(this.broker, machineId)
    try { return { channel: await this.broker.openSession(lease, OWNER, session, signal), release } } catch (error) {
      await release()
      if (error instanceof SshConnectionError) throw new MachineIoError('not-connected', 'This Machine is not connected. Sign in to it first.', { cause: error })
      if (signal?.aborted === true) throw new MachineIoError('aborted', 'The operation was cancelled.', { cause: error })
      if (session.kind === 'subsystem' && error instanceof Error && /subsystem/iu.test(error.message)) throw new MachineIoError('unsupported', 'The Machine does not offer SFTP.', { cause: error })
      throw new ChannelRefusedError('The Machine refused another session.', { cause: error })
    }
  }
}
