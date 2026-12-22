import { randomUUID } from 'node:crypto'
import { machineIdSchema, type MachineId } from '@dsh-slop/core'
import { MachineIoError, type MachineIoErrorCode, type MachineTerminal, type MachineTerminals } from '@dsh-slop/workbench-contract'
import { sshDiagnostic } from '../ssh-diagnostic.ts'
import { abortable, throwIfAborted } from './abort.ts'
import { ChannelRefusedError, type MachineChannels, type ShellChannel } from './channels.ts'
import { toMachineIoError } from './errors.ts'
import { SESSION_REFUSED } from './openssh-channels.ts'
import { displayPath, remotePathBytes } from './remote-path.ts'

/** Printed by the start command once the directory is entered. Terminals ignore this private sequence. */
const STARTED = Buffer.from('\u001b]5379;dsh-slop-started\u0007')
const MAX_STARTUP_BYTES = 256 * 1024
const DIRECTORY_FAILURES = new Map<number | null, readonly [MachineIoErrorCode, string]>([
  [91, ['not-found', 'does not exist']],
  [92, ['not-a-directory', 'is not a directory']],
  [93, ['permission-denied', 'may not be entered by this account']],
])

export interface MachineTerminalsOptions {
  /** Free unused SFTP sessions after a refusal. Returns whether any was freed. */
  readonly makeRoom?: (machineId: MachineId) => boolean
  /** Without output or an exit for this long, a login shell counts as started. */
  readonly quietStartMs?: number
  /** Limit for entering `cwd`, including the account's startup files. */
  readonly startTimeoutMs?: number
}

/**
 * Remote command that enters `cwd` and becomes the account's login shell.
 *
 * The account's shell (sh, csh, fish, ...) parses this first, so the path is not quoted
 * for any of them: every byte outside a safe set is an octal escape inside one
 * single-quoted `sh` script without `'` or `!`. The trailing `x` keeps final newlines
 * that command substitution would drop.
 */
export function loginShellIn(cwd: string): string {
  const encoded = [...remotePathBytes(cwd)].map(byte => /[\w/.,:=@+-]/u.test(String.fromCharCode(byte)) && byte < 0x80 ? String.fromCharCode(byte) : `\\${byte.toString(8).padStart(3, '0')}`).join('')
  const started = [...STARTED].map(byte => `\\${byte.toString(8).padStart(3, '0')}`).join('')
  const script = `d=$(printf "${encoded}x"); d=\${d%x}; cd -- "$d" 2>/dev/null || { [ -e "$d" ] || exit 91; [ -d "$d" ] || exit 92; exit 93; }; printf "${started}"; exec "\${SHELL:-/bin/sh}" -l`
  return `exec /bin/sh -c '${script}'`
}

export class ChannelMachineTerminals implements MachineTerminals {
  private readonly open_ = new Set<ShellChannel>()
  private closed = false

  constructor(private readonly channels: MachineChannels, private readonly options: MachineTerminalsOptions = {}) {}

  async open(request: Parameters<MachineTerminals['open']>[0]): Promise<MachineTerminal> {
    const { cwd, signal } = request
    const parsed = machineIdSchema.safeParse(request.machineId)
    if (!parsed.success || this.closed) throw new MachineIoError('not-connected', 'There is no such Machine.')
    const shell = { cols: dimension(request.cols), rows: dimension(request.rows), ...(cwd === undefined ? {} : { command: loginShellIn(cwd) }) }
    for (let attempt = 0; ; attempt++) {
      throwIfAborted(signal)
      try { return await this.start(await this.channels.openShell(parsed.data, shell, signal), cwd, signal) } catch (error) {
        if (error instanceof ChannelRefusedError && attempt === 0 && this.options.makeRoom?.(parsed.data) === true) {
          // The server frees a session only after it sees the channel close.
          await abortable(new Promise(resolve => { setTimeout(resolve, 500) }), signal)
          continue
        }
        throw toMachineIoError(error, cwd ?? '/', { code: 'transport', message: 'The Machine did not start a shell.' })
      }
    }
  }

  async close(): Promise<void> {
    this.closed = true
    await Promise.allSettled([...this.open_].map(async channel => await channel.close()))
  }

