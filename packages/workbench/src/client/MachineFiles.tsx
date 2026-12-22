import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react'
import clsx from 'clsx'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type { TreeDirectoryState, TreeEntry } from '@deepseek-ai/dsh-client-ui-sidebar-files/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type { PropsLocale, PropsRenderFactories, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { IconChevronDownOutlineRegular, IconEllipsisOutlineRegular, IconPlusOutlineRegular, IconRefreshOutlineRegular, Menu, StateDot, Tooltip, writeClipboard, type MenuEntry, type StateDotState } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { FileEntry, FileStat } from '@dsh-slop/workbench-contract'
import { asFailure } from './api.ts'
import { DeleteDialog, NameDialog } from './Dialogs.tsx'
import type { FileTabParams } from './documents.ts'
import { isDirectory, isFile, type FilesController, type FilesState } from './files-controller.ts'
import { failureText } from './locales.ts'
import type { MachineChoice, MachinesState, MachineStatus } from './machines.ts'
import { ConnectionNotice, concernsConnection, Notice } from './Notice.tsx'
import { baseName, crumbs, displayName, isText, joinPath, parentPath, resolvePath } from './paths.ts'
import { useStore, type Store } from './store.ts'
import { folderMayHoldStructure, looksLikeStructure, mayBeText, partsOfRun } from './trajectory/names.ts'
import type { ViewerTabParams } from './trajectory/open-trajectory.ts'
import { TerminalUnavailableError } from './terminal.ts'
import css from './workbench.module.css'

export interface MachineFilesFace {
  readonly files: FilesController
  readonly machines: Store<MachinesState>
  readonly followMachines: () => () => void
  readonly openFile: (params: FileTabParams) => void
  /** Absent while the viewer is off. */
  readonly openViewer?: (params: ViewerTabParams) => void
  /** Absent while DSH's terminal or ours is off. */
  readonly openTerminal: Store<((target: { readonly machineId: string; readonly machineName: string; readonly cwd: string }) => Promise<void>) | undefined>
}

export type MachineFilesProps = PropsRuntime<'sidebar.right.pane.tab'> & PropsRenderFactories & PropsLocale<'slopWorkbench'> & MachineFilesFace

export const STATUS_DOT: Record<MachineStatus, StateDotState> = { ready: 'done', connecting: 'ongoing', blocked: 'warning', disconnected: 'idle' }

type Dialog =
  | { readonly kind: 'file' | 'folder'; readonly directory: string }
  | { readonly kind: 'rename'; readonly path: string }
  | { readonly kind: 'remove'; readonly stat: FileStat; readonly entry: FileEntry }

interface EntryMenu { readonly path: string; readonly entry: FileEntry; readonly x: number; readonly y: number; readonly from: HTMLElement }

/** DSH's tree places an entry under the text before its last `/`, so the key of `/` is empty. */
const treeKey = (path: string): string => path === '/' ? '' : path

/** The folders on screen, in the shape that DSH's tree reads. */
export function treeOf({ root, levels, expanded, showHidden }: FilesState, describe: (failure: NonNullable<FilesState['failure']>) => string) {
  const entries: TreeEntry[] = []
  const directories: Record<string, TreeDirectoryState> = {}
  const byPath = new Map<string, FileEntry>()
  const partial: { readonly path: string; readonly count: number; readonly loading: boolean }[] = []
  for (const path of root === undefined ? [] : new Set([root, ...expanded])) {
    const level = levels[path]
    if (level === undefined) { directories[treeKey(path)] = { loading: true }; continue }
    let omitted = false
    for (const entry of level.entries) {
      const hidden = entry.name.startsWith('.')
      if (hidden && !showHidden) { omitted = true; continue }
      const child = joinPath(path, entry.name)
      byPath.set(child, entry)
      entries.push({ path: child, name: displayName(entry.name), meta: { kind: isDirectory(entry) ? 'directory' : isFile(entry) ? 'file' : 'other', hidden, size: entry.size } })
    }
    directories[treeKey(path)] = {
      ...(level.loading && level.entries.length === 0 ? { loading: true } : {}),
      // One notice above the tree already tells about the connection.
      ...(level.failure === undefined || (concernsConnection(level.failure) && level.entries.length > 0) ? {} : { failure: describe(level.failure) }),
      ...(omitted ? { omitted: 'hidden' } : {}),
    }
    if (level.next !== undefined) partial.push({ path, count: level.entries.length, loading: level.loading })
  }
  return { root: root === undefined ? '' : treeKey(root), entries, directories, byPath, partial }
}

