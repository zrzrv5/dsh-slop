// @vitest-environment jsdom
import { mockTrajectory, type MockTrajectoryOptions } from '@dsh-slop/workbench-contract'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { StrictMode, type ReactElement } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TrajectoryViewer, type TrajectorySource, type TrajectoryViewerProps, type ViewerState } from '../src/index.ts'
import { fakeRenderer, flush, installBrowser, stored } from './support.ts'

const distance: TrajectoryViewerProps['measureDistance'] = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])
beforeEach(() => { installBrowser() })
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers() })

const settle = async (): Promise<void> => { await act(flush) }
const viewport = (): HTMLElement => screen.getByRole('group', { name: /3D view|3D 视图/ })
const press = (key: string, init: KeyboardEventInit = {}): void => { fireEvent.keyDown(viewport(), { key, ...init }) }

async function open(options: MockTrajectoryOptions = {}, props: Partial<TrajectoryViewerProps> = {}) {
  const client = mockTrajectory({ atoms: 64, frames: 20, ...options }), renderer = fakeRenderer()
  const element = (extra: Partial<TrajectoryViewerProps> = {}): ReactElement => (
    <TrajectoryViewer source={{ status: 'ready', client }} createAtomView={renderer.create} measureDistance={distance} {...props} {...extra} />
  )
  const result = render(element())
  await settle()
  return { client, renderer, element, view: () => renderer.live()[0]!, ...result }
}

async function click(canvas: HTMLCanvasElement): Promise<void> {
  fireEvent.pointerDown(canvas, { clientX: 5, clientY: 5, button: 0, buttons: 1 })
  fireEvent.pointerUp(canvas, { clientX: 5, clientY: 5, button: 0 })
  await settle()
}

describe('opening a file', () => {
  const show = (source: TrajectorySource, props: Partial<TrajectoryViewerProps> = {}) =>
    render(<TrajectoryViewer source={source} createAtomView={fakeRenderer().create} measureDistance={distance} {...props} />)

  it('says what to do when nothing is open', () => {
    show({ status: 'empty' })
    expect(screen.getByRole('heading').textContent).toBe('No trajectory open')
  })

  it('reports how much has been read', () => {
    show({ status: 'loading', bytesRead: 128e6, bytesTotal: 512e6 })
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('25')
  })

  it('offers sign-in when the Machine is not connected and a retry for other errors', () => {
    const onRetry = vi.fn(), onSignIn = vi.fn()
    show({ status: 'error', code: 'not-connected' }, { onRetry, onSignIn })
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))
    cleanup()
    show({ status: 'error', code: 'unreadable', detail: 'Line 4' }, { onRetry, onSignIn })
    expect(screen.getByRole('alert').textContent).toContain('Line 4')
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect([onSignIn.mock.calls.length, onRetry.mock.calls.length]).toEqual([1, 1])
  })
})

describe('the renderer', () => {
  it('gets a new canvas for every view, also in Strict Mode and after another file opens', async () => {
    const renderer = fakeRenderer(), page = (source: TrajectorySource): ReactElement => <StrictMode><TrajectoryViewer source={source} createAtomView={renderer.create} measureDistance={distance} /></StrictMode>
    const { rerender, unmount } = render(page({ status: 'ready', client: mockTrajectory({ atoms: 8, frames: 2 }) }))
    await settle()
    rerender(page({ status: 'ready', client: mockTrajectory({ atoms: 8, frames: 2 }) }))
    await settle()
    expect(renderer.views.length).toBeGreaterThan(1)
    expect(new Set(renderer.views.map(view => view.canvas)).size).toBe(renderer.views.length)
    expect(renderer.live()).toHaveLength(1)
    expect(document.querySelectorAll('canvas')).toHaveLength(1)
    unmount()
    expect(renderer.live()).toHaveLength(0)
  })

  it('leaves a still picture and a reason when WebGL is missing', async () => {
    await open({}, { createAtomView: () => { throw new Error('no WebGL2') } })
    expect(screen.getByText(/cannot show 3D/)).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Fit to view' })).toHaveProperty('disabled', true)
    press('ArrowRight')
    expect(screen.getByRole('slider', { name: 'Frame' }).getAttribute('aria-valuenow')).toBe('2')
  })

  it('is fitted once and not again when the controls open', async () => {
    const { view } = await open({}, { initialState: {} })
    expect(view().fits).toBe(1)
    fireEvent.click(screen.getByRole('button', { name: 'Controls' }))
    await settle()
    expect(view().fits).toBe(1)
    fireEvent.click(screen.getByRole('button', { name: 'Fit to view' }))
    expect(view().fits).toBe(2)
  })
})

