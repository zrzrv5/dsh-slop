/**
 * Renderer demo. URL options: atoms, triclinic=1, theme=dark, rep, projection=perspective, quality, scale, wrap=1, clip=c:0.2:0.6, look, select=1,2,
 * structure=crystal|water, frames=<url of concatenated encoded frames>, play=1, fps, dpr, background=none, hud=off.
 */
import { decodeFrame, mockTrajectory, type AtomViewStyle, type Frame, type Quality, type Representation, type Topology, type ViewDirection } from '@dsh-slop/workbench-contract'
import { measureDistance } from '../src/index.ts'
import { AtomRenderer } from '../src/view.ts'
import { crystal, water } from './structures.ts'

const query = new URLSearchParams(location.search), flag = (name: string): boolean => query.get(name) === '1'
const canvas = document.querySelector('canvas')!, output = document.querySelector('output')!
const theme = query.get('theme') === 'dark' ? 'dark' : 'light'
document.body.dataset.theme = theme
document.body.dataset.hud = query.get('hud') ?? 'on'

async function load(): Promise<{ topology: Topology; frames: Frame[] }> {
  const url = query.get('frames'), atoms = Number(query.get('atoms') ?? 31_000), triclinic = flag('triclinic')
  if (url !== null) {
    const bytes = new Uint8Array(await (await fetch(url)).arrayBuffer()), frames: Frame[] = []
    for (let at = 0; at < bytes.length;) {
      const length = new DataView(bytes.buffer, at).getUint32(8, true)
      frames.push(decodeFrame(bytes.subarray(at, at + length)))
      at += length
    }
    return { topology: frames[0]!.topology!, frames }
  }
  const structure = query.get('structure')
  if (structure === 'crystal' || structure === 'water') {
    const { topology, frame } = structure === 'crystal' ? crystal(Number(query.get('cells') ?? 3)) : water(Number(query.get('molecules') ?? 512))
    return { topology, frames: [frame] }
  }
  const count = atoms > 500_000 ? 4 : 12, client = mockTrajectory({ atoms, frames: count, triclinic }), frames: Frame[] = []
  for (let i = 0; i < count; i++) frames.push(await client.frame(i))
  client.close()
  return { topology: client.header.topology, frames }
}

const [axis, min, max] = query.get('clip')?.split(':') ?? []
const style: Partial<AtomViewStyle> = {
  theme, representation: (query.get('rep') ?? 'spheres') as Representation, radiusScale: Number(query.get('scale') ?? 0.9), quality: (query.get('quality') ?? 'auto') as Quality,
  wrap: flag('wrap'), background: query.get('background') === 'none' ? null : theme === 'dark' ? '#131417' : '#f7f8fa',
  clip: axis === undefined ? null : { axis: axis as 'a' | 'b' | 'c', min: Number(min), max: Number(max) },
}
const { topology, frames } = await load()
const view = new AtomRenderer(canvas, style)
if (query.get('projection') === 'perspective') view.camera = { ...view.camera, projection: 'perspective' }
view.setTopology(topology, { fit: true })
view.setFrame(frames[0]!)
const fitCanvas = (): void => { view.resize(canvas.clientWidth, canvas.clientHeight, Number(query.get('dpr') ?? devicePixelRatio)) }
new ResizeObserver(fitCanvas).observe(canvas)
fitCanvas()
const direction = query.get('look')
if (direction !== null) view.look(direction as ViewDirection, { animate: false })
let selection = query.get('select')?.split(',').map(Number) ?? []
view.setSelection(selection)

canvas.addEventListener('click', event => {
  void view.pick(event.offsetX, event.offsetY).then(hit => {
    selection = hit === null ? [] : event.shiftKey ? [...selection, hit.atom] : [hit.atom]
    view.setSelection(selection)
  })
})

let shown = 0, playing = flag('play')
const fps = Number(query.get('fps') ?? 60), intervals: number[] = []
let last = performance.now(), due = last
const tick = (now: number): void => {
  intervals.push(now - last); if (intervals.length > 60) intervals.shift()
  last = now
  if (playing && now >= due) { due = Math.max(due + 1000 / fps, now - 1000 / fps); view.setFrame(frames[shown = (shown + 1) % frames.length]!) }
  const { gpuMs, scale, samples } = view.timing, page = intervals.reduce((a, b) => a + b, 0) / intervals.length, [a, b] = selection
  const at = (atom: number): [number, number, number] => [...frames[shown]!.positions.subarray(atom * 3, atom * 3 + 3)] as [number, number, number]
  output.textContent = `${topology.atomCount.toLocaleString('en')} atoms  gpu ${gpuMs.toFixed(1)} ms  page ${page.toFixed(1)} ms  scale ${scale}  samples ${samples}`
    + (a === undefined || b === undefined ? '' : `\n${a} to ${b}: ${measureDistance(at(a), at(b), frames[shown]!.cell).toFixed(3)} Å`)
  requestAnimationFrame(tick)
}
requestAnimationFrame(tick)

Object.assign(window, { demo: { view, frames, topology, ready: true, play: (on: boolean) => { playing = on }, get frame() { return shown } } })
