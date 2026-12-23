import { execFileSync } from 'node:child_process'
import { appendFile, mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { HostFiles, withSlashes } from '../src/host/host-files.ts'

let base: string, work: string, files: HostFiles
beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'h')))
  work = join(base, 'work')
  await mkdir(join(work, 'run'), { recursive: true })
  await mkdir(join(base, 'work-other'))
  await writeFile(join(work, 'run', 'POSCAR'), 'inside')
  await writeFile(join(base, 'secret'), 'secret')
  await writeFile(join(base, 'work-other', 'secret'), 'secret')
  files = new HostFiles(async id => id === 's' ? work : undefined, 's')
})
afterEach(async () => { await rm(base, { recursive: true }) })

const read = async (from: HostFiles, path: string): Promise<string> => {
  const source = await from.open(path)
  try { return Buffer.from(await source.read(0, source.size)).toString() } finally { await source.close() }
}

describe('files on the Host', () => {
  it('reads what lies in the workspace, also through links that stay inside', async () => {
    await symlink(join(work, 'run'), join(work, 'latest'))
    expect(await read(files, join(work, 'latest', 'POSCAR'))).toBe('inside')
    expect(await files.absolute('run/POSCAR')).toBe(withSlashes(join(work, 'run', 'POSCAR')))
    await symlink(work, join(base, 'alias'))
    expect(await read(new HostFiles(async () => join(base, 'alias'), 's'), join(base, 'alias', 'run', 'POSCAR'))).toBe('inside')
  })

  it('refuses everything else', async () => {
    await symlink(join(base, 'secret'), join(work, 'file-link'))
    await symlink(base, join(work, 'folder-link'))
    await symlink('../../secret', join(work, 'run', 'relative-link'))
    await symlink(join(work, 'folder-link'), join(work, 'link-to-link'))
    const outside = [
      join(base, 'secret'), join(work, '..', 'secret'), `${work}/run/../../secret`, join(base, 'work-other', 'secret'),
      join(work, 'file-link'), join(work, 'folder-link', 'secret'), join(work, 'run', 'relative-link'), join(work, 'link-to-link', 'secret'), process.execPath,
    ]
    for (const path of outside) {
      await expect(files.open(path), path).rejects.toThrow('outside this Session’s workspace')
      await expect(files.stat(path), path).rejects.toThrow('outside this Session’s workspace')
    }
    for (const folder of [base, '/', join(work, 'folder-link'), join(base, 'work-other')]) await expect(files.list(folder), folder).rejects.toThrow('outside this Session’s workspace')
    expect((await files.list(work)).entries.map(({ name }) => name)).toEqual(['run'])
    await expect(new HostFiles(async () => undefined, 'gone').open(join(work, 'run', 'POSCAR'))).rejects.toThrow('not open')
    await expect(new HostFiles(async () => relative(process.cwd(), work), 's').open(join(work, 'run', 'POSCAR'))).rejects.toThrow('no workspace')
  })

  it('spells Windows paths with slashes, and leaves other names alone', () => {
    expect(withSlashes('C:\\work\\run\\POSCAR', '\\')).toBe('C:/work/run/POSCAR')
    expect(withSlashes('/work/a\\b', '/')).toBe('/work/a\\b')
  })

  it('follows a Session that moves to another folder', async () => {
    let root = work
    const moving = new HostFiles(async () => root, 's')
    expect(await read(moving, join(work, 'run', 'POSCAR'))).toBe('inside')
    root = join(base, 'work-other')
    await expect(moving.open(join(work, 'run', 'POSCAR'))).rejects.toThrow('outside')
  })

  it('keeps reading the size that was opened, and names what cannot be read', async () => {
    const path = join(work, 'run', 'POSCAR'), source = await files.open(path)
    await appendFile(path, ' and more')
    expect(Buffer.from(await source.read(0, 100)).toString()).toBe('inside')
    expect((await files.stat(path)).version).not.toBe(source.version)
    await source.close()
    await writeFile(join(work, 'new'), 'inside')
    const before = (await files.stat(path)).version
    await rename(join(work, 'new'), path)
    expect((await files.stat(path)).version).not.toBe(before)
    await expect(files.open(join(work, 'none'))).rejects.toMatchObject({ code: 'not-found' })
    await expect(files.open(join(work, 'run'))).rejects.toMatchObject({ code: 'not-a-file' })
    if (process.platform === 'win32') return
    execFileSync('mkfifo', [join(work, 'pipe')])
    await expect(files.open(join(work, 'pipe'))).rejects.toMatchObject({ code: 'not-a-file' })
  })
})
