/** Bond search. One algorithm runs in a worker, in slices on the main thread when workers are blocked, or at once for small systems. */

export interface BondInput {
  readonly positions: Float32Array
  readonly types: Uint16Array
  /** Bonding radius by species; zero never bonds. */
  readonly radii: Float32Array
  /** Species that do not bond with each other, by 1. Cations in a salt or oxide sit close together without a bond worth drawing. */
  readonly apart: Uint8Array
  /** Two atoms bond below this multiple of the sum of their radii. */
  readonly factor: number
  /** Row vectors and the rows of their inverse, or null without a usable cell. */
  readonly cell: { readonly vectors: readonly number[]; readonly inverse: readonly number[]; readonly origin: readonly number[]; readonly periodic: readonly boolean[] } | null
  /** Whether positions are drawn wrapped, which decides where a bond must be cut. */
  readonly wrap: boolean
  readonly epsilon: number
}

export interface BondList {
  readonly count: number
  /** Two atom indices per bond. */
  readonly atoms: Uint32Array
  /** Lattice shift of the second atom relative to stored positions, then 1 when only the first half may be drawn. */
  readonly images: Int16Array
}

/**
 * Cell-list search over fractional bins, so triclinic cells and cells smaller than a bond need no special case.
 * A bond that leaves the drawn cell is emitted twice, once from each end, as two halves.
 * The body must stay self-contained: its source text is the worker.
 */