export function MachineFiles(props: MachineFilesProps): ReactNode {
  const { t, files, followMachines, openFile, openViewer, useTabInfo, useInput, inputActions } = props
  const { tab } = useTabInfo()
  const machines = useStore(props.machines)
  const state = useStore(files.state)
  const openTerminal = useStore(props.openTerminal)
  const input = useInput(value => value)
  const [dialog, setDialog] = useState<Dialog>()
  const [menu, setMenu] = useState<EntryMenu>()
  const [comparing, setComparing] = useState<string>()
  const [problem, setProblem] = useState<string>()
  const [typing, setTyping] = useState(false)
  const machine = machines.machines.find(item => item.id === state.machineId)
  const name = machine?.name ?? ''

  useEffect(() => followMachines(), [followMachines])
  useEffect(() => tab.actions.bindCommands({ refresh: () => { void files.refresh() } }), [tab.actions, files])
  useEffect(() => { if (machines.phase === 'ready') files.restore(machines.machines.map(item => item.id)) }, [machines, files])
  // Whatever a missing connection stopped continues once it is back.
  useEffect(() => { if (machine?.status === 'ready') void files.resume() }, [machine?.status, machine?.connection, files])

  const describe = useCallback((failure: Parameters<typeof failureText>[1]) => failureText(t, failure, name), [t, name])
  const tree = useMemo(() => treeOf(state, describe), [state, describe])
  const live = useRef({ tree, machine, comparing })
  live.current = { tree, machine, comparing }
  const report = (error: unknown): void => { setProblem(describe(asFailure(error))) }

  const openMenu = useCallback((path: string, from: HTMLElement, point?: { readonly x: number; readonly y: number }): void => {
    const entry = live.current.tree.byPath.get(path)
    if (entry === undefined) return
    const box = from.getBoundingClientRect()
    setMenu({ path, entry, from, ...point ?? { x: box.left, y: box.bottom } })
  }, [])
  // The tree redraws when these change, so they stay the same objects.
  const treeOptions = useMemo(() => ({
    slots: {
      accessory: ({ entry }: { readonly entry: TreeEntry }) => (
        <button type="button" className={clsx(css.tool, css.rowTool)} aria-label={t('actions', { name: entry.name })} aria-haspopup="menu"
          onClick={event => { openMenu(entry.path, event.currentTarget) }}><IconEllipsisOutlineRegular /></button>
      ),
    },
  }), [t, openMenu])
  const treeInput = useMemo(() => ({
    root: tree.root, entries: tree.entries, directories: tree.directories, expanded: state.expanded,
    onToggle: (entry: TreeEntry, expand: boolean) => { files.toggle(entry.path, expand) },
    onOpen: (entry: TreeEntry) => {
      const { machine, comparing } = live.current
      if (machine === undefined) return
      setComparing(undefined)
      if (openViewer !== undefined && comparing === undefined && looksLikeStructure(entry.path) === 'yes') openViewer({ machineId: machine.id, machineName: machine.name, path: entry.path })
      else openFile({ machineId: machine.id, machineName: machine.name, path: entry.path, ...(comparing === undefined || comparing === entry.path ? {} : { original: comparing }) })
    },
    rowTriggerProps: (entry: TreeEntry) => ({
      onContextMenu: (event: React.MouseEvent<HTMLElement>) => { event.preventDefault(); openMenu(entry.path, event.currentTarget, { x: event.clientX, y: event.clientY }) },
    }),
  }), [tree, state.expanded, files, openFile, openViewer, openMenu])

  if (machines.phase === 'off') return <Notice title={t('machine.off')}>{t('machine.off.hint')}</Notice>
  if (machines.phase === 'loading') return <Notice title={t('loading')} />
  if (machines.phase === 'failed') return <Notice alert title={t('machine.unavailable')} />
  if (machines.machines.length === 0) return <Notice title={t('machine.none')}>{t('machine.none.hint')}</Notice>
  if (machine === undefined) {
    return (
      <Notice title={t('machine.choose')} actions={<ul className={css.choices}>
        {machines.machines.map(item => <li key={item.id}><button type="button" className={css.choice} onClick={() => { files.select(item.id) }}><MachineLabel t={t} machine={item} /></button></li>)}
      </ul>} />
    )
  }

  const { root } = state
  const terminalIn = (cwd: string): void => {
    openTerminal?.({ machineId: machine.id, machineName: machine.name, cwd }).catch((error: unknown) => {
      setProblem(error instanceof TerminalUnavailableError ? t('terminal.unavailable') : t('terminal.failed', { reason: describe(asFailure(error)) }))
    })
  }
  const copy = (path: string): void => { void writeClipboard(path).then(copied => { if (!copied) setProblem(t('copy.failed')) }) }
  const terminalItem: MenuEntry[] = openTerminal === undefined ? [] : [{ id: 'terminal', label: t('terminal') }]
  const partsFor = (path: string): readonly string[] => partsOfRun(path, state.levels[parentPath(path)]?.entries)
  const viewItems = (path: string, entry: FileEntry): MenuEntry[] => {
    if (openViewer === undefined) return []
    const kind = looksLikeStructure(path), parts = isFile(entry) ? partsFor(path) : []
    return [
      ...(isFile(entry) ? kind !== undefined : isDirectory(entry) && folderMayHoldStructure(path, state.levels[path]?.entries)) ? [{ id: 'view', label: t('view') }] : [],
      ...parts.length > 0 ? [{ id: 'parts', label: t('view.parts', { count: parts.length }) }] : [],
      ...isFile(entry) && kind === 'yes' && mayBeText(path) ? [{ id: 'text', label: t('open.text') }] : [],
    ]
  }
  const entryItems = (path: string, entry: FileEntry): MenuEntry[] => [
    ...viewItems(path, entry),
    ...isDirectory(entry) ? [{ id: 'root', label: t('root.here') }, ...terminalItem, { id: 'file', label: t('new.file') }, { id: 'folder', label: t('new.folder') }] : [],
    ...isFile(entry) ? [{ id: 'compare', label: t('compare') }] : [],
    // A name that is not valid text cannot go through the clipboard.
    ...isText(path) ? [{ id: 'copy', label: t('copy.path') }] : [],
    { type: 'separator', id: 'change' }, { id: 'rename', label: t('rename') }, { id: 'remove', label: t('remove'), danger: true },
  ]
  const act = (id: string, path: string, entry?: FileEntry): void => {
    setProblem(undefined)
    switch (id) {
      case 'root': files.go(path); break
      case 'view': openViewer?.({ machineId: machine.id, machineName: machine.name, path }); break
      case 'parts': openViewer?.({ machineId: machine.id, machineName: machine.name, path, parts: partsFor(path).filter(part => part !== path) }); break
      case 'text': openFile({ machineId: machine.id, machineName: machine.name, path }); break
      case 'terminal': terminalIn(path); break
      case 'file': case 'folder': setDialog({ kind: id, directory: path }); break
      case 'compare': setComparing(path); break
      case 'copy': copy(path); break
      case 'rename': setDialog({ kind: 'rename', path }); break
      case 'remove': files.stat(path).then(stat => { setDialog({ kind: 'remove', stat, entry: entry! }) }, report); break
      case 'hidden': files.setHidden(!state.showHidden); break
      case 'home': void files.home(); break
      case 'goto': setTyping(true); break
    }
  }

  const failures = [state.failure, ...Object.values(state.levels).map(level => level.failure)]
  const connection = failures.find(failure => failure !== undefined && concernsConnection(failure))
  // The shared connection state notices a lost connection only at its next use.
  const status = connection?.code === 'not-connected' || connection?.code === 'transport' ? 'disconnected' : machine.status
  const listed = root !== undefined && (state.levels[root]?.entries.length ?? 0) > 0
  return (
    <div className={css.page} data-slop-files={machine.id}>
      <div className={css.header}>
        <HeaderMenu className={css.machine} label={`${t('machine.choose')}: ${machine.name}, ${t(`status.${status}`)}`} selectedId={machine.id}
          items={machines.machines.map(item => ({ id: item.id, label: <MachineLabel t={t} machine={item} /> }))} onSelect={id => { setComparing(undefined); files.select(id) }}>
          <StateDot state={STATUS_DOT[status]} /><span className={css.machineName}>{machine.name}</span><IconChevronDownOutlineRegular className={css.chevron} />
        </HeaderMenu>
        <Tooltip label={t('refresh')} side="bottom" delayMs={500}>
          <button type="button" className={css.tool} aria-label={t('refresh')} onClick={() => { setProblem(undefined); void files.refresh() }}><IconRefreshOutlineRegular /></button>
        </Tooltip>
        {root !== undefined && <HeaderMenu className={css.tool} label={t('new')} align="end" items={[{ id: 'file', label: t('new.file') }, { id: 'folder', label: t('new.folder') }]} onSelect={id => { act(id, root) }}><IconPlusOutlineRegular /></HeaderMenu>}
        <HeaderMenu className={css.tool} label={t('more')} align="end" selectedId={state.showHidden ? 'hidden' : undefined} onSelect={id => { act(id, root ?? '/') }} items={[
          ...openViewer !== undefined && root !== undefined && folderMayHoldStructure(root, state.levels[root]?.entries) ? [{ id: 'view', label: t('view') }] : [],
          ...root === undefined ? [] : terminalItem, { id: 'home', label: t('home') }, { id: 'goto', label: t('goto') },
          ...root !== undefined && isText(root) ? [{ id: 'copy', label: t('copy.path') }] : [], { type: 'separator', id: 'view' }, { id: 'hidden', label: t('hidden') },
        ]}><IconEllipsisOutlineRegular /></HeaderMenu>
      </div>
      {root !== undefined && (typing
        ? <PathField label={t('goto.label')} path={root} onClose={() => { setTyping(false) }} onGo={path => { files.go(path) }} />
        : <Breadcrumb label={t('path')} path={root} onGo={path => { files.go(path) }} />)}
      {comparing !== undefined && <div className={css.strip} role="status"><span>{t('compare.pick', { name: displayName(baseName(comparing)) })}</span><button type="button" className={css.link} onClick={() => { setComparing(undefined) }}>{t('cancel')}</button></div>}
      {problem !== undefined && <div className={css.strip} role="alert"><span>{problem}</span><button type="button" className={css.link} onClick={() => { setProblem(undefined) }}>{t('close')}</button></div>}
      {connection !== undefined && <ConnectionNotice key={`${machine.id}:${connection.code}`} t={t} failure={connection} machine={machine} signIn={{ input, actions: inputActions }} onRetry={() => { void files.refresh() }} />}
      {state.failure !== undefined && connection === undefined && <Notice alert title={describe(state.failure)} actions={<button type="button" className={css.link} onClick={() => { files.go('/') }}>/</button>} />}
      {(connection === undefined || listed) && state.failure === undefined && (
        <div className={css.tree} data-slop-tree onKeyDown={moveBetweenRows}>{root === undefined ? <p className={css.quiet}>{t('loading')}</p> : props.renderFactorySlot('sidebar.files.tree', treeInput, treeOptions)}</div>
      )}
      {tree.partial.length > 0 && <div className={css.partial}>{tree.partial.map(({ path, count, loading }) => (
        <div key={path}><span>{t('page.partial', { name: displayName(baseName(path)), count: count.toLocaleString() })}</span><button type="button" className={css.link} disabled={loading} onClick={() => { void files.more(path) }}>{t(loading ? 'loading' : 'page.more')}</button></div>
      ))}</div>}
      {menu !== undefined && <Menu open portal contextual autoFocus anchor={null} anchorPoint={menu} returnFocus={() => menu.from} items={entryItems(menu.path, menu.entry)} onClose={() => { setMenu(undefined) }}
        onSelect={id => { setMenu(undefined); act(id, menu.path, menu.entry) }} />}
      {(dialog?.kind === 'file' || dialog?.kind === 'folder') && <NameDialog t={t} machine={name} action={t('create')} title={t(`dialog.${dialog.kind}`, { folder: displayName(baseName(dialog.directory)) })} onClose={() => { setDialog(undefined) }}
        onSubmit={async value => {
          if (dialog.kind === 'folder') { await files.createFolder(dialog.directory, value); return }
          openFile({ machineId: machine.id, machineName: machine.name, path: await files.createFile(dialog.directory, value) })
        }} />}
      {dialog?.kind === 'rename' && <NameDialog t={t} machine={name} action={t('rename.action')} title={t('dialog.rename', { name: displayName(baseName(dialog.path)) })} initial={baseName(dialog.path)} onClose={() => { setDialog(undefined) }}
        onSubmit={async value => { await files.rename(dialog.path, value) }} />}
      {dialog?.kind === 'remove' && <DeleteDialog t={t} machine={name} stat={dialog.stat} entry={dialog.entry} onClose={() => { setDialog(undefined) }} onDelete={async () => { await files.remove(dialog.stat) }} />}
    </div>
  )
}

