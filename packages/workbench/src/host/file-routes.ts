import type { FileVersion, MachineFiles } from '@dsh-slop/workbench-contract'
import { z } from 'zod'
import { MAX_EDIT_BYTES, type FileOperation, type WorkbenchOperations } from '../protocol.ts'

/** A path of 4096 bytes with every byte escaped, twice, plus the other fields. */
const PATH_BODY_BYTES = 64 * 1024
/** JSON escapes a control character as six bytes. */
const SAVE_BODY_BYTES = MAX_EDIT_BYTES * 6 + PATH_BODY_BYTES

/** A path on the Host, in the spelling of its system. {@link HostFiles} decides what may be read. */
export const hostPath = z.string().min(1).max(4096).refine(value => !value.includes('\0'))
export const path = z.string().min(1).max(4096).refine(value => value.startsWith('/') && !value.includes('\0'))
export const target = { machineId: z.string().min(1).max(128), path }
const version = z.string().min(1).max(1024).transform(value => value as FileVersion)

export interface Route<K extends FileOperation> {
  readonly schema: z.ZodType<WorkbenchOperations[K]['request']>
  readonly limit: number
  /** A change runs to its end even when the browser goes away, so its outcome is never left half known. */
  readonly changes: boolean
  run(files: MachineFiles, request: WorkbenchOperations[K]['request'], signal: AbortSignal | undefined): Promise<WorkbenchOperations[K]['response']>
}

const read = <K extends FileOperation>(schema: z.ZodType<WorkbenchOperations[K]['request']>, run: Route<K>['run']): Route<K> => ({ schema, limit: PATH_BODY_BYTES, changes: false, run })
const change = <K extends FileOperation>(schema: z.ZodType<WorkbenchOperations[K]['request']>, run: Route<K>['run'], limit = PATH_BODY_BYTES): Route<K> => ({ schema, limit, changes: true, run })
const done = async (work: Promise<void>): Promise<{ readonly ok: true }> => { await work; return { ok: true } }

export const FILE_ROUTES: { readonly [K in FileOperation]: Route<K> } = {
  home: read<'home'>(z.strictObject({ machineId: target.machineId }), async (files, request, signal) => ({ path: await files.home(request.machineId, signal) })),
  list: read<'list'>(z.strictObject({ ...target, cursor: z.string().max(8192).exactOptional() }), async (files, { cursor, ...at }, signal) =>
    await files.list(at, { ...(cursor === undefined ? {} : { cursor }), ...(signal === undefined ? {} : { signal }) })),
  stat: read<'stat'>(z.strictObject(target), async (files, at, signal) => await files.stat(at, signal)),
  read: read<'read'>(z.strictObject(target), async (files, at, signal) => await files.readText(at, { maxBytes: MAX_EDIT_BYTES, ...(signal === undefined ? {} : { signal }) })),
  save: change<'save'>(
    z.strictObject({ ...target, text: z.string(), encoding: z.enum(['utf-8', 'utf-8-bom']), eol: z.enum(['\n', '\r\n']), expected: version.nullable() }),
    async (files, { machineId, path: at, expected, ...file }) => await files.writeText({ machineId, path: at }, file, expected),
    SAVE_BODY_BYTES,
  ),
  mkdir: change<'mkdir'>(z.strictObject(target), async (files, at) => await done(files.createDirectory(at))),
  rename: change<'rename'>(z.strictObject({ ...target, destination: path }), async (files, { destination, ...at }) => await done(files.rename(at, destination))),
  remove: change<'remove'>(z.strictObject({ ...target, expected: version }), async (files, { expected, ...at }) => await done(files.remove(at, expected))),
}
