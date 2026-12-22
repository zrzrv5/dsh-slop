import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-terminal-controller/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-chat/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import { FileTypeIcon, GuideArtworkFiles } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-files/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { createElement, Fragment } from 'react'
import { createCall, hostNonce, type WorkbenchCall } from './api.ts'
import { Documents, tabKey, tabTitle, type FileTabParams } from './documents.ts'
import type { EditorModule } from './editor/index.ts'
import { FilesController } from './files-controller.ts'
import { editorPhrasesZh, en, NAMESPACE, zh, type WorkbenchTranslate } from './locales.ts'
import { MachineFile, MachineFileTitle, type MachineFileFace } from './MachineFile.tsx'
import { MachineFiles, type MachineFilesFace } from './MachineFiles.tsx'
import { followMachines, type MachinesState, type SlopUi } from './machines.ts'
import { Store } from './store.ts'
import type { ViewerModule } from './trajectory/chunk.ts'
import { connectTrajectories, TrajectoryLink } from './trajectory/link.ts'
import { MachineTrajectory, type TrajectoryFace } from './trajectory/MachineTrajectory.tsx'
import { viewerKey, Viewers, viewerTitle, type ViewerTabParams } from './trajectory/open-trajectory.ts'
import { CARD_NODE, structureCardDefinition } from './trajectory/structure-card.ts'
import { StructureFigure, type StructureFace } from './trajectory/StructureFigure.tsx'
import { openMachineTerminal } from './terminal.ts'
import css from './workbench.module.css'

declare module '@deepseek-ai/dsh-client-ui-sidebar-right/client' {
  interface SidebarRightTabParamsMap {
    'slop-machine-files': undefined
    'slop-machine-file': FileTabParams
    'slop-trajectory': ViewerTabParams
  }
}

export const inject = ['slots', 'locale', 'sidebarRight', 'sidebarRightTabs', 'slopUi']

const FILES = 'slop-machine-files'
const FILE = 'slop-machine-file'
const VIEWER = 'slop-trajectory'

/** DSH loads this sibling script when it is first asked for. */
declare const require: { async(path: string): Promise<unknown> }
const loadEditor = async (): Promise<EditorModule> => await require.async('./client.editor.js') as EditorModule
const loadViewer = async (): Promise<ViewerModule> => await require.async('./client.viewer.js') as ViewerModule

type OpenViewer = (params: ViewerTabParams) => void
type OpenFolder = (sessionId: SessionId, machineId: string, folder: string) => void

/** What both parts need. */
interface Shared {
  readonly call: WorkbenchCall
  readonly machines: Store<MachinesState>
  readonly followMachines: () => () => void
  readonly t: WorkbenchTranslate
}

export async function apply(ctx: Context): Promise<void> {
  const nonce = hostNonce()
  const call = createCall(undefined, nonce)
  const features = await call('features', {})
  // With only the terminal on, DSH's own terminal menu offers the Machines.
  if (!features.files && !features.viewer) return

  const slop = (ctx as unknown as { readonly slopUi: SlopUi }).slopUi
  ctx.effect(() => ctx.locale.register(NAMESPACE, 'en', en), 'slop-workbench: English')
  ctx.effect(() => ctx.locale.register(NAMESPACE, 'zh', zh), 'slop-workbench: Chinese')
  const machines = new Store<MachinesState>({ phase: 'loading', machines: [] })
  const shared: Shared = { call, machines, followMachines: sharedFollower(() => followMachines(slop, machines)), t: ctx.locale.bind(NAMESPACE) as WorkbenchTranslate }

  const openViewer: OpenViewer | undefined = features.viewer ? params => { ctx.sidebarRight.openContent(VIEWER, params, { key: viewerKey(params) }) } : undefined
  const openFolder = features.files ? applyFiles(ctx, shared, features.terminal, openViewer) : undefined
  if (openViewer !== undefined) applyViewer(ctx, shared, new TrajectoryLink(connectTrajectories(nonce)), openViewer, openFolder)
}

