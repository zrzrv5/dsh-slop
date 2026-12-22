/** Input that is not what its format promises. The message names the source, the place and what was expected. */
export class TrajectoryFormatError extends Error {
  override readonly name = 'TrajectoryFormatError'
  readonly source: string
  /** Offset in the uncompressed text, or in the compressed file for a damaged `.gz`. */
  readonly byte: number | undefined

  constructor(source: string, detail: string, place: { readonly byte?: number; readonly compressedByte?: number; readonly line?: number } = {}) {
    const where = [
      place.line === undefined ? '' : `line ${place.line}`,
      place.byte === undefined ? '' : `byte ${place.byte}`,
      place.compressedByte === undefined ? '' : `compressed byte ${place.compressedByte}`,
    ].filter(part => part !== '').join(', ')
    super(`${source}: ${detail}${where === '' ? '' : ` (${where})`}`)
    this.source = source
    this.byte = place.byte ?? place.compressedByte
  }
}

/** Input that stops before the structure it started is complete. */
export class IncompleteError extends TrajectoryFormatError {}

export interface ErrorMessage { readonly name: string; readonly message: string; readonly source?: string; readonly byte?: number }

/** Class instances do not survive `postMessage`; these two carry one across a worker boundary. */
export function packError(error: unknown): ErrorMessage {
  if (error instanceof TrajectoryFormatError) return { name: error.name, message: error.message, source: error.source, ...(error.byte === undefined ? {} : { byte: error.byte }) }
  return error instanceof Error ? { name: error.name, message: error.message } : { name: 'Error', message: String(error) }
}

export function unpackError(packed: ErrorMessage): Error {
  const error = packed.source === undefined ? new Error(packed.message) : Object.create(TrajectoryFormatError.prototype) as TrajectoryFormatError
  return Object.defineProperties(error, Object.fromEntries(
    Object.entries({ name: packed.name, message: packed.message, source: packed.source, byte: packed.byte, stack: error.stack ?? `${packed.name}: ${packed.message}` })
      .filter(([, value]) => value !== undefined).map(([key, value]) => [key, { value, configurable: true, writable: true, enumerable: false }]),
  )) as Error
}
