/** How much work the renderer may do. A choice about this device, so it stays in this browser and holds for every viewer and figure. */
import type { Quality } from '@dsh-slop/workbench-contract'
import { useSyncExternalStore } from 'react'

export const QUALITIES: readonly Quality[] = ['auto', 'high', 'fast']
const KEY = 'dsh-slop.trajectory.quality'
const listeners = new Set<() => void>()
const parse = (value: string | null): Quality => QUALITIES.find(quality => quality === value) ?? 'auto'

function load(): Quality {
  try { return parse(localStorage.getItem(KEY)) } catch { return 'auto' }
}

let current: Quality | undefined

function change(quality: Quality): void {
  if (quality === current) return
  current = quality
  for (const listener of listeners) listener()
}

export function setQuality(quality: Quality): void {
  try { localStorage.setItem(KEY, quality) } catch { /* Full or blocked storage: the choice lasts until the page closes. */ }
  change(quality)
}

/** Another tab of this browser changed it. */
const onStorage = (event: StorageEvent): void => {
  if (event.key === KEY) change(parse(event.newValue))
  else if (event.key === null) change('auto')
}

let listening = false
function subscribe(listener: () => void): () => void {
  // Once for the life of the page, so a viewer that opens later knows of a change made meanwhile.
  if (!listening) addEventListener('storage', onStorage)
  listening = true
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export const useQuality = (): Quality => useSyncExternalStore(subscribe, () => current ??= load(), () => 'auto')
