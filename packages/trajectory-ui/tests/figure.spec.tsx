// @vitest-environment jsdom
import { mockTrajectory } from '@dsh-slop/workbench-contract'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { StrictMode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TrajectoryFigure, type TrajectoryFigureProps, type ViewerState } from '../src/index.ts'
import * as drawing from '../src/still.ts'
import { fakeRenderer, flush, installBrowser, intersections, manualClient } from './support.ts'

vi.mock('../src/still.ts', { spy: true })

beforeEach(() => { installBrowser({ width: 640, height: 400 }) })
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks() })
const settle = async (): Promise<void> => { await act(flush) }

async function show(count = 1, props: Partial<TrajectoryFigureProps> = {}) {
  const renderer = fakeRenderer(), client = mockTrajectory({ atoms: 8, frames: 30 })
  render(<StrictMode>{Array.from({ length: count }, (_, i) => <TrajectoryFigure key={i} source={{ status: 'ready', client }} caption={`Run ${i + 1}`} createAtomView={renderer.create} {...props} />)}</StrictMode>)
  await settle()
  return renderer
}
const start = async (caption: string): Promise<void> => { fireEvent.click(screen.getByRole('button', { name: `View in 3D: ${caption}` })); await settle(); await settle() }

describe('a figure in a Chat', () => {
  it('uses no renderer until it is pressed', async () => {
    const renderer = await show(1, { frame: 29 })
    expect(renderer.views).toHaveLength(0)
    expect(screen.getByText('Frame 30 of 30')).toBeTruthy()
    await start('Run 1')
    expect(renderer.live()).toHaveLength(1)
    expect(renderer.live()[0]!.frames).toEqual([29])
  })

  it('frees the first renderer before a second figure starts', async () => {
    const renderer = await show(2)
    await start('Run 1')
    await start('Run 2')
    await waitFor(() => { expect(screen.getByRole('button', { name: 'View in 3D: Run 1' })).toBeTruthy() })
    expect(renderer.live()).toHaveLength(1)
    expect(renderer.mostAtOnce()).toBe(1)
    expect(renderer.views.reduce((sum, view) => sum + view.captures, 0)).toBe(1)
  })

  it('stops when it scrolls away, keeps the last view as a picture, and starts again on a new canvas', async () => {
    const renderer = await show()
    await start('Run 1')
    act(() => { intersections.at(-1)!(false) })
    await settle(); await settle()
    expect(renderer.live()).toHaveLength(0)
    expect(document.querySelector('img')?.src).toBe('blob:picture')
    await start('Run 1')
    expect(renderer.live()).toHaveLength(1)
    expect(new Set(renderer.views.map(view => view.canvas)).size).toBe(renderer.views.length)
  })

  it('hands the frame and camera on screen to the sidebar', async () => {
    const opened: ViewerState[] = [], renderer = await show(1, { frame: 4, onOpenInSidebar: state => { opened.push(state) } })
    await start('Run 1')
    fireEvent.keyDown(screen.getByRole('slider', { name: 'Frame' }), { key: 'ArrowRight' })
    await settle()
    fireEvent.click(screen.getByRole('button', { name: 'Open in sidebar' }))
    expect(opened[0]).toMatchObject({ frame: 5, camera: renderer.live()[0]!.camera })
  })

  it('keeps the place of the timeline free in the still and in 3D, unless there is one frame', async () => {
    const size = (own: number, box: number): DOMRect => new DOMRect(0, own, 640, box - own)
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) { return this.className.includes('shelf') ? size(348, 390) : size(0, 400) })
    const still = vi.spyOn(drawing, 'drawStill').mockImplementation(() => {})
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ createImageData: () => ({}), putImageData() {} } as unknown as RenderingContext)
    const centre = (): number => { const { target, up } = still.mock.calls.at(-1)![4]; return target[0] * up[0] + target[1] * up[1] + target[2] * up[2] }
    const many = await show()
    const lifted = centre()
    await start('Run 1')
    expect(many.live()[0]!.style.insets.bottom).toBe(52)
    cleanup()
    const single = await show(1, { source: { status: 'ready', client: mockTrajectory({ atoms: 8, frames: 1 }) } })
    // The view looks lower than the model's centre, so the model stands higher.
    expect(lifted).toBeLessThan(centre())
    await start('Run 1')
    expect(single.live()[0]!.style.insets.bottom).toBe(0)
  })

  it('stays a still picture without WebGL', async () => {
    await show(1, { createAtomView: () => { throw new Error('no WebGL2') } })
    await start('Run 1')
    expect(screen.getByText(/cannot show 3D/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: /View in 3D/ })).toBeNull()
  })

  it('waits for a frame that is still being read, and names one that cannot be read', async () => {
    const source = manualClient(3)
    source.progress({ complete: false, bytesRead: 10, bytesTotal: 100 })
    render(<TrajectoryFigure source={{ status: 'ready', client: source.client }} frame={7} createAtomView={fakeRenderer().create} />)
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('10')
    expect(source.asked).toEqual([])
    act(() => { source.progress({ indexedFrames: 9 }) })
    expect(source.asked).toEqual([7])
    await act(async () => { await source.reject(7) })
    expect(screen.getByText('Frame 8 could not be read.')).toBeTruthy()
  })
})
