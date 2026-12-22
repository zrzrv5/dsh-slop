import { useEffect, useState, useSyncExternalStore, type RefObject } from 'react'
import type { PlayerSnapshot, TrajectoryPlayer } from './player.ts'
import type { Theme } from './state.ts'

/** One value from the player; the component renders again only when that value changes. */
export function usePlayer<T>(player: TrajectoryPlayer, select: (snapshot: PlayerSnapshot) => T): T {
  const read = (): T => select(player.getSnapshot())
  return useSyncExternalStore(player.subscribe, read, read)
}

export interface Size { readonly width: number; readonly height: number }

export function useSize(ref: RefObject<HTMLElement | null>): Size | undefined {
  const [size, setSize] = useState<Size>()
  useEffect(() => {
    const element = ref.current
    if (element === null) return
    const read = (): void => {
      const width = element.clientWidth, height = element.clientHeight
      setSize(previous => previous?.width === width && previous.height === height ? previous : { width, height })
    }
    read()
    const observer = new ResizeObserver(read)
    observer.observe(element)
    return () => { observer.disconnect() }
  }, [ref])
  return size
}

/** Follows DSH's theme, or the system's outside DSH, unless the caller decides. */
export function useTheme(theme: Theme | undefined): Theme {
  const detected = useSyncExternalStore(subscribeTheme, detectTheme, () => 'light' as const)
  return theme ?? detected
}

const darkQuery = (): MediaQueryList | undefined => typeof matchMedia === 'function' ? matchMedia('(prefers-color-scheme: dark)') : undefined

function detectTheme(): Theme {
  if (document.body.hasAttribute('data-ds-dark-theme')) return 'dark'
  const inDsh = getComputedStyle(document.body).getPropertyValue('--dsw-alias-bg-base').trim() !== ''
  return !inDsh && darkQuery()?.matches === true ? 'dark' : 'light'
}

function subscribeTheme(listener: () => void): () => void {
  const observer = new MutationObserver(listener), query = darkQuery()
  observer.observe(document.body, { attributes: true, attributeFilter: ['data-ds-dark-theme'] })
  query?.addEventListener('change', listener)
  return () => { observer.disconnect(); query?.removeEventListener('change', listener) }
}
