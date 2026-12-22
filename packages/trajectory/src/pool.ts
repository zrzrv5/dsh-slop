import { Worker } from 'node:worker_threads'
import { unpackError } from './errors.ts'
import type { ClosestPair } from './closest-pair.ts'
import type { DecodedFrame } from './frame.ts'
import type { ClosestRequest, DecodeReply, DecodeRequest } from './protocol.ts'
import { NewestFirst } from './tasks.ts'

/** `worker` is built next to this file as one file without imports, so it also runs from an installed package. */
export function startWorker(): Worker {
  const name = import.meta.url.endsWith('.ts') ? 'worker.ts' : 'worker.mjs'
  // Loader flags of the Host process do not apply to it.
  return new Worker(new URL(name, import.meta.url), { execArgv: [], name: 'dsh-slop-trajectory' })
}

const IDLE_MS = 30_000

/** Decodes and measures frames on a few threads. Threads start when needed, end when idle, and never keep the process alive on their own. */
export class DecodePool {
  private readonly turn: NewestFirst
  private readonly idle: { readonly worker: Worker; readonly timer: NodeJS.Timeout }[] = []
  constructor(size: number) { this.turn = new NewestFirst(size) }

  async decode(request: DecodeRequest, signal: AbortSignal): Promise<DecodedFrame> {
    return (await this.run(request, signal) as Extract<DecodeReply, { kind: 'frame' }>).frame
  }

  async closest(request: ClosestRequest, signal: AbortSignal): Promise<ClosestPair | undefined> {
    return (await this.run(request, signal) as Extract<DecodeReply, { kind: 'closest' }>).pair
  }

  private run(request: DecodeRequest | ClosestRequest, signal: AbortSignal): Promise<DecodeReply> {
    return this.turn.run(signal, async () => {
      const rested = this.idle.pop()
      clearTimeout(rested?.timer)
      const worker = rested?.worker ?? startWorker()
      worker.ref()
      let reply: DecodeReply
      try {
        reply = await ask(worker, request)
      } catch (error) {
        void worker.terminate()
        throw error
      }
      worker.unref()
      const entry = { worker, timer: setTimeout(() => { this.idle.splice(this.idle.indexOf(entry), 1); void worker.terminate() }, IDLE_MS).unref() }
      this.idle.push(entry)
      if (reply.kind === 'failed') throw unpackError(reply.error)
      return reply
    })
  }

  async close(): Promise<void> {
    await Promise.all(this.idle.splice(0).map(({ worker, timer }) => { clearTimeout(timer); return worker.terminate() }))
  }
}

function ask(worker: Worker, request: DecodeRequest | ClosestRequest): Promise<DecodeReply> {
  return new Promise((resolve, reject) => {
    const settle = (action: () => void): void => {
      worker.off('message', onMessage).off('error', onError).off('exit', onExit)
      action()
    }
    const onMessage = (reply: DecodeReply): void => { settle(() => { resolve(reply) }) }
    const onError = (error: unknown): void => { settle(() => { reject(error as Error) }) }
    const onExit = (code: number): void => { settle(() => { reject(new Error(`The trajectory worker stopped with code ${code}`)) }) }
    worker.on('message', onMessage).on('error', onError).on('exit', onExit)
    worker.postMessage(request)
  })
}
