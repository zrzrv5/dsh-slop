import type { CommandRowProps } from '@deepseek-ai/dsh-client-ui-chat/client'
import type { InputState } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { Checkbox, DisclosureRow, IconCheckCircleOutlineRegular, IconLinkOutlineRegular, IconSlidersTwoOutlineRegular, Input } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { Fragment, useEffect, useState, type FormEvent, type ReactNode } from 'react'
import { ChatCard } from './ChatCard.tsx'
import { useSlopUi } from './context.tsx'
import type { MachineCardTranslate } from './machine-card-locales.ts'
import {
  buildSetupMachineCardValues,
  formatSetupMachineChatSubmission,
  parseSetupMachineCardInput,
} from './machine-setup-draft.ts'
import type {
  SetupMachineAuthenticationDraft,
  SetupMachineCardDraft,
  SetupMachineCardInput,
  SetupMachineCardValues,
  SetupMachineScheduler,
} from './machine-setup-types.ts'
import css from './MachineCards.module.css'
import type { MachineProjection } from './types.ts'
import { Button } from './ui.tsx'

const SCHEDULERS = ['slurm', 'pbs', 'none', 'unknown'] as const
const AUTHENTICATION = ['requires-2fa', 'passwordless-key'] as const
const PATHS = [['home', 'homePath'], ['work', 'workPath'], ['scratch', 'scratchPath']] as const

function schedulerFromInput(value: string): SetupMachineScheduler | '' {
  return SCHEDULERS.find(scheduler => scheduler === value) ?? ''
}

function authenticationFromInput(value: string): SetupMachineAuthenticationDraft {
  if (value === 'requires-2fa') return { kind: 'requires-2fa' }
  if (value === 'passwordless-key') return { kind: 'passwordless-key', keyPath: '' }
  return { kind: 'unselected' }
}

/** The saved Machine that this exact SSH target would update. Matches the Host's own rule. */
function savedMachine(machines: readonly MachineProjection[], sshTarget: string): MachineProjection | undefined {
  return machines.find(machine => (machine.sshAlias
    ?? (machine.username !== undefined && machine.host !== undefined ? `${machine.username}@${machine.host}` : machine.target)) === sshTarget)
}

/** Connecting again replaces the saved scheduler, so start from the saved one. */
function savedScheduler(machine: MachineProjection | undefined): SetupMachineScheduler {
  const provider = machine?.schedulerPreference
  if (provider === 'direct') return 'none'
  return provider === 'slurm' || provider === 'pbs' ? provider : 'unknown'
}

export interface SetupMachineSubmissionCardProps {
  readonly cardId: string
  readonly values: SetupMachineCardValues
  readonly t: MachineCardTranslate
}

export interface SetupMachineSubmissionMarkerProps {
  readonly messageId: string
}

/**
 * Browser-only marker for the tagged user message emitted by Connect. The
 * marker lets CSS suppress the protocol envelope while the original Setup
 * card remains the sole visible card in the Chat.
 */
export function SetupMachineSubmissionMarker({ messageId }: SetupMachineSubmissionMarkerProps): ReactNode {
  return <span
    aria-hidden="true"
    className="slop-setup-submission-marker"
    data-setup-machine-message-id={messageId}
  />
}

