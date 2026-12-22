import { StringDecoder } from 'node:string_decoder'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { LOCAL_OWNER_PRINCIPAL_ID as OWNER, type ConnectionLeaseId, type MachineId } from '@dsh-slop/core'
import { darwinTerminalStartupProbe, TERMINAL_HELPER_BLOCKED_MESSAGE } from '@dsh-slop/operations'
import { MachineIoError } from '@dsh-slop/workbench-contract'
import { sshDiagnostic } from '../ssh-diagnostic.ts'
import type { OpenSshBroker } from '../ssh-broker.ts'
import { abortedError, throwIfAborted } from './abort.ts'
import type { ChannelEnd, MachineChannels, SftpChannel, ShellChannel, ShellRequest } from './channels.ts'
import { leaseChannel } from './channel-lease.ts'

/** What the OpenSSH client prints when the server allows no further session. */
export const SESSION_REFUSED = /session open refused by peer/iu

export interface OpenSshChannelsOptions {
  readonly broker: Pick<OpenSshBroker, 'leaseReady' | 'renewReadyLease' | 'currentIdentity' | 'reconcileStatus' | 'status' | 'release' | 'sessionArgv'>
  readonly subprocess: Pick<SubprocessRuntime, 'spawn' | 'spawnTerminal'>
  readonly cwd: string
  readonly prepareCommand?: (argv: readonly string[]) => Promise<readonly string[]>
}

/** Sessions on the app-owned OpenSSH master: a piped client for SFTP, a local terminal for shells. */
export class OpenSshChannels implements MachineChannels {
  constructor(private readonly options: OpenSshChannelsOptions) {}

  async identity(machineId: MachineId): Promise<string | undefined> { return await this.options.broker.currentIdentity(machineId) }
  async isReady(machineId: MachineId): Promise<boolean> { return (await this.options.broker.reconcileStatus(machineId)).state === 'ready' }

  async openSftp(machineId: MachineId, signal?: AbortSignal): Promise<SftpChannel> {
    const { lease, release } = await leaseChannel(this.options.broker, machineId)
    try {
      const argv = await this.argv(lease, { kind: 'subsystem', name: 'sftp' })
      throwIfAborted(signal)
      const process = this.options.subprocess.spawn({ argv, cwd: this.options.cwd, graceMs: 2_000, stdio: { stdin: 'pipe', stdout: 'pipe', stderr: { maxBytes: 8_192 } } })
      const { stdin, stdout } = process
      if (stdin === undefined || stdout === undefined) { process.terminate(); throw new Error('The SFTP process has no pipes') }
      const closed = process.done.then((): ChannelEnd => {
        const text = process.collected.stderr?.readFrom(0).text ?? ''
        return { refused: SESSION_REFUSED.test(text), detail: sshDiagnostic(text) ?? '' }
      }, (): ChannelEnd => ({ refused: false, detail: 'The local OpenSSH client could not run.' }))
      void closed.then(release)
      return { readable: stdout, writable: stdin, closed, close: () => { stdin.end(); process.terminate() } }
    } catch (error) { await release(); throw error }
  }

  async openShell(machineId: MachineId, { command, cols, rows }: ShellRequest, signal?: AbortSignal): Promise<ShellChannel> {
    const { lease, release } = await leaseChannel(this.options.broker, machineId)
    try {
      const argv = await this.argv(lease, { kind: 'terminal', ...(command === undefined ? {} : { command }) })
      throwIfAborted(signal)
      const terminal = await this.options.subprocess.spawnTerminal({ argv, cwd: this.options.cwd, cols, rows, terminalType: 'xterm-256color', graceMs: 2_000 })
      if (signal?.aborted === true) { await terminal.terminate(); throw abortedError(signal) }
      let closing = false
      const done = terminal.done.then(async ({ exitCode }) => {
        if (closing) return { exitCode: null }
        // OpenSSH uses 255 for its own failures, for a remote signal and for `exit 255`.
        if ((exitCode === null || exitCode === 255) && !await this.isReady(machineId)) throw new MachineIoError('transport', 'The Machine connection was lost. The shell may still be running there.')
        return { exitCode }
      }, (error: unknown) => {
        if (closing) return { exitCode: null }
        throw new MachineIoError('transport', 'The local terminal for this Machine failed.', { cause: error })
      })
      void done.then(release, release)
      const decoder = new StringDecoder('utf8')
      return {
        output: terminal.output, done, confirmed: false,
        // The local terminal accepts text, so a character split across writes waits for its rest.
        write: async data => { const text = decoder.write(Buffer.from(data.buffer, data.byteOffset, data.byteLength)); if (text !== '') await terminal.write(text) },
        resize: async (nextCols, nextRows) => { await terminal.resize(nextCols, nextRows) },
        close: async () => { closing = true; await terminal.terminate() },
        ...(process.platform === 'darwin' ? { silenceReason: async () => await darwinTerminalStartupProbe(terminal.pid) === 'blocked' ? TERMINAL_HELPER_BLOCKED_MESSAGE : undefined } : {}),
      }
    } catch (error) { await release(); throw error }
  }

  private async argv(lease: ConnectionLeaseId, session: Parameters<OpenSshBroker['sessionArgv']>[2]): Promise<readonly string[]> {
    const argv = this.options.broker.sessionArgv(lease, OWNER, session)
    return await this.options.prepareCommand?.(argv) ?? argv
  }
}
