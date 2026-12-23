import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, realpath, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { loginShellIn } from '../../src/remote-io/machine-terminals.ts'
import { readPipelined, readRange, READ_CHUNK_BYTES } from '../../src/remote-io/pipelined-read.ts'
import { decodeRemoteName, encodeRemoteName, remotePathBytes } from '../../src/remote-io/remote-path.ts'
import { decodeText, encodeText } from '../../src/remote-io/text-content.ts'
import { collect, temporaryRoot } from './fixtures.ts'

describe('remote names', () => {
  it.each([
    ['UTF-8', Buffer.from('数据 “x”\n')], ['Latin-1', Buffer.from([0x63, 0xe9, 0x2e, 0x67, 0x7a])], ['lone continuation bytes', Buffer.from([0x80, 0xbf, 0x41])],
    ['a truncated sequence', Buffer.from([0x41, 0xe6, 0x95])], ['an encoded surrogate', Buffer.from([0xed, 0xb2, 0x80])], ['a BOM', Buffer.from([0xef, 0xbb, 0xbf, 0x41])], ['mixed', Buffer.concat([Buffer.from('é'), Buffer.from([0xff]), Buffer.from('😀')])],
  ])('keeps %s bytes through a string and JSON', (_name, bytes) => {
    const text = decodeRemoteName(bytes)
    expect(encodeRemoteName(JSON.parse(JSON.stringify(text)) as string)).toEqual(bytes)
  })

  it('gives different bytes different names', () => {
    expect(decodeRemoteName(Buffer.from([0xe9]))).not.toBe(decodeRemoteName(Buffer.from('é')))
  })

  it.each(['relative', '', '/nul\0', '/\ud800', `/${'x'.repeat(5000)}`])('rejects the path %j', path => {
    expect(() => remotePathBytes(path)).toThrow(expect.objectContaining({ code: 'unsupported' }))
  })
})

describe('text content', () => {
  it.each(['a\nb\n', 'a\r\nb\r\n', 'a\r\nb\n', 'a\rb\r\n', '', '\r\n', 'no newline', '\ufeffa\r\n', '\ufeff\ufeffx', '\r\r\n'])('restores %j exactly', source => {
    const bytes = Buffer.from(source)
    expect(encodeText(decodeText(bytes))).toEqual(bytes)
  })
  it('normalizes only uniform CRLF', () => {
    expect(decodeText(Buffer.from('a\r\nb\r\n'))).toEqual({ text: 'a\nb\n', eol: '\r\n', encoding: 'utf-8' })
    expect(decodeText(Buffer.from('a\r\nb\n'))).toMatchObject({ text: 'a\r\nb\n', eol: '\n' })
  })
  it('rejects bytes that are not UTF-8', () => {
    expect(() => decodeText(Buffer.from([0x1f, 0x8b, 0xff]))).toThrow(expect.objectContaining({ code: 'unsupported' }))
  })
})

describe('pipelined reads', () => {
  const data = Uint8Array.from({ length: 10 * READ_CHUNK_BYTES + 77 }, (_, index) => index * 7 % 251)

  it('keeps order when replies are short and arrive out of order', async () => {
    const readAt = async (offset: number, length: number) => {
      await new Promise(resolve => { setTimeout(resolve, offset / READ_CHUNK_BYTES % 3 * 4) })
      return data.subarray(offset, Math.min(offset + Math.min(length, 20_000), data.length))
    }
    expect(await collect(readPipelined(readAt, { initialWindow: 2 }))).toEqual(Buffer.from(data))
    expect(await readRange(readAt, 5, 100_000)).toEqual(data.slice(5, 100_005))
    expect(await readRange(readAt, data.length - 3, 10)).toEqual(data.slice(-3))
  })

  it('stops issuing requests when the consumer pauses, ends or cancels', async () => {
    let issued = 0
    const readAt = async (_offset: number, length: number) => { issued += 1; return new Uint8Array(length) }
    const chunks = readPipelined(readAt, { window: () => 4 })
    await chunks.next()
    await new Promise(resolve => { setTimeout(resolve, 20) })
    expect(issued).toBe(4)
    await chunks.next()
    expect(issued).toBe(5)
    await chunks.return()
    const controller = new AbortController()
    const cancelled = readPipelined(readAt, { window: () => 4, signal: controller.signal })
    await cancelled.next()
    const before = issued
    controller.abort()
    await expect(cancelled.next()).rejects.toMatchObject({ code: 'aborted' })
    expect(issued).toBe(before)
  })
})

const shells = ['/bin/sh', '/bin/bash', '/bin/zsh', '/bin/csh', '/bin/tcsh', '/bin/dash', '/usr/bin/fish', '/opt/homebrew/bin/fish'].filter(path => process.platform === 'win32' || existsSync(path))
describe('the start directory command', () => {
  it.skipIf(process.platform === 'win32').each(shells)('enters hostile names unchanged through %s', async shell => {
    const root = await temporaryRoot()
    try {
      for (const name of ['plain', `it's $(touch pwned) \`id\` "q" !! %s \\n \\\\ ;&|`, 'trailing newline\n\n', '-n', '数据*?~']) {
        const directory = join(root, name)
        await mkdir(directory)
        // The login shell is replaced with a program that prints where it was started.
        const output = execFileSync(shell, ['-c', loginShellIn(directory)], { cwd: root, env: { PATH: '/usr/bin:/bin', HOME: root, SHELL: '/bin/sh' }, input: 'pwd -P; printf .\n', encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'] })
        expect(output.slice(output.indexOf('\u0007') + 1)).toContain(`${await realpath(directory)}\n.`)
      }
      expect(existsSync(join(root, 'pwned'))).toBe(false)
    } finally { await rm(root, { recursive: true, force: true }) }
  })
})
