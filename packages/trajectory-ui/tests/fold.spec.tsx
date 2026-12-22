// @vitest-environment jsdom
import { mockTrajectory } from '@dsh-slop/workbench-contract'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TrajectoryViewer } from '../src/index.ts'
import { fakeRenderer, flush, installBrowser } from './support.ts'

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

/** A half-open iPhone Duo. Elements report the whole viewport. */
async function open(width: number, height: number, segments: DOMRect[]) {
  installBrowser({ width, height })
  vi.stubGlobal('viewport', { segments })
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, width, height))
  const renderer = fakeRenderer()
  render(<TrajectoryViewer source={{ status: 'ready', client: mockTrajectory({ atoms: 8, frames: 5 }) }} createAtomView={renderer.create} measureDistance={() => 0} />)
  await act(flush)
  return renderer
}

describe('a folded screen', () => {
  it('puts the controls on the other side of an upright hinge', async () => {
    await open(951, 585, [new DOMRect(0, 0, 465, 585), new DOMRect(485, 0, 466, 585)])
    expect(screen.getByRole('complementary').style).toMatchObject({ width: '466px', marginLeft: '20px' })
  })

  it('puts the model above a level hinge and the controls below it', async () => {
    const renderer = await open(669, 867, [new DOMRect(0, 0, 669, 424), new DOMRect(0, 444, 669, 423)])
    expect(renderer.live()[0]!.style.insets.bottom).toBeGreaterThanOrEqual(443)
    fireEvent.click(screen.getByRole('button', { name: 'Controls' }))
    expect(screen.getByRole('complementary').style).toMatchObject({ height: '423px', marginTop: '20px' })
  })
})
