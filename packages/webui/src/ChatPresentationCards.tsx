import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import type { ChatNode } from '@deepseek-ai/dsh-client-ui-chat/client'
import { DisclosureRow, IconCheckCircleOutlineRegular, IconLinkOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { AuthTerminal } from './AuthTerminal.tsx'
import { ChatCard } from './ChatCard.tsx'
import { useSlopUi } from './context.tsx'
import type { MachineCardKey, MachineCardTranslate } from './machine-card-locales.ts'
import css from './MachineCards.module.css'
import type { MachineConnectionPresentation, SnapshotProjection } from './types.ts'
import { Button } from './ui.tsx'

export interface MachineConnectionChatCardProps {
  readonly node: ChatNode<'slop-machine-connection'>
  readonly t: MachineCardTranslate
}

export interface MachineTransferProgressChatCardProps {
  readonly node: ChatNode<'slop-machine-transfer-progress'>
  readonly t: MachineCardTranslate
}

const ANSI_CSI = new RegExp(String.raw`\u001B\[[0-?]*[ -/]*[@-~]`, 'gu')

/** Render terminal carriage returns as in-place line replacement. */
export function nativeTransferViewport(input: string): string {
  const text = input.replace(ANSI_CSI, '')
  const lines: string[] = []
  let current: string[] = []
  let cursor = 0
  for (const character of text) {
    if (character === '\r') { cursor = 0; continue }
    if (character === '\n') { lines.push(current.join('').trimEnd()); current = []; cursor = 0; continue }
    if (character === '\b') { cursor = Math.max(0, cursor - 1); continue }
    current[cursor] = character
    cursor += 1
  }
  if (current.length > 0) lines.push(current.join('').trimEnd())
  return lines.slice(-12).join('\n')
}

/** Live, bounded view of scp's own PTY output; the settled Tool card owns replay. */
export function MachineTransferProgressChatCard({ node, t }: MachineTransferProgressChatCardProps): ReactNode {
  const { client, state } = useSlopUi()
  const [output, setOutput] = useState('')

  useEffect(() => {
    if (state.enabled === false) return
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const poll = async (): Promise<void> => {
      const result = await client.call('slop.transferProgress.get', { callId: node.data.toolCallId })
      if (stopped) return
      if (result.ok) setOutput(nativeTransferViewport(result.value.output))
      if (!node.data.settled && (!result.ok || result.value.status === 'running')) {
        timer = setTimeout(() => { void poll() }, 250)
      }
    }
    void poll()
    return () => {
      stopped = true
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [client, state.enabled, node.data.settled, node.data.toolCallId])

  return <>
    {node.data.machineIds.map(machineId => <MachineConnectionChatCard
      key={machineId} t={t}
      node={{ ...node, kind: 'slop-machine-connection', data: { machineId, toolCallId: node.data.toolCallId, settled: node.data.settled, connected: false } } as ChatNode<'slop-machine-connection'>}
    />)}
    <ChatCard className={css.card} aria-live="polite" aria-label={t('transfer.title')}>
      <p className={css.head}><span className={css.name}>{t('transfer.title')}</span></p>
      {output === '' ? <p className={css.text}>{t('transfer.waiting')}</p> : <pre className={css.log}>{output}</pre>}
    </ChatCard>
  </>
}


interface ActiveAuthFlow {
  readonly authFlowId: string
  readonly carrierFlowId: string
  readonly challengeId: string
  readonly presentationId: string
}

function freshnessRank(value: MachineConnectionPresentation['freshness']): number {
  if (value === 'current') return 2
  if (value === 'unknown') return 1
  return 0
}

function latestMachineConnection(
  rows: SnapshotProjection['machineConnections'] | undefined,
  target: Readonly<{ machineId?: string; machineName?: string }>,
): MachineConnectionPresentation | undefined {
  const candidates = rows?.filter(row => target.machineId === undefined
    ? row.machineLabel.toLocaleLowerCase() === target.machineName?.toLocaleLowerCase()
    : row.machineId === target.machineId)
  if (candidates === undefined || new Set(candidates.map(row => row.machineId)).size !== 1) return undefined
  return candidates.reduce<MachineConnectionPresentation | undefined>((latest, row) => {
    if (latest === undefined) return row
    const freshness = freshnessRank(row.freshness) - freshnessRank(latest.freshness)
    if (freshness !== 0) return freshness > 0 ? row : latest
    if (row.updatedAt !== latest.updatedAt) return row.updatedAt > latest.updatedAt ? row : latest
    if (row.revision !== latest.revision) return row.revision > latest.revision ? row : latest
    return row.id < latest.id ? row : latest
  }, undefined)
}

function statusKey(connection: MachineConnectionPresentation['connection']): MachineCardKey {
  switch (connection.state) {
    case 'ready': return 'state.connected'
    case 'blocked': switch (connection.challenge.kind) {
      case 'host-trust': return connection.challenge.change === 'changed-key' ? 'state.trust.changed' : 'state.trust'
      case 'authentication': return 'state.signin'
      case 'reconnect': return 'state.reconnect'
      default: return connection.challenge satisfies never
    }
    case 'checking':
    case 'connecting':
    case 'disconnecting':
    case 'disconnected':
    case 'stale': return `state.${connection.state}`
    default: return connection satisfies never
  }
}

/** One finished or passive state, drawn like a DSH tool row. */
function ConnectionRow({ name, status, connected, running = false }: { readonly name: string; readonly status: string; readonly connected: boolean; readonly running?: boolean }): ReactNode {
  return <DisclosureRow
    icon={connected ? <IconCheckCircleOutlineRegular /> : <IconLinkOutlineRegular />}
    title={name} open={false} expandable={false} running={running} onToggle={() => {}}
    collapsedContent={<><i className={css.dot} /><span className={css.summary}>{status}</span></>}
  />
}

/** Separate, projection-backed access card. It never renders ordinary Tool JSON. */
export function MachineConnectionChatCard({ node, t }: MachineConnectionChatCardProps): ReactNode {
  const { client, store, state, snapshot, reload } = useSlopUi()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const [authFlow, setAuthFlow] = useState<ActiveAuthFlow>()
  const [, updateClock] = useState(0)
  const tRef = useRef(t)
  tRef.current = t
  const observedPresentationId = useRef<string | undefined>(undefined)
  const automaticAuthenticationAttempt = useRef<string | undefined>(undefined)
  const presentation = latestMachineConnection(snapshot?.machineConnections, node.data)
  const presentationId = presentation?.id

  useEffect(() => {
    if (!node.data.settled) void store.load()
  }, [store, node.data.toolCallId, node.data.settled])

  if (presentation?.connection.state === 'blocked' && observedPresentationId.current === undefined) {
    observedPresentationId.current = presentation.id
  }
  const isObservedPresentation = presentation !== undefined
    && observedPresentationId.current !== undefined
    && observedPresentationId.current === presentation.id
  const blocked = isObservedPresentation && presentation.connection.state === 'blocked'
    ? presentation.connection
    : undefined
  const challengeId = blocked?.challengeId
  const challengeRevision = blocked?.challengeRevision
  const challengeExpiresAt = blocked?.expiresAt
  const challengeExpired = challengeExpiresAt !== undefined && Date.parse(challengeExpiresAt) <= Date.now()
  useEffect(() => {
    if (challengeExpiresAt === undefined) return
    const remaining = Date.parse(challengeExpiresAt) - Date.now()
    if (remaining <= 0) return
    const timer = setTimeout(() => { updateClock(value => value + 1) }, remaining)
    return () => { clearTimeout(timer) }
  }, [challengeExpiresAt])
  const challengeRef = challengeId === undefined || challengeRevision === undefined ? undefined : {
    challengeId,
    expectedChallengeRevision: challengeRevision,
  }
  const canStartAuthentication = state.enabled !== false && blocked?.challenge.kind === 'authentication'
    && !challengeExpired && !node.data.settled
    && state.status === 'ready'
    && presentation !== undefined
    && presentation.actions.some(action => action === 'start-authentication'
      || action === 'start-new-flow'
      || action === 'retry-carrier')
  const automaticAuthenticationKey = canStartAuthentication ? `${presentation.machineId}:${challengeId}` : undefined
  const startAuthentication = useCallback(async (): Promise<void> => {
    if (store.getSnapshot().enabled === false || challengeId === undefined || challengeRevision === undefined || presentationId === undefined
      || challengeExpiresAt === undefined || Date.parse(challengeExpiresAt) <= Date.now() || node.data.settled) {
      setError(tRef.current('signin.stale'))
      return
    }
    const requestedChallenge = {
      challengeId,
      expectedChallengeRevision: challengeRevision,
    }
    setBusy(true)
    setError(undefined)
    const result = await client.call('slop.authFlow.start', requestedChallenge)
    setBusy(false)
    if (!result.ok) {
      setError(result.error.message)
      if (result.error.code === 'CONFLICT' || result.error.code === 'STALE') await reload()
      return
    }
    const returnedRevision = result.value.challenge.revision
    if (result.value.scope !== 'machine'
      || result.value.challenge.id !== requestedChallenge.challengeId
      || (returnedRevision !== requestedChallenge.expectedChallengeRevision
        && returnedRevision !== requestedChallenge.expectedChallengeRevision + 1)) {
      setError(tRef.current('signin.mismatch'))
      return
    }
    setAuthFlow({
      authFlowId: result.value.authFlowId,
      carrierFlowId: result.value.carrierFlowId,
      challengeId: requestedChallenge.challengeId,
      presentationId,
    })
  }, [store, challengeId, challengeRevision, challengeExpiresAt, client, presentationId, node.data.settled, reload])

  useEffect(() => {
    if (store.getSnapshot().status !== 'ready' || automaticAuthenticationKey === undefined
      || automaticAuthenticationAttempt.current === automaticAuthenticationKey) return
    automaticAuthenticationAttempt.current = automaticAuthenticationKey
    void startAuthentication()
  }, [automaticAuthenticationKey, startAuthentication, store])

  const name = presentation?.machineLabel ?? node.data.machineName
  if (node.data.settled && node.data.connected) return name === undefined ? null : <ConnectionRow name={name} status={t('state.connected')} connected />
  if (presentation === undefined && state.enabled === false) return <ConnectionRow name={name ?? 'Machine'} status={t('historical')} connected={false} />
  if (presentation === undefined || !isObservedPresentation) return null

  const { connection } = presentation
  const identity = {
    'data-slop-presentation': 'machine-connection',
    'data-presentation-id': presentation.id,
    'data-presentation-revision': presentation.revision,
  }
  if (blocked === undefined) return <div {...identity}>
    <ConnectionRow name={presentation.machineLabel} status={t(statusKey(connection))} connected={connection.state === 'ready'}
      running={connection.state === 'checking' || connection.state === 'connecting' || connection.state === 'disconnecting'} />
    {connection.state === 'stale' || connection.state === 'disconnected' ? <p className={css.reason}>{connection.reason}</p> : null}
  </div>

  const { challenge } = blocked
  const actions = new Set(presentation.actions)
  const answerable = !challengeExpired && !node.data.settled
  const decideTrust = async (decision: 'trust-once' | 'trust-and-pin' | 'reject'): Promise<void> => {
    if (challengeRef === undefined || challenge.kind !== 'host-trust') { setError(t('connection.stale')); return }
    setBusy(true)
    setError(undefined)
    const result = await client.call('slop.hostTrust.decide', { ...challengeRef, decision, fingerprint: challenge.fingerprint })
    setBusy(false)
    if (!result.ok) { setError(result.error.message); return }
    await reload()
  }
  const activeAuthFlow = state.enabled !== false && challenge.kind === 'authentication'
    && authFlow?.presentationId === presentation.id && authFlow.challengeId === blocked.challengeId
    ? authFlow
    : undefined
  return <ChatCard {...identity} className={css.card}>
    <p className={css.head}><span className={css.name}>{presentation.machineLabel}</span><i className={css.dot} /><span>{t(challengeExpired ? 'state.expired' : statusKey(connection))}</span></p>
    {challengeExpired ? <p>{t('connection.expired')}</p>
      : challenge.kind === 'host-trust' ? <>
          <p className={challenge.change === 'changed-key' ? css.error : undefined}>{t(challenge.change === 'changed-key' ? 'trust.changed' : 'trust.first')}</p>
          <p>{challenge.host} · {challenge.algorithm}<br /><code>{challenge.fingerprint}</code></p>
        </>
      : challenge.kind === 'reconnect' ? <><p>{challenge.reason}</p><p>{t('connection.reconnect')}</p></>
      : null}
    {presentation.waitingSessionCount > 1 ? <p className={css.hint}>{t('connection.waiting', { count: presentation.waitingSessionCount })}</p> : null}
    {error === undefined || challengeExpired ? null : <p className={css.error} role="alert">{error}</p>}
    {!answerable ? null
      : challenge.kind === 'host-trust' && actions.has('trust-fingerprint') ? <div className={css.actions}>
          <Button size="sm" variant="ghost" className={css.button} disabled={busy} onClick={() => { void decideTrust('reject') }}>{t('trust.reject')}</Button>
          <Button size="sm" variant="secondary" className={css.button} disabled={busy} onClick={() => { void decideTrust('trust-once') }}>{t('trust.once')}</Button>
          <Button size="sm" className={css.button} disabled={busy} onClick={() => { void decideTrust('trust-and-pin') }}>{t('trust.pin')}</Button>
        </div>
      : activeAuthFlow !== undefined ? <AuthTerminal
          key={activeAuthFlow.authFlowId} client={client} t={t} authFlowId={activeAuthFlow.authFlowId} carrierFlowId={activeAuthFlow.carrierFlowId}
          onClose={() => { setAuthFlow(undefined) }}
          onRestart={() => { setAuthFlow(undefined); void startAuthentication() }}
          onReady={reload}
        />
      : challenge.kind !== 'authentication' ? null
      : actions.has('start-authentication') || actions.has('start-new-flow') || actions.has('retry-carrier') ? <div className={css.actions}>
          <Button size="sm" className={css.button} disabled={busy} onClick={() => { void startAuthentication() }}>{t(busy ? 'signin.starting' : 'signin.start')}</Button>
        </div>
      : <p className={css.text}>{t(busy ? 'signin.starting' : 'signin.elsewhere')}</p>}
  </ChatCard>
}
