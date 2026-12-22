/** Small scheduling pieces: newest-first limits, shared work with cancellation, and a byte-bounded cache. */

/** Lets `limit` holders in at a time and always admits the newest waiter first, so a new seek overtakes older ones. */
export class NewestFirst {
  private free: number
  private readonly waiting: (() => void)[] = []
  constructor(limit: number) { this.free = limit }

  async run<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
    if (this.free > 0) this.free--
    else {
      await new Promise<void>((resolve, reject) => {
        const admit = (): void => { signal.removeEventListener('abort', leave); resolve() }
        const leave = (): void => { this.waiting.splice(this.waiting.indexOf(admit), 1); reject(signal.reason as Error) }
        signal.throwIfAborted()
        signal.addEventListener('abort', leave, { once: true })
        this.waiting.push(admit)
      })
    }
    try {
      signal.throwIfAborted()
      return await work()
    } finally {
      // The place passes straight to the next waiter.
      const next = this.waiting.pop()
      if (next === undefined) this.free++
      else next()
    }
  }
}

/** Gives concurrent callers with the same key one piece of work, cancelled only when all of them have given up. */
export class SharedWork<K, V> {
  private readonly active = new Map<K, { readonly result: Promise<V>; readonly controller: AbortController; users: number }>()

  async run(key: K, signal: AbortSignal | undefined, start: (signal: AbortSignal) => Promise<V>): Promise<V> {
    signal?.throwIfAborted()
    let entry = this.active.get(key)
    if (entry === undefined) {
      const controller = new AbortController(), result = start(controller.signal)
      const created = entry = { result, controller, users: 0 }
      this.active.set(key, created)
      const forget = (): void => { if (this.active.get(key) === created) this.active.delete(key) }
      result.then(forget, forget)
    }
    const { result, controller } = entry, shared = entry
    shared.users++
    let abort: (() => void) | undefined
    try {
      return signal === undefined ? await result : await Promise.race([result, new Promise<never>((_, reject) => {
        abort = () => { reject(signal.reason as Error) }
        signal.addEventListener('abort', abort, { once: true })
      })])
    } finally {
      if (abort !== undefined) signal?.removeEventListener('abort', abort)
      if (--shared.users === 0) {
        if (this.active.get(key) === shared) this.active.delete(key)
        controller.abort(signal?.reason)
      }
    }
  }
}

/** Least recently used values whose total size stays within `limit` bytes. */
export class ByteCache<V> {
  private readonly entries = new Map<string, { readonly value: V; readonly bytes: number }>()
  private readonly limit: number
  private total = 0
  constructor(limit: number) { this.limit = limit }

  get bytes(): number { return this.total }

  get(key: string): V | undefined {
    const entry = this.entries.get(key)
    if (entry === undefined) return undefined
    this.entries.delete(key)
    this.entries.set(key, entry)
    return entry.value
  }

  set(key: string, value: V, bytes: number): void {
    this.delete(key)
    if (bytes > this.limit) return
    this.entries.set(key, { value, bytes })
    this.total += bytes
    for (const oldest of this.entries.keys()) {
      if (this.total <= this.limit) break
      this.delete(oldest)
    }
  }

  delete(key: string): void {
    this.total -= this.entries.get(key)?.bytes ?? 0
    this.entries.delete(key)
  }

  deletePrefix(prefix: string): void {
    for (const key of this.entries.keys()) if (key.startsWith(prefix)) this.delete(key)
  }
}
