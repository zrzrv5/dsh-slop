import { execFileSync } from 'node:child_process'
import { chmod, link, lstat, mkdir, readdir, readFile, readlink, rm, stat, symlink, truncate, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FileVersion, TextFile } from '@dsh-slop/workbench-contract'
import { createMachineIo, type MachineIo } from '../../src/remote-io/index.ts'
import { SftpClient, SftpStatusError } from '../../src/remote-io/sftp-client.ts'
import { collect, MACHINE, SFTP_SERVER, SftpServerChannels, temporaryRoot } from './fixtures.ts'

const text = (value: string): Omit<TextFile, 'version'> => ({ text: value, encoding: 'utf-8', eol: '\n' })
const leftovers = async (directory: string): Promise<string[]> => (await readdir(directory)).filter(name => name.startsWith('.dsh-slop'))

describe.skipIf(SFTP_SERVER === undefined)('Machine files over the system sftp-server', () => {
  let root: string, channels: SftpServerChannels, io: MachineIo
  const at = (name: string) => ({ machineId: MACHINE, path: join(root, name) })
  const start = (...serverArguments: string[]): void => { channels = new SftpServerChannels(serverArguments); io = createMachineIo(channels) }

  beforeEach(async () => { root = await temporaryRoot(); start() })
  afterEach(async () => { vi.restoreAllMocks(); await io.close(); await chmod(root, 0o700); await rm(root, { recursive: true, force: true }) })

  describe('browsing', () => {
    it('lists kinds, link targets and unusual names', async () => {
      await writeFile(join(root, 'a b\'"\n$x'), '12345')
      await mkdir(join(root, 'dir'))
      await symlink('dir', join(root, 'to-dir'))
      await symlink('nowhere', join(root, 'dangling'))
      const { entries, nextCursor } = await io.files.list({ machineId: MACHINE, path: root })
      expect(nextCursor).toBeUndefined()
      expect(entries.map(({ name, kind, target }) => [name, kind, target])).toEqual([
        ['a b\'"\n$x', 'file', undefined], ['dangling', 'symlink', 'missing'], ['dir', 'directory', undefined], ['to-dir', 'symlink', 'directory'],
      ])
      expect(entries[0]).toMatchObject({ size: 5, mode: 0o644 })
      expect(Math.abs(entries[0]!.modifiedAt - Date.now())).toBeLessThan(5000)
    })

    it('addresses a name that is not UTF-8 by its original bytes', async () => {
      // APFS rejects such names, so the listing is simulated and the later request observed.
      const name = Buffer.from([0x72, 0xe9, 0x73])
      vi.spyOn(SftpClient.prototype, 'readdir').mockResolvedValueOnce([{ name, attributes: { mode: 0o100644, size: 1, mtime: 1 } }])
      const { entries: [entry] } = await io.files.list({ machineId: MACHINE, path: root })
      const lstats = vi.spyOn(SftpClient.prototype, 'lstat')
      await io.files.stat({ machineId: MACHINE, path: `${root}/${entry!.name}` }).catch(() => undefined)
      expect(lstats.mock.calls[0]![0]).toEqual(Buffer.concat([Buffer.from(`${root}/`), name]))
    })

    it('pages through a long directory without gaps, also after its kept listing is gone', async () => {
      const names = Array.from({ length: 450 }, (_, index) => `f${String(index).padStart(4, '0')}`)
      await Promise.all(names.map(async name => { await writeFile(join(root, name), '') }))
      const seen: string[] = []
      let cursor: string | undefined
      do {
        const page = await io.files.list({ machineId: MACHINE, path: root }, { limit: 100, ...(cursor === undefined ? {} : { cursor }) })
        seen.push(...page.entries.map(entry => entry.name))
        cursor = page.nextCursor
        if (seen.length === 200) { await io.close(); io = createMachineIo(channels) }
      } while (cursor !== undefined)
      expect(seen).toEqual(names)
      await expect(io.files.list({ machineId: MACHINE, path: root }, { cursor: 'bad' })).rejects.toMatchObject({ code: 'unsupported' })
    })

    it('lists 2,000 entries over a slow link in a few round trips', async () => {
      await Promise.all(Array.from({ length: 2000 }, async (_, index) => { await writeFile(join(root, `entry-${index}`), '') }))
      channels.state.latencyMs = 38
      await io.files.home(MACHINE)
      const started = performance.now()
      const { entries } = await io.files.list({ machineId: MACHINE, path: root }, { limit: 5000 })
      expect(entries).toHaveLength(2000)
      // One at a time, 21 batches would take 1.6 s.
      expect(performance.now() - started).toBeLessThan(600)
    })

    it('names failures', async () => {
      await writeFile(join(root, 'file'), 'x')
      await mkdir(join(root, 'closed'), { mode: 0o000 })
      await expect(io.files.list(at('file'))).rejects.toMatchObject({ code: 'not-a-directory' })
      await expect(io.files.list(at('missing'))).rejects.toMatchObject({ code: 'not-found' })
      await expect(io.files.list(at('closed'))).rejects.toMatchObject({ code: 'permission-denied' })
      await expect(io.files.stat(at('missing'))).rejects.toMatchObject({ code: 'not-found' })
      await expect(io.files.open({ machineId: MACHINE, path: root })).rejects.toMatchObject({ code: 'not-a-file' })
      await expect(io.files.stat({ machineId: 'no-such-machine', path: '/' })).rejects.toMatchObject({ code: 'not-connected' })
      await rm(join(root, 'closed'), { recursive: true })
    })

    it('never opens a FIFO, which would block the server', async () => {
      execFileSync('mkfifo', [join(root, 'pipe')])
      await expect(io.files.open(at('pipe'))).rejects.toMatchObject({ code: 'not-a-file' })
      await expect(io.files.readText(at('pipe'))).rejects.toMatchObject({ code: 'not-a-file' })
      expect(await io.files.stat(at('pipe'))).toMatchObject({ kind: 'other' })
    })
  })

  describe('reading bytes', () => {
    const data = Buffer.alloc(3_000_123, 0).map((_, index) => index * 31 % 253)

    it('reads exact ranges and ordered streams', async () => {
      await writeFile(join(root, 'data.gz'), data)
      const source = await io.files.open(at('data.gz'))
      expect(source).toMatchObject({ name: 'data.gz', size: data.length, version: (await io.files.stat(at('data.gz'))).version })
      const range = await source.read(1_000_001, 70_000)
      expect(Buffer.isBuffer(range)).toBe(false)
      expect(Buffer.from(range).equals(data.subarray(1_000_001, 1_070_001))).toBe(true)
      expect((await source.read(data.length - 10, 100)).byteLength).toBe(10)
      expect((await source.read(data.length + 5, 100)).byteLength).toBe(0)
      expect((await collect(source.stream())).equals(data)).toBe(true)
      expect((await collect(source.stream({ start: 99, end: 200_099 }))).equals(data.subarray(99, 200_099))).toBe(true)
      await source.close()
      await expect(source.read(0, 1)).rejects.toMatchObject({ code: 'aborted' })
    })

    it('cancels one stream and leaves the source usable', async () => {
      await writeFile(join(root, 'data'), data)
      const source = await io.files.open(at('data'))
      const requests = vi.spyOn(SftpClient.prototype, 'read')
      const controller = new AbortController()
      await expect((async () => { for await (const _ of source.stream({ signal: controller.signal })) controller.abort() })()).rejects.toMatchObject({ code: 'aborted' })
      for await (const _ of source.stream()) break
      expect(requests.mock.calls.length).toBeLessThan(140)
      expect((await source.read(0, 4)).byteLength).toBe(4)
      await source.close()
    })

    it('reports a file that shrank instead of returning a short range', async () => {
      await writeFile(join(root, 'data'), data)
      const source = await io.files.open(at('data'))
      await truncate(join(root, 'data'), 1000)
      await expect(source.read(0, 2000)).rejects.toMatchObject({ code: 'stale-version' })
      await expect(collect(source.stream())).rejects.toMatchObject({ code: 'stale-version' })
      await source.close()
    })

    it('fails a read with `transport` when the channel dies, then reconnects or reports `not-connected`', async () => {
      await writeFile(join(root, 'data'), data)
      const source = await io.files.open(at('data'))
      channels.drop()
      await expect(collect(source.stream())).rejects.toMatchObject({ code: 'transport' })
      expect(await io.files.stat(at('data'))).toMatchObject({ size: data.length })
      channels.state.ready = false
      await expect(io.files.stat(at('data'))).rejects.toMatchObject({ code: 'not-connected' })
      await source.close()
    })
  })

  describe('channels', () => {
    it('separates browsing from bulk reads and degrades to one channel', async () => {
      await writeFile(join(root, 'data'), Buffer.alloc(100_000))
      const source = await io.files.open(at('data'))
      await io.files.list({ machineId: MACHINE, path: root })
      expect(channels.sessions.size).toBe(2)
      await source.close()
      await io.close()
      start()
      channels.state.maxSessions = 1
      const shared = await io.files.open(at('data'))
      const [page, bytes] = await Promise.all([io.files.list({ machineId: MACHINE, path: root }), collect(shared.stream())])
      expect(page.entries).toHaveLength(1)
      expect(bytes).toHaveLength(100_000)
      expect(channels.state.opened).toBe(1)
      await shared.close()
    })

    it('waits briefly for a session, then says none is free', async () => {
      channels.state.maxSessions = 0
      setTimeout(() => { channels.state.maxSessions = 1 }, 300)
      await io.files.list({ machineId: MACHINE, path: root })
      await io.close(); start()
      channels.state.maxSessions = 0
      await expect(io.files.list({ machineId: MACHINE, path: root })).rejects.toMatchObject({ code: 'busy' })
    })

    it('drops a channel whose Machine settings changed, and closes unused ones', async () => {
      await io.close()
      io = createMachineIo(channels, { idleMs: 50 })
      await io.files.stat({ machineId: MACHINE, path: root })
      channels.state.identity = 'second'
      await io.files.stat({ machineId: MACHINE, path: root })
      expect(channels.state.opened).toBe(2)
      await vi.waitFor(() => expect(channels.sessions.size).toBe(0))
    })

    it('keeps no session for brief checks, and does not extend one that is kept', async () => {
      const check = async () => await io.files.stat({ machineId: MACHINE, path: root }, undefined, { brief: true })
      await check()
      await vi.waitFor(() => expect(channels.sessions.size).toBe(0))
      await io.close()
      io = createMachineIo(channels, { idleMs: 300 })
      await io.files.stat({ machineId: MACHINE, path: root })
      const opened = channels.state.opened
      const checks = setInterval(() => { void check().catch(() => undefined) }, 40)
      try {
        await check()
        expect([channels.state.opened, channels.sessions.size]).toEqual([opened, 1])
        await vi.waitFor(() => expect(channels.sessions.size).toBe(0), 2_000)
      } finally { clearInterval(checks) }
    })
  })

  describe('versions', () => {
    it('detects a same-size change within the same second', async () => {
      const path = join(root, 'INCAR'), time = new Date(1_700_000_000_000)
      await writeFile(path, 'ENCUT=400'); await utimes(path, time, time)
      const read = await io.files.readText(at('INCAR'))
      expect((await io.files.stat(at('INCAR'))).version).toBe(read.version)
      await writeFile(path, 'ENCUT=520'); await utimes(path, time, time)
      expect((await io.files.stat(at('INCAR'))).version).not.toBe(read.version)
      await expect(io.files.writeText(at('INCAR'), text('mine'), read.version)).rejects.toMatchObject({ code: 'stale-version' })
      await expect(io.files.remove(at('INCAR'), read.version)).rejects.toMatchObject({ code: 'stale-version' })
      expect(await readFile(path, 'utf8')).toBe('ENCUT=520')
    })

    it('compares contents on save for a file too large for a digest in its version', async () => {
      const path = join(root, 'POSCAR'), time = new Date(1_700_000_000_000)
      const write = async (fill: string) => { await writeFile(path, fill.repeat(1_500_000)); await utimes(path, time, time) }
      await write('a')
      const read = await io.files.readText(at('POSCAR'))
      await write('b')
      // The documented limit of attributes alone.
      expect((await io.files.stat(at('POSCAR'))).version).toBe(read.version)
      await expect(io.files.writeText(at('POSCAR'), text('mine'), read.version)).rejects.toMatchObject({ code: 'stale-version' })
      await write('a')
      const saved = await io.files.writeText(at('POSCAR'), text('c'.repeat(1_400_000)), read.version)
      expect((await io.files.writeText(at('POSCAR'), text('small'), saved.version)).size).toBe(5)
    })
  })

  describe('text', () => {
    it('limits size and requires UTF-8', async () => {
      await writeFile(join(root, 'big'), 'x'.repeat(100))
      await writeFile(join(root, 'binary'), Buffer.from([0xff, 0x00]))
      await expect(io.files.readText(at('big'), { maxBytes: 99 })).rejects.toMatchObject({ code: 'too-large' })
      await expect(io.files.readText(at('binary'))).rejects.toMatchObject({ code: 'unsupported' })
    })

    it('saves with mode, BOM, line endings and an equal version afterwards', async () => {
      await writeFile(join(root, 'run.sh'), '\ufeffa\r\nb\r\n'); await chmod(join(root, 'run.sh'), 0o754)
      const read = await io.files.readText(at('run.sh'))
      expect(read).toMatchObject({ text: 'a\nb\n', encoding: 'utf-8-bom', eol: '\r\n' })
      const saved = await io.files.writeText(at('run.sh'), { ...read, text: 'a\nc\n' }, read.version)
      expect(await readFile(join(root, 'run.sh'), 'utf8')).toBe('\ufeffa\r\nc\r\n')
      expect((await stat(join(root, 'run.sh'))).mode & 0o7777).toBe(0o754)
      expect((await io.files.readText(at('run.sh'))).version).toBe(saved.version)
      expect(await leftovers(root)).toEqual([])
    })

    it('follows a symlink to its target and keeps the link', async () => {
      await mkdir(join(root, 'real')); await writeFile(join(root, 'real/in'), 'old'); await symlink('real/in', join(root, 'link'))
      const read = await io.files.readText(at('link'))
      expect((await io.files.stat(at('link'))).version).toBe(read.version)
      expect(await io.files.writeText(at('link'), text('new'), read.version)).toMatchObject({ kind: 'symlink', target: 'file', size: 3 })
      expect(await readlink(join(root, 'link'))).toBe('real/in')
      expect(await readFile(join(root, 'real/in'), 'utf8')).toBe('new')
    })

    it('creates a file with the account\'s default mode, only where none exists', async () => {
      const umask = process.umask(0o027)
      try {
        expect(await io.files.writeText(at('new'), text('x'), null)).toMatchObject({ size: 1, mode: 0o640 })
      } finally { process.umask(umask) }
      await expect(io.files.writeText(at('new'), text('y'), null)).rejects.toMatchObject({ code: 'already-exists' })
      await symlink('nowhere', join(root, 'dangling'))
      await expect(io.files.writeText(at('dangling'), text('y'), null)).rejects.toMatchObject({ code: 'already-exists' })
      expect(await readFile(join(root, 'new'), 'utf8')).toBe('x')
    })

    it('does not replace a file created while a new one is written', async () => {
      const rename = SftpClient.prototype.rename
      vi.spyOn(SftpClient.prototype, 'rename').mockImplementationOnce(async function (this: SftpClient, from, to) { await writeFile(join(root, 'new'), 'theirs'); await rename.call(this, from, to) })
      await expect(io.files.writeText(at('new'), text('mine'), null)).rejects.toMatchObject({ code: 'stale-version' })
      expect(await readFile(join(root, 'new'), 'utf8')).toBe('theirs')
      expect(await leftovers(root)).toEqual([])
    })

    it('respects a read-only file and a directory without write permission', async () => {
      await writeFile(join(root, 'locked'), 'x'); await chmod(join(root, 'locked'), 0o444)
      const locked = await io.files.readText(at('locked'))
      await expect(io.files.writeText(at('locked'), text('y'), locked.version)).rejects.toMatchObject({ code: 'permission-denied' })
      await writeFile(join(root, 'free'), 'x')
      const free = await io.files.readText(at('free'))
      await chmod(root, 0o500)
      await expect(io.files.writeText(at('free'), text('y'), free.version)).rejects.toMatchObject({ code: 'permission-denied', message: expect.stringContaining('directory') })
      expect(await readFile(join(root, 'free'), 'utf8')).toBe('x')
    })
  })

  describe('interrupted saves', () => {
    let version: FileVersion
    beforeEach(async () => { await writeFile(join(root, 'in'), 'original'); version = (await io.files.readText(at('in'))).version })
    const unchanged = async (): Promise<void> => { expect(await readFile(join(root, 'in'), 'utf8')).toBe('original') }

    it('removes the temporary file after cancellation', async () => {
      const controller = new AbortController()
      vi.spyOn(SftpClient.prototype, 'fsync').mockImplementationOnce(async () => { controller.abort() })
      await expect(io.files.writeText(at('in'), text('x'.repeat(500_000)), version, controller.signal)).rejects.toMatchObject({ code: 'aborted' })
      await unchanged()
      await vi.waitFor(async () => expect(await leftovers(root)).toEqual([]))
    })

    it('removes the temporary file on a new channel after losing the first', async () => {
      const fsync = SftpClient.prototype.fsync
      vi.spyOn(SftpClient.prototype, 'fsync').mockImplementationOnce(async function (this: SftpClient, handle) { channels.drop(); await fsync.call(this, handle) })
      await expect(io.files.writeText(at('in'), text('new'), version)).rejects.toMatchObject({ code: 'transport' })
      await unchanged()
      await vi.waitFor(async () => expect(await leftovers(root)).toEqual([]))
    })

    it('cleans up later when the connection was lost', async () => {
      const fsync = SftpClient.prototype.fsync
      vi.spyOn(SftpClient.prototype, 'fsync').mockImplementationOnce(async function (this: SftpClient, handle) { channels.state.ready = false; channels.drop(); await fsync.call(this, handle) })
      await expect(io.files.writeText(at('in'), text('new'), version)).rejects.toMatchObject({ code: 'transport' })
      await unchanged()
      expect(await leftovers(root)).toHaveLength(1)
      channels.state.ready = true
      await io.files.stat(at('in'))
      await vi.waitFor(async () => expect(await leftovers(root)).toEqual([]))
    })

    it('reports a full disk and keeps the original', async () => {
      const write = vi.spyOn(SftpClient.prototype, 'write').mockRejectedValueOnce(new SftpStatusError(4, 'Failure'))
      await expect(io.files.writeText(at('in'), text('new'), version)).rejects.toMatchObject({ code: 'no-space' })
      expect(write).toHaveBeenCalled()
      await unchanged()
      expect(await leftovers(root)).toEqual([])
    })

    it('rechecks the version just before the swap', async () => {
      const fsync = SftpClient.prototype.fsync
      vi.spyOn(SftpClient.prototype, 'fsync').mockImplementationOnce(async function (this: SftpClient, handle) { await writeFile(join(root, 'in'), 'theirs!!'); await fsync.call(this, handle) })
      await expect(io.files.writeText(at('in'), text('new'), version)).rejects.toMatchObject({ code: 'stale-version' })
      expect(await readFile(join(root, 'in'), 'utf8')).toBe('theirs!!')
      expect(await leftovers(root)).toEqual([])
    })
  })

  describe('without posix-rename', () => {
    beforeEach(async () => { await io.close(); start('-P', 'posix-rename'); await writeFile(join(root, 'in'), 'original') })

    it('replaces through a backup and removes it', async () => {
      const posix = vi.spyOn(SftpClient.prototype, 'posixRename')
      const { version } = await io.files.readText(at('in'))
      await io.files.writeText(at('in'), text('new'), version)
      expect(posix).not.toHaveBeenCalled()
      expect(await readdir(root)).toEqual(['in'])
      expect(await readFile(join(root, 'in'), 'utf8')).toBe('new')
    })

    it('puts the original back when the second rename fails', async () => {
      const { version } = await io.files.readText(at('in'))
      const rename = SftpClient.prototype.rename
      vi.spyOn(SftpClient.prototype, 'rename').mockImplementation(async function (this: SftpClient, from, to) {
        if (Buffer.from(from).toString().endsWith('.tmp')) throw new SftpStatusError(4, 'Failure')
        await rename.call(this, from, to)
      })
      await expect(io.files.writeText(at('in'), text('new'), version)).rejects.toMatchObject({ code: 'unsupported' })
      expect(await readdir(root)).toEqual(['in'])
      expect(await readFile(join(root, 'in'), 'utf8')).toBe('original')
    })
  })

  describe('entries', () => {
    it('creates, renames without replacing, and removes one entry at a time', async () => {
      await io.files.createDirectory(at('dir'))
      await expect(io.files.createDirectory(at('dir'))).rejects.toMatchObject({ code: 'already-exists' })
      await expect(io.files.createDirectory(at('no/parent'))).rejects.toMatchObject({ code: 'not-found' })
      await writeFile(join(root, 'a'), 'a'); await writeFile(join(root, 'dir/b'), 'b')
      await expect(io.files.rename(at('a'), join(root, 'dir/b'))).rejects.toMatchObject({ code: 'already-exists' })
      await expect(io.files.rename(at('gone'), join(root, 'c'))).rejects.toMatchObject({ code: 'not-found' })
      await io.files.rename(at('a'), join(root, 'new\nname'))
      expect(await readFile(join(root, 'new\nname'), 'utf8')).toBe('a')
      const version = async (name: string) => (await io.files.stat(at(name))).version
      await expect(io.files.remove(at('dir'), await version('dir'))).rejects.toMatchObject({ code: 'not-empty' })
      await io.files.remove(at('dir/b'), await version('dir/b'))
      await io.files.remove(at('dir'), await version('dir'))
      expect(await readdir(root)).toEqual(['new\nname'])
    })

    it('removes a link itself, never its target', async () => {
      await mkdir(join(root, 'dir')); await writeFile(join(root, 'dir/keep'), 'x'); await symlink('dir', join(root, 'link'))
      await io.files.remove(at('link'), (await io.files.stat(at('link'))).version)
      await expect(lstat(join(root, 'link'))).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await readdir(join(root, 'dir'))).toEqual(['keep'])
    })

    it('keeps the other hard link of a saved file as it was', async () => {
      await writeFile(join(root, 'one'), 'x'); await link(join(root, 'one'), join(root, 'two'))
      await io.files.writeText(at('one'), text('y'), (await io.files.stat(at('one'))).version)
      expect(await readFile(join(root, 'two'), 'utf8')).toBe('x')
    })
  })
})
