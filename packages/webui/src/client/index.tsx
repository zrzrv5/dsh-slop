import { registerSkillReadPresentation } from '../skill-read-presentation.tsx'
import { registerShellHistory } from '../chat-status-registration.tsx'
import type { ReactNode } from 'react'
import '../style.css'
import { Service, type Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-commands/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-chat/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import slopRemote from '@dsh-slop/plugin/remote'
import { MachineConnectionChatCard, MachineTransferProgressChatCard } from '../ChatPresentationCards.tsx'
import { en, NAMESPACE, zh, type MachineCardTranslate } from '../machine-card-locales.ts'
import cardCss from '../MachineCards.module.css'
import { MachineInfoCard } from '../MachineInfoCard.tsx'
import { QueueNotice, queueNoticeDefinition } from '../QueueNotice.tsx'
import {
  SetupMachineCard,
  SetupMachineSubmissionMarker,
} from '../SetupConversationCard.tsx'
import {
  machineConnectionChatDefinition,
  machineInfoChatDefinition,
  machineTransferProgressChatDefinition,
  setupMachineChatDefinition,
  setupMachineSubmissionChatDefinition,
} from '../chat-presentation-definitions.ts'
import { SlopUiProvider } from '../context.tsx'
import type { SlopRemoteClient } from '../remote-client.ts'
import { createSlopStore, useSlopState, type SlopStore } from '../store.ts'
import { createDshRemoteClient } from './remote-adapter.ts'
import { BehaviorSettings } from '../BehaviorSettings.tsx'
import { SlopSettings } from '../SlopSettings.tsx'
import { createSettingsTabRegistry, type SlopSettingsTabRegistry } from '../settings-tabs.ts'
import { createBehaviorSettingsSource } from './behavior-source.ts'
import type { SettingsRemote } from './settings-remote.ts'

/** Services consumed by the Machine and Knowledge browser surfaces. */
export const inject = [
  'slots',
  'locale',
  'remote',
  'uiConversation',
  'uiWorkspace',
] as const

type SlotName = keyof import('@deepseek-ai/dsh-client-ui-slots/client').SlotMap & string

export function register(ctx: ClientContext, name: SlotName, options: Record<string, unknown>, component: unknown): void {
  ctx.slots.inject(name, () => ctx.slots.register({ name, ...options } as never, component as never))
}

type MachineCardNode = 'slop-setup-machine' | 'slop-setup-machine-submission' | 'slop-machine-info' | 'slop-machine-connection' | 'slop-machine-transfer-progress'
type MachineCardProps<K extends MachineCardNode> = PropsRuntime<'conversation.chat.node', K> & { readonly t: MachineCardTranslate }

/** Register Machine setup/access, Machine Info, and the product settings surfaces. */
export async function apply(ctx: ClientContext): Promise<() => Promise<void>> {
  const disposeRemote = await ctx.remote.$mount(slopRemote)
  let ownedStore: SlopStore | undefined
  try {
    const client = createDshRemoteClient(ctx, ctx.get('remote.slop'))
    const store = createSlopStore(client)
    ownedStore = store
    store.suspend()
    // The settings Remote is resolved on each call, so a profile without it only loses the settings tabs that use it.
    const settings: SettingsRemote = {
      describe: async () => await (ctx.get('remote.settings') as SettingsRemote).describe(),
      update: async (ns, patch, revision) => await (ctx.get('remote.settings') as SettingsRemote).update(ns, patch, revision),
    }
    const runtime = new SlopUiRuntime(ctx, client, store, settings)

    ctx.effect(() => ctx.locale.register(NAMESPACE, 'en', en), 'dsh-slop: Machine cards, English')
    ctx.effect(() => ctx.locale.register(NAMESPACE, 'zh', zh), 'dsh-slop: Machine cards, Chinese')
    registerSkillReadPresentation(ctx)
    registerShellHistory(ctx, client, store)
    ctx.uiConversation.events.register(setupMachineChatDefinition)
    ctx.uiConversation.events.register(setupMachineSubmissionChatDefinition)
    ctx.uiConversation.events.register(machineInfoChatDefinition)
    ctx.uiConversation.events.register(machineConnectionChatDefinition)
    ctx.uiConversation.events.register(machineTransferProgressChatDefinition)
    ctx.uiConversation.events.register(queueNoticeDefinition)

    // One settings section; each enabled component adds its own tab to it.
    const behaviorSource = createBehaviorSettingsSource(settings)
    runtime.settingsTabs.register({ id: 'behavior', order: 10, label: 'Behavior', render: () => <BehaviorSettings source={behaviorSource} /> })
    register(ctx, 'settings.section', { id: 'dsh-slop', order: 30, label: 'DSH-SLOP' }, () => <SlopSettings tabs={runtime.settingsTabs} />)
    register(
      ctx,
      'conversation.chat.commandview',
      { key: 'setupmachine' },
      // The command lifecycle stays in history; its business node renders the card.
      () => null,
    )
    register(ctx, 'conversation.chat.node', { key: 'slop-queue-notice' }, (props: PropsRuntime<'conversation.chat.node', 'slop-queue-notice'>) => <QueueNotice node={props.node} />)
    const machineCard = <K extends MachineCardNode>(key: K, render: (props: MachineCardProps<K>) => ReactNode): void => {
      register(ctx, 'conversation.chat.node', { key, locale: NAMESPACE }, (props: MachineCardProps<K>) =>
        <SlopUiProvider client={client} store={store}><MachineHistory store={store} t={props.t}>{render(props)}</MachineHistory></SlopUiProvider>)
    }
    machineCard('slop-setup-machine', props => <SetupMachineCard cardId={props.node.data.toolCallId} input={props.node.data.input} t={props.t} useInput={props.useInput} inputActions={props.inputActions} />)
    machineCard('slop-setup-machine-submission', props => <SetupMachineSubmissionMarker messageId={props.node.data.messageId} />)
    machineCard('slop-machine-info', props => <MachineInfoCard machineInfo={props.node.data.machineInfo} t={props.t} />)
    machineCard('slop-machine-connection', props => <MachineConnectionChatCard node={props.node} t={props.t} />)
    machineCard('slop-machine-transfer-progress', props => <MachineTransferProgressChatCard node={props.node} t={props.t} />)

    let disposed = false
    return async () => {
      if (disposed) return
      disposed = true
      store.destroy()
      await disposeRemote()
    }
  } catch (error) {
    ownedStore?.destroy()
    await disposeRemote()
    throw error
  }
}

function MachineHistory({ store, t, children }: { store: SlopStore; t: MachineCardTranslate; children: ReactNode }): ReactNode {
  const state = useSlopState(store)
  return <div className={cardCss.surface}>{state.enabled === false ? <small>{t('disabled')}</small> : null}<fieldset disabled={state.enabled === false} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>{children}</fieldset></div>
}
declare module '@deepseek-ai/cordis' { interface Context { slopUi: SlopUiRuntime } }
class SlopUiRuntime extends Service {
  /** Tabs of the DSH-SLOP settings section; component clients register theirs while enabled. */
  readonly settingsTabs: SlopSettingsTabRegistry = createSettingsTabRegistry()
  constructor(ctx: ClientContext, readonly client: SlopRemoteClient, readonly store: SlopStore, readonly settings: SettingsRemote) { super(ctx, 'slopUi') }
}
