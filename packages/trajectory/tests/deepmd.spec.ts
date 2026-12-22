import { gzipSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { memorySource, openAll, rounded } from './helpers.ts'

function npy(values: readonly number[], shape: readonly number[], { type = '<f8', order = 'False', version = 1 } = {}): Buffer {
  const lead = version === 1 ? 10 : 12, text = `{'descr': '${type}', 'fortran_order': ${order}, 'shape': (${shape.join(', ')}${shape.length === 1 ? ',' : ''}), }`
  const header = `${text.padEnd(Math.ceil((lead + text.length + 1) / 64) * 64 - lead - 1)}\n`, start = Buffer.from([0x93, ...Buffer.from('NUMPY'), version, 0])
  const length = Buffer.alloc(lead - 8)
  if (version === 1) length.writeUInt16LE(header.length)
  else length.writeUInt32LE(header.length)
  const data = type === '<f4' ? Float32Array.from(values) : Float64Array.from(values)
  return Buffer.concat([start, length, Buffer.from(header), Buffer.from(data.buffer)])
}

const range = (count: number, from = 0): number[] => Array.from({ length: count }, (_, i) => from + i)
const box = (...edges: number[]): number[] => edges.flatMap(edge => [edge, 0, 0, 0, edge, 0, 1, 0, edge])
const system = [memorySource('water/type.raw', '1 0\n'), memorySource('water/type_map.raw', 'O\nH\n')]

describe('deepmd/npy', () => {
  const sets = [
    memorySource('water/set.001/coord.npy', npy(range(6, 100), [1, 6], { type: '<f4', version: 2 })), memorySource('water/set.001/box.npy', npy(box(12), [1, 9], { type: '<f4' })), memorySource('water/set.001/energy.npy', npy([-3], [1, 1])),
    memorySource('water/set.000/coord.npy', npy(range(12), [2, 2, 3])), memorySource('water/set.000/box.npy', npy(box(10, 11), [2, 3, 3])), memorySource('water/set.000/energy.npy', npy([-1, -2], [2])), memorySource('water/set.000/force.npy', 'ignored'),
  ]
  it('reads sets in name order with cells and energies', async () => {
    const { reader, progress, frames } = await openAll([...sets, ...system])
    expect(reader.header).toEqual({
      format: 'deepmd-npy', sources: ['water/set.000/coord.npy', 'water/set.001/coord.npy'], lengthUnit: 'angstrom',
      topology: { atomCount: 2, species: [{ label: 'O', element: 'O' }, { label: 'H', element: 'H' }], types: Uint16Array.from([1, 0]) },
    })
    expect(progress).toMatchObject({ complete: true, indexedFrames: 3, estimatedFrames: 3, sourceStarts: [2], notices: [] })
    expect(frames.map(({ index, positions, cell, scalars, topology }) => [index, positions[0], positions[5], cell!.vectors[0], scalars!.energy, topology])).toEqual([[0, 0, 5, 10, -1, undefined], [1, 6, 11, 11, -2, undefined], [2, 100, 105, 12, -3, undefined]])
  })
  it('has no cell with nopbc and names types by number without a type map', async () => {
    const { reader, progress, frames } = await openAll([memorySource('nopbc', ''), memorySource('type.raw', '1\n0'), memorySource('set.000/coord.npy', npy(range(6), [1, 6]))])
    expect(frames[0]!.cell).toBeUndefined()
    expect(reader.header.topology.species).toEqual([{ label: '0' }, { label: '1' }])
    expect(progress.notices).toEqual([{ code: 'assumed-elements', source: 'set.000/coord.npy' }])
  })
  it('keeps complete frames of a cut file', async () => {
    const { progress, frames } = await openAll([...system, memorySource('water/nopbc', ''), memorySource('water/set.000/coord.npy', npy(range(18), [3, 6]).subarray(0, -1))])
    expect(progress).toMatchObject({ indexedFrames: 2, notices: [{ code: 'truncated' }] })
    expect(frames[1]!.positions[5]).toBe(11)
  })
  it('refuses parts that do not fit together', async () => {
    const coord = memorySource('water/set.000/coord.npy', npy(range(6), [1, 6])), cell = memorySource('water/set.000/box.npy', npy(box(10), [1, 9]))
    const refuse = (sources: Parameters<typeof openAll>[0], message: string) => expect(openAll(sources)).rejects.toThrow(message)
    await refuse([coord, cell], 'one type.raw, found 0')
    await refuse([...system, memorySource('salt/type.raw', '0'), coord, cell], 'one type.raw, found 2')
    await refuse([...system, coord], 'expected box.npy in the same set, or a file named "nopbc"')
    await refuse(system, 'expected set.*/coord.npy or coord.raw next to it')
    await refuse([...system, cell, memorySource('water/set.000/coord.npy', npy(range(9), [1, 9]))], 'expected shape (frames, 6) for the 2 atoms in type.raw, found (1, 9)')
    await refuse([...system, coord, memorySource('water/set.000/box.npy', npy(box(10, 10), [2, 9]))], 'found shape (2, 9)')
    await refuse([...system, cell, memorySource('water/set.000/coord.npy', npy(range(6), [1, 6], { type: '>f8' }))], 'found >f8')
    await refuse([...system, cell, memorySource('water/set.000/coord.npy', npy(range(6), [1, 6], { order: 'True' }))], 'Fortran order')
    await refuse([...system, cell, memorySource('water/set.000/coord.npy', 'text')], 'expected a NumPy .npy file')
    await refuse([...system, cell, memorySource('water/set.000/coord.npy', npy([0, 0, 0, Number.NaN, 0, 0], [1, 6]))], 'atom 2: expected finite coordinates')
    await refuse([...system, cell, coord, memorySource('water/set.000/real_atom_types.npy', '')], 'mixed-type format is not supported')
    await refuse([memorySource('water/type.raw', '0 5'), system[1]!, cell, coord], 'water/type_map.raw: expected a name for type 5, found 2 names')
  })
})

describe('deepmd/raw', () => {
  const coord = '0 1 2 3 4 5\n6 7 8 9 10 11\n12 13 14 15 16 17\n', boxes = [10, 11, 12].map(edge => `${box(edge).join(' ')}\n`).join('')
  const energy = memorySource('water/energy.raw', '-1\n-2\n-3\n')
  it('reads one frame per line, also compressed', async () => {
    for (const file of [memorySource('water/coord.raw', coord, { chunk: 7 }), memorySource('water/coord.raw', gzipSync(coord))]) {
      const { reader, progress, frames } = await openAll([file, memorySource('water/box.raw', boxes), energy, ...system])
      expect(reader.header).toMatchObject({ format: 'deepmd-raw', sources: ['water/coord.raw'] })
      expect(progress).toMatchObject({ complete: true, indexedFrames: 3, notices: [] })
      expect(frames.map(({ positions, cell, scalars }) => [...rounded(positions), cell!.vectors[0], scalars!.energy])).toEqual([[0, 1, 2, 3, 4, 5, 10, -1], [6, 7, 8, 9, 10, 11, 11, -2], [12, 13, 14, 15, 16, 17, 12, -3]])
    }
  })
  it('is chosen over sets only when asked for', async () => {
    const both = [memorySource('coord.raw', coord), memorySource('type.raw', '0 0'), memorySource('nopbc', ''), memorySource('set.000/coord.npy', npy(range(6), [1, 6]))]
    expect((await openAll(both)).reader.header.format).toBe('deepmd-npy')
    expect((await openAll(both, { format: 'deepmd-raw' })).reader.header.format).toBe('deepmd-raw')
  })
  it('drops a cut last line and refuses a wrong number of values', async () => {
    const files = (text: string) => [memorySource('water/coord.raw', text), memorySource('water/nopbc', ''), ...system]
    expect((await openAll(files(coord.slice(0, -2)))).progress).toMatchObject({ indexedFrames: 2, notices: [{ code: 'truncated' }] })
    await expect(openAll(files('0 1 2 3 4\n'))).rejects.toThrow('expected 6 coordinates on one line (3 for each of the 2 atoms), found the end of the line after 5')
    await expect(openAll(files('0 1 2 3 4 5 6\n'))).rejects.toThrow('more than the expected 6')
    await expect(openAll([...files(coord).slice(0, 1), ...system])).rejects.toThrow('expected box.raw next to it')
  })
  it('stops at the first frame without a box', async () => {
    const { progress } = await openAll([memorySource('water/coord.raw', coord), memorySource('water/box.raw', boxes.split('\n').slice(0, 2).join('\n')), ...system])
    expect(progress.failure?.message).toBe('water/box.raw: expected a box for frame 3 of water/coord.raw, found 2 boxes')
    expect(progress.indexedFrames).toBe(2)
  })
})