  /** Wait until the shell runs, so a failed start rejects instead of printing into a terminal. */
  private async start(channel: ShellChannel, cwd: string | undefined, signal?: AbortSignal): Promise<MachineTerminal> {
    channel.done.catch(() => undefined)
    this.open_.add(channel)
    const forget = (): void => { this.open_.delete(channel) }
    void channel.done.then(forget, forget)
    const iterator = (channel.output.iterator({ destroyOnReturn: false }) as AsyncIterator<Buffer | string>)
    const pull = async (): Promise<Buffer | undefined> => {
      try { const next = await iterator.next(); return next.done === true ? undefined : Buffer.from(next.value as Buffer) } catch { return undefined } // `done` reports the failure.
    }
    let pending = pull()
    let early: Buffer = Buffer.alloc(0)
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      if (!channel.confirmed || cwd !== undefined) {
        const quiet = new Promise<'quiet'>(resolve => { timer = setTimeout(() => resolve('quiet'), cwd === undefined ? this.options.quietStartMs ?? 5_000 : this.options.startTimeoutMs ?? 30_000) })
        while (true) {
          const next = await abortable(Promise.race([pending, quiet]), signal)
          if (next === undefined) { await this.explainEarlyExit(channel, early, cwd); break }
          if (next === 'quiet') {
            const reason = await channel.silenceReason?.()
            if (reason !== undefined || cwd !== undefined) throw new MachineIoError('transport', reason ?? 'The Machine did not start a shell in time. Its startup files may be waiting for input.')
            break
          }
          early = Buffer.concat([early, next])
          pending = pull()
          if (cwd === undefined) {
            if (!looksLikeClientFailure(early)) break
          } else {
            const marker = early.indexOf(STARTED)
            if (marker >= 0) { early = Buffer.concat([early.subarray(0, marker), early.subarray(marker + STARTED.length)]); break }
            if (early.length > MAX_STARTUP_BYTES) throw new MachineIoError('transport', 'The Machine printed too much before starting a shell.')
          }
        }
      }
    } catch (error) {
      await channel.close().catch(() => undefined)
      throw error
    } finally { clearTimeout(timer) }

    const output = async function* (): AsyncGenerator<Uint8Array, void, void> {
      try {
        if (early.length > 0) yield new Uint8Array(early)
        for (let chunk = await pending; chunk !== undefined; chunk = await pull()) yield new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
      } finally { channel.output.resume() }
    }
    return {
      id: randomUUID(), output: output(), done: channel.done,
      write: async data => { await guard(channel.write(data)) },
      resize: async (cols, rows) => { await guard(channel.resize(dimension(cols), dimension(rows))) },
      close: async () => { await guard(channel.close()) },
    }
  }

  private async explainEarlyExit(channel: ShellChannel, early: Buffer, cwd: string | undefined): Promise<void> {
    const { exitCode } = await channel.done
    const failure = DIRECTORY_FAILURES.get(exitCode)
    if (cwd !== undefined && failure !== undefined) throw new MachineIoError(failure[0], `${displayPath(cwd)} ${failure[1]}.`)
    const text = early.toString('utf8')
    if (SESSION_REFUSED.test(text)) throw new ChannelRefusedError('The Machine refused another session.')
    if (cwd !== undefined || looksLikeClientFailure(early) || (exitCode === 255 && early.length === 0)) throw new MachineIoError('transport', `The Machine did not start a shell. ${sshDiagnostic(text) ?? ''}`.trim())
    // A shell that printed something and ended at once did start.
  }
}

function looksLikeClientFailure(early: Buffer): boolean {
  return /^(?:mux_client_|control ?socket|ssh: |connection (?:closed|reset|to )|kex_exchange)/iu.test(early.toString('latin1'))
}

function dimension(value: number): number {
  return Number.isFinite(value) ? Math.min(Math.max(1, Math.trunc(value)), 1000) : 80
}

async function guard(work: Promise<void>): Promise<void> {
  try { await work } catch (error) { throw toMachineIoError(error, '/', { code: 'transport', message: 'The remote shell has ended.' }) }
}
