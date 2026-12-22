import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { Button, IconFolderOpenOutlineRegular, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ViewerState } from '@dsh-slop/trajectory-ui'
import type { StructureCard, StructureView } from '../../structure.ts'
import type { TrajectoryRequest } from '../../protocol.ts'
import type { WorkbenchTranslate } from '../locales.ts'
import { Notice, type SignIn } from '../Notice.tsx'
import { displayName } from '../paths.ts'
import { useStore } from '../store.ts'
import css from '../workbench.module.css'
import type {} from './structure-card.ts'
import type { TrajectoryLink } from './link.ts'
import { Blocked, useResume, useViewer, type TrajectoryFace } from './MachineTrajectory.tsx'
import { connectionFailure, OpenTrajectory, sourceOf, structureName, type ViewerTabParams } from './open-trajectory.ts'

export interface StructureFace extends Omit<TrajectoryFace, 'viewers'> {
  readonly link: TrajectoryLink
  /** The Session on screen. A card without a Machine reads that Session's workspace. */
  readonly sessionId: string
  readonly openViewer: (params: ViewerTabParams) => void
  /** Absent while the files tab for Machines is off. */
  readonly openMachineFolder?: (machineId: string, folder: string) => void
  readonly openHostFolder: (folder: string) => void
}

type Props = PropsRuntime<'conversation.chat.node', 'slop-structure'> & PropsLocale<'slopWorkbench'> & StructureFace

/** Distance from the screen at which a card opens its file, and at which it lets go of it. */
const NEAR = '400px'
const FAR = '2000px'
/** A card that only scrolls past reads nothing. */
const SETTLE_MS = 250

/** A structure in Chat: its picture, how many atoms of each type, and the ways to the full viewer and to its folder. */
export function StructureFigure({ t, node, link, sessionId, openViewer, openMachineFolder, openHostFolder, loadViewer, viewerLocale, useInput, inputActions, ...face }: Props): ReactNode {
  const card = node.data
  const input = useInput(value => value)
  const box = useRef<HTMLDivElement>(null)
  const near = useNear(box)
  useChatHeight(box)
  const viewer = useViewer(loadViewer, near)
  const files = useMemo(() => requestOf(card, sessionId), [card, sessionId])
  const trajectory = useMemo(() => near ? new OpenTrajectory(files, link, card.snapshot) : undefined, [near, files, link, card])
  useEffect(() => {
    void trajectory?.load()
    return () => { trajectory?.close() }
  }, [trajectory])

  const openFolder = card.machine === undefined ? openHostFolder : openMachineFolder === undefined ? undefined : (folder: string) => { openMachineFolder(card.machine!.id, folder) }
  const actions = <FolderButton t={t} card={card} open={openFolder} />
  return (
    <article ref={box} className={css.card} data-slop-structure={near ? 'near' : 'far'}>
      {viewer.failed
        ? <div className={css.cardNotice}><Notice alert title={t('view.unavailable')} actions={<Button size="sm" variant="outline" onClick={viewer.retry}>{t('retry')}</Button>} /></div>
        : trajectory === undefined || viewer.module === undefined
          ? <Resting card={card} summary={<Counts t={t} atoms={card.view.atomCount} types={card.view.types} />} actions={actions} />
          : <Picture t={t} trajectory={trajectory} module={viewer.module} card={card} actions={actions} locale={viewerLocale()} face={face} signIn={{ input, actions: inputActions }}
            onOpen={view => { openViewer({ ...files, ...(card.machine === undefined ? {} : { machineName: card.machine.name }), view }) }} />}
    </article>
  )
}

function requestOf({ machine, view: { path }, parts, elements }: StructureCard, sessionId: string): TrajectoryRequest {
  return { ...(machine === undefined ? { sessionId } : { machineId: machine.id }), path, ...(parts === undefined ? {} : { parts }), ...(elements === undefined ? {} : { elements }) }
}

/** The card before its picture is there, in the same size. */
function Resting({ card, summary, actions }: { readonly card: StructureCard; readonly summary: ReactNode; readonly actions: ReactNode }): ReactNode {
  return <>
    <div className={css.cardSpace} />
    <div className={css.cardText}><div><p>{card.caption ?? structureName(card.view.path)}</p>{summary}</div>{actions}</div>
  </>
}

