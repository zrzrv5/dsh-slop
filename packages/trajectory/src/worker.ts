/** Entry of the one worker file. A worker either indexes one trajectory or decodes frames for any of them. */
import { parentPort } from 'node:worker_threads'
import { decodeFrame } from './decode.ts'
import { packError } from './errors.ts'
import { Indexer } from './indexer.ts'
import type { DecodeReply, DecodeRequest, IndexReply, IndexRequest } from './protocol.ts'

const port = parentPort!
let indexer: Indexer | undefined

const buffers = (frame: { readonly positions: Float32Array }): ArrayBuffer[] => [frame.positions.buffer as ArrayBuffer]

port.on('message', (request: IndexRequest | DecodeRequest) => {
  try {
    switch (request.kind) {
      case 'decode': {
        const frame = decodeFrame(request)
        port.postMessage({ kind: 'frame', frame } satisfies DecodeReply, buffers(frame))
        break
      }
      case 'open':
        indexer = new Indexer(request, (reply: IndexReply) => { port.postMessage(reply, reply.kind === 'first' ? buffers(reply.frame) : []) })
        break
      case 'source': indexer!.start(request); break
      case 'bytes': indexer!.bytes(request.bytes, request.last); break
    }
  } catch (error) {
    port.postMessage({ kind: 'failed', error: packError(error) } satisfies DecodeReply)
  }
})