describe('keyboard', () => {
  it('steps, jumps and plays', async () => {
    const { view } = await open(), slider = screen.getByRole('slider', { name: 'Frame' })
    const at = (): string | null => slider.getAttribute('aria-valuenow')
    press('ArrowRight'); await settle()
    expect(at()).toBe('2')
    expect(view().frames.at(-1)).toBe(1)
    press('End'); expect(at()).toBe('20')
    press('PageDown'); expect(at()).toBe('10')
    press('Home'); expect(at()).toBe('1')
    press(' ')
    expect(screen.getByRole('button', { name: 'Pause' })).toBeTruthy()
  })

  it('moves the camera with Shift and arrows, and leaves typing alone', async () => {
    const { view } = await open(), before = view().camera
    press('ArrowRight', { shiftKey: true })
    expect(view().camera.position).not.toEqual(before.position)
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Select atom id' }), { key: 'ArrowRight' })
    expect(screen.getByRole('slider', { name: 'Frame' }).getAttribute('aria-valuenow')).toBe('1')
  })
})

describe('atoms', () => {
  it('shows one atom, then the distance between two, then starts again', async () => {
    const { view } = await open(), { canvas } = view()
    const pick = async (atom: number): Promise<void> => { view().hit = { atom, position: [0, 0, 0] }; await click(canvas) }
    await pick(3)
    expect(screen.getByRole('table').textContent).toContain('#4')
    expect(screen.queryByText('Distance')).toBeNull()
    await pick(9)
    expect(screen.getByText('Distance')).toBeTruthy()
    expect(view().selections.at(-1)).toEqual([3, 9])
    await pick(20)
    expect(view().selections.at(-1)).toEqual([20])
    press('Escape')
    expect(view().selections.at(-1)).toEqual([])
  })

  it('does not pick at the end of a drag', async () => {
    const { view } = await open()
    view().hit = { atom: 1, position: [0, 0, 0] }
    fireEvent.pointerDown(view().canvas, { clientX: 5, clientY: 5, button: 0, buttons: 1 })
    fireEvent.pointerUp(view().canvas, { clientX: 60, clientY: 5, button: 0 })
    await settle()
    expect(screen.queryByRole('table')).toBeNull()
  })

  it('hides a species in the view and in the reported state', async () => {
    const states: ViewerState[] = []
    vi.useFakeTimers()
    const { view } = await open({}, { onStateChange: state => { states.push(state) } })
    fireEvent.click(screen.getByRole('switch', { name: 'Show Cl' }))
    expect(view().style.species.map(species => species.visible)).toEqual([true, true, false, true])
    act(() => { vi.advanceTimersByTime(1000) })
    expect(states.at(-1)!.settings.hidden).toEqual(['Cl'])
  })
})

describe('the selection card', () => {
  /** Only the overlay above the timeline has a height; it covers the lowest 200 px. */
  const cover = (): void => {
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      return this.querySelector('table') !== null && this.querySelector('canvas') === null ? new DOMRect(0, 600, 1200, 200) : new DOMRect(0, 0, 1200, 800)
    })
  }
  const pick = async (view: { hit: unknown; canvas: HTMLCanvasElement }, atom: number): Promise<void> => { Object.assign(view, { hit: { atom, position: [0, 0, 0] } }); await click(view.canvas) }

  it('refits the model above it while the camera is as fitted', async () => {
    const { view } = await open()
    cover()
    // A drag that began elsewhere and passes over the picture moves no camera.
    fireEvent.pointerMove(view().canvas, { clientX: 90, clientY: 5, buttons: 1 })
    fireEvent.pointerDown(view().canvas, { clientX: 5, clientY: 5, buttons: 1 })
    fireEvent.pointerMove(view().canvas, { clientX: 7, clientY: 5, buttons: 1 })
    await pick(view(), 3)
    expect(view()).toMatchObject({ fits: 2, animated: true, style: { insets: { bottom: 214 } } })
    await pick(view(), 9)
    expect(view().fits).toBe(3)
    press('Escape')
    expect(view().fits).toBe(3)
  })

  it('does not animate with reduced motion', async () => {
    const { view } = await open()
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }))
    await pick(view(), 3)
    expect(view()).toMatchObject({ fits: 2, animated: false })
  })

  it('leaves a camera alone that a person moved', async () => {
    const { view } = await open(), { canvas } = view()
    fireEvent.pointerDown(canvas, { clientX: 5, clientY: 5, buttons: 1 })
    fireEvent.pointerMove(canvas, { clientX: 60, clientY: 5, buttons: 1 })
    fireEvent.pointerUp(canvas, { clientX: 60, clientY: 5 })
    await pick(view(), 3)
    expect(screen.getByRole('table')).toBeTruthy()
    expect(view().fits).toBe(1)
  })
})

it('copies the picture to a stubbed clipboard', async () => {
  const write = vi.fn(async () => {})
  vi.stubGlobal('ClipboardItem', class { constructor(readonly items: Record<string, unknown>) {} })
  vi.stubGlobal('navigator', { clipboard: { write } })
  const { view } = await open()
  fireEvent.click(screen.getByRole('button', { name: 'Copy image' }))
  await settle()
  expect(write).toHaveBeenCalledOnce()
  expect(view().captures).toBe(1)
  expect(screen.getByText('Image copied')).toBeTruthy()
})