/** One line for a setup already sent to this Chat; open it for the submitted values. */
export function SetupMachineSubmissionCard({ cardId, values, t }: SetupMachineSubmissionCardProps): ReactNode {
  const [open, setOpen] = useState(false)
  const { snapshot, client, state } = useSlopUi()
  const [machineId, setMachineId] = useState<string>()
  const connections = snapshot?.machineConnections
  useEffect(() => {
    // The Machine is saved a moment after Connect, so look again until it is there.
    if (machineId !== undefined || state.enabled === false) return
    let stopped = false
    void client.call('slop.machine.list', {}).then(result => {
      if (!stopped && result.ok) setMachineId(savedMachine(result.value, values.sshTarget)?.id)
    })
    return () => { stopped = true }
  }, [client, values.sshTarget, connections, machineId, state.enabled])
  const connected = connections?.some(row => row.machineId === machineId && row.freshness === 'current'
    && row.connection.state === 'ready' && Date.parse(row.connection.expiresAt) > Date.now()) === true
  const name = values.machineAlias ?? values.sshTarget
  return <div data-command-id={cardId} data-setup-machine-submission="">
    <DisclosureRow
      icon={connected ? <IconCheckCircleOutlineRegular /> : <IconLinkOutlineRegular />}
      title={name} open={open} expandable expandOnRowClick keepContentWhenOpen onToggle={() => { setOpen(!open) }}
      collapsedContent={<><i className={css.dot} /><span className={css.summary}>{t(connected ? 'state.connected' : 'setup.requested')}</span></>}
    >
      <ChatCard className={css.card}>
        <dl className={css.details}>
          <dt>{t('setup.target')}</dt><dd><code>{values.sshTarget}</code></dd>
          <dt>{t('setup.auth')}</dt><dd>{t(`setup.auth.${values.authentication.kind}`)}</dd>
          {values.authentication.kind === 'passwordless-key' ? <><dt>{t('setup.key')}</dt><dd><code>{values.authentication.keyPath}</code></dd></> : null}
          <dt>{t('setup.scheduler')}</dt><dd>{t(`setup.scheduler.${values.scheduler}`)}</dd>
          {PATHS.map(([role]) => values.paths[role] === undefined ? null
            : <Fragment key={role}><dt>{t(`setup.path.${role}`)}</dt><dd><code>{values.paths[role]}</code></dd></Fragment>)}
          {values.customNotes === undefined ? null : <><dt>{t('setup.notes')}</dt><dd className={css.pre}>{values.customNotes}</dd></>}
        </dl>
      </ChatCard>
    </DisclosureRow>
  </div>
}

export interface SetupMachineCardProps {
  cardId: string
  input: unknown
  t: MachineCardTranslate
  useInput: CommandRowProps['useInput']
  inputActions: CommandRowProps['inputActions']
  commandError?: string
}

/** Interactive Setup Machine card shared by user and Agent invocation. Connect
 * submits one ordinary user message to this Chat. */
