/** Mouse, pen, touch and wheel input for one canvas. Turns gestures into camera operations; draws nothing. */
import type { CameraState } from '@dsh-slop/workbench-contract'
import { cameraAxes, orbit, pan, zoomAt, type Viewport } from './camera.ts'

export interface ControlsHost {
  viewport(): Viewport
  camera(): CameraState
  /** A gesture changed the camera. */
  change(state: CameraState): void
}

const RADIANS_PER_PIXEL = 0.007
/** Movement that turns a press into a drag, in CSS pixels. Fingers are less steady than a mouse. */
const slack = (event: PointerEvent): number => event.pointerType === 'touch' ? 9 : 4
/** Time constant of the glide after a flick. */
const GLIDE_MS = 110

interface Contact { x: number; y: number }

export class Controls {
  /** Fingers need a larger pick target than a mouse. */
  lastPointer: string = 'mouse'
  private readonly contacts = new Map<number, Contact>()
  private readonly listeners = new AbortController()
  private readonly reduced = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')
  private origin: Contact = { x: 0, y: 0 }
  private dragging = false
  private flip = false
  private panning = false
  private velocity: Contact = { x: 0, y: 0 }
  private lastMove = 0
  private glide = 0
  private gestureScale = 1
  private readonly touchAction: string

  constructor(private readonly canvas: HTMLCanvasElement, private readonly host: ControlsHost) {
    this.touchAction = canvas.style.touchAction
    // Otherwise the page scrolls and zooms under the model.
    canvas.style.touchAction = 'none'
    const on = <E extends Event>(type: string, handler: (event: E) => void, options: AddEventListenerOptions = {}): void =>
      { canvas.addEventListener(type, handler as EventListener, { ...options, signal: this.listeners.signal }) }
    on<PointerEvent>('pointerdown', event => { this.down(event) })
    on<PointerEvent>('pointermove', event => { this.move(event) })
    on<PointerEvent>('pointerup', event => { this.up(event) })
    on<PointerEvent>('pointercancel', event => { this.up(event) })
    on<WheelEvent>('wheel', event => { this.wheel(event) }, { passive: false })
    on('contextmenu', event => { event.preventDefault() })
    // A drag ends with a click event that must not select an atom.
    on('click', event => { if (this.dragging) { event.stopPropagation(); event.preventDefault() } }, { capture: true })
    // Safari reports a trackpad pinch only through these.
    on<Event & { scale: number }>('gesturestart', event => { event.preventDefault(); this.gestureScale = event.scale })
    on<Event & { scale: number; offsetX?: number; clientX: number; clientY: number }>('gesturechange', event => {
      event.preventDefault()
      if (this.contacts.size > 0) return
      const { x, y } = this.local(event)
      this.host.change(zoomAt(this.host.camera(), event.scale / this.gestureScale, x, y, this.host.viewport()))
      this.gestureScale = event.scale
    })
  }

  get reducedMotion(): boolean { return this.reduced?.matches ?? false }
  get active(): boolean { return this.contacts.size > 0 || this.glide !== 0 }

  stopGlide(): void { cancelAnimationFrame(this.glide); this.glide = 0 }

  dispose(): void {
    this.stopGlide()
    this.listeners.abort()
    this.contacts.clear()
    this.canvas.style.touchAction = this.touchAction
  }

  private local(event: { clientX: number; clientY: number }): Contact {
    const box = this.canvas.getBoundingClientRect()
    return { x: event.clientX - box.left, y: event.clientY - box.top }
  }

  private down(event: PointerEvent): void {
    this.stopGlide()
    this.lastPointer = event.pointerType
    const point = this.local(event)
    // The pointer may already be gone, for example after a synthetic event.
    try { this.canvas.setPointerCapture(event.pointerId) } catch { /* Moves still arrive while over the canvas. */ }
    if (this.contacts.size === 0) {
      this.origin = point
      this.dragging = false
      this.panning = event.button === 1 || event.button === 2 || event.shiftKey
      this.flip = cameraAxes(this.host.camera()).up[2] < -1e-6
    }
    if (event.button === 1) event.preventDefault()
    this.contacts.set(event.pointerId, point)
    this.velocity = { x: 0, y: 0 }
  }

