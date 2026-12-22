import type { TrajectoryClient } from '@dsh-slop/workbench-contract'
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type RefObject } from 'react'
import { TrajectoryPlayer, type PlayerOptions, type PlayerSnapshot } from './player.ts'
import type { Theme } from './state.ts'

/** One value from the player; the component renders again only when that value changes. */
export function usePlayer<T>(player: TrajectoryPlayer, select: (snapshot: PlayerSnapshot) => T): T {
  const read = (): T => select(player.getSnapshot())
  return useSyncExternalStore(player.subscribe, read, read)
}

/**
 * A player for `client`, or none without one. When another client takes its place, for example because the run has written more,
 * the new player goes on from the same frame. The old one is returned, without moving any more, until the new one exists.
 */
export function useClientPlayer(client: TrajectoryClient | undefined, options: PlayerOptions): TrajectoryPlayer | undefined {
  const [player, setPlayer] = useState<TrajectoryPlayer>(), first = useRef(options), left = useRef<{ readonly options: PlayerOptions; readonly playing: boolean }>(undefined)
  useLayoutEffect(() => { first.current = options })
  const { maxBytes } = options
  useEffect(() => {
    if (client === undefined) { left.current = undefined; setPlayer(undefined); return }
    const next = new TrajectoryPlayer(client, { ...first.current, ...left.current?.options })
    if (left.current?.playing === true && next.destination === next.getSnapshot().target) next.play()
    setPlayer(next)
    return () => {
      const { fps, loop, playing } = next.getSnapshot()
      left.current = { options: { startFrame: next.destination, fps, loop }, playing }
      next.dispose()
    }
  }, [client, maxBytes])
  return player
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

/** A hinge across an element: `x` divides left from right, `y` top from bottom. Positions are relative to the element. */
export interface Fold { readonly axis: 'x' | 'y'; readonly start: number; readonly end: number }

interface FoldableWindow { readonly viewport?: { readonly segments?: readonly DOMRect[] | null } }
interface FoldableNavigator { readonly devicePosture?: EventTarget }

/** Where the screen is folded, from the Viewport Segments API. Browsers without it report no fold. */
export function useFold(ref: RefObject<HTMLElement | null>, size: Size | undefined): Fold | undefined {
  const [fold, setFold] = useState<Fold>()
  useEffect(() => {
    const read = (): void => {
      const [first, second, ...more] = (window as FoldableWindow).viewport?.segments ?? [], box = ref.current?.getBoundingClientRect()
      let next: Fold | undefined
      if (first !== undefined && second !== undefined && more.length === 0 && box !== undefined) {
        const sideways = second.left >= first.right
        const start = sideways ? first.right - box.left : first.bottom - box.top, end = sideways ? second.left - box.left : second.top - box.top
        // A strip narrower than this on one side is no place for controls.
        if (start >= 240 && (sideways ? box.width : box.height) - end >= 200) next = { axis: sideways ? 'x' : 'y', start, end }
      }
      setFold(previous => previous?.axis === next?.axis && previous?.start === next?.start && previous?.end === next?.end ? previous : next)
    }
    read()
    const posture = (navigator as FoldableNavigator).devicePosture
    addEventListener('resize', read)
    posture?.addEventListener('change', read)
    return () => { removeEventListener('resize', read); posture?.removeEventListener('change', read) }
  }, [ref, size])
  return fold
}
