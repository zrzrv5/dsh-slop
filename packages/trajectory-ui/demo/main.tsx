/** Every state and prop is chosen by URL; without parameters this lists examples. */
import { mockTrajectory, type CreateAtomView, type MeasureDistance, type MockTrajectoryOptions, type TrajectoryClient, type TrajectoryNotice } from '@dsh-slop/workbench-contract'
import { StrictMode, useEffect, useState, type ReactElement } from 'react'
import { createRoot } from 'react-dom/client'
import { TrajectoryFigure, TrajectoryViewer, type TrajectorySource, type ViewerErrorCode, type ViewerLocale, type ViewerState } from '../src/index.ts'
import { createStandIn, measureStandIn } from './stand-in.ts'
import 'dsh-theme/design-platform.css'
import 'dsh-theme/gradient-shadow-text.css'

const params = new URLSearchParams(location.search)
const text = (name: string): string | undefined => params.get(name) ?? undefined
const number = (name: string): number | undefined => params.has(name) ? Number(params.get(name)) : undefined
const dark = params.get('theme') === 'dark'
document.body.toggleAttribute('data-ds-dark-theme', dark)
document.documentElement.style.colorScheme = dark ? 'dark' : 'light'

const NOTICES: TrajectoryNotice[] = [
  { code: 'truncated', source: 'Run.dump.gz', step: 2_990_000 },
  { code: 'joined', source: 'Run.part1.dump.gz', step: 3_000_000 },
]
const LONG = 'NaCl_SiO2_melt_NPT_1200K_1atm_potential-v1_seed1_production_restart-from-2990000.lammpstrj.gz'
const MANY = ['Li', 'Na', 'K', 'Mg', 'Ca', 'Al', 'Si', 'P', 'S', 'Cl', 'O', 'N', '13', '14']

/** The contract's mock, plus the odd cases it leaves to callers. */
function openMock(): TrajectoryClient {
  const options: { -readonly [K in keyof MockTrajectoryOptions]: MockTrajectoryOptions[K] } = { atoms: number('atoms') ?? 8000, frames: number('frames') ?? 301 }
  for (const name of ['loadRate', 'latency', 'failAt'] as const) { const value = number(name); if (value !== undefined) options[name] = value }
  options.triclinic = params.has('triclinic')
  if (params.has('notices')) options.notices = NOTICES
  const mock = mockTrajectory(options), species = number('species'), bad = number('bad'), tolerance = params.has('quantized') ? 0.0007 : undefined
  const topology = species === undefined ? mock.header.topology : { ...mock.header.topology, species: MANY.slice(0, species).map(label => ({ label, ...(/\d/.test(label) ? {} : { element: label }) })), types: mock.header.topology.types.map((_, i) => (i * 7 + (i >> 4)) % species) }
  const lose = number('lost')
  if (lose !== undefined) setTimeout(() => { mock.setLink('lost') }, lose)
  Object.assign(window, { mock })
  return {
    header: { ...mock.header, topology },
    get progress() { return params.has('noEstimate') && !mock.progress.complete ? (({ estimatedFrames: _, ...rest }) => rest)(mock.progress) : mock.progress },
    get link() { return mock.link },
    onProgress: listener => mock.onProgress(listener), onLink: listener => mock.onLink(listener), close: () => { mock.close() },
    async frame(index, signal) {
      if (index === bad) throw new Error('Frame is damaged')
      const frame = await mock.frame(index, signal)
      return { ...frame, ...(tolerance === undefined ? {} : { tolerance }), ...(params.has('scalars') ? { scalars: { 'Total energy': -48213.5512 + index, Temperature: 900.25 } } : {}) }
    },
  }
}

const state = text('state') ?? 'ready', locale = (text('locale') ?? 'en') as ViewerLocale
const name = params.has('long') ? LONG : text('name'), machine = text('machine') ?? 'cluster'
const common = { locale, machine, onRetry: () => { console.info('retry') }, onSignIn: () => { console.info('sign in') }, ...(name === undefined ? {} : { name }) }

