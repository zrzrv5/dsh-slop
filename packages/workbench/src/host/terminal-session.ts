import type { MachineTerminal, MachineTerminals } from '@dsh-slop/workbench-contract'
import type { Hello } from '../launcher/frames.ts'

export interface TerminalTarget {
  readonly machineId: string
  readonly machineName: string
  readonly cwd?: string
}

/** The launcher's side of one connection. */
export interface TerminalPeer {
  /** Resolves once the launcher can take more. */
  write(data: Uint8Array | string): Promise<void>
  exit(code: number): void
}

export interface TerminalHost {
  /** Absent while the Machine component is off. */
  terminals(): MachineTerminals | undefined
  /** Machines with a ready connection. */
  connected(): Promise<readonly { readonly id: string; readonly name: string }[]>
  /** Reserve one of the Machine's terminal places, or return undefined when all are taken. */
  reserve(machineId: string): (() => void) | undefined
}

export const MAX_TERMINALS_PER_MACHINE = 4

const CTRL_C = 0x03
const CTRL_D = 0x04
const ENTER = 0x0d
const BACKSPACE = 0x7f

const dim = (text: string): string => `\u001b[2m${text}\u001b[22m`
const line = (text = ''): string => `${text}\r\n`
/** Names come from the person's own Machines, but must not drive the terminal. */
// oxlint-disable-next-line no-control-regex -- Removing control characters is the point.
const plain = (text: string): string => text.replaceAll(/[\u0000-\u001f\u007f-\u009f]/gu, ' ')
const message = (error: unknown): string => error instanceof Error ? plain(error.message) : 'The terminal could not be opened.'
const isAborted = (error: unknown): boolean => error instanceof Error && 'code' in error && error.code === 'aborted'

/**
 * One launcher: choose a Machine if none is pending, then join its shell.
 * After a failure or a lost connection, Enter tries again and Ctrl-C leaves. It never signs in.
 */
export class TerminalSession {
  private size: { cols: number; rows: number }
  private readonly lifetime = new AbortController()
  private terminal: MachineTerminal | undefined
  /** Keys typed while no shell is attached. */
  private keys: number[] = []
  private wake: (() => void) | undefined
  /** Typed while the shell starts, so nothing is lost. */
  private early: Buffer[] | undefined

  constructor(private readonly host: TerminalHost, private readonly peer: TerminalPeer, hello: Pick<Hello, 'cols' | 'rows'>) {
    this.size = { cols: hello.cols, rows: hello.rows }
  }

  async run(pending: TerminalTarget | undefined): Promise<void> {
    try {
      const target = pending ?? await this.choose()
      if (target === undefined) { this.peer.exit(0); return }
      this.peer.exit(await this.attach(target))
    } catch (error) {
      if (this.lifetime.signal.aborted) return
      await this.peer.write(line(message(error)))
      this.peer.exit(1)
    }
  }

  async input(data: Buffer): Promise<void> {
    if (this.terminal !== undefined) { await this.terminal.write(data).catch(() => undefined); return } // `done` reports the loss.
    if (this.early !== undefined) {
      if (data.includes(CTRL_C)) { this.lifetime.abort(); this.peer.exit(130) } else this.early.push(Buffer.from(data))
      return
    }
    this.keys.push(...data)
    this.wake?.()
  }

  async resize(cols: number, rows: number): Promise<void> {
    this.size = { cols, rows }
    await this.terminal?.resize(cols, rows).catch(() => undefined)
  }

  /** The launcher is gone. */
  close(): void {
    this.lifetime.abort()
    this.wake?.()
    void this.terminal?.close().catch(() => undefined)
  }

  /** The Machine component went away and took the shell with it. */
  async machineOff(): Promise<void> {
    if (this.lifetime.signal.aborted) return
    this.lifetime.abort()
    this.wake?.()
    await this.peer.write(line() + line('Machine was turned off, so this terminal has ended.'))
    this.peer.exit(1)
  }

  private async key(): Promise<number> {
    while (this.keys.length === 0) {
      this.lifetime.signal.throwIfAborted()
      await new Promise<void>(resolve => { this.wake = resolve })
      this.wake = undefined
    }
    this.lifetime.signal.throwIfAborted()
    return this.keys.shift()!
  }

  /** Wait for Enter. Returns false when the person leaves instead. */
  private async enter(hint: string): Promise<boolean> {
    this.keys = []
    await this.peer.write(line(dim(hint)))
    for (;;) {
      const key = await this.key()
      if (key === ENTER) return true
      if (key === CTRL_C || key === CTRL_D) return false
    }
  }

