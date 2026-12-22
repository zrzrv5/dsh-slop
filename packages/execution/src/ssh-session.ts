import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'

export class SshConnectionError extends Error {
  constructor(readonly code: 'HOST_KEY_REQUIRED' | 'HOST_KEY_CHANGED' | 'AUTH_REQUIRED' | 'CONNECTION_UNAVAILABLE', message: string) { super(message) }
}

/** The connection is healthy, but its server allows no further session. Nothing was started. */
export class SessionLimitError extends SshConnectionError {
  constructor() {
    super('CONNECTION_UNAVAILABLE', 'The Machine is connected, but its server allows no further session on this connection right now. Nothing was started there. Close a terminal or wait for a running command to finish, then retry. A new sign-in is not needed.')
  }
}

/** Waits after a refusal, about ten seconds in all. A server frees a session only after it sees the old channel close. */
const REFUSAL_RETRY_MS = [200, 400, 800, 1200, 1600, 2000, 2000, 2000]

/** Bounds repeated attempts at a refused session by count, deadline and cancellation. */
export class SessionRetry {
  private refusals = 0
  constructor(private readonly deadline: number, private readonly signal?: AbortSignal) {}

  /** Return when another attempt is due, or throw {@link SessionLimitError}. */
  async wait(): Promise<void> {
    const base = REFUSAL_RETRY_MS[this.refusals++]
    if (base === undefined) throw new SessionLimitError()
    // Commands refused together must not keep colliding.
    const milliseconds = base * (0.75 + Math.random() / 2)
    if (Date.now() + milliseconds >= this.deadline) throw new SessionLimitError()
    try { await delay(milliseconds, undefined, this.signal === undefined ? {} : { signal: this.signal }) } catch (error) {
      this.signal?.throwIfAborted()
      throw error
    }
  }
}

/**
 * What became of a session requested through a shared master:
 * - `opened`: the server gave a session, so the command may have run.
 * - `refused`: the server gave none, so nothing ran.
 * - `no-master`: no master answered, so nothing ran.
 * - `uncertain`: the master failed during the request, so the command may have run.
 */
export type SessionOutcome = 'opened' | 'refused' | 'no-master' | 'uncertain'

/**
 * Keeps an OpenSSH client on its shared master. Without a session the client would log in
 * directly; these options replace that route with a proxy that prints one line and ends.
 *
 * The line is also the evidence. The client starts the proxy only after it got no session,
 * and the random id never leaves this computer, so remote output cannot imitate it.
 * The client reports a refusal immediately before.
 */
export class MasterOnlySession {
  private readonly line = `DSH-SLOP: a separate login was prevented, id ${randomUUID()}`
  readonly proxyCommand = `/bin/sh -c 'echo ${this.line} >&2'`
  /** Placed first, because OpenSSH keeps the first value. ControlPersist would silence the proxy. */
  readonly argv: readonly string[] = ['-o', `ProxyCommand=${this.proxyCommand}`, '-o', 'ControlPersist=no', '-o', 'LogLevel=ERROR']

  outcome(diagnostics: string): SessionOutcome {
    const end = diagnostics.indexOf(this.line)
    if (end < 0) return 'opened'
    const before = diagnostics.slice(0, end)
    if (/session open refused by peer[\r\n]+$/iu.test(before)) return 'refused'
    return /mux|multiplex|master/iu.test(before) ? 'uncertain' : 'no-master'
  }
}
