import { useSyncExternalStore } from 'react'

/** The smallest observable value: controllers publish whole snapshots, components read them. */
export class Store<T> {
  private readonly listeners = new Set<() => void>()
  constructor(private value: T) {}

  readonly getSnapshot = (): T => this.value
  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  set(value: T): void {
    if (value === this.value) return
    this.value = value
    for (const listener of this.listeners) listener()
  }

  patch(change: Partial<T>): void { this.set({ ...this.value, ...change }) }
}

export function useStore<T>(store: Store<T>): T {
  return useSyncExternalStore(store.subscribe, store.getSnapshot)
}
