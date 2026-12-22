import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { Button, FileTypeIcon } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ViewerState } from '@dsh-slop/trajectory-ui'
import type { StructureView } from '../../structure.ts'
import type { WorkbenchTranslate } from '../locales.ts'
import { ConnectionNotice, Notice } from '../Notice.tsx'
import { displayName } from '../paths.ts'
import { useStore } from '../store.ts'
import css from '../workbench.module.css'
import type {} from './structure-card.ts'
import type { TrajectoryLink } from './link.ts'
import { useResume, useViewer, type TrajectoryFace } from './MachineTrajectory.tsx'
import { connectionFailure, OpenTrajectory, sourceOf, structureName, type ViewerTabParams } from './open-trajectory.ts'

export interface StructureFace extends Omit<TrajectoryFace, 'viewers'> {
  readonly link: TrajectoryLink
  readonly openViewer: (params: ViewerTabParams) => void
  /** Absent while the files tab is off. */
  readonly openFolder?: (machineId: string, folder: string) => void
}

type Props = PropsRuntime<'conversation.chat.node', 'slop-structure'> & PropsLocale<'slopWorkbench'> & StructureFace

/** Distance from the screen at which a card opens its file, and at which it lets go of it. */
const NEAR = '400px'
const FAR = '2000px'
/** A card that only scrolls past reads nothing. */
const SETTLE_MS = 250

/** A structure in Chat: its picture, what was measured, and the ways to its folder and to the full viewer. */
export function StructureFigure({ t, node, link, openViewer, openFolder, loadViewer, viewerLocale, useInput, inputActions, ...face }: Props): ReactNode {
  const { view, versions } = node.data
  const input = useInput(value => value)
  const box = useRef<HTMLDivElement>(null), picture = useRef<HTMLDivElement>(null)
  const [height, setHeight] = useState<number>()
  const release = useCallback(() => { setHeight(picture.current?.offsetHeight) }, [])
  const near = useNear(box, release)
  const viewer = useViewer(loadViewer, near)
  const trajectory = useMemo(() => near ? new OpenTrajectory(view, link) : undefined, [near, view, link])
  useEffect(() => {
    void trajectory?.load()
    return () => { trajectory?.close() }
  }, [trajectory])

  const params: ViewerTabParams = { machineId: view.machineId, machineName: view.machineName, path: view.path, ...(view.parts === undefined ? {} : { parts: view.parts }), ...(view.elements === undefined ? {} : { elements: view.elements }) }
  return (
    <article ref={box} className={css.card} data-slop-structure={near ? 'near' : 'far'}>
      <div ref={picture} style={near || height === undefined ? undefined : { height }}>
        {viewer.failed && <Notice alert title={t('view.unavailable')} actions={<Button size="sm" variant="outline" onClick={viewer.retry}>{t('retry')}</Button>} />}
        {trajectory === undefined || viewer.module === undefined
          ? !viewer.failed && height === undefined && <div className={css.cardSpace} />
          : <Picture t={t} trajectory={trajectory} module={viewer.module} view={view} versions={versions} locale={viewerLocale()} face={face} signIn={{ input, actions: inputActions }}
            onOpen={state => { openViewer({ ...params, view: state }) }} />}
      </div>
      <Measured t={t} view={view} openFolder={openFolder} />
    </article>
  )
}

function Picture({ t, trajectory, module, view, versions, locale, face, signIn, onOpen }: {
  readonly t: WorkbenchTranslate
  readonly trajectory: OpenTrajectory
  readonly module: NonNullable<ReturnType<typeof useViewer>['module']>
  readonly view: StructureView
  readonly versions: readonly string[]
  readonly locale: ReturnType<TrajectoryFace['viewerLocale']>
  readonly face: Pick<TrajectoryFace, 'machines' | 'followMachines'>
  readonly signIn: Parameters<typeof ConnectionNotice>[0]['signIn']
  readonly onOpen: (state: ViewerState) => void
}): ReactNode {
  const state = useStore(trajectory.state)
  useResume(trajectory, view.machineId, face)
  const connection = state.phase === 'failed' ? connectionFailure(state) : undefined
  const { TrajectoryFigure, createAtomView } = module
  const reload = (): void => { void trajectory.load() }
  const replaced = state.phase === 'ready' && (state.changed || JSON.stringify(state.client.versions) !== JSON.stringify(versions))
  return <>
    {connection === undefined
      ? <TrajectoryFigure source={sourceOf(state)} name={structureName(view.path)} machine={view.machineName} frame={view.frame - 1} {...(view.caption === undefined ? {} : { caption: view.caption })}
        createAtomView={createAtomView} locale={locale} onRetry={reload} onOpenInSidebar={onOpen} />
      : <div className={css.cardNotice}>
        <p className={css.cardTitle}>{view.caption ?? structureName(view.path)}</p>
        <ConnectionNotice key={connection.code} t={t} failure={connection} machine={{ id: view.machineId, name: view.machineName }} signIn={signIn} onRetry={reload} />
      </div>}
    {replaced && <p className={css.cardChanged} role="status">
      <span>{t(state.changed ? 'card.changed.open' : 'card.changed')}</span>
      {state.changed && <button type="button" className={css.link} onClick={reload}>{t('view.reload')}</button>}
    </p>}
  </>
}