/** DSH's tree is a list of buttons, so Tab alone would need two presses per row. */
function moveBetweenRows(event: React.KeyboardEvent<HTMLElement>): void {
  if (event.altKey || event.ctrlKey || event.metaKey || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
  const rows = [...event.currentTarget.querySelectorAll<HTMLElement>('[data-files-entry] > div > button:first-child')]
  const current = rows.findIndex(row => row.parentElement!.contains(document.activeElement))
  if (current < 0) return
  event.preventDefault()
  rows[event.key === 'Home' ? 0 : event.key === 'End' ? rows.length - 1 : Math.max(0, Math.min(rows.length - 1, current + (event.key === 'ArrowDown' ? 1 : -1)))]!.focus()
}

function MachineLabel({ t, machine }: { readonly t: MachineFilesProps['t']; readonly machine: MachineChoice }): ReactNode {
  return <span className={css.machineLabel}><StateDot state={STATUS_DOT[machine.status]} /><span>{machine.name}<small>{machine.status === 'ready' ? <code>{machine.endpoint}</code> : t(`status.${machine.status}`)}</small></span></span>
}

function HeaderMenu({ className, label, items, onSelect, selectedId, align = 'start', children }: {
  readonly className: string | undefined
  readonly label: string
  readonly items: readonly MenuEntry[]
  readonly onSelect: (id: string) => void
  readonly selectedId?: string | undefined
  readonly align?: 'start' | 'end'
  readonly children: ReactNode
}): ReactNode {
  const [open, setOpen] = useState(false)
  return <Menu open={open} portal autoFocus align={align} items={items} selectedId={selectedId} onClose={() => { setOpen(false) }} onSelect={id => { setOpen(false); onSelect(id) }}
    anchor={<button type="button" className={className} aria-label={label} title={label} aria-haspopup="menu" aria-expanded={open} onClick={() => { setOpen(!open) }}>{children}</button>} />
}

function Breadcrumb({ label, path, onGo }: { readonly label: string; readonly path: string; readonly onGo: (path: string) => void }): ReactNode {
  const list = useRef<HTMLElement>(null)
  // The current folder is the end of the path, so that end stays in view, also when the pane appears or narrows.
  useEffect(() => {
    const observer = new ResizeObserver(() => { list.current!.scrollLeft = list.current!.scrollWidth })
    observer.observe(list.current!)
    return () => { observer.disconnect() }
  }, [path])
  const parts = crumbs(path)
  return (
    <nav ref={list} className={css.breadcrumb} aria-label={label}>
      {parts.map((part, index) => index === parts.length - 1
        ? <span key={part.path} aria-current="location">{part.name}</span>
        : <span key={part.path}><button type="button" onClick={() => { onGo(part.path) }}>{part.name}</button>{index > 0 && <i aria-hidden="true">/</i>}</span>)}
    </nav>
  )
}

function PathField({ label, path, onGo, onClose }: { readonly label: string; readonly path: string; readonly onGo: (path: string) => void; readonly onClose: () => void }): ReactNode {
  const [value, setValue] = useState(isText(path) ? path : parentPath(path))
  const submit = (event: FormEvent): void => { event.preventDefault(); onClose(); onGo(resolvePath(path, value)) }
  return (
    <form className={css.breadcrumb} onSubmit={submit}>
      <input className={css.path} aria-label={label} autoFocus value={value} spellCheck={false} autoComplete="off" autoCapitalize="off"
        onFocus={event => { event.target.select() }} onBlur={onClose} onChange={event => { setValue(event.target.value) }}
        onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); onClose() } }} />
    </form>
  )
}
