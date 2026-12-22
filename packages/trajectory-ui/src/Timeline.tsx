import { useRef, useState, type KeyboardEvent, type PointerEvent, type ReactElement } from 'react'
import { IconButton } from './controls.tsx'
import { baseName, formatCount, frameTotal } from './format.ts'
import { usePlayer, useSize } from './hooks.ts'
import { LoopIcon, NextIcon, PauseIcon, PlayIcon, PreviousIcon } from './icons.tsx'
import type { Messages } from './messages.ts'
import type { TrajectoryPlayer } from './player.ts'
import css from './timeline.module.css'

const SPEEDS = [1, 2, 5, 10, 15, 24, 30, 60]

export interface TimelineProps {
  readonly player: TrajectoryPlayer
  readonly sources: readonly string[]
  readonly t: Messages
  /** The Chat figure keeps only play, track and frame. */
  readonly simple?: boolean
}

export function Timeline({ player, sources, t, simple = false }: TimelineProps): ReactElement {
  const playing = usePlayer(player, s => s.playing), fps = usePlayer(player, s => s.fps), loop = usePlayer(player, s => s.loop), rate = usePlayer(player, s => s.rate)
  return (
    <div className={css.timeline} data-simple={simple || undefined} role="group" aria-label={t.timeline}>
      <div className={css.transport}>
        {!simple && <IconButton label={t.previous} onClick={() => { player.step(-1) }}><PreviousIcon /></IconButton>}
        <IconButton className={css.play} label={playing ? t.pause : t.play} onClick={() => { player.toggle() }}>{playing ? <PauseIcon /> : <PlayIcon />}</IconButton>
        {!simple && <IconButton label={t.next} onClick={() => { player.step(1) }}><NextIcon /></IconButton>}
      </div>
      <Track player={player} sources={sources} t={t} />
      <Readout player={player} t={t} simple={simple} />
      {!simple && (
        <div className={css.pace}>
          <div className={css.speed} data-slow={rate !== undefined || undefined} title={rate === undefined ? t.speed : t.slow(rate, fps)}>
            <span aria-hidden="true">{rate === undefined ? t.fps(fps) : `${rate}/${fps} fps`}</span>
            <select aria-label={t.speed} value={fps} onChange={event => { player.setFps(Number(event.target.value)) }}>{SPEEDS.map(speed => <option key={speed} value={speed}>{t.fps(speed)}</option>)}</select>
          </div>
          <IconButton className={css.loop} label={t.loop} pressed={loop} onClick={() => { player.setLoop(!loop) }}><LoopIcon /></IconButton>
        </div>
      )}
    </div>
  )
}

function Readout({ player, t, simple }: { readonly player: TrajectoryPlayer; readonly t: Messages; readonly simple: boolean }): ReactElement {
  const target = usePlayer(player, s => s.target), waiting = usePlayer(player, s => s.waiting && !s.playing), step = usePlayer(player, s => s.frame?.step)
  const progress = usePlayer(player, s => s.progress), total = frameTotal(progress)
  const [draft, setDraft] = useState<string>()
  const commit = (): void => {
    if (draft !== undefined && /^\d+$/.test(draft.trim())) player.seek(Number(draft) - 1)
    setDraft(undefined)
  }
  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key === 'Enter') commit()
    else if (event.key === 'Escape') { event.stopPropagation(); setDraft(undefined) }
  }
  const value = draft ?? String(target + 1)
  return (
    <label className={css.readout} data-waiting={waiting || undefined}>
      <span className={css.count}>
        {simple ? <b>{target + 1}</b> : (
          <input
            style={{ width: `${Math.max(1, value.length)}ch` }} aria-label={t.frameNumber} inputMode="numeric" autoComplete="off" value={value}
            onFocus={event => { event.target.select() }} onChange={event => { setDraft(event.target.value) }} onBlur={commit} onKeyDown={onKeyDown}
          />
        )}
        <span> / {total.text}</span>
      </span>
      {step !== undefined && <span className={css.step}>{t.step(step)}</span>}
    </label>
  )
}

