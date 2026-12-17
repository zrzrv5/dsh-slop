import type { Context } from '@deepseek-ai/cordis'
import type {} from './index.tsx'
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'
import { SlopUiProvider } from '../context.tsx'
import '../style.css'
export const inject = ['slots', 'slopUi', 'uiWorkspace']
import { MachineSettings } from '../MachineSettings.tsx'
import { registerMachineStatus } from '../chat-status-registration.tsx'
import { MachineKeepAlive } from '../MachineKeepAlive.tsx'
import { createMachineKeepAliveSource } from './machine-keepalive-source.ts'
export async function apply(ctx: Context): Promise<() => void> {
  const { client, store } = ctx.slopUi
  await store.activate()
  registerMachineStatus(ctx, client, store)
  const keepAliveSource = createMachineKeepAliveSource(ctx.slopUi.settings)
  ctx.effect(() => ctx.slopUi.settingsTabs.register({ id: 'machines', order: 20, label: 'Machines', render: () => <SlopUiProvider client={client} store={store}><MachineSettings compact /><MachineKeepAlive source={keepAliveSource} /></SlopUiProvider> }), 'slopUi.settingsTabs.machines')
  return () => store.suspend()
}