  private async choose(): Promise<TerminalTarget | undefined> {
    for (;;) {
      if (this.host.terminals() === undefined) {
        await this.peer.write(line('Machine is off. Turn it on in DSH’s plugin settings.'))
        if (!await this.enter('Enter to look again · Ctrl-C to leave')) return undefined
        continue
      }
      const machines = await this.host.connected()
      if (machines.length === 0) {
        await this.peer.write(line('No Machine is connected. Connect one from the Machine files tab or in Chat.'))
        if (!await this.enter('Enter to look again · Ctrl-C to leave')) return undefined
        continue
      }
      await this.peer.write(line('Connected Machines') + machines.map((machine, index) => line(`  ${index + 1}  ${plain(machine.name)}`)).join(''))
      const number = await this.number(machines.length)
      if (number === undefined) return undefined
      const machine = machines[number - 1]
      if (machine !== undefined) return { machineId: machine.id, machineName: machine.name }
    }
  }

  /** Read a number up to `count`; 0 means that it was not one. */
  private async number(count: number): Promise<number | undefined> {
    await this.peer.write(count === 1 ? 'Number [1]: ' : `Number [1–${count}]: `)
    let text = ''
    for (;;) {
      const key = await this.key()
      if (key === CTRL_C || key === CTRL_D) { await this.peer.write(line()); return undefined }
      if (key === ENTER) {
        await this.peer.write(line())
        const number = text === '' && count === 1 ? 1 : Number(text)
        return Number.isInteger(number) && number >= 1 && number <= count ? number : 0
      }
      if (key === BACKSPACE && text !== '') { text = text.slice(0, -1); await this.peer.write('\b \b') }
      if (key >= 0x30 && key <= 0x39 && text.length < 4) { text += String.fromCharCode(key); await this.peer.write(String.fromCharCode(key)) }
    }
  }

  private async attach(target: TerminalTarget): Promise<number> {
    const name = plain(target.machineName)
    for (;;) {
      const outcome = await this.once(target, name)
      if (outcome.code !== undefined) return outcome.code
      if (!await this.enter(outcome.hint)) return 1
    }
  }

  private async once(target: TerminalTarget, name: string): Promise<{ readonly code: number } | { readonly code?: undefined; readonly hint: string }> {
    const terminals = this.host.terminals()
    const retry = { hint: 'Enter to try again · Ctrl-C to leave' }
    if (terminals === undefined) { await this.peer.write(line('Machine is off. Turn it on in DSH’s plugin settings.')); return retry }
    const release = this.host.reserve(target.machineId)
    if (release === undefined) {
      await this.peer.write(line(`${MAX_TERMINALS_PER_MACHINE} terminals are already open on ${name}. Close one first.`))
      return retry
    }
    try {
      await this.peer.write(dim(`Opening ${name}…`))
      this.early = []
      const size = this.size
      try {
        this.terminal = await terminals.open({ machineId: target.machineId, ...size, ...(target.cwd === undefined ? {} : { cwd: target.cwd }), signal: this.lifetime.signal })
      } catch (error) {
        if (this.lifetime.signal.aborted || isAborted(error)) return { code: 130 }
        await this.peer.write(`\r\u001b[K${line(await this.explain(error, name))}`)
        return retry
      } finally { if (this.terminal === undefined) this.early = undefined }
      const terminal = this.terminal
      if (this.lifetime.signal.aborted) { await terminal.close().catch(() => undefined); return { code: 130 } }
      await this.peer.write('\r\u001b[K')
      const typed = this.early ?? []
      this.early = undefined
      if (size !== this.size) await terminal.resize(this.size.cols, this.size.rows).catch(() => undefined)
      for (const data of typed) await terminal.write(data).catch(() => undefined)
      const ended = terminal.done.then(result => ({ result }), (error: unknown) => ({ error }))
      for await (const chunk of terminal.output) await this.peer.write(chunk)
      const outcome = await ended
      this.terminal = undefined
      if (this.lifetime.signal.aborted) return { code: 1 }
      if ('result' in outcome) return { code: outcome.result.exitCode ?? 1 }
      // Leave full-screen programs, mouse reporting and hidden cursors behind.
      // Saving the cursor first keeps it in place when no full-screen program was open.
      await this.peer.write(`\u001b7\u001b[?1049l\u001b[?1000;1002;1003;1006l\u001b[?2004l\u001b[?25h\u001b[0m${line()}${line(`The connection to ${name} was lost.`)}`)
      return { hint: 'Enter to reopen the shell · Ctrl-C to leave' }
    } finally { this.terminal = undefined; release() }
  }

  private async explain(error: unknown, name: string): Promise<string> {
    const code = error instanceof Error && 'code' in error ? error.code : undefined
    if (code === 'not-connected') return `${name} is not connected. Sign in from the Machine files tab or in Chat.`
    if (code === 'busy') return `${name} is connected but allows no further session right now. Close a terminal, or wait.`
    return message(error)
  }
}
