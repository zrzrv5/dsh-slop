import { WORKBENCH_PATH, type WorkbenchErrorCode, type WorkbenchFailure, type WorkbenchOperation, type WorkbenchOperations } from '../protocol.ts'

/** `offline` means that the browser could not reach the Host. */
export type FailureCode = WorkbenchErrorCode | 'offline'

export class WorkbenchError extends Error {
  override readonly name = 'WorkbenchError'
  constructor(readonly code: FailureCode, message: string) { super(message) }
}

export type WorkbenchCall = <K extends WorkbenchOperation>(operation: K, request: WorkbenchOperations[K]['request'], signal?: AbortSignal) => Promise<WorkbenchOperations[K]['response']>

export function asFailure(error: unknown): WorkbenchError {
  return error instanceof WorkbenchError ? error : new WorkbenchError('request', error instanceof Error ? error.message : String(error))
}

const NONCE = /^[A-Za-z0-9_-]{16,256}$/u
function nonceOf(value: unknown): string | undefined {
  const nonce = typeof value === 'object' && value !== null && 'csrfNonce' in value ? value.csrfNonce : undefined
  return typeof nonce === 'string' && NONCE.test(nonce) ? nonce : undefined
}

/** Calls the Host routes. The nonce changes when the Host restarts, so a refusal reads it again once. */
export function createCall(request: typeof fetch = globalThis.fetch.bind(globalThis)): WorkbenchCall {
  let nonce = nonceOf((globalThis as { __DSH_SLOP_BOOT__?: unknown }).__DSH_SLOP_BOOT__)
  const refresh = async (): Promise<boolean> => {
    const response = await request('/dsh-slop/browser-bootstrap', { credentials: 'same-origin', cache: 'no-store' })
    const fresh = response.ok ? nonceOf(await response.json()) : undefined
    if (fresh === undefined || fresh === nonce) return false
    nonce = fresh
    return true
  }
  const send = async (operation: string, body: string, signal: AbortSignal | undefined) => await request(`${WORKBENCH_PATH}/${operation}`, {
    method: 'POST', credentials: 'same-origin', body, ...(signal === undefined ? {} : { signal }),
    headers: { 'content-type': 'application/json', 'x-dsh-slop-csrf': nonce ?? '' },
  })
  const failureOf = async (response: Response): Promise<WorkbenchError> => {
    const failure = await response.json().catch(() => undefined) as WorkbenchFailure | undefined
    return typeof failure?.code === 'string' ? new WorkbenchError(failure.code, failure.error) : new WorkbenchError('request', `The Host answered ${response.status}.`)
  }
  return async (operation, body, signal) => {
    // Well-formed JSON escapes the lone surrogates that stand for undecodable bytes in a name.
    const text = JSON.stringify(body)
    try {
      if (nonce === undefined) await refresh()
      let response = await send(operation, text, signal)
      if (response.ok) return await response.json()
      let failure = await failureOf(response)
      if (response.status === 403 && failure.code === 'request' && await refresh()) {
        response = await send(operation, text, signal)
        if (response.ok) return await response.json()
        failure = await failureOf(response)
      }
      throw failure
    } catch (error) {
      if (error instanceof WorkbenchError) throw error
      if (signal?.aborted === true) throw new WorkbenchError('aborted', 'Cancelled.')
      throw new WorkbenchError('offline', 'The Host did not answer.')
    }
  }
}