export function* searchBonds(input: BondInput): Generator<undefined, BondList, undefined> {
  const { positions, types, radii, apart, factor, cell, wrap, epsilon } = input
  const n = types.length
  let largest = 0
  for (const radius of radii) if (radius > largest) largest = radius
  const reach = largest * 2 * factor
  let atoms = new Uint32Array(Math.max(16, n * 4)), images = new Int16Array(atoms.length * 2), count = 0
  if (n === 0 || !(reach > 0)) return { count, atoms: atoms.slice(0, 0), images: images.slice(0, 0) }

  // Without a cell, unit axes play its part and nothing is periodic.
  const v = cell?.vectors ?? [1, 0, 0, 0, 1, 0, 0, 0, 1], w = cell?.inverse ?? v, o = cell?.origin ?? [0, 0, 0], periodic = cell?.periodic ?? [false, false, false]
  const frac = new Float64Array(n * 3), shift = new Int16Array(n * 3), low = [0, 0, 0], high = [1, 1, 1]
  for (let k = 0; k < 3; k++) if (!periodic[k]) { low[k] = Infinity; high[k] = -Infinity }
  for (let i = 0; i < n; i++) {
    const x = positions[i * 3]! - o[0]!, y = positions[i * 3 + 1]! - o[1]!, z = positions[i * 3 + 2]! - o[2]!
    for (let k = 0; k < 3; k++) {
      let f = x * w[k * 3]! + y * w[k * 3 + 1]! + z * w[k * 3 + 2]!
      if (periodic[k]) { const cells = Math.floor(f + epsilon); shift[i * 3 + k] = cells; f -= cells }
      else { if (f < low[k]!) low[k] = f; if (f > high[k]!) high[k] = f }
      frac[i * 3 + k] = f
    }
  }
  yield
  const bins = [1, 1, 1], range = [1, 1, 1]
  const limit = Math.max(8, Math.ceil(Math.cbrt(n * 4)) * 4)
  for (let k = 0; k < 3; k++) {
    // Distance between planes one fractional unit apart.
    const height = 1 / Math.hypot(w[k * 3]!, w[k * 3 + 1]!, w[k * 3 + 2]!)
    if (!(high[k]! > low[k]!)) high[k] = low[k]! + 1e-6
    const extent = height * (high[k]! - low[k]!)
    bins[k] = Math.max(1, Math.min(limit, Math.floor(extent / reach)))
    range[k] = Math.max(1, Math.ceil(reach * bins[k]! / extent - 1e-9))
    if (!periodic[k]) range[k] = Math.min(range[k]!, bins[k]! - 1)
  }
  const [nx, ny, nz] = bins as [number, number, number]
  const start = new Uint32Array(nx * ny * nz + 1), bin = new Uint32Array(n)
  for (let i = 0; i < n; i++) {
    let index = 0
    for (let k = 2; k >= 0; k--) {
      const b = Math.floor((frac[i * 3 + k]! - low[k]!) / (high[k]! - low[k]!) * bins[k]!)
      index = index * bins[k]! + (b > 0 ? Math.min(b, bins[k]! - 1) : 0)
    }
    bin[i] = index
    start[index + 1]!++
  }
  for (let b = 0; b < nx * ny * nz; b++) start[b + 1]! += start[b]!
  const order = new Uint32Array(n), next = start.slice()
  for (let i = 0; i < n; i++) order[next[bin[i]!]!++] = i
  // Bin-ordered Cartesian copies keep the inner loop in cache.
  const sorted = new Float64Array(n * 3), radius = new Float64Array(n), alone = new Uint8Array(n)
  for (let s = 0; s < n; s++) {
    const i = order[s]!, a = frac[i * 3]!, b = frac[i * 3 + 1]!, c = frac[i * 3 + 2]!
    for (let k = 0; k < 3; k++) sorted[s * 3 + k] = a * v[k]! + b * v[k + 3]! + c * v[k + 6]!
    radius[s] = (radii[types[i]!] ?? 0) * factor
    alone[s] = apart[types[i]!] ?? 0
  }
  yield

  // Half of the neighbourhood: every pair is met once, and pairs of images of one atom too.
  const offsets: number[] = []
  for (let z = -range[2]!; z <= range[2]!; z++) for (let y = -range[1]!; y <= range[1]!; y++) for (let x = -range[0]!; x <= range[0]!; x++) {
    if (z > 0 || (z === 0 && (y > 0 || (y === 0 && x >= 0)))) offsets.push(x, y, z)
  }
  const emit = (i: number, j: number, x: number, y: number, z: number, half: boolean): void => {
    if (count * 2 >= atoms.length) {
      const moreAtoms = new Uint32Array(atoms.length * 2), moreImages = new Int16Array(images.length * 2)
      moreAtoms.set(atoms); moreImages.set(images); atoms = moreAtoms; images = moreImages
    }
    atoms[count * 2] = i; atoms[count * 2 + 1] = j
    images[count * 4] = x; images[count * 4 + 1] = y; images[count * 4 + 2] = z; images[count * 4 + 3] = half ? 1 : 0
    count++
  }
  let work = 0
  for (let bz = 0; bz < nz; bz++) for (let by = 0; by < ny; by++) for (let bx = 0; bx < nx; bx++) {
    const home = (bz * ny + by) * nx + bx, first = start[home]!, last = start[home + 1]!
    if (first === last) continue
    for (let q = 0; q < offsets.length; q += 3) {
      const ox = offsets[q]!, oy = offsets[q + 1]!, oz = offsets[q + 2]!
      let x = bx + ox, y = by + oy, z = bz + oz
      const sx = Math.floor(x / nx), sy = Math.floor(y / ny), sz = Math.floor(z / nz)
      if ((sx !== 0 && !periodic[0]) || (sy !== 0 && !periodic[1]) || (sz !== 0 && !periodic[2])) continue
      x -= sx * nx; y -= sy * ny; z -= sz * nz
      const other = (z * ny + y) * nx + x, from = start[other]!, to = start[other + 1]!
      const dx = sx * v[0]! + sy * v[3]! + sz * v[6]!, dy = sx * v[1]! + sy * v[4]! + sz * v[7]!, dz = sx * v[2]! + sy * v[5]! + sz * v[8]!
      const same = ox === 0 && oy === 0 && oz === 0
      for (let s = first; s < last; s++) {
        const rs = radius[s]!
        if (rs === 0) continue
        const px = sorted[s * 3]! - dx, py = sorted[s * 3 + 1]! - dy, pz = sorted[s * 3 + 2]! - dz
        for (let t = same ? s + 1 : from; t < to; t++) {
          const rt = radius[t]!, ex = sorted[t * 3]! - px, ey = sorted[t * 3 + 1]! - py, ez = sorted[t * 3 + 2]! - pz
          const distance = ex * ex + ey * ey + ez * ez
          if (rt === 0 || distance > (rs + rt) * (rs + rt) || distance < 0.01 || (alone[s] === 1 && alone[t] === 1)) continue
          const i = order[s]!, j = order[t]!
          const ix = sx - shift[j * 3]! + shift[i * 3]!, iy = sy - shift[j * 3 + 1]! + shift[i * 3 + 1]!, iz = sz - shift[j * 3 + 2]! + shift[i * 3 + 2]!
          const cut = wrap ? sx !== 0 || sy !== 0 || sz !== 0 : ix !== 0 || iy !== 0 || iz !== 0
          emit(i, j, ix, iy, iz, cut)
          if (cut) emit(j, i, -ix, -iy, -iz, true)
        }
      }
      work += (last - first) * (to - from)
    }
    if (work > 200_000) { work = 0; yield }
  }
  return { count, atoms: atoms.slice(0, count * 2), images: images.slice(0, count * 4) }
}