function useSource(): TrajectorySource {
  const [source, setSource] = useState<TrajectorySource>({ status: 'loading' })
  useEffect(() => {
    if (state === 'empty') setSource({ status: 'empty' })
    else if (state === 'loading') setSource({ status: 'loading', ...(params.has('read') ? { bytesRead: number('read')! * 1e6, bytesTotal: 512e6 } : {}) })
    else if (state !== 'ready') setSource({ status: 'error', code: state as ViewerErrorCode, ...(params.has('detail') ? { detail: text('detail')! } : {}) })
    else {
      let client = openMock()
      setSource({ status: 'ready', client })
      // The run wrote more: `replaceClient(400)` in the console.
      Object.assign(window, { replaceClient: (frames: number) => { params.set('frames', String(frames)); client.close(); client = openMock(); setSource({ status: 'ready', client }) } })
      return () => { client.close() }
    }
    return undefined
  }, [])
  return source
}

interface Renderer { readonly createAtomView: CreateAtomView; readonly measureDistance: MeasureDistance }
const noWebgl: CreateAtomView = () => { throw new Error('WebGL2 is unavailable') }

function Viewer({ renderer }: { readonly renderer: Renderer }): ReactElement {
  const source = useSource(), [saved] = useState<Partial<ViewerState>>(() => JSON.parse(text('initial') ?? '{}') as Partial<ViewerState>)
  const width = number('w'), height = number('h')
  return (
    <div style={{ width: width ?? '100%', height: height ?? '100%' }}>
      <TrajectoryViewer {...common} {...renderer} source={source} initialState={saved} onStateChange={next => { Object.assign(window, { viewerState: next }) }} />
    </div>
  )
}

function Chat({ renderer, count }: { readonly renderer: Renderer; readonly count: number }): ReactElement {
  const source = useSource(), caption = locale === 'zh-CN' ? '1200 K 下的熔体，最后一帧' : 'Melt at 1200 K, last frame'
  return (
    <div style={{ ...(params.has('figureHeight') ? { '--stv-figure-height': `${number('figureHeight')}px` } : {}), maxWidth: 720, margin: '0 auto', padding: 16, height: '100%', boxSizing: 'border-box', overflow: 'auto' }}>
      {Array.from({ length: count }, (_, i) => (
        <div key={i}>
          <p>{locale === 'zh-CN' ? '运行已完成，界面保持完整。' : 'The run finished and the interface stayed intact.'}</p>
          <TrajectoryFigure {...common} source={source} caption={caption} frame={number('frame') ?? 0} {...(params.has('summary') ? { summary: `${number('atoms') ?? 8000} atoms: ${text('summary') || '64 Na, 64 Cl'}`, actions: <button type="button">+</button> } : {})} createAtomView={renderer.createAtomView} onOpenInSidebar={next => { Object.assign(window, { opened: next }); console.info('open in sidebar', next.frame) }} />
        </div>
      ))}
    </div>
  )
}

const EXAMPLES = [
  '?view=viewer', '?view=viewer&theme=dark', '?view=viewer&locale=zh-CN&w=420', '?view=viewer&atoms=31000&notices', '?view=viewer&loadRate=20', '?view=viewer&loadRate=1', '?view=viewer&loadRate=20&noEstimate',
  '?view=viewer&latency=800', '?view=viewer&loadRate=100&failAt=80', '?view=viewer&lost=1500', '?view=viewer&bad=3', '?view=viewer&webgl=off', '?view=viewer&atoms=1&frames=1', '?view=viewer&species=14', '?view=viewer&long&notices',
  '?view=viewer&triclinic&quantized&scalars', '?view=viewer&state=empty', '?view=viewer&state=loading&read=120', '?view=viewer&state=not-connected', '?view=viewer&state=unreadable&detail=Line 4', '?view=viewer&renderer=2d',
  '?view=figure&frame=300', '?view=figure&count=3', '?view=figure&summary&figureHeight=140', '?view=viewer&frames=7&atoms=96', '?view=figure&webgl=off', '?view=figure&state=loading', '?view=figure&state=not-found',
]

async function start(): Promise<void> {
  const root = createRoot(document.querySelector('#root')!), view = params.get('view')
  if (view === null) { root.render(<ul>{EXAMPLES.map(example => <li key={example}><a href={example}>{example}</a></li>)}</ul>); return }
  const real = params.get('renderer') === '2d' ? undefined : await import('@dsh-slop/atom-view')
  const renderer: Renderer = { createAtomView: params.get('webgl') === 'off' ? noWebgl : real?.createAtomView ?? createStandIn, measureDistance: real?.measureDistance ?? measureStandIn }
  root.render(<StrictMode>{view === 'figure' ? <Chat renderer={renderer} count={number('count') ?? 1} /> : <Viewer renderer={renderer} />}</StrictMode>)
}
void start()
