import { gzipSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { memorySource, openAll, rounded, testOpener } from './helpers.ts'

const HEAD = (atoms: number, box = 'BOX BOUNDS pp pp pp\n0 10\n0 20\n0 40', step = 0): string => `ITEM: TIMESTEP\n${step}\nITEM: NUMBER OF ATOMS\n${atoms}\nITEM: ${box}\n`
const open = (text: string, options?: Parameters<typeof openAll>[1]) => openAll([memorySource('a.dump', text)], options)

describe('LAMMPS dumps', () => {
  it('sorts atoms by id and keeps every type apart, whatever the column order', async () => {
    const { reader, progress, frames } = await open(`${HEAD(3)}ITEM: ATOMS vx z element type y id x\n9 3 O 2 2 3 1\n9 6 Li 1 5 1 4\n9 9 O 3 8 2 7\n`)
    expect(reader.header).toEqual({
      format: 'lammps-dump', sources: ['a.dump'], lengthUnit: 'angstrom',
      topology: { atomCount: 3, types: Uint16Array.from([0, 2, 1]), species: [{ label: 'Li', element: 'Li' }, { label: 'O', element: 'O' }, { label: 'O', element: 'O' }] },
    })
    expect(frames).toEqual([{ index: 0, step: 0, positions: Float32Array.from([4, 5, 6, 7, 8, 9, 1, 2, 3]), cell: { vectors: [10, 0, 0, 0, 20, 0, 0, 0, 40], origin: [0, 0, 0], periodic: [true, true, true] } }])
    expect(progress.notices).toEqual([{ code: 'assumed-units', source: 'a.dump' }])
  })

  it('names types from the options, and says so when nothing does', async () => {
    const text = `${HEAD(2)}ITEM: ATOMS id type x y z\n1 1 0 0 0\n2 3 1 1 1\n`
    const plain = await open(text), named = await open(text, { elements: ['Li', 'P', 'S'] }), partial = await open(text, { elements: ['Li'] })
    expect(plain.reader.header.topology.species).toEqual([{ label: '1' }, { label: '3' }])
    expect(plain.progress.notices.map(({ code }) => code)).toEqual(['assumed-units', 'assumed-elements'])
    expect(named.reader.header.topology.species).toEqual([{ label: 'Li', element: 'Li' }, { label: 'S', element: 'S' }])
    expect(named.progress.notices.map(({ code }) => code)).toEqual(['assumed-units'])
    expect(partial.reader.header.topology.species).toEqual([{ label: 'Li', element: 'Li' }, { label: '3' }])
    expect(partial.progress.notices.map(({ code }) => code)).toContain('assumed-elements')
    await expect(open(text, { elements: ['Xx'] })).rejects.toThrow('"Xx" is not an element symbol')
  })

  it.each([
    ['x y z', '5 5 5', [5, 5, 5]], ['xu yu zu', '-5 25 45', [-5, 25, 45]], ['xs ys zs', '0.5 0.25 0.125', [6, 6, 8]], ['xsu ysu zsu', '-1 2 1.5', [-9, 41, 63]],
    ['xs ys zs x y z', '0 0 0 7 8 9', [7, 8, 9]],
  ])('reads %s positions as stored', async (columns, values, expected) => {
    const { frames } = await open(`${HEAD(1, 'BOX BOUNDS pp pp pp\n1 11\n1 21\n3 43')}ITEM: ATOMS id type ${columns}\n1 1 ${values}\n`)
    expect(rounded(frames[0]!.positions)).toEqual(expected)
  })

  it('recovers a tilted cell from its bounding box and scales along its vectors', async () => {
    // Cell: lo (1, 2, 3), lengths 10 20 30, xy=4 xz=-6 yz=-5.
    const { frames } = await open(`${HEAD(1, 'BOX BOUNDS xy xz yz pp ff ss\n-5 15 4\n-3 22 -6\n3 33 -5')}ITEM: ATOMS id type xs ys zs\n1 1 0.5 0.5 0.5\n`)
    expect(frames[0]!.cell).toEqual({ vectors: [10, 0, 0, 4, 20, 0, -6, -5, 30], origin: [1, 2, 3], periodic: [true, false, false] })
    expect(rounded(frames[0]!.positions)).toEqual([5, 9.5, 18])
  })

  it('reads a general triclinic cell', async () => {
    const { frames } = await open(`${HEAD(1, 'BOX BOUNDS abc origin pp pp fs\n0 10 0 1\n-10 0 0 2\n0 0 5 3')}ITEM: ATOMS id type xs ys zs\n1 1 0.5 0.1 0.2\n`)
    expect(frames[0]!.cell).toEqual({ vectors: [0, 10, 0, -10, 0, 0, 0, 0, 5], origin: [1, 2, 3], periodic: [true, true, false] })
    expect(rounded(frames[0]!.positions)).toEqual([0, 7, 4])
  })

  it.each([['metal', 'angstrom'], ['real', 'angstrom'], ['lj', 'unknown'], ['nano', 'unknown']] as const)('reads ITEM: UNITS %s and ITEM: TIME', async (units, lengthUnit) => {
    const frame = (time: number): string => `ITEM: TIME\n${time}\n${HEAD(1, undefined, time * 1000)}ITEM: ATOMS id type x y z\n1 1 1 2 3\n`
    const { reader, progress, frames } = await open(`ITEM: UNITS\n${units}\n${frame(0.5)}${frame(1.5)}`)
    expect(reader.header.lengthUnit).toBe(lengthUnit)
    expect(progress.notices.map(({ code }) => code)).toEqual(['assumed-elements'])
    expect(frames.map(({ step, scalars }) => [step, scalars])).toEqual([[500, { time: 0.5 }], [1500, { time: 1.5 }]])
  })

  it('describes atoms that come, go or change type in later frames', async () => {
    const frame = (rows: string[]): string => `${HEAD(rows.length)}ITEM: ATOMS id type x y z\n${rows.map(row => `${row}\n`).join('')}`
    const { reader, frames } = await open([frame(['10 1 1 0 0', '30 2 3 0 0']), frame(['30 2 3 0 0', '10 1 1 0 0']), frame(['30 2 3 0 0', '20 5 2 0 0', '10 1 1 0 0']), frame(['10 2 1 0 0', '30 2 3 0 0']), frame([]), frame(['1 2 1 0 0', '2 1 3 0 0'])].join(''))
    expect(reader.header.topology.ids).toEqual(Uint32Array.from([10, 30]))
    expect(frames[1]!.topology).toBeUndefined()
    expect(rounded(frames[1]!.positions)).toEqual([1, 0, 0, 3, 0, 0])
    expect(frames[2]!.topology).toEqual({ atomCount: 3, species: [{ label: '1' }, { label: '2' }, { label: '5' }], types: Uint16Array.from([0, 2, 1]), ids: Uint32Array.from([10, 20, 30]) })
    expect(rounded(frames[2]!.positions)).toEqual([1, 0, 0, 2, 0, 0, 3, 0, 0])
    expect(frames[3]!.topology?.types).toEqual(Uint16Array.from([1, 1]))
    expect(frames[4]).toMatchObject({ topology: { atomCount: 0 }, positions: new Float32Array() })
    expect(frames[5]!.topology).toEqual({ atomCount: 2, species: [{ label: '1' }, { label: '2' }], types: Uint16Array.from([1, 0]) })
  })

  it('keeps file order when there are no usable ids, and copes with missing types', async () => {
    const { reader, frames } = await open(`${HEAD(2)}ITEM: ATOMS id x y z\n0 1 1 1\n0 2 2 2\n`)
    expect(reader.header.topology).toEqual({ atomCount: 2, types: Uint16Array.from([0, 0]), species: [{ label: 'unknown' }] })
    expect(rounded(frames[0]!.positions)).toEqual([1, 1, 1, 2, 2, 2])
  })

  it('accepts CRLF, tabs, exponents and long type labels', async () => {
    const { reader, frames } = await open(`${HEAD(2)}ITEM: ATOMS id\ttype typelabel x y z\n2 2 carbon_ring\t1e0 -2.5E+0 3\n1 1 carbon_tail 4 5 6\n`.replaceAll('\n', '\r\n'))
    expect(reader.header.topology.species).toEqual([{ label: 'carbon_tail' }, { label: 'carbon_ring' }])
    expect(rounded(frames[0]!.positions)).toEqual([4, 5, 6, 1, -2.5, 3])
  })

  it.each([
    ['a bad number', 'ITEM: ATOMS id type x y z\n1 1 0 0 0\n2 1 0 nan 0\n', 'a.dump: step 0, atom line 2: expected a number in column "y", found "nan" (byte 124)'],
    ['a short line', 'ITEM: ATOMS id type x y z\n1 1 0 0 0\n2 1 0\n', 'atom line 2: expected a number in column "y", found the end of the line'],
    ['a wrong column count', 'ITEM: ATOMS id type x y z\n1 1 0 0 0 5\n2 1 0 0 0\n', 'expected 5 columns (id type x y z), found 6'],
    ['repeated ids', 'ITEM: ATOMS id type x y z\n1 1 0 0 0\n1 1 0 0 0\n', 'atom id 1 appears more than once'],
    ['missing coordinates', 'ITEM: ATOMS id type x y zu\n1 1 0 0 0\n2 1 0 0 0\n', 'expected position columns "x y z", "xu yu zu", "xs ys zs" or "xsu ysu zsu", found "id type x y zu"'],
    ['too many atoms', 'ITEM: ATOMS id type x y z\n1 1 0 0 0\n2 1 0 0 0\n3 1 0 0 0\n', 'found more than the 2 atom lines'],
    ['no columns', 'ITEM: ATOMS\n1 1 0 0 0\n2 1 0 0 0\n', 'names no columns'],
  ])('refuses %s with its place', async (_name, body, message) => {
    await expect(open(HEAD(2) + body)).rejects.toThrow(message)
  })

  it('refuses a broken header', async () => {
    await expect(open('ITEM: TIMESTEP\nabc\n')).rejects.toThrow('expected an integer timestep, found "abc" (byte 15)')
    await expect(open(HEAD(1, 'BOX BOUNDS pp pp pp\n0 10\n0 x\n0 40'))).rejects.toThrow('three box lines of "lo hi", found "0 x"')
    await expect(open('ITEM: TIMESTEP\n0\nITEM: NUMBER OF ENTRIES\n')).rejects.toThrow('expected an atom dump')
    await expect(open(HEAD(-3))).rejects.toThrow('an atom count')
    await expect(open(HEAD(1e12))).rejects.toThrow('an atom count')
  })

  it('confines damage in the middle of a file to the frame it is in', async () => {
    const good = (step: number): string => `${HEAD(2, undefined, step)}ITEM: ATOMS id type x y z\n1 1 0 0 ${step}\n2 1 0 0 0\n`
    // A run killed while writing, then continued into the same file.
    const text = good(1) + good(2).slice(0, -12) + good(3), reader = await testOpener()([memorySource('a.dump', gzipSync(text))])
    expect((await reader.frame(2)).step).toBe(3)
    await expect(reader.frame(1)).rejects.toThrow(/a\.dump: step 2/u)
    expect((await reader.frame(0)).step).toBe(1)
  })
})

describe('LAMMPS data files', () => {
  const file = (atoms: string, extra = ''): string => `LAMMPS data file via write_data, version 2 Aug 2023, timestep = 5000, units = metal\n\n2 atoms\n2 atom types\n\n1 11 xlo xhi\n2 22 ylo yhi\n3 33 zlo zhi\n\nMasses\n\n1 6.94 # Li\n2 35.45 # chloride\n\n${atoms}\n\nVelocities\n\n1 0 0 0\n2 0 0 0\n${extra}`
  it.each([
    ['atomic', 'Atoms # atomic\n\n2 2 4 5 6 0 0 -1\n1 1 1 2 3 0 0 0'], ['charge', 'Atoms # charge\n\n2 2 -1 4 5 6\n1 1 1 1 2 3'], ['full', 'Atoms # full\n\n2 1 2 -1.0 4 5 6\n1 1 1 1.0 1 2 3 # note'],
    ['atomic without a hint', 'Atoms\n\n2 2 4 5 6\n1 1 1 2 3'], ['charge without a hint', 'Atoms\n\n2 2 -1.0 4 5 6 1 0 0\n1 1 1.0 1 2 3 0 0 0'], ['full without a hint', 'Atoms\n\n2 1 2 -1.0 4 5 6 0 0 0\n1 1 1 1.0 1 2 3 0 0 0'],
  ])('reads atom style %s', async (_name, atoms) => {
    const { reader, progress, frames } = await openAll([memorySource('system.data', file(atoms))])
    expect(reader.header).toMatchObject({ format: 'lammps-data', lengthUnit: 'angstrom', topology: { species: [{ label: 'Li', element: 'Li' }, { label: '2' }], types: Uint16Array.from([0, 1]) } })
    expect(frames).toEqual([{ index: 0, step: 5000, positions: Float32Array.from([1, 2, 3, 4, 5, 6]), cell: { vectors: [10, 0, 0, 0, 20, 0, 0, 0, 30], origin: [1, 2, 3], periodic: [true, true, true] } }])
    expect(progress.notices.map(({ code }) => code)).toEqual(['assumed-elements'])
  })

  it('reads type labels, tilt and general triclinic cells', async () => {
    const text = 'title\n\n1 atoms\n2 atom types\n0 10 xlo xhi\n0 10 ylo yhi\n0 10 zlo zhi\n1 2 3 xy xz yz\n\nAtom Type Labels\n\n1 Li\n2 S\n\nMasses\n\nLi 6.94\nS 32.06\n\nAtoms # atomic\n\n1 S 1 1 1\n'
    const tilted = await openAll([memorySource('a.lmp', text)])
    expect(tilted.reader.header.topology.species).toEqual([{ label: 'S', element: 'S' }])
    expect(tilted.frames[0]!.cell!.vectors).toEqual([10, 0, 0, 1, 10, 0, 2, 3, 10])
    const general = await openAll([memorySource('a.lmp', 'title\n1 atoms\n0 5 0 avec\n-5 0 0 bvec\n0 0 5 cvec\n1 1 1 abc origin\n\nAtoms # atomic\n\n1 1 1 1 1')])
    expect(general.frames[0]!.cell).toMatchObject({ vectors: [0, 5, 0, -5, 0, 0, 0, 0, 5], origin: [1, 1, 1] })
  })

  it('does not guess an ambiguous atom style and reports missing atoms', async () => {
    await expect(openAll([memorySource('a.data', file('Atoms\n\n2 2 1 4 5 6\n1 1 1 1 2 3'))])).rejects.toThrow('cannot tell the atom style from 6 columns')
    await expect(openAll([memorySource('a.data', file('Atoms # peri\n\n2 2 1 4 5 6\n1 1 1 1 2 3'))])).rejects.toThrow('atom style "peri" is not supported')
    await expect(openAll([memorySource('a.data', 'title\n\n2 atoms\n\nAtoms # atomic\n\n1 1 0 0 0\n')])).rejects.toThrow('expected 2 lines in the "Atoms" section, found 1')
    await expect(openAll([memorySource('a.data', file('Atoms # atomic\n\n2 2 4 5 x\n1 1 1 2 3'))])).rejects.toThrow('line 1 of the "Atoms" section: expected a coordinate, found "x"')
  })
})