type Search = ReturnType<typeof searchBonds>

export function findBonds(input: BondInput): BondList {
  const search = searchBonds(input)
  for (;;) { const step = search.next(); if (step.done) return step.value }
}

/** Below this the search takes a few milliseconds, so bonds always match the drawn frame. */
const IMMEDIATE_ATOMS = 4000
const SLICE_MS = 4

/** Runs one search at a time and always finishes with the latest request. */
export class BondFinder {
  private worker: Worker | null | undefined
  private busy = false
  private waiting: BondInput | null = null
  /** Results of an older generation were cancelled. */
  private generation = 0
  private readonly idle: (() => void)[] = []

  constructor(private readonly deliver: (bonds: BondList) => void) {}

  request(input: BondInput): void {
    if (input.types.length <= IMMEDIATE_ATOMS) { this.cancel(); this.deliver(findBonds(input)); return }
    this.waiting = input
    if (!this.busy) this.next()
  }

  /** Forget running and waiting searches. */
  cancel(): void {
    this.generation++
    this.waiting = null
    this.finish()
  }

  /** Resolves when no search is running or waiting. */
  settled(): Promise<void> { return this.busy ? new Promise(resolve => { this.idle.push(resolve) }) : Promise.resolve() }

  dispose(): void {
    this.cancel()
    this.worker?.terminate()
    this.worker = null
  }

  private finish(): void {
    this.busy = false
    for (const resolve of this.idle.splice(0)) resolve()
  }

  private next(): void {
    const input = this.waiting, generation = this.generation
    this.waiting = null
    if (input === null) { this.finish(); return }
    this.busy = true
    const done = (bonds: BondList): void => {
      if (generation !== this.generation) return
      this.deliver(bonds)
      this.next()
    }
    const worker = this.startWorker()
    if (worker === null) { this.slice(searchBonds(input), generation, done); return }
    worker.onmessage = ({ data }: MessageEvent<{ generation: number; bonds: BondList }>) => { if (data.generation === generation) done(data.bonds) }
    // A page's security policy may block blob workers. Continue on this thread instead.
    worker.onerror = event => {
      event.preventDefault()
      worker.terminate()
      this.worker = null
      this.slice(searchBonds(input), generation, done)
    }
    worker.postMessage({ generation, input })
  }

  private startWorker(): Worker | null {
    if (this.worker !== undefined) return this.worker
    try {
      const source = `const search=${searchBonds.toString()};onmessage=({data})=>{const run=search(data.input);let step;do step=run.next();while(!step.done);const bonds=step.value;postMessage({generation:data.generation,bonds},[bonds.atoms.buffer,bonds.images.buffer])}`
      const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }))
      this.worker = new Worker(url)
      URL.revokeObjectURL(url)
    } catch { this.worker = null }
    return this.worker
  }

  private slice(search: Search, generation: number, done: (bonds: BondList) => void): void {
    if (generation !== this.generation) return
    const until = performance.now() + SLICE_MS
    do {
      const step = search.next()
      if (step.done) { done(step.value); return }
    } while (performance.now() < until)
    setTimeout(() => { this.slice(search, generation, done) }, 0)
  }
}
