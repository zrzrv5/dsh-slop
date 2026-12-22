import { isUtf8 } from 'node:buffer'
import { MachineIoError, type TextFile } from '@dsh-slop/workbench-contract'

type TextContent = Omit<TextFile, 'version'>

/**
 * Decode an editable file so that saving unchanged text restores the same bytes.
 * `eol` is CRLF, with `\n` in `text`, only when every line ends that way. Otherwise the
 * text is verbatim, including any stray carriage returns.
 */
export function decodeText(bytes: Uint8Array): TextContent {
  if (!isUtf8(bytes)) throw new MachineIoError('unsupported', 'The file is not UTF-8 text.')
  const hasBom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
  const raw = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8', hasBom ? 3 : 0)
  const crlf = raw.includes('\r\n') && !/\r(?!\n)|(?<!\r)\n/u.test(raw)
  return { text: crlf ? raw.replaceAll('\r\n', '\n') : raw, encoding: hasBom ? 'utf-8-bom' : 'utf-8', eol: crlf ? '\r\n' : '\n' }
}

export function encodeText({ text, encoding, eol }: TextContent): Buffer {
  if (/\p{Cs}/u.test(text)) throw new MachineIoError('unsupported', 'The text contains a character that UTF-8 cannot store.')
  return Buffer.from((encoding === 'utf-8-bom' ? '\ufeff' : '') + (eol === '\r\n' ? text.replace(/\r?\n/gu, '\r\n') : text), 'utf8')
}
