import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-terminal-controller/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { WorkbenchError, type WorkbenchCall } from './api.ts'
import { baseName, displayName } from './paths.ts'

/** DSH lists shells once it has looked for our launcher; this says that it did not find it. */
export class TerminalUnavailableError extends Error {}

/** Open DSH's own terminal on a Machine folder. `ctx` must have DSH's terminal service. */
export async function openMachineTerminal(ctx: Context, call: WorkbenchCall, sessionId: SessionId, target: { readonly machineId: string; readonly machineName: string; readonly cwd: string }, signal: AbortSignal): Promise<void> {
  const { shells, selectedShell } = await ctx.webTerminals.launchShells(sessionId, signal)
  const { shellPath } = await call('terminal', { sessionId, ...target }, signal)
  if (!shells.some(shell => shell.path === shellPath)) throw new TerminalUnavailableError()
  const before = new Set(ctx.sidebarRight.tabsIn(sessionId).map(tab => tab.id))
  // DSH's published types leave out the terminal tab's parameters.
  ctx.sidebarRight.openTabIn(sessionId, 'terminal', { params: { shellPath } as never })
  const tab = ctx.sidebarRight.tabsIn(sessionId).find(item => item.kind === 'terminal' && !before.has(item.id))
  if (tab === undefined) throw new WorkbenchError('request', 'DSH did not open a terminal tab.')
  const view = ctx.webTerminals.view(sessionId, tab.id, tab.contentId, undefined, shellPath)
  const settled = (): boolean => {
    const state = view.state.getSnapshot()
    if (state.info === undefined && state.phase !== 'failed' && state.phase !== 'closed') return false
    // DSH remembers the shell it just started; the person's own choice stays the default.
    if (selectedShell !== undefined && selectedShell !== shellPath) ctx.webTerminals.selectShell(selectedShell)
    if (state.info !== undefined) void view.rename(`${displayName(target.machineName)} · ${displayName(baseName(target.cwd))}`)
    return true
  }
  if (settled()) return
  const unsubscribe = view.state.subscribe(() => { if (settled()) unsubscribe() })
}
