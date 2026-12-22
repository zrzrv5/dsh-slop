/**
 * The program behind DSH's "Machine terminal" shell. It joins its own terminal to the Host's local
 * socket and knows nothing about SSH. DSH supplies `DSH_SESSION_ID`; the generated wrapper supplies the rest.
 */
import { connect } from 'node:net'
import { frame, FrameReader, FrameType } from './frames.ts'

const { DSH_SESSION_ID: session = '', DSH_SLOP_TERMINAL_SOCKET: path = '', DSH_SLOP_TERMINAL_TOKEN: token = '' } = process.env
const { stdin, stdout } = process
const size = () => ({ cols: stdout.columns ?? 80, rows: stdout.rows ?? 24 })
let code: number | undefined

const socket = connect(path)
const finish = (exitCode: number, message?: string): void => {
  if (stdin.isTTY) stdin.setRawMode(false)
  if (message !== undefined) stdout.write(`${message}\r\n`)
  process.exitCode = exitCode
  stdin.destroy()
  socket.destroy()
}

socket.once('connect', () => {
  if (stdin.isTTY) stdin.setRawMode(true)
  socket.write(frame(FrameType.hello, JSON.stringify({ token, session, ...size() })))
  stdout.on('resize', () => { socket.write(frame(FrameType.resize, JSON.stringify(size()))) })
  stdin.on('data', (data: Buffer) => { if (!socket.write(frame(FrameType.data, data))) { stdin.pause(); socket.once('drain', () => { stdin.resume() }) } })
  stdin.once('end', () => { socket.end() })
})
const reader = new FrameReader()
socket.on('data', chunk => {
  for (const { type, body } of reader.push(chunk)) {
    if (type === FrameType.exit) code = (JSON.parse(body.toString()) as { code: number }).code
    else if (type === FrameType.data && !stdout.write(body)) { socket.pause(); stdout.once('drain', () => { socket.resume() }) }
  }
})
// The Host always says goodbye with an exit code, so anything else means that it went away.
socket.once('close', () => { finish(code ?? 1, code === undefined ? '\r\nDSH-SLOP stopped. Open a new terminal once it is back.' : undefined) })
socket.once('error', () => { finish(1, 'DSH-SLOP is not running, or its workbench is off.') })