export function SetupMachineCard({ cardId, input, t, useInput, inputActions, commandError }: SetupMachineCardProps): ReactNode {
  const { client, state } = useSlopUi()
  const [card, setCard] = useState<SetupMachineCardInput>(() => parseSetupMachineCardInput(input))
  useEffect(() => {
    const restored = parseSetupMachineCardInput(input)
    if (restored.kind === 'submitted') setCard(restored)
  }, [input])
  const [more, setMore] = useState(false)
  const [machines, setMachines] = useState<readonly MachineProjection[]>()
  const [submitError, setSubmitError] = useState<string>()
  const composerDraft = useInput((input: InputState) => input.draft)
  const composerPhase = useInput((input: InputState) => input.phase)
  const composerAttachmentCount = useInput((input: InputState) => input.attachmentIds.length)
  const editing = card.kind === 'draft'
  useEffect(() => {
    if (!editing || state.enabled === false) return
    let stopped = false
    void client.call('slop.machine.list', {}).then(result => { if (!stopped && result.ok) setMachines(result.value) })
    return () => { stopped = true }
  }, [client, editing, state.enabled])

  if (card.kind === 'submitted') return <SetupMachineSubmissionCard cardId={cardId} values={card.values} t={t} />

  const { draft } = card
  const change = (next: Partial<SetupMachineCardDraft>): void => {
    setCard(current => current.kind === 'draft' ? { kind: 'draft', draft: { ...current.draft, ...next } } : current)
  }
  // Without the saved Machines, an unset scheduler could erase a saved one. Ask instead.
  const scheduler = draft.scheduler !== '' || machines === undefined
    ? draft.scheduler
    : savedScheduler(savedMachine(machines, draft.sshTarget.trim()))
  const values = buildSetupMachineCardValues({ ...draft, scheduler })
  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    if (values === undefined) return
    if (composerPhase !== 'plain') { setSubmitError(t('setup.busy')); return }
    if (composerDraft.length > 0 || composerAttachmentCount > 0) { setSubmitError(t('setup.draft')); return }
    setSubmitError(undefined)
    inputActions.setDraft(formatSetupMachineChatSubmission(values, cardId))
    inputActions.submit()
    setCard({ kind: 'submitted', values })
  }
  const summary = [
    draft.machineAlias.trim(),
    // “Unknown” says nothing without its label.
    scheduler === 'unknown' ? '' : t(`setup.scheduler.${scheduler === '' ? 'choose' : scheduler}`),
    PATHS.some(([, field]) => draft[field].trim() !== '') ? t('setup.paths') : '',
    draft.customNotes.trim() === '' ? '' : t('setup.notes'),
    draft.deepDiscovery ? t('setup.discovery') : '',
  ].filter(part => part !== '').join(' · ')

  return <div data-command-id={cardId} data-setup-machine-entry="">
    <ChatCard className={css.card} aria-label={t('setup.title')}>
      <h3 className={css.head}><span className={css.name}>{t('setup.title')}</span></h3>
      {commandError === undefined ? null : <p className={css.error} role="alert">{t('setup.failed', { message: commandError })}</p>}
      {submitError === undefined ? null : <p className={css.warn} role="status">{submitError}</p>}
      <form className={css.body} onSubmit={submit}>
        <div className={css.fields}>
          <Input
            aria-label={t('setup.target')} placeholder={t('setup.target.placeholder')} required
            autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false} className={css.input}
            value={draft.sshTarget} onChange={event => { change({ sshTarget: event.target.value }) }}
          />
          <select
            aria-label={t('setup.auth')} required className={css.select}
            value={draft.authentication.kind === 'unselected' ? '' : draft.authentication.kind}
            onChange={event => { change({ authentication: authenticationFromInput(event.target.value) }) }}
          >
            <option value="" disabled>{t('setup.auth.choose')}</option>
            {AUTHENTICATION.map(kind => <option key={kind} value={kind}>{t(`setup.auth.${kind}`)}</option>)}
          </select>
          {draft.authentication.kind !== 'passwordless-key' ? null : <div className={css.wide}><Input
            aria-label={t('setup.key')} placeholder={`${t('setup.key')} (~/.ssh/id_ed25519)`} required
            autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false} className={css.full}
            value={draft.authentication.keyPath}
            onChange={event => { change({ authentication: { kind: 'passwordless-key', keyPath: event.target.value } }) }}
          /></div>}
        </div>
        <div className={css.submit}>
          <DisclosureRow
            icon={<IconSlidersTwoOutlineRegular />} title={t('setup.more')} open={more} expandable expandOnRowClick
            className={css.more} rowClassName={css.toggle} onToggle={() => { setMore(!more) }}
            collapsedContent={summary === '' ? null : <><i className={css.dot} /><span className={css.summary} title={summary}>{summary}</span></>}
          >
            <div className={css.options}>
              <label className={css.field}>{t('setup.alias')}<Input
                autoComplete="off" placeholder={t('setup.alias.hint')} className={css.full}
                value={draft.machineAlias} onChange={event => { change({ machineAlias: event.target.value }) }}
              /></label>
              <label className={css.field}>{t('setup.scheduler')}<select
                className={css.select} value={scheduler}
                onChange={event => { change({ scheduler: schedulerFromInput(event.target.value) }) }}
              >
                {scheduler === '' ? <option value="" disabled>{t('setup.scheduler.choose')}</option> : null}
                {SCHEDULERS.map(value => <option key={value} value={value}>{t(`setup.scheduler.${value}`)}</option>)}
              </select></label>
              {PATHS.map(([role, field]) => <label key={role} className={css.field}>{t(`setup.path.${role}`)}<Input
                autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false} placeholder={`/${role}/alice`} className={css.full}
                value={draft[field]} onChange={event => { change({ [field]: event.target.value }) }}
              /></label>)}
              <label className={`${css.field} ${css.wide}`}>{t('setup.notes')}<textarea
                rows={2} className={css.notes} placeholder={t('setup.notes.hint')}
                value={draft.customNotes} onChange={event => { change({ customNotes: event.target.value }) }}
              /></label>
              <div className={css.wide}>
                <Checkbox label={t('setup.discovery')} checked={draft.deepDiscovery} onChange={deepDiscovery => { change({ deepDiscovery }) }} />
                <p className={css.hint}>{t('setup.discovery.hint')}</p>
              </div>
            </div>
          </DisclosureRow>
          <Button type="submit" size="sm" className={css.button} disabled={values === undefined}>{t('setup.connect')}</Button>
        </div>
      </form>
    </ChatCard>
  </div>
}