describe('reading and connection', () => {
  it('keeps loaded frames usable and offers a retry when reading stops', async () => {
    vi.useFakeTimers()
    const onRetry = vi.fn()
    await open({ frames: 200, loadRate: 1000, failAt: 80 }, { onRetry })
    expect(screen.getByRole('progressbar')).toBeTruthy()
    act(() => { vi.advanceTimersByTime(1000) })
    expect(screen.queryByRole('progressbar')).toBeNull()
    expect(screen.getByRole('status').textContent).toContain('Reading stopped early')
    expect(screen.getByText(/Reading Run\.dump\.gz stopped: Unexpected data at byte 1024\./)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(onRetry).toHaveBeenCalledOnce()
    press('ArrowRight'); await settle()
    expect(screen.getByRole('slider', { name: 'Frame' }).getAttribute('aria-valuenow')).toBe('2')
  })

  it('says that the connection was lost, and stops saying it afterwards', async () => {
    const { client } = await open()
    act(() => { client.setLink('lost') })
    expect(screen.getByText(/Connection lost/)).toBeTruthy()
    act(() => { client.setLink('live') })
    expect(screen.queryByText(/Connection lost/)).toBeNull()
  })

  it('lists cut-off and joined files among the data, without asking for attention', async () => {
    await open({ notices: [{ code: 'truncated', source: 'Run.dump.gz', step: 120000 }, { code: 'joined', source: 'Run.part1.dump.gz' }] })
    expect(screen.queryByRole('status')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /^Run\.dump\.gz.*2 notes$/ }))
    const data = screen.getByRole('region', { name: 'Data' })
    expect(document.activeElement).toBe(data)
    expect(data.textContent).toContain('Run.dump.gz ends inside a frame after step 120,000, for example because the run is still writing. All complete frames are shown.')
  })

  it('has no timeline for a single frame', async () => {
    await open({ frames: 1, atoms: 1 })
    expect(screen.queryByRole('slider', { name: 'Frame' })).toBeNull()
  })
})

describe('another client for the same trajectory', () => {
  it('keeps the frame, camera, settings, selection and controls', async () => {
    const { rerender, element, renderer, view } = await open({}, { initialState: { frame: 7 } })
    press('ArrowRight'); await settle()
    fireEvent.click(screen.getByRole('switch', { name: 'Show Cl' }))
    Object.assign(view(), { hit: { atom: 3, position: [0, 0, 0] } })
    await click(view().canvas)
    press('ArrowUp', { shiftKey: true })
    const { camera, fits } = view()
    rerender(element({ source: { status: 'ready', client: mockTrajectory({ atoms: 64, frames: 40 }) } }))
    await settle()
    expect(renderer.views).toHaveLength(1)
    expect(view()).toMatchObject({ camera, fits, frames: [7, 8, 8] })
    expect(view().style.species[2]!.visible).toBe(false)
    expect(screen.getByRole('table')).toBeTruthy()
    expect(screen.getByRole('slider', { name: 'Frame' }).getAttribute('aria-valuemax')).toBe('40')
  })

  it('stops at the last frame of a shorter one', async () => {
    const { rerender, element, view } = await open({}, { initialState: { frame: 15 } })
    rerender(element({ source: { status: 'ready', client: mockTrajectory({ atoms: 64, frames: 5 }) } }))
    await settle()
    expect(view().frames).toEqual([15, 4])
  })
})

describe('rendering quality', () => {
  const choose = (value: string): void => { fireEvent.change(screen.getByRole('combobox', { name: 'Quality' }), { target: { value } }) }
  afterEach(() => { choose('auto') })

  it('is remembered in this browser and reaches a running view', async () => {
    const { view } = await open()
    expect(view().style.quality).toBe('auto')
    choose('fast')
    expect(view().style.quality).toBe('fast')
    expect(stored()).toEqual(['fast'])
  })

  it('works for this page when storage is blocked', async () => {
    vi.stubGlobal('localStorage', { getItem() { throw new Error('blocked') }, setItem() { throw new Error('blocked') } })
    const { view } = await open()
    choose('high')
    expect(view().style.quality).toBe('high')
  })
})

describe('language and layout', () => {
  it('speaks Chinese', async () => {
    const { container } = await open({}, { locale: 'zh-CN' })
    expect(within(container).getByRole('button', { name: '播放' })).toBeTruthy()
    expect(within(container).getByRole('combobox', { name: '画质' })).toBeTruthy()
  })

  it('opens with the controls beside the picture only where there is room', async () => {
    installBrowser({ width: 420, height: 800 })
    await open()
    expect(screen.queryByRole('complementary')).toBeNull()
    cleanup()
    installBrowser()
    await open()
    expect(screen.getByRole('complementary')).toBeTruthy()
  })
})
