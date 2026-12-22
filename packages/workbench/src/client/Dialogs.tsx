import { useId, useState, type FormEvent, type ReactNode } from 'react'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { FileEntry, FileStat } from '@dsh-slop/workbench-contract'
import { asFailure, type WorkbenchError } from './api.ts'
import { failureText, type WorkbenchTranslate } from './locales.ts'
import { baseName, displayName, nameProblem } from './paths.ts'
import css from './workbench.module.css'

interface Common {
  readonly t: WorkbenchTranslate
  readonly machine: string
  readonly onClose: () => void
}

/** Ask for one name. It stays open, with the reason, when the Machine refuses. */
export function NameDialog({ t, machine, title, action, initial = '', onSubmit, onClose }: Common & {
  readonly title: string
  readonly action: string
  readonly initial?: string
  readonly onSubmit: (name: string) => Promise<void>
}): ReactNode {
  const id = useId()
  const [name, setName] = useState(initial)
  const [problem, setProblem] = useState<string>()
  const [busy, setBusy] = useState(false)
  const submit = (event: FormEvent): void => {
    event.preventDefault()
    const invalid = nameProblem(name)
    if (invalid !== undefined) { setProblem(t(`name.${invalid}`)); return }
    if (name === initial) { onClose(); return }
    setBusy(true)
    setProblem(undefined)
    onSubmit(name).then(onClose, (error: unknown) => { setBusy(false); setProblem(failureText(t, asFailure(error), machine)) })
  }
  return (
    <Modal open onClose={onClose} title={title} closeLabel={t('close')} footer={<>
      <Button variant="outline" onClick={onClose}>{t('cancel')}</Button>
      <Button variant="primary" type="submit" form={id} disabled={busy}>{action}</Button>
    </>}>
      <form id={id} onSubmit={submit} className={css.form}>
        <input
          className={css.field} aria-label={t('dialog.name')} autoFocus value={name} spellCheck={false} autoComplete="off" autoCapitalize="off"
          aria-invalid={problem !== undefined} aria-describedby={problem === undefined ? undefined : `${id}-problem`}
          onChange={event => { setName(event.target.value); setProblem(undefined) }}
          // Keep the extension when a file is renamed.
          onFocus={event => { const dot = initial.lastIndexOf('.'); event.target.setSelectionRange(0, dot > 0 ? dot : initial.length) }}
        />
        {problem !== undefined && <p id={`${id}-problem`} className={css.problem} role="alert">{problem}</p>}
      </form>
    </Modal>
  )
}

/** Confirm one deletion. `stat` was read when the dialog was requested, and only that version is deleted. */
export function DeleteDialog({ t, machine, stat, entry, onDelete, onClose }: Common & {
  readonly stat: FileStat
  readonly entry: FileEntry
  readonly onDelete: () => Promise<void>
}): ReactNode {
  const [failure, setFailure] = useState<WorkbenchError>()
  const [busy, setBusy] = useState(false)
  const kind = entry.kind === 'symlink' ? 'link' : entry.kind === 'directory' ? 'folder' : 'file'
  return (
    <Modal open onClose={onClose} title={t('delete.title', { name: displayName(baseName(stat.path)) })} closeLabel={t('close')}
      description={t(`delete.${kind}`, { machine })} footer={<>
        <Button variant="outline" autoFocus onClick={onClose}>{t('cancel')}</Button>
        <Button variant="primary" className={css.danger} disabled={busy} onClick={() => {
          setBusy(true)
          setFailure(undefined)
          onDelete().then(onClose, (error: unknown) => { setBusy(false); setFailure(asFailure(error)) })
        }}>{t('delete.action')}</Button>
      </>}>
      {failure !== undefined && <p className={css.problem} role="alert">{failureText(t, failure, machine)}</p>}
    </Modal>
  )
}
