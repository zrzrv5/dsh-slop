import { Fragment, useState, type ReactNode } from 'react'
import { DisclosureRow, IconDataOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { ChatCard } from './ChatCard.tsx'
import type { MachineCardTranslate } from './machine-card-locales.ts'
import css from './MachineCards.module.css'
import { formatDate } from './ui.tsx'

export type MachineInfoCardAuthentication =
  | { readonly kind: 'requires-2fa' }
  | { readonly kind: 'passwordless-key'; readonly localKeyFilePath: string }

export interface MachineInfoCardDiscoverySection {
  readonly id: string
  readonly kind: 'scheduler' | 'paths' | 'accounts' | 'software' | 'environment' | 'workflow' | 'other'
  readonly title: string
  readonly content: string
}

export interface MachineInfoCardData {
  readonly schemaVersion: 1
  readonly machineId: string
  readonly ownerPrincipalId: 'local-owner'
  readonly setup: {
    readonly machineAlias?: string
    readonly sshTarget: string
    readonly authentication: MachineInfoCardAuthentication
    readonly scheduler: 'slurm' | 'pbs' | 'none' | 'unknown'
    readonly paths: {
      readonly home?: string
      readonly work?: string
      readonly scratch?: string
    }
    readonly discoveryProfile: 'ordinary' | 'deep'
  }
  readonly customNotes: string
  readonly approvedDiscovery: {
    readonly summary: string
    readonly operatingDefaults: {
      readonly account?: string
      readonly allocation?: string
      readonly partition?: string
      readonly queue?: string
    }
    readonly sections: readonly MachineInfoCardDiscoverySection[]
  }
  readonly revision: number
  readonly initialApproval: {
    readonly kind: 'explicit-user-approval'
    readonly receiptId: string
    readonly effectDigest: string
    readonly approvedAt: string
  }
  readonly createdAt: string
  readonly updatedAt: string
}

export interface MachineInfoCardProps {
  readonly machineInfo: MachineInfoCardData
  readonly t: MachineCardTranslate
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function optionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === 'string'
}

function authenticationFrom(value: unknown): MachineInfoCardAuthentication | undefined {
  if (!isRecord(value)) return undefined
  if (value.kind === 'requires-2fa') return { kind: 'requires-2fa' }
  if (value.kind === 'passwordless-key' && typeof value.localKeyFilePath === 'string') {
    return { kind: 'passwordless-key', localKeyFilePath: value.localKeyFilePath }
  }
  return undefined
}

function discoverySectionFrom(value: unknown): MachineInfoCardDiscoverySection | undefined {
  if (!isRecord(value)
    || typeof value.id !== 'string'
    || typeof value.title !== 'string'
    || typeof value.content !== 'string') return undefined
  const kind = value.kind
  if (kind !== 'scheduler' && kind !== 'paths' && kind !== 'accounts' && kind !== 'software'
    && kind !== 'environment' && kind !== 'workflow' && kind !== 'other') return undefined
  return { id: value.id, kind, title: value.title, content: value.content }
}

/** Validate the complete persisted value before a Tool result reaches the card. */
export function parseMachineInfoCardData(value: unknown): MachineInfoCardData | undefined {
  if (!isRecord(value)
    || value.schemaVersion !== 1
    || typeof value.machineId !== 'string'
    || value.ownerPrincipalId !== 'local-owner'
    || !isRecord(value.setup)
    || !isRecord(value.approvedDiscovery)
    || !isRecord(value.initialApproval)) return undefined

  const setup = value.setup
  const discovery = value.approvedDiscovery
  const approval = value.initialApproval
  if (!isRecord(setup.paths)
    || !isRecord(discovery.operatingDefaults)
    || !Array.isArray(discovery.sections)) return undefined
  const paths = setup.paths
  const defaults = discovery.operatingDefaults
  const authentication = authenticationFrom(setup.authentication)
  const sections = discovery.sections.map(discoverySectionFrom)

  if (authentication === undefined
    || !optionalString(setup.machineAlias)
    || typeof setup.sshTarget !== 'string'
    || (setup.scheduler !== 'slurm' && setup.scheduler !== 'pbs' && setup.scheduler !== 'none' && setup.scheduler !== 'unknown')
    || !optionalString(paths.home)
    || !optionalString(paths.work)
    || !optionalString(paths.scratch)
    || (setup.discoveryProfile !== 'ordinary' && setup.discoveryProfile !== 'deep')
    || typeof value.customNotes !== 'string'
    || typeof discovery.summary !== 'string'
    || !optionalString(defaults.account)
    || !optionalString(defaults.allocation)
    || !optionalString(defaults.partition)
    || !optionalString(defaults.queue)
    || sections.some(section => section === undefined)
    || typeof value.revision !== 'number'
    || !Number.isSafeInteger(value.revision)
    || value.revision < 1
    || approval.kind !== 'explicit-user-approval'
    || typeof approval.receiptId !== 'string'
    || typeof approval.effectDigest !== 'string'
    || typeof approval.approvedAt !== 'string'
    || typeof value.createdAt !== 'string'
    || typeof value.updatedAt !== 'string') return undefined

  const parsedSections: MachineInfoCardDiscoverySection[] = []
  for (const section of sections) {
    if (section === undefined) return undefined
    parsedSections.push(section)
  }
  return {
    schemaVersion: 1,
    machineId: value.machineId,
    ownerPrincipalId: 'local-owner',
    setup: {
      ...(setup.machineAlias === undefined ? {} : { machineAlias: setup.machineAlias }),
      sshTarget: setup.sshTarget,
      authentication,
      scheduler: setup.scheduler,
      paths: {
        ...(paths.home === undefined ? {} : { home: paths.home }),
        ...(paths.work === undefined ? {} : { work: paths.work }),
        ...(paths.scratch === undefined ? {} : { scratch: paths.scratch }),
      },
      discoveryProfile: setup.discoveryProfile,
    },
    customNotes: value.customNotes,
    approvedDiscovery: {
      summary: discovery.summary,
      operatingDefaults: {
        ...(defaults.account === undefined ? {} : { account: defaults.account }),
        ...(defaults.allocation === undefined ? {} : { allocation: defaults.allocation }),
        ...(defaults.partition === undefined ? {} : { partition: defaults.partition }),
        ...(defaults.queue === undefined ? {} : { queue: defaults.queue }),
      },
      sections: parsedSections,
    },
    revision: value.revision,
    initialApproval: {
      kind: 'explicit-user-approval',
      receiptId: approval.receiptId,
      effectDigest: approval.effectDigest,
      approvedAt: approval.approvedAt,
    },
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
  }
}

function Section({ title, children }: { readonly title: string; readonly children: ReactNode }): ReactNode {
  return <details><summary>{title}</summary><div>{children}</div></details>
}

/** One saved line; open it for the approved text, operating details and audit record. */
export function MachineInfoCard({ machineInfo, t }: MachineInfoCardProps): ReactNode {
  const [open, setOpen] = useState(false)
  const { setup, approvedDiscovery, initialApproval } = machineInfo
  const defaults = (['account', 'allocation', 'partition', 'queue'] as const)
    .flatMap(name => approvedDiscovery.operatingDefaults[name] === undefined ? [] : [[name, approvedDiscovery.operatingDefaults[name]] as const])
  return <div data-slop-presentation="machine-info" data-machine-id={machineInfo.machineId} data-machine-info-revision={machineInfo.revision}>
    <DisclosureRow
      icon={<IconDataOutlineRegular />} title={setup.machineAlias ?? setup.sshTarget} open={open} expandable expandOnRowClick keepContentWhenOpen
      onToggle={() => { setOpen(!open) }}
      collapsedContent={<><i className={css.dot} /><span className={css.summary}>{t('info.saved')}</span></>}
    >
      <ChatCard className={css.card}>
        <p className={css.pre}>{approvedDiscovery.summary}</p>
        <Section title={t('info.connection')}><dl className={css.details}>
          <dt>{t('setup.target')}</dt><dd><code>{setup.sshTarget}</code></dd>
          <dt>{t('setup.auth')}</dt><dd>{t(`setup.auth.${setup.authentication.kind}`)}</dd>
          {setup.authentication.kind === 'passwordless-key' ? <><dt>{t('setup.key')}</dt><dd><code>{setup.authentication.localKeyFilePath}</code></dd></> : null}
          <dt>{t('setup.scheduler')}</dt><dd>{t(`setup.scheduler.${setup.scheduler}`)}</dd>
          {(['home', 'work', 'scratch'] as const).map(role => setup.paths[role] === undefined ? null
            : <Fragment key={role}><dt>{t(`setup.path.${role}`)}</dt><dd><code>{setup.paths[role]}</code></dd></Fragment>)}
        </dl></Section>
        {machineInfo.customNotes === '' ? null : <Section title={t('info.notes')}><p className={css.pre}>{machineInfo.customNotes}</p></Section>}
        {defaults.length === 0 ? null : <Section title={t('info.defaults')}><dl className={css.details}>
          {defaults.map(([name, value]) => <Fragment key={name}><dt>{t(`info.default.${name}`)}</dt><dd>{value}</dd></Fragment>)}
        </dl></Section>}
        {approvedDiscovery.sections.map(section => <Section key={section.id} title={section.title}><p className={css.pre}>{section.content}</p></Section>)}
        <Section title={`${t('info.record')} · ${t('info.revision', { revision: machineInfo.revision, date: formatDate(machineInfo.updatedAt) })}`}><dl className={css.details}>
          <dt>{t('info.id')}</dt><dd><code>{machineInfo.machineId}</code></dd>
          <dt>{t('info.owner')}</dt><dd>{machineInfo.ownerPrincipalId}</dd>
          <dt>{t('info.created')}</dt><dd>{formatDate(machineInfo.createdAt)}</dd>
          <dt>{t('info.approved')}</dt><dd>{formatDate(initialApproval.approvedAt)}</dd>
          <dt>{t('info.receipt')}</dt><dd><code>{initialApproval.receiptId}</code></dd>
          <dt>{t('info.digest')}</dt><dd><code>{initialApproval.effectDigest}</code></dd>
        </dl></Section>
      </ChatCard>
    </DisclosureRow>
  </div>
}