  private move(event: PointerEvent): void {
    const before = this.contacts.get(event.pointerId)
    if (before === undefined) return
    const point = this.local(event), viewport = this.host.viewport()
    if (this.contacts.size > 1) {
      const pair = [...this.contacts.entries()].slice(0, 2)
      this.contacts.set(event.pointerId, point)
      this.dragging = true
      if (!pair.some(([id]) => id === event.pointerId)) return
      const [a, b] = pair.map(([, contact]) => contact) as [Contact, Contact], [c, d] = pair.map(([id]) => this.contacts.get(id)!) as [Contact, Contact]
      const x = (c.x + d.x) / 2, y = (c.y + d.y) / 2
      const spread = Math.hypot(c.x - d.x, c.y - d.y) / Math.max(1, Math.hypot(a.x - b.x, a.y - b.y))
      const panned = pan(this.host.camera(), x - (a.x + b.x) / 2, y - (a.y + b.y) / 2, viewport)
      this.host.change(zoomAt(panned, spread, x, y, viewport))
      return
    }
    if (!this.dragging && Math.hypot(point.x - this.origin.x, point.y - this.origin.y) < slack(event)) return
    this.dragging = true
    this.contacts.set(event.pointerId, point)
    const dx = point.x - before.x, dy = point.y - before.y
    if (this.panning) { this.host.change(pan(this.host.camera(), dx, dy, viewport)); return }
    this.host.change(orbit(this.host.camera(), dx * RADIANS_PER_PIXEL, dy * RADIANS_PER_PIXEL, this.flip))
    const elapsed = Math.max(1, event.timeStamp - this.lastMove), weight = Math.min(1, elapsed / 40)
    this.velocity = { x: this.velocity.x * (1 - weight) + dx / elapsed * weight, y: this.velocity.y * (1 - weight) + dy / elapsed * weight }
    this.lastMove = event.timeStamp
  }

  private up(event: PointerEvent): void {
    if (!this.contacts.delete(event.pointerId)) return
    if (this.contacts.size > 0) { this.velocity = { x: 0, y: 0 }; this.panning = false; return }
    const rested = event.timeStamp - this.lastMove > 60
    if (!this.dragging || this.panning || rested || this.reducedMotion || Math.hypot(this.velocity.x, this.velocity.y) < 0.15) return
    let last = performance.now()
    const step = (now: number): void => {
      const elapsed = Math.min(50, Math.max(0, now - last)), decay = Math.exp(-elapsed / GLIDE_MS)
      last = now
      const distance = GLIDE_MS * (1 - decay) * RADIANS_PER_PIXEL
      this.host.change(orbit(this.host.camera(), this.velocity.x * distance, this.velocity.y * distance, this.flip))
      this.velocity = { x: this.velocity.x * decay, y: this.velocity.y * decay }
      this.glide = Math.hypot(this.velocity.x, this.velocity.y) < 0.01 ? 0 : requestAnimationFrame(step)
    }
    this.glide = requestAnimationFrame(step)
  }

  private wheel(event: WheelEvent): void {
    event.preventDefault()
    this.stopGlide()
    const pixels = event.deltaY * (event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? 400 : 1)
    // Browsers report a trackpad pinch as a wheel with ctrlKey and small steps.
    const factor = Math.exp(-Math.max(-240, Math.min(240, pixels)) * (event.ctrlKey ? 0.01 : 0.0016)), { x, y } = this.local(event)
    this.host.change(zoomAt(this.host.camera(), factor, x, y, this.host.viewport()))
  }
}
