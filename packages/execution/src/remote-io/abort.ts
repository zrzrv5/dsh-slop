import { MachineIoError } from '@dsh-slop/workbench-contract'

export function abortedError(signal?: AbortSignal): MachineIoError {
  return new MachineIoError('aborted', 'The operation was cancelled.', signal?.reason === undefined ? {} : { cause: signal.reason })
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted === true) throw abortedError(signal)
}

/**
 * Stop waiting for `work` when `signal` fires. The remote side may still finish it:
 * `late` receives that value, for example to close a handle nobody will use.
 */
export async function abortable<T>(work: Promise<T>, signal?: AbortSignal, late?: (value: T) => void): Promise<T> {
  if (signal === undefined) return await work
  let onAbort: (() => void) | undefined
  const cancelled = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      reject(abortedError(signal))
      void work.then(value => late?.(value), () => undefined)
    }
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  })
  try { return await Promise.race([work, cancelled]) } finally { signal.removeEventListener('abort', onAbort!) }
}