const SUBSCRIPT = '₀₁₂₃₄₅₆₇₈₉'
/** `Cu₁₂₈O₆₄`, or `Cu 128, 2 64` when a label is not an element. */
export function formulaOf(composition: StructureView['composition']): string {
  return composition.every(({ element, label }) => element !== undefined && element === label)
    ? composition.map(({ label, count }) => `${label}${count === 1 ? '' : String(count).replaceAll(/\d/gu, digit => SUBSCRIPT[Number(digit)]!)}`).join('')
    : composition.map(({ label, count }) => `${label} ${count.toLocaleString('en')}`).join(', ')
}

const trim = (value: number, digits: number): string => String(Number(value.toFixed(digits)))

/** The numbers that the Agent got, in its order. */
export function facts(t: WorkbenchTranslate, view: StructureView): readonly { readonly id: string; readonly label: string; readonly value: string; readonly note?: string }[] {
  const { cell, density, minimumDistance: closest, lengthUnit, frames, notices } = view
  const unit = lengthUnit === 'angstrom' ? ' Å' : ''
  const straight = cell?.angles === undefined || cell.angles.every(angle => Math.abs(angle - 90) < 0.005)
  const [a, b] = closest?.atoms ?? []
  return [
    { id: 'atoms', label: t('card.atoms'), value: view.atomCount.toLocaleString('en') },
    { id: 'composition', label: t('card.composition'), value: formulaOf(view.composition) },
    ...cell === undefined ? [] : [{ id: 'cell', label: t('card.cell'), value: `${cell.lengths.map(length => trim(length, 3)).join(' × ')}${unit}`, ...(straight ? {} : { note: cell.angles!.map(angle => `${trim(angle, 2)}°`).join(' ') }) }],
    ...density === undefined ? [] : [{ id: 'density', label: t('card.density'), value: `${trim(density, 3)} g/cm³` }],
    ...closest === undefined || a === undefined ? [] : [{
      id: 'closest', label: t('card.closest'), value: `${trim(closest.distance, 3)}${unit}`,
      note: closest.ownImage || b === undefined ? t('card.closest.image', { atom: `${a.label} ${a.id}` }) : `${a.label} ${a.id} – ${b.label} ${b.id}`,
    }],
    ...view.step === undefined && view.frame === 1 && frames.found === 1 ? [] : [{
      id: 'frame', label: t('card.frame'), value: view.frame.toLocaleString('en'), ...(view.step === undefined ? {} : { note: t('card.step', { step: view.step.toLocaleString('en') }) }),
    }],
    ...notices.some(({ code }) => code === 'truncated') ? [{ id: 'truncated', label: t('card.note'), value: '', note: t('card.truncated') }] : [],
    ...notices.some(({ code }) => code === 'assumed-units') ? [{ id: 'units', label: t('card.note'), value: '', note: t('card.units') }] : [],
  ]
}

function Measured({ t, view, openFolder }: { readonly t: WorkbenchTranslate; readonly view: StructureView; readonly openFolder: StructureFace['openFolder'] }): ReactNode {
  const folder = displayName(view.folder), path = <><FileTypeIcon kind="folder" size={14} className={css.titleIcon} /><span><bdi>{folder}</bdi></span></>
  return <>
    <dl className={css.facts}>
      {facts(t, view).map(({ id, label, value, note }) => <div key={id}><dt>{label}</dt><dd>{value}{note !== undefined && <small>{note}</small>}</dd></div>)}
    </dl>
    {openFolder === undefined
      ? <p className={css.folder}>{path}</p>
      : <button type="button" className={css.folder} title={folder} aria-label={t('card.folder', { folder, machine: view.machineName })} onClick={() => { openFolder(view.machineId, view.folder) }}>{path}</button>}
  </>
}

/** What scrolls an element. An observer's margin counts only from the scroller itself. */
function scrollerOf(element: HTMLElement): HTMLElement | null {
  for (let parent = element.parentElement; parent !== null; parent = parent.parentElement) if (/auto|scroll/u.test(getComputedStyle(parent).overflowY)) return parent
  return null
}

/** True once an element rests near the screen, until it is far away. */
function useNear(box: { readonly current: HTMLElement | null }, onFar: () => void): boolean {
  const [near, setNear] = useState(false)
  useEffect(() => {
    const element = box.current!, root = scrollerOf(element)
    let timer: ReturnType<typeof setTimeout> | undefined
    const arrive = new IntersectionObserver(entries => {
      clearTimeout(timer)
      if (entries.at(-1)!.isIntersecting) timer = setTimeout(() => { setNear(true) }, SETTLE_MS)
    }, { root, rootMargin: `${NEAR} 0px` })
    const leave = new IntersectionObserver(entries => {
      if (entries.at(-1)!.isIntersecting) return
      onFar()
      setNear(false)
    }, { root, rootMargin: `${FAR} 0px` })
    arrive.observe(element)
    leave.observe(element)
    return () => { clearTimeout(timer); arrive.disconnect(); leave.disconnect() }
  }, [box, onFar])
  return near
}