/** The files tab, the editor and comparisons. Returns how to show a folder in the files tab. */
function applyFiles(ctx: Context, { call, machines, followMachines, t }: Shared, withTerminal: boolean, openViewer: OpenViewer | undefined): OpenFolder {
  const documents = new Documents()
  const controllers = new Map<SessionId, FilesController>()
  const controllerOf = (sessionId: SessionId): FilesController => {
    let files = controllers.get(sessionId)
    if (files === undefined) { files = new FilesController(call); controllers.set(sessionId, files) }
    return files
  }
  const terminal = new Store<Context | undefined>(undefined)
  ctx.effect(() => () => { documents.dispose() }, 'slop-workbench: open files')
  if (withTerminal) ctx.inject(['webTerminals'], scoped => {
    terminal.set(scoped)
    scoped.effect(() => () => { terminal.set(undefined) }, 'slop-workbench: terminal')
  })

  ctx.effect(() => {
    const warn = (event: BeforeUnloadEvent): void => { if (documents.dirty.getSnapshot().size > 0) event.preventDefault() }
    window.addEventListener('beforeunload', warn)
    return () => { window.removeEventListener('beforeunload', warn) }
  }, 'slop-workbench: unsaved text')
  ctx.effect(() => ctx.sidebarRight.registerCloseHandler(FILE, (_sessionId, tab) => {
    const document = documents.get(tab.contentId)
    if (document?.state.getSnapshot().dirty === true) {
      ctx.sidebarRight.focus(tab.id)
      document.setClosing(true)
      // DSH keeps the tab when its close handler throws.
      throw new Error('This file has unsaved changes.')
    }
    documents.close(tab.contentId)
  }), 'slop-workbench: closing a file')

  ctx.effect(() => ctx.sidebarRightTabs.register({
    id: FILES, kind: FILES, title: () => t('files.title'),
    guide: [{ id: 'machine', order: 12, title: () => t('files.title'), description: () => t('files.description'), icon: GuideArtworkFiles }],
  }), 'slop-workbench: files tab')
  ctx.effect(() => ctx.sidebarRightTabs.register({ id: FILE, kind: FILE, title: tabTitle }), 'slop-workbench: file tab')

  const filesFace = (sessionId: SessionId): MachineFilesFace => {
    const openTerminal: MachineFilesFace['openTerminal'] = new Store<ReturnType<MachineFilesFace['openTerminal']['getSnapshot']>>(undefined)
    const offer = (): void => {
      const scoped = terminal.getSnapshot()
      openTerminal.set(scoped === undefined ? undefined : async target => { await openMachineTerminal(scoped, call, sessionId, target, AbortSignal.timeout(30_000)) })
    }
    offer()
    ctx.effect(() => terminal.subscribe(offer), 'slop-workbench: terminal availability')
    return {
      files: controllerOf(sessionId), machines, openTerminal, followMachines,
      openFile: params => { ctx.sidebarRight.openContent(FILE, params, { key: tabKey(params) }) },
      ...(openViewer === undefined ? {} : { openViewer }),
    }
  }
  const faces = new Map<SessionId, MachineFilesFace>()
  const fileFace: MachineFileFace = {
    documents, call, loadEditor, ...(openViewer === undefined ? {} : { openViewer }),
    comparisonLabels: () => ({ keep: t('diff.keep'), revert: t('diff.revert'), phrases: isChinese(ctx) ? editorPhrasesZh : {} }),
  }
  ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
    name: 'sidebar.right.pane.tab', key: FILES, locale: NAMESPACE,
    inject: (sessionId: SessionId) => {
      const face = faces.get(sessionId) ?? filesFace(sessionId)
      faces.set(sessionId, face)
      return face
    },
  }, MachineFiles)), 'slop-workbench: files')
  ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({ name: 'sidebar.right.pane.tab', key: FILE, locale: NAMESPACE, inject: () => fileFace }, MachineFile)), 'slop-workbench: file')
  ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({ name: 'sidebar.right.pane.tab.title', key: FILES }, FilesTitle)), 'slop-workbench: files title')
  ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({ name: 'sidebar.right.pane.tab.title', key: FILE, locale: NAMESPACE, inject: () => ({ documents }) }, MachineFileTitle)), 'slop-workbench: file title')

  return (sessionId, machineId, folder) => {
    controllerOf(sessionId).show(machineId, folder)
    ctx.sidebarRight.openTab(FILES)
  }
}

/** The viewer tab and the structure cards in Chat. */
function applyViewer(ctx: Context, { machines, followMachines }: Shared, link: TrajectoryLink, openViewer: OpenViewer, openFolder: OpenFolder | undefined): void {
  const viewers = new Viewers(link)
  ctx.effect(() => () => { viewers.dispose(); link.close() }, 'slop-workbench: open structures')
  ctx.effect(() => ctx.sidebarRight.registerCloseHandler(VIEWER, (_sessionId, tab) => { viewers.close(tab.contentId) }), 'slop-workbench: closing a structure')
  ctx.effect(() => ctx.sidebarRightTabs.register({ id: VIEWER, kind: VIEWER, title: viewerTitle }), 'slop-workbench: viewer tab')

  const face: TrajectoryFace = { viewers, machines, followMachines, loadViewer, viewerLocale: () => isChinese(ctx) ? 'zh-CN' : 'en' }
  ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({ name: 'sidebar.right.pane.tab', key: VIEWER, locale: NAMESPACE, inject: () => face }, MachineTrajectory)), 'slop-workbench: viewer')
  ctx.inject(['uiConversation'], scoped => { scoped.uiConversation.events.register(structureCardDefinition) })
  const cards = new Map<SessionId, StructureFace>()
  ctx.effect(() => ctx.slots.inject('conversation.chat.node', () => ctx.slots.register({
    name: 'conversation.chat.node', key: CARD_NODE, locale: NAMESPACE,
    inject: (sessionId: SessionId) => {
      const card = cards.get(sessionId) ?? {
        ...face, link, sessionId, openViewer,
        ...(openFolder === undefined ? {} : { openMachineFolder: (machineId: string, folder: string) => { openFolder(sessionId, machineId, folder) } }),
        // DSH's own files tab shows the workspace.
        openHostFolder: (path: string) => { ctx.sidebarRight.openTab('files', { params: { path } }) },
      }
      cards.set(sessionId, card)
      return card
    },
  }, StructureFigure)), 'slop-workbench: structure card')
}

const isChinese = (ctx: Context): boolean => ctx.locale.getLocale().active === 'zh'

/** Many components follow the Machines, one of them asks. */
function sharedFollower(follow: () => () => void): () => () => void {
  let followers = 0, stop: (() => void) | undefined
  return () => {
    if (followers++ === 0) stop = follow()
    return () => { if (--followers === 0) stop?.() }
  }
}

function FilesTitle({ useTabInfo }: PropsRuntime<'sidebar.right.pane.tab.title'>) {
  return createElement(Fragment, null, createElement(FileTypeIcon, { kind: 'folder', size: 16, className: css.titleIcon }), useTabInfo().tab.title)
}
