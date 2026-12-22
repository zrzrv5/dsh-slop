import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ViewerLocale, ViewerState } from '@dsh-slop/trajectory-ui'
import type { StructureCard } from '../../structure.ts'
import { WorkbenchError, type FailureCode } from '../api.ts'
import type { WorkbenchTranslate } from '../locales.ts'
import type { MachinesState } from '../machines.ts'
import { ConnectionNotice, Notice, type SignIn } from '../Notice.tsx'
import { useStore, type Store } from '../store.ts'
import css from '../workbench.module.css'
import type { ViewerModule } from './chunk.ts'
import type { TrajectoryFailure } from './link.ts'
import { connectionFailure, sourceOf, structureName, type OpenTrajectory, type Viewers, type ViewerTabParams } from './open-trajectory.ts'

export interface TrajectoryFace {
  readonly viewers: Viewers
  readonly machines: Store<MachinesState>
  readonly followMachines: () => () => void
  readonly loadViewer: () => Promise<ViewerModule>
  readonly viewerLocale: () => ViewerLocale
}

export type MachineTrajectoryProps = PropsRuntime<'sidebar.right.pane.tab'> & PropsLocale<'slopWorkbench'> & TrajectoryFace

export function MachineTrajectory(props: MachineTrajectoryProps): ReactNode {
  const { tab } = props.useTabInfo()
  const params = tab.navigation.params as ViewerTabParams | undefined
  const { t } = props
  // DSH restores a tab after a reload without what it showed.
  if (params === undefined) return <Notice title={t('open.failed', { name: tab.title })} actions={<Button size="sm" variant="outline" onClick={() => { tab.actions.close() }}>{t('close')}</Button>} />
  return <OpenViewer {...props} id={tab.contentId} params={params} />
}

function OpenViewer({ t, viewers, id, params, loadViewer, viewerLocale, useInput, inputActions, ...face }: MachineTrajectoryProps & { readonly id: string; readonly params: ViewerTabParams }): ReactNode {
  const { trajectory, memory, revision } = viewers.ensure(id, params)
  const input = useInput(value => value)
  const state = useStore(trajectory.state)
  const machine = 'machineId' in params ? { id: params.machineId, name: params.machineName ?? params.machineId } : undefined
  useResume(trajectory, machine?.id, face)
  const page = useRef<HTMLDivElement>(null)
  useGrowth(trajectory, page)
  const viewer = useViewer(loadViewer)
  const connection = connectionFailure(state)
  const reload = (): void => { void trajectory.load() }
  return (
    <div ref={page} className={css.page} data-slop-viewer={state.phase}>
      {state.phase === 'ready' && state.changed && <Notice alert title={t('view.changed', { machine: machine?.name ?? t('host') })} actions={<Button size="sm" variant="outline" onClick={reload}>{t('view.reload')}</Button>}>{t('view.changed.hint')}</Notice>}
      {state.phase === 'ready' && state.grown && <p className={css.news} role="status">
        <span>{t(state.refreshing ? 'view.grown.loading' : 'view.grown')}</span>
        {!state.refreshing && <button type="button" className={css.link} onClick={() => { void trajectory.refresh() }}>{t('view.grown.load')}</button>}
      </p>}
      {connection !== undefined && (state.phase === 'failed' || connection.code === 'not-connected' || connection.code === 'busy') && (
        <Blocked t={t} failure={connection} machine={machine} signIn={{ input, actions: inputActions }} onRetry={() => { trajectory.resume() }} />
      )}
      {viewer.failed && <Notice alert title={t('view.unavailable')} actions={<Button size="sm" variant="outline" onClick={viewer.retry}>{t('retry')}</Button>} />}
      {viewer.module === undefined
        ? !viewer.failed && <p className={css.quiet} role="status">{t('loading')}</p>
        : !(state.phase === 'failed' && connection !== undefined) && <div className={css.editor}>
          <Restored key={revision} memory={memory} module={viewer.module} locale={viewerLocale()} source={sourceOf(state)} name={structureName(params.path)} {...(machine === undefined ? {} : { machine: machine.name })} onRetry={reload} />
        </div>}
    </div>
  )
}

function Restored({ memory, module, ...props }: {
  readonly memory: { restore(): Partial<ViewerState> | undefined; remember(state: ViewerState): void }
  readonly module: ViewerModule
  readonly locale: ViewerLocale
  readonly source: ReturnType<typeof sourceOf>
  readonly name: string
  readonly machine?: string
  readonly onRetry: () => void
}): ReactNode {
  // A newly opened version starts where the one before it was left.
  const client = props.source.status === 'ready' ? props.source.client : undefined
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const initial = useMemo(() => memory.restore(), [memory, client])
  const remember = useCallback((state: ViewerState) => { memory.remember(state) }, [memory])
  const { TrajectoryViewer, createAtomView, measureDistance } = module
  return <TrajectoryViewer {...props} createAtomView={createAtomView} measureDistance={measureDistance} onStateChange={remember} {...(initial === undefined ? {} : { initialState: initial })} />
}

/** Says why a file cannot be reached. Without `machine` it is a file on the Host. */
export function Blocked({ t, failure, machine, signIn, onRetry }: { readonly t: WorkbenchTranslate; readonly failure: TrajectoryFailure; readonly machine: StructureCard['machine']; readonly signIn: SignIn; readonly onRetry: () => void }): ReactNode {
  const { code, message } = failure
  if (code === 'outside-workspace') return <Notice alert title={t('view.outside')} actions={<Button size="sm" variant="outline" onClick={onRetry}>{t('retry')}</Button>}>{t('view.outside.hint')}</Notice>
  return <ConnectionNotice key={code} t={t} failure={new WorkbenchError(code as FailureCode, message)} machine={machine ?? { id: '', name: t('host') }} signIn={signIn} onRetry={onRetry} />
}

/** Look for new frames only while the viewer can be seen. */
function useGrowth(trajectory: OpenTrajectory, page: { readonly current: HTMLElement | null }): void {
  useEffect(() => {
    const look = (): void => { if (document.visibilityState === 'visible' && page.current?.checkVisibility() === true) trajectory.check() }
    const timer = setInterval(look, 10_000)
    document.addEventListener('visibilitychange', look)
    look()
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', look) }
  }, [trajectory, page])
}

/** Continue by itself once the Machine is connected again. */
export function useResume(trajectory: OpenTrajectory | undefined, machineId: string | undefined, { machines, followMachines }: Pick<TrajectoryFace, 'machines' | 'followMachines'>): void {
  const machine = useStore(machines).machines.find(item => item.id === machineId)
  useEffect(() => machineId === undefined ? undefined : followMachines(), [followMachines, machineId])
  useEffect(() => { if (machine?.status === 'ready') trajectory?.resume() }, [trajectory, machine?.status, machine?.connection])
}

/** The part with three.js, once it is here. `wanted` is false while nothing needs it. */
export function useViewer(load: () => Promise<ViewerModule>, wanted = true): { readonly module?: ViewerModule; readonly failed: boolean; readonly retry: () => void } {
  const [attempt, setAttempt] = useState(0)
  const [loaded, setLoaded] = useState<{ readonly module?: ViewerModule; readonly failed: boolean }>({ failed: false })
  useEffect(() => {
    if (!wanted) return
    let current = true
    load().then(module => { if (current) setLoaded({ module, failed: false }) }, () => { if (current) setLoaded({ failed: true }) })
    return () => { current = false }
  }, [load, wanted, attempt])
  return { ...loaded, retry: () => { setLoaded({ failed: false }); setAttempt(attempt + 1) } }
}