/** Tick spacing in frames: the smallest round step that leaves ticks at least 6 px apart. */
export function tickStep(frames: number, width: number): number {
  const wanted = 6 * Math.max(1, frames - 1) / Math.max(1, width)
  for (let decade = 1; ; decade *= 10) for (const step of [1, 2, 5]) if (step * decade >= wanted) return step * decade
}

function Track({ player, sources, t }: { readonly player: TrajectoryPlayer; readonly sources: readonly string[]; readonly t: Messages }): ReactElement {
  const ref = useRef<HTMLDivElement>(null), size = useSize(ref)
  const progress = usePlayer(player, s => s.progress), target = usePlayer(player, s => s.target), step = usePlayer(player, s => s.frame?.index === s.target ? s.frame.step : undefined)
  const link = usePlayer(player, s => s.link), held = usePlayer(player, s => s.held)
  const { span, text } = frameTotal(progress), last = Math.max(1, span - 1), at = (frame: number): string => `${Math.min(100, frame / last * 100)}%`
  const single = span < 2
  const frameAt = (event: PointerEvent<HTMLElement>): number => {
    const box = event.currentTarget.getBoundingClientRect()
    return Math.round((event.clientX - box.left) / Math.max(1, box.width) * last)
  }
  const dragging = useRef(false)
  const onPointerDown = (event: PointerEvent<HTMLElement>): void => {
    if (event.button !== 0 || single) return
    event.currentTarget.setPointerCapture(event.pointerId)
    dragging.current = true
    player.seek(frameAt(event), { scrubbing: true })
  }
  const onPointerMove = (event: PointerEvent<HTMLElement>): void => { if (dragging.current) player.seek(frameAt(event), { scrubbing: true }) }
  const onPointerEnd = (): void => {
    if (!dragging.current) return
    dragging.current = false
    player.seek(player.getSnapshot().target)
  }
  const onKeyDown = (event: KeyboardEvent): void => {
    const move = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1, PageDown: -10, PageUp: 10 }[event.key]
    if (move !== undefined) player.seek(player.getSnapshot().target + move)
    else if (event.key === 'Home') player.seek(0)
    else if (event.key === 'End') player.seek(progress.indexedFrames - 1)
    else return
    event.preventDefault()
    event.stopPropagation()
  }
  const minor = tickStep(span, size?.width ?? 300), ranges = link === 'lost' ? held : [[0, Math.max(0, progress.indexedFrames - 1)] as const]
  return (
    <div
      className={css.track} role="slider" tabIndex={0} aria-label={t.frameNumber} aria-disabled={single || undefined}
      aria-valuemin={1} aria-valuemax={span} aria-valuenow={target + 1} aria-valuetext={`${t.frameOf(formatCount(target + 1), text)}${step === undefined ? '' : `, ${t.step(step)}`}`}
      onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerEnd} onPointerCancel={onPointerEnd} onKeyDown={onKeyDown}
    >
      <div className={css.rule} ref={ref}>
        {!single && <div className={css.ticks} style={{ backgroundSize: `${minor / last * 100}% 100%` }} />}
        {!single && <div className={css.ticks} data-major style={{ backgroundSize: `${minor * 5 / last * 100}% 100%` }} />}
        {ranges.map(([from, to]) => <div key={from} className={css.loaded} style={{ left: at(from), right: `calc(100% - ${at(to)})` }} />)}
        <div className={css.played} style={{ width: at(target) }} />
        {progress.sourceStarts.map((frame, index) => (
          <div key={frame} className={css.mark} style={{ left: at(frame) }} title={t.sourceStart(baseName(sources[index + 1] ?? ''))} />
        ))}
        <div className={css.thumb} style={{ left: at(target) }} />
      </div>
    </div>
  )
}
