import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-api-workspace-files'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@dsh-slop/plugin'
import type { MachineFiles, MachineTerminals } from '@dsh-slop/workbench-contract'
import { Config as SharedConfig, validateConfig, type Config as SharedConfigShape } from '@dsh-slop/runtime-base'
import { z as schema } from 'zod'
import { FILE_ROUTES, type Route } from './host/file-routes.ts'
import { answer, MachineOffError, parseBody } from './host/http.ts'
import { connectedMachines, type MachineDirectory } from './host/connected-machines.ts'
import { TerminalLauncherHost } from './host/terminal-host.ts'
import { registerStructureTool } from './host/structure-tool.ts'
import type { WorkspaceOf } from './host/host-files.ts'
import { TrajectorySockets } from './host/trajectory/socket.ts'
import { Trajectories } from './host/trajectory/trajectories.ts'
import { TRAJECTORY_PATH, WORKBENCH_PATH, type FileOperation, type WorkbenchFeatures, type WorkbenchOperations } from './protocol.ts'
import type { IncomingMessage, ServerResponse } from 'node:http'

export const name = 'slop-workbench'
export const inject = ['slopRuntime', 'webServer']

export interface Config extends SharedConfigShape {
  readonly files: boolean
  readonly terminal: boolean
  readonly viewer: boolean
}
export const Config = z.object({
  ...(SharedConfig as unknown as { readonly dict: Record<string, never> }).dict,
  files: z.boolean().default(true).description('Machine files and editor in the right sidebar.'),
  terminal: z.boolean().default(true).description('Offer connected Machines in DSH’s terminal.'),
  viewer: z.boolean().default(true).description('Show structures and trajectories in the right sidebar and in Chat.'),
}) as unknown as z<Config>

/** What the Machine component provides while it is on. */
interface MachineAccess {
  readonly files: MachineFiles
  readonly terminals: MachineTerminals
  readonly directory: MachineDirectory
}

const terminalSchema = schema.strictObject({
  sessionId: schema.string().min(1).max(256),
  machineId: schema.string().min(1).max(128),
  machineName: schema.string().min(1).max(256),
  cwd: schema.string().max(4096).refine(value => value.startsWith('/') && !value.includes('\0')).exactOptional(),
})

export async function apply(ctx: Context, config: Config): Promise<void> {
  validateConfig(config)
  const warn = (error: unknown): void => { ctx.logger.warn(error instanceof Error ? error : new Error(String(error))) }
  let machine: MachineAccess | undefined

  let launcher: TerminalLauncherHost | undefined
  if (config.terminal) {
    launcher = new TerminalLauncherHost(config.dataRoot, {
      terminals: () => machine?.terminals,
      connected: async () => machine === undefined ? [] : await connectedMachines(machine.directory),
    }, warn)
    const owned = launcher
    ctx.effect(() => async () => { await owned.close() }, 'slop-workbench: terminal launcher')
    await owned.start()
  }

  const admission = { nonce: ctx.slopRuntime.nonce, trustedHosts: ctx.slopRuntime.trustedHosts }
  let workspaceOf: WorkspaceOf | undefined
  ctx.inject(['sessions', 'workspaceFiles'], scoped => {
    // Only the Host says where an open Session works. Neither the page nor the Agent can name a folder instead.
    workspaceOf = async (sessionId, signal) => {
      const id = sessionId as SessionId
      return scoped.sessions.get(id) === undefined ? undefined : (await scoped.workspaceFiles.scopeOf(id, signal))?.workspaceRoot
    }
    scoped.effect(() => () => { workspaceOf = undefined }, 'slop-workbench: Session workspaces')
  })
  const trajectories = new Trajectories({ machineFiles: () => machine?.files, workspaceOf: async (sessionId, signal) => await workspaceOf?.(sessionId, signal) })
  let pages: TrajectorySockets | undefined
  if (config.viewer) {
    const sockets = pages = new TrajectorySockets(trajectories, admission, warn)
    ctx.effect(() => async () => { sockets.close(); await trajectories.close() }, 'slop-workbench: trajectories')
    ctx.effect(() => ctx.webServer.registerUpgrade({ path: TRAJECTORY_PATH, handler: (request, socket, head) => { sockets.upgrade(request, socket, head) } }), 'slop-workbench: trajectory socket')
  }

  // Follows the Machine component: it may be off, or restart, while the workbench stays on.
  ctx.inject(['slopMachineIo', 'slopApplication'], scoped => {
    const { files, terminals } = scoped.slopMachineIo as { readonly files: MachineFiles; readonly terminals: MachineTerminals }
    machine = { files, terminals, directory: scoped.slopApplication as MachineDirectory }
    scoped.effect(() => async () => { machine = undefined; pages?.machineOff(); await Promise.all([launcher?.machineOff(), trajectories.closeMachines()]) }, 'slop-workbench: Machine access')
  })
  // Files in the workspace can be shown without the Machine component.
  if (config.viewer) ctx.inject(['tools'], scoped => {
    scoped.effect(() => registerStructureTool(scoped, { trajectories, directory: () => machine?.directory }, warn), 'slop-workbench: structure tool')
  })

  const route = (path: string, handler: (request: IncomingMessage, response: ServerResponse) => Promise<unknown>): void => {
    ctx.effect(() => ctx.webServer.register({
      kind: 'exact', path: `${WORKBENCH_PATH}/${path}`,
      handler: (request, response) => { void answer(request, response, admission, warn, async () => await handler(request, response)) },
    }), `slop-workbench: ${path}`)
  }

  const features: WorkbenchFeatures = { files: config.files, terminal: config.terminal, viewer: config.viewer }
  route('features', async request => await parseBody(request, schema.strictObject({}), 1024).then(() => features))

  const fileRoute = <K extends FileOperation>(operation: K, definition: Route<K>): void => {
    route(operation, async (request, response): Promise<WorkbenchOperations[K]['response']> => {
      const body = await parseBody(request, definition.schema, definition.limit)
      if (machine === undefined) throw new MachineOffError()
      if (definition.changes) return await definition.run(machine.files, body, undefined)
      const gone = new AbortController()
      response.once('close', () => { gone.abort() })
      return await definition.run(machine.files, body, gone.signal)
    })
  }
  if (config.files) for (const operation of Object.keys(FILE_ROUTES) as FileOperation[]) fileRoute(operation, FILE_ROUTES[operation] as Route<typeof operation>)

  if (launcher !== undefined) {
    const terminal = launcher
    route('terminal', async request => {
      const { sessionId, ...target } = await parseBody(request, terminalSchema, 64 * 1024)
      if (machine === undefined) throw new MachineOffError()
      terminal.prepare(sessionId, target)
      return { shellPath: terminal.shellPath }
    })
  }
}