function Picture({ t, trajectory, module, card, actions, locale, face, signIn, onOpen }: {
  readonly t: WorkbenchTranslate
  readonly trajectory: OpenTrajectory
  readonly module: NonNullable<ReturnType<typeof useViewer>['module']>
  readonly card: StructureCard
  readonly actions: ReactNode
  readonly locale: ReturnType<TrajectoryFace['viewerLocale']>
  readonly face: Pick<TrajectoryFace, 'machines' | 'followMachines'>
  readonly signIn: SignIn
  readonly onOpen: (state: ViewerState) => void
}): ReactNode {
  const { view, machine, caption } = card, name = structureName(view.path)
  const state = useStore(trajectory.state)
  useResume(trajectory, machine?.id, face)
  const blocked = state.phase === 'failed' ? connectionFailure(state) : undefined
  const { TrajectoryFigure, createAtomView } = module
  const reload = (): void => { void trajectory.load() }
  if (blocked !== undefined) return (
    <div className={css.cardNotice}>
      <p className={css.cardTitle}>{caption ?? name}</p>
      <Blocked t={t} failure={blocked} machine={machine} signIn={signIn} onRetry={reload} />
    </div>
  )
  // The counts belong to the picture: after a replacement they come from the new file.
  const now = state.phase === 'ready' && state.replaced ? state.client.header.topology : undefined
  const summary = now === undefined ? <Counts t={t} atoms={view.atomCount} types={view.types} /> : <Counts t={t} atoms={now.atomCount} types={countTypes(now)} />
  const extras = { summary, actions }
  return <>
    <TrajectoryFigure source={sourceOf(state)} name={name} frame={view.frame - 1} {...(caption === undefined ? {} : { caption })} {...extras}
      createAtomView={createAtomView} locale={locale} onRetry={reload} onOpenInSidebar={onOpen} />
    {state.phase === 'ready' && (state.changed || state.replaced) && <p className={css.cardChanged} role="status">
      <span>{t(state.changed ? 'card.changed' : 'card.replaced')}</span>
      {state.changed && <button type="button" className={css.link} onClick={reload}>{t('view.reload')}</button>}
    </p>}
  </>
}

export function countTypes({ species, types }: { readonly species: readonly { readonly label: string }[]; readonly types: Uint16Array }): StructureView['types'] {
  const counts = species.map(() => 0)
  for (const type of types) counts[type]!++
  return species.flatMap(({ label }, type) => counts[type] === 0 ? [] : [{ label, count: counts[type]! }])
}

/** One row. Types that find no room are cut whole; the viewer lists all of them. */
function Counts({ t, atoms, types }: { readonly t: WorkbenchTranslate; readonly atoms: number; readonly types: StructureView['types'] }): ReactNode {
  return <span className={css.counts}>
    <span>{t(atoms === 1 ? 'card.atom' : 'card.atoms', { count: atoms.toLocaleString('en') })}</span>
    {types.map(({ label, count }) => <span key={label}>{label} {count.toLocaleString('en')}</span>)}
  </span>
}

function FolderButton({ t, card: { folder, machine }, open }: { readonly t: WorkbenchTranslate; readonly card: StructureCard; readonly open: ((folder: string) => void) | undefined }): ReactNode {
  const place = { folder: displayName(folder), machine: machine?.name ?? t('host') }
  if (open === undefined) return null
  const label = t('card.folder', place)
  return (
    <Tooltip label={label} side="top" align="end" delayMs={300} portal maxWidth={320}>
      <button type="button" className={css.cardAction} aria-label={label} onClick={() => { open(folder) }}><IconFolderOpenOutlineRegular size={16} /></button>
    </Tooltip>
  )
}

/** What scrolls an element. An observer's margin counts only from the scroller itself. */
function scrollerOf(element: HTMLElement): HTMLElement | null {
  for (let parent = element.parentElement; parent !== null; parent = parent.parentElement) if (/auto|scroll/u.test(getComputedStyle(parent).overflowY)) return parent
  return null
}

/** Tells the styles how much of the Chat is visible, for example above a keyboard. */
function useChatHeight(box: { readonly current: HTMLElement | null }): void {
  useEffect(() => {
    const element = box.current!, scroller = scrollerOf(element)
    if (scroller === null) return
    const observer = new ResizeObserver(() => { element.style.setProperty('--slop-chat-height', `${scroller.clientHeight}px`) })
    observer.observe(scroller)
    return () => { observer.disconnect() }
  }, [box])
}

/** True once an element rests near the screen, until it is far away. */
function useNear(box: { readonly current: HTMLElement | null }): boolean {
  const [near, setNear] = useState(false)
  useEffect(() => {
    const element = box.current!, root = scrollerOf(element)
    let timer: ReturnType<typeof setTimeout> | undefined
    const arrive = new IntersectionObserver(entries => {
      clearTimeout(timer)
      if (entries.at(-1)!.isIntersecting) timer = setTimeout(() => { setNear(true) }, SETTLE_MS)
    }, { root, rootMargin: `${NEAR} 0px` })
    const leave = new IntersectionObserver(entries => { if (!entries.at(-1)!.isIntersecting) setNear(false) }, { root, rootMargin: `${FAR} 0px` })
    arrive.observe(element)
    leave.observe(element)
    return () => { clearTimeout(timer); arrive.disconnect(); leave.disconnect() }
  }, [box])
  return near
}
