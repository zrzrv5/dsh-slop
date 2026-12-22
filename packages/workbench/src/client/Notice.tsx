import { useState, type ReactNode } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InputActions, InputState } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { WorkbenchError } from './api.ts'
import { failureText, type WorkbenchTranslate } from './locales.ts'
import css from './workbench.module.css'

/** One message with its actions. Every empty, failed or blocked state uses it. */
export function Notice({ title, children, actions, alert = false }: { readonly title: string; readonly children?: ReactNode; readonly actions?: ReactNode; readonly alert?: boolean }): ReactNode {
  return (
    <div className={css.notice} role={alert ? 'alert' : 'status'}>
      <strong>{title}</strong>
      {children !== undefined && <p>{children}</p>}
      {actions !== undefined && <div className={css.actions}>{actions}</div>}
    </div>
  )
}

export interface SignIn {
  readonly input: InputState
  readonly actions: InputActions
}

/** What to do about a failure that concerns the connection rather than one file. */
export function ConnectionNotice({ t, failure, machine, signIn, onRetry, note }: {
  readonly t: WorkbenchTranslate
  readonly failure: WorkbenchError
  readonly machine: { readonly id: string; readonly name: string }
  readonly signIn: SignIn
  readonly onRetry: () => void
  /** What became of the work that failed. */
  readonly note?: string
}): ReactNode {
  const [asked, setAsked] = useState<'draft' | 'sent'>()
  const retry = <Button size="sm" variant="outline" onClick={onRetry}>{t('retry')}</Button>
  if (failure.code === 'machine-off') return <Notice title={t('machine.off')} actions={retry}>{t('machine.off.hint')}</Notice>
  if (failure.code === 'busy') return <Notice title={t('error.busy', { machine: machine.name })} actions={retry}>{[note, t('busy.hint', { machine: machine.name })].filter(Boolean).join(' ')}</Notice>
  if (failure.code !== 'not-connected') return <Notice alert title={failureText(t, failure, machine.name)} actions={retry}>{note}</Notice>
  const connect = (): void => {
    // The same request as the Machine chip in Chat, so sign-in keeps its one protected path.
    const { input, actions } = signIn
    if (input.phase !== 'plain' || input.draft.length > 0 || input.attachmentIds.length > 0) { setAsked('draft'); return }
    actions.setDraft(`Connect to the saved Machine ${JSON.stringify(machine.name)} using slop_machine_connect with machineId ${JSON.stringify(machine.id)}. Only establish access; do not run discovery or other commands.`)
    actions.submit()
    setAsked('sent')
  }
  return (
    <Notice title={t('connect.title', { machine: machine.name })} actions={<>
      {asked !== 'sent' && <Button size="sm" variant="primary" onClick={connect}>{t('connect.action')}</Button>}
      {retry}
    </>}>{asked === undefined ? note : t(`connect.${asked}`)}</Notice>
  )
}

export function concernsConnection(failure: WorkbenchError): boolean {
  return ['not-connected', 'busy', 'transport', 'offline', 'machine-off'].includes(failure.code)
}
