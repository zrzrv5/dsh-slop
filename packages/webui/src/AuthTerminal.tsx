import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { DisclosureRow, IconTerminalOutlineRegular, Input, isMobileDevice, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { MachineCardTranslate } from './machine-card-locales.ts'
import css from './MachineCards.module.css'
import type { SlopRemoteClient } from './remote-client.ts'
import { readSshOutput } from './ssh-prompt.ts'
import { Button } from './ui.tsx'

type CarrierState = 'connecting' | 'attached' | 'closed' | 'error'
type FlowState = 'pending' | 'ready' | 'failed' | 'cancelled' | 'expired'

interface Output { readonly all: string; readonly sinceAnswer: string }

const promptWaitWarningMs = 8_000
const oneTimeCodePrompt = /\b(?:verification code|one[- ]time (?:code|password)|otp)[ \t]*:$/i
const emptyOutput: Output = { all: '', sinceAnswer: '' }

/** OpenSSH's own opening note is not an answer from the host. */
function hasContent(output: Output): boolean {
  const { notable, prompt } = readSshOutput(output.all, output.all)
  return notable > 0 || prompt !== undefined
}

function problem(t: MachineCardTranslate, carrierState: CarrierState, flowState: FlowState, promptDelayed: boolean, pollError: string | undefined, failure: string | undefined): { tone: 'warn' | 'error'; text: string } | undefined {
  if (flowState === 'failed') return { tone: 'error', text: failure ?? t('signin.failed') }
  if (flowState === 'expired') return { tone: 'warn', text: t('signin.expired') }
  if (flowState === 'cancelled') return { tone: 'warn', text: t('signin.cancelled') }
  if (pollError !== undefined) return { tone: 'error', text: pollError }
  if (carrierState === 'error') return { tone: 'error', text: t('signin.error') }
  if (carrierState === 'closed') return { tone: 'warn', text: t('signin.closed') }
  if (promptDelayed) return { tone: 'warn', text: t(carrierState === 'connecting' ? 'signin.slow' : 'signin.silent') }
  return undefined
}

export interface AuthTerminalProps {
  readonly client: SlopRemoteClient
  readonly t: MachineCardTranslate
  readonly authFlowId: string
  readonly carrierFlowId: string
  /** The user cancelled this sign-in. */
  readonly onClose: () => void
  /** Start a new sign-in after this one ended. */
  readonly onRestart: () => void
  readonly onReady: () => Promise<void>
}

/**
 * The protected SSH prompt inside a Machine card: one question, one field, one button.
 * The full terminal output opens by itself when it holds more than a plain question.
 */
export function AuthTerminal({ client, t, authFlowId, carrierFlowId, onClose, onRestart, onReady }: AuthTerminalProps): ReactNode {
  const [output, setOutput] = useState(emptyOutput)
  const [input, setInput] = useState('')
  const [carrierState, setCarrierState] = useState<CarrierState>('connecting')
  const [flowState, setFlowState] = useState<FlowState>('pending')
  const [failure, setFailure] = useState<string | undefined>()
  const [pollError, setPollError] = useState<string | undefined>()
  const [promptDelayed, setPromptDelayed] = useState(false)
  const [connectionAttempt, setConnectionAttempt] = useState(0)
  /** The user's own choice holds until something new needs reading. */
  const [choice, setChoice] = useState<{ readonly open: boolean; readonly notable: number }>()
  const outputRef = useRef(emptyOutput)
  const terminalRef = useRef<{ send(text: string): void; close(): void } | undefined>(undefined)
  const fieldRef = useRef<HTMLInputElement>(null)
  const promptId = useId()
  const onReadyRef = useRef(onReady)
  const tRef = useRef(t)
  const readyHandledRef = useRef(false)
  onReadyRef.current = onReady
  tRef.current = t

  useEffect(() => { readyHandledRef.current = false }, [authFlowId])

  useEffect(() => {
    let disposed = false
    let pollTimer: number | undefined
    let promptTimer: number | undefined
    let terminal: { send(text: string): void; close(): void } | undefined
    setCarrierState('connecting')
    setFlowState('pending')
    setFailure(undefined)
    setPollError(undefined)
    setPromptDelayed(false)
    setOutput(emptyOutput)
    outputRef.current = emptyOutput
    setInput('')

    const schedulePromptWarning = (): void => {
      if (promptTimer !== undefined) window.clearTimeout(promptTimer)
      promptTimer = window.setTimeout(() => {
        if (!disposed && !hasContent(outputRef.current)) setPromptDelayed(true)
      }, promptWaitWarningMs)
    }

    if (client.auth === undefined) {
      setCarrierState('error')
      setPollError(tRef.current('signin.unavailable'))
      return () => { disposed = true }
    }

    try {
      schedulePromptWarning()
      terminal = client.auth.open(carrierFlowId, text => {
        if (disposed) return
        setCarrierState(current => current === 'connecting' ? 'attached' : current)
        const { all, sinceAnswer } = outputRef.current
        const next = { all: `${all}${text}`.slice(-65_536), sinceAnswer: `${sinceAnswer}${text}`.slice(-65_536) }
        outputRef.current = next
        setOutput(next)
        if (hasContent(next)) setPromptDelayed(false)
      }, next => {
        if (disposed) return
        setCarrierState(current => current === 'error' && next === 'closed' ? current : next)
        if (next === 'attached') {
          setPollError(undefined)
          schedulePromptWarning()
        }
      })
      terminalRef.current = terminal
    } catch (reason) {
      setCarrierState('error')
      setPollError(reason instanceof Error ? reason.message : tRef.current('signin.error'))
    }

    const poll = async (): Promise<void> => {
      if (disposed) return
      const result = await client.call('slop.authFlow.status', { authFlowId })
      if (disposed) return
      if (!result.ok) {
        setPollError(result.error.message)
        pollTimer = window.setTimeout(() => { void poll() }, 1_000)
        return
      }
      setPollError(undefined)
      setFlowState(result.value.state)
      setFailure(result.value.state === 'failed' ? result.value.message : undefined)
      if (result.value.state === 'ready') {
        terminal?.close()
        terminalRef.current = undefined
        if (!readyHandledRef.current) {
          readyHandledRef.current = true
          await onReadyRef.current()
        }
        return
      }
      if (result.value.state === 'failed' || result.value.state === 'expired' || result.value.state === 'cancelled') {
        terminal?.close()
        terminalRef.current = undefined
        return
      }
      pollTimer = window.setTimeout(() => { void poll() }, 1_000)
    }
    pollTimer = window.setTimeout(() => { void poll() }, 1_000)

    return () => {
      disposed = true
      if (pollTimer !== undefined) window.clearTimeout(pollTimer)
      if (promptTimer !== undefined) window.clearTimeout(promptTimer)
      terminal?.close()
      if (terminalRef.current === terminal) terminalRef.current = undefined
    }
  }, [authFlowId, carrierFlowId, client, connectionAttempt])

  const send = (): void => {
    if (input.length === 0) return
    try {
      const value = input
      setInput('')
      outputRef.current = { ...outputRef.current, sinceAnswer: '' }
      setOutput(outputRef.current)
      terminalRef.current?.send(`${value}\n`)
    } catch (reason) {
      setPollError(reason instanceof Error ? reason.message : t('signin.error'))
    }
  }
  const cancel = async (): Promise<void> => {
    const result = await client.call('slop.authFlow.cancel', { authFlowId })
    if (!result.ok) setPollError(result.error.message)
    onClose()
  }
  const restart = async (): Promise<void> => {
    // The Host hands back the ended terminal until it is cancelled. If it is already gone, starting is all that is left.
    await client.call('slop.authFlow.cancel', { authFlowId })
    onRestart()
  }
  const pending = flowState === 'pending'
  const attached = pending && carrierState === 'attached'
  useEffect(() => {
    // Never take the cursor from something the user is typing, and never raise a phone keyboard.
    if (attached && !isMobileDevice() && document.activeElement === document.body) fieldRef.current?.focus()
  }, [attached])
  const { text, prompt, notable, repeated } = readSshOutput(output.all, output.sinceAnswer)
  const open = text !== '' && (choice?.notable === notable ? choice.open : notable > 0)

  if (flowState === 'ready') return <p className={css.text} role="status">{t('signin.done')}</p>

  const issue = problem(t, carrierState, flowState, promptDelayed, pollError, failure)
  const reconnectable = pending && (carrierState === 'closed' || carrierState === 'error' || promptDelayed)
  const reloadable = pending && (carrierState === 'error' || (carrierState === 'connecting' && promptDelayed))
  return <section className={css.body} aria-label={t('signin.region')}>
    {open ? <pre className={css.log} data-slop-ssh-output="" aria-label={t('signin.output')} aria-live="polite" tabIndex={0}>{text}</pre> : null}
    {issue === undefined ? null : <p className={css[issue.tone]} role={issue.tone === 'error' ? 'alert' : 'status'}>{issue.text}</p>}
    {issue !== undefined && !(attached && prompt !== undefined)
      ? null
      : <p id={promptId} className={prompt === undefined ? css.text : css.prompt} aria-live="polite">{prompt ?? t(carrierState === 'connecting' ? 'signin.opening' : 'signin.waiting')}</p>}
    {!attached ? null : <div className={css.answer}>
      <Input
        ref={fieldRef}
        aria-label={t('signin.field')}
        aria-describedby={promptId}
        data-slop-auth-flow={authFlowId}
        data-1p-ignore="true"
        data-bwignore="true"
        className={css.input}
        type="password"
        autoComplete={prompt !== undefined && oneTimeCodePrompt.test(prompt) ? 'one-time-code' : 'off'}
        enterKeyHint="send"
        value={input}
        onChange={event => { setInput(event.target.value) }}
        onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); send() } }}
      />
      <Button className={css.button} onClick={send} disabled={input.length === 0}>{t('signin.send')}</Button>
    </div>}
    <div className={css.foot}>
      {!attached ? null : repeated
        ? <span className={`${css.hint} ${css.warn}`} role="status">{t('signin.repeated')}</span>
        : <Tooltip label={t('signin.secret.detail')} side="top"><span className={css.hint}>{t('signin.secret')}</span></Tooltip>}
      {text === '' ? null : <DisclosureRow
        icon={<IconTerminalOutlineRegular />} title={t('signin.output')} open={open} expandable expandOnRowClick
        className={css.output} rowClassName={css.toggle} onToggle={() => { setChoice({ open: !open, notable }) }}
      />}
      <span className={css.actions}>
        {pending ? <Button size="sm" variant="ghost" className={css.button} onClick={() => { void cancel() }}>{t('signin.cancel')}</Button> : null}
        {reloadable ? <Button size="sm" variant="ghost" className={css.button} onClick={() => { globalThis.location.reload() }}>{t('signin.reload')}</Button> : null}
        {reconnectable ? <Button size="sm" className={css.button} onClick={() => { setConnectionAttempt(value => value + 1) }}>{t('signin.reconnect')}</Button> : null}
        {pending ? null : <Button size="sm" className={css.button} onClick={() => { void restart() }}>{t('signin.again')}</Button>}
      </span>
    </div>
  </section>
}
