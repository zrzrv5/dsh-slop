import { gzipSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { memorySource, openAll, rounded } from './helpers.ts'

const open = (name: string, text: string, options?: Parameters<typeof openAll>[1]) => openAll([memorySource(name, text)], options)
const LATTICE = '2 0 0\n0 4 0\n1 0 5\n'

describe('POSCAR', () => {
  it('reads selective dynamics, direct coordinates and symbols with potential suffixes', async () => {
    const { reader, progress, frames } = await open('POSCAR', `comment\n2.0\n${LATTICE}Li_sv O/3f8a Li\n1 1 1\nSelective dynamics\nDirect\n0.5 0.5 0.5 T T F\n0 0 0 F F F\n0 0 1 T T T O\n\n0 0 0\n`)
    expect(reader.header).toMatchObject({ format: 'vasp-poscar', lengthUnit: 'angstrom', topology: { species: [{ label: 'Li', element: 'Li' }, { label: 'O', element: 'O' }], types: Uint16Array.from([0, 1, 0]) } })
    expect(frames[0]!.cell!.vectors).toEqual([4, 0, 0, 0, 8, 0, 2, 0, 10])
    expect(rounded(frames[0]!.positions)).toEqual([3, 4, 5, 0, 0, 0, 2, 0, 10])
    expect(progress).toMatchObject({ complete: true, indexedFrames: 1, estimatedFrames: 1, notices: [] })
  })
  it('scales Cartesian coordinates, also by volume and per axis', async () => {
    const text = (scale: string): string => `c\n${scale}\n${LATTICE}Si\n1\nCartesian\n1 1 1`
    expect(rounded((await open('CONTCAR', text('2'))).frames[0]!.positions)).toEqual([2, 2, 2])
    const volume = (await open('CONTCAR', text('-320'))).frames[0]!
    expect(rounded(volume.positions)).toEqual([2, 2, 2])
    expect(rounded(volume.cell!.vectors)).toEqual([4, 0, 0, 0, 8, 0, 2, 0, 10])
    const axes = (await open('CONTCAR', text('1 2 3'))).frames[0]!
    expect(rounded(axes.positions)).toEqual([1, 2, 3])
    expect(rounded(axes.cell!.vectors)).toEqual([2, 0, 0, 0, 8, 0, 1, 0, 15])
  })
  it('reads VASP 4 files without symbols', async () => {
    const text = `Zn O\r\n1.0\r\n${LATTICE.replaceAll('\n', '\r\n')}1 2\r\nDirect\r\n0 0 0\r\n0 0 0\r\n0 0 0\r\n`
    const plain = await open('x.vasp', text), named = await open('x.vasp', text, { elements: ['Zn', 'O'] })
    expect(plain.reader.header.topology.species).toEqual([{ label: '1' }, { label: '2' }])
    expect(plain.progress.notices).toEqual([{ code: 'assumed-elements', source: 'x.vasp' }])
    expect(named.reader.header.topology.species.map(({ element }) => element)).toEqual(['Zn', 'O'])
  })
  it('refuses incomplete and malformed files', async () => {
    const body = `c\n1.0\n${LATTICE}Si O\n1 1\nDirect\n0 0 0\n`
    await expect(open('POSCAR', body)).rejects.toThrow('POSCAR: expected 2 atom lines, found 1')
    await expect(open('POSCAR', `${body}0 0\n`)).rejects.toThrow('atom line 2: expected three coordinates, found the end of the line')
    await expect(open('POSCAR', body.replace('1 1\n', '1\n'))).rejects.toThrow('expected one count for each of Si O')
    await expect(open('POSCAR', body.replace('Direct', 'Fractional'), { format: 'vasp-poscar' })).rejects.toThrow('expected "Direct" or "Cartesian", found "Fractional"')
    await expect(open('POSCAR', body.replace('1.0', '0'))).rejects.toThrow('scale factor')
    await expect(openAll([memorySource('POSCAR.gz', gzipSync(`${body}0 0 0.123456\n`).subarray(0, -14))])).rejects.toThrow('POSCAR.gz: expected 2 atom lines, found 1')
  })
})

describe('XDATCAR', () => {
  const header = (edge: number, counts = '1 1'): string => `Li S\n1.0\n${edge} 0 0\n0 ${edge} 0\n0 0 ${edge}\nLi S\n${counts}\n`
  const configuration = (step: number, x: number): string => `Direct configuration= ${String(step).padStart(5)}\n  ${x} 0.0 0.0\n 0.0 0.5 0.0\n`
  it('reads a fixed cell', async () => {
    const { reader, frames, progress } = await open('XDATCAR', header(10) + configuration(1, 0.1) + configuration(2, 0.2) + configuration(3, -0.3))
    expect(reader.header.format).toBe('vasp-xdatcar')
    expect(frames.map(({ step, positions }) => [step, ...rounded(positions)])).toEqual([[1, 1, 0, 0, 0, 5, 0], [2, 2, 0, 0, 0, 5, 0], [3, -3, 0, 0, 0, 5, 0]])
    expect(progress.notices).toEqual([])
  })
  it('follows a cell and counts that change', async () => {
    const { frames } = await open('run.txt', header(10) + configuration(1, 0.1) + header(20) + configuration(2, 0.1) + header(20, '2 0') + configuration(3, 0.1))
    expect(frames.map(({ cell, positions }) => [cell!.vectors[0], ...rounded(positions)])).toEqual([[10, 1, 0, 0, 0, 5, 0], [20, 2, 0, 0, 0, 10, 0], [20, 2, 0, 0, 0, 10, 0]])
    expect(frames.map(({ topology }) => topology?.types)).toEqual([undefined, undefined, Uint16Array.from([0, 0])])
  })
  it('joins parts without comparing their configuration numbers', async () => {
    const part = header(10) + configuration(1, 0.1) + configuration(2, 0.2)
    const { progress } = await openAll([memorySource('XDATCAR.1', part), memorySource('XDATCAR.2', part)])
    expect(progress).toMatchObject({ indexedFrames: 4, sourceStarts: [2], notices: [{ code: 'joined', source: 'XDATCAR.2', step: 1 }] })
  })
  it('refuses text between frames that is not a header', async () => {
    const { progress } = await open('XDATCAR', `${header(10)}${configuration(1, 0.1)}0.1 0.1 0.1\n${configuration(2, 0.1)}${configuration(3, 0.1)}`)
    expect(progress).toMatchObject({ indexedFrames: 1, complete: false, failure: { source: 'XDATCAR' } })
  })
})

describe('OUTCAR', () => {
  const head = ' vasp.6.4.2 20Jul23 (build) complex\n POTCAR:    PAW_PBE Li_sv 10Sep2004\n   VRHFIN =Li: 1s2s2p\n   VRHFIN =S : s2p4\n   ions per type =               1   2\n'
  const lattice = (edge: number): string => `  volume of cell :      1000.00\n      direct lattice vectors                 reciprocal lattice vectors\n    ${edge}.000000000  0.000000000  0.000000000     0.1  0.0  0.0\n     0.000000000 ${edge}.000000000  0.000000000     0.0  0.1  0.0\n   -10.000000000-10.000000000 ${edge}.000000000     0.0  0.0  0.1\n\n`
  const step = (n: number, edge: number): string => `--------------------------------------- Iteration ${String(n).padStart(6)}(   1)  ---------------------------------------\n  free energy    TOTEN  =       999.0 eV\n--------------------------------------- Iteration ${String(n).padStart(6)}(   2)  ---------------------------------------\n  free energy    TOTEN  =       998.0 eV\n  VOLUME and BASIS-vectors are now :\n${lattice(edge)} POSITION                                       TOTAL-FORCE (eV/Angst)\n -----------------------------------------------------------------------------------\n      ${n}.00000      2.00000      3.00000         0.1      0.0      0.0\n      4.00000      5.00000      6.00000         0.0      0.0      0.0\n      7.00000      8.00000      9.00000         0.0      0.0      0.0\n -----------------------------------------------------------------------------------\n    total drift:                                0.0      0.0      0.0\n\n  FREE ENERGIE OF THE ION-ELECTRON SYSTEM (eV)\n  ---------------------------------------------------\n  free  energy   TOTEN  =       -${n}.5 eV\n\n  energy  without entropy=       -1.0  energy(sigma->0) =       -1.0\n`
  const text = `${head}${lattice(9)}${step(1, 10)}${step(2, 11)} General timing and accounting informations for this job:\n`
  it('reads positions, cells and final energies of every ionic step', async () => {
    const { reader, progress, frames } = await open('OUTCAR', text)
    expect(reader.header).toMatchObject({ format: 'vasp-outcar', topology: { species: [{ label: 'Li', element: 'Li' }, { label: 'S', element: 'S' }], types: Uint16Array.from([0, 1, 1]) } })
    expect(frames.map(({ step: n, scalars, cell, positions }) => [n, scalars, cell!.vectors, positions[0]])).toEqual([
      [1, { energy: -1.5 }, [10, 0, 0, 0, 10, 0, -10, -10, 10], 1], [2, { energy: -2.5 }, [11, 0, 0, 0, 11, 0, -10, -10, 11], 2],
    ])
    expect(progress.notices).toEqual([])
  })
  it('takes elements from TITEL when VRHFIN is absent, and drops an unfinished step', async () => {
    const other = text.replace(/ {3}VRHFIN =Li.*\n {3}VRHFIN.*\n/u, '   TITEL  = PAW_PBE Li_sv 10Sep2004\n   TITEL  = PAW_PBE S 06Sep2000\n')
    const { progress, reader } = await open('OUTCAR', other.slice(0, other.lastIndexOf('free  energy')))
    expect(reader.header.topology.species.map(({ label }) => label)).toEqual(['Li', 'S'])
    expect(progress).toMatchObject({ indexedFrames: 1, notices: [{ code: 'truncated', source: 'OUTCAR', step: 1 }] })
  })
  it('refuses a header that does not add up', async () => {
    await expect(open('OUTCAR', text.replace('VRHFIN =S', 'x'))).rejects.toThrow('found 1 elements and 2 counts')
    await expect(open('OUTCAR', head)).rejects.toThrow('OUTCAR: expected at least one frame, found none')
  })
})
