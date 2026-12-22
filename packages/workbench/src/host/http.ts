import type { IncomingMessage, ServerResponse } from 'node:http'
import { MachineIoError, type MachineIoErrorCode } from '@dsh-slop/workbench-contract'
import { admitLocalRequest, HttpAdmissionError, writeJson } from '@dsh-slop/runtime-base/admission'
import type { z } from 'zod'
import type { WorkbenchErrorCode, WorkbenchFailure } from '../protocol.ts'

/** The request needs the Machine component, which is off. */
export class MachineOffError extends Error {
  override readonly name = 'MachineOffError'
  constructor() { super('The Machine component is off.') }
}

const STATUS: Readonly<Record<WorkbenchErrorCode, number>> = {
  request: 400,
  'machine-off': 503,
  'not-connected': 503,
  busy: 429,
  'not-found': 404,
  'permission-denied': 403,
  'not-a-file': 422,
  'not-a-directory': 422,
  'already-exists': 409,
  'not-empty': 409,
  'stale-version': 409,
  'too-large': 413,
  'no-space': 507,
  unsupported: 422,
  aborted: 408,
  transport: 502,
}

/** The code of a Machine failure. `execution` may load its own copy of the contract, so the class is not compared. */
export function errorCode(error: unknown): MachineIoErrorCode | undefined {
  return error instanceof MachineIoError || (error instanceof Error && error.name === 'MachineIoError' && 'code' in error) ? (error as MachineIoError).code : undefined
}

/** Everything the browser learns about a failure. Unexpected errors keep their text on the Host. */
export function describeFailure(error: unknown): { readonly status: number; readonly body: WorkbenchFailure } | undefined {
  if (error instanceof HttpAdmissionError) return { status: error.status, body: { error: error.message, code: 'request' } }
  if (error instanceof MachineOffError) return { status: STATUS['machine-off'], body: { error: error.message, code: 'machine-off' } }
  const code = errorCode(error)
  return code === undefined ? undefined : { status: STATUS[code] ?? 500, body: { error: (error as Error).message, code } }
}

/** Read one JSON body of at most `limit` bytes. */
async function readBody(request: IncomingMessage, limit: number): Promise<unknown> {
  if (request.method !== 'POST') throw new HttpAdmissionError(405, 'POST required')
  if (request.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') throw new HttpAdmissionError(415, 'application/json required')
  const declared = request.headers['content-length']
  if (declared !== undefined && (!/^\d+$/u.test(declared) || Number(declared) > limit)) throw new HttpAdmissionError(413, 'request body too large')
  const chunks: Buffer[] = []
  let length = 0
  for await (const chunk of request as AsyncIterable<Buffer>) {
    length += chunk.length
    if (length > limit) throw new HttpAdmissionError(413, 'request body too large')
    chunks.push(chunk)
  }
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))) as unknown } catch { throw new HttpAdmissionError(400, 'invalid JSON body') }
}

export interface Admission {
  readonly nonce: string
  readonly trustedHosts: readonly string[]
}

/** Admit a request exactly as the other SLOP routes do, then answer it as JSON. */
export async function answer(request: IncomingMessage, response: ServerResponse, admission: Admission, warn: (error: unknown) => void, run: () => Promise<unknown>): Promise<void> {
  try {
    admitLocalRequest(request, admission.nonce, true, admission.trustedHosts)
    if (request.url?.includes('?') === true) throw new HttpAdmissionError(400, 'query parameters are not allowed')
    writeJson(response, 200, await run())
  } catch (error) {
    const failure = describeFailure(error)
    if (failure === undefined) warn(error)
    if (response.headersSent || response.destroyed) return
    writeJson(response, failure?.status ?? 500, failure?.body ?? { error: 'The Host could not finish this request.', code: 'request' })
  }
}

export async function parseBody<T>(request: IncomingMessage, schema: z.ZodType<T>, limit: number): Promise<T> {
  const parsed = schema.safeParse(await readBody(request, limit))
  if (!parsed.success) throw new HttpAdmissionError(400, 'invalid request')
  return parsed.data
}
