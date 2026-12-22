// @vitest-environment jsdom
import React from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AuthTerminal } from '../src/AuthTerminal.tsx'
import type { AuthTerminalClient, SlopRemoteClient } from '../src/remote-client.ts'
import { t } from './machine-card-text.ts'

type CarrierState = 'connecting' | 'attached' | 'closed' | 'error'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

function makeClient(auth: AuthTerminalClient, status: 'pending' | 'ready' | 'failed' | 'cancelled' | 'expired' = 'pending', message?: string): SlopRemoteClient {
  return {
    auth,
    call: vi.fn(async (method: string) => {
      if (method === 'slop.authFlow.status') return { ok: true as const, value: { state: status, resumed: status === 'ready', ...(message === undefined ? {} : { message }) } }
      if (method === 'slop.authFlow.cancel') return { ok: true as const, value: { cancelled: true as const } }
      return { ok: false as const, error: { code: 'FAILED', message: `Unexpected call: ${method}`, retryable: false } }
    }),
  } as unknown as SlopRemoteClient
}

describe('protected SSH terminal', () => {
  it('shows the Host reason when the terminal could not start OpenSSH', async () => {
    vi.useFakeTimers()
    const reason = 'macOS blocked the protected terminal before OpenSSH could start.'
    const client = makeClient({ open: (_flowId, _onOutput, onState) => { onState?.('attached'); return { send: vi.fn(), close: vi.fn() } } }, 'failed', reason)
    render(<AuthTerminal t={t} onRestart={() => {}} client={client} authFlowId="auth-flow-blocked" carrierFlowId="carrier-flow-blocked" onClose={() => {}} onReady={async () => {}} />)
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
    expect(screen.getByText(reason)).toBeDefined()
    expect(screen.queryByText(/Waiting for the host/)).toBeNull()
  })

  it('renders the host prompt and enables protected response only after attachment', () => {
    const send = vi.fn()
    const client = makeClient({
      open: (_flowId, onOutput, onState) => {
        onOutput('(alice@login.example.edu) Verification code: ')
        onState?.('attached')
        return { send, close: vi.fn() }
      },
    })
    render(<AuthTerminal t={t} onRestart={() => {}} client={client} authFlowId="auth-flow-1" carrierFlowId="carrier-flow-1" onClose={() => {}} onReady={async () => {}} />)

    expect(screen.getByText('Verification code:')).toBeDefined()
    const response = screen.getByLabelText('SSH response') as HTMLInputElement
    expect(response.disabled).toBe(false)
    expect(response.type).toBe('password')
    expect(response.autocomplete).toBe('one-time-code')
    fireEvent.change(response, { target: { value: '123456' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    expect(send).toHaveBeenCalledWith('123456\n')
    expect(response.value).toBe('')
  })

  it('never disguises a failed terminal carrier as a host that is still waiting', () => {
    const client = makeClient({
      open: (_flowId, _onOutput, onState) => {
        onState?.('error')
        onState?.('closed')
        return { send: vi.fn(), close: vi.fn() }
      },
    })
    render(<AuthTerminal t={t} onRestart={() => {}} client={client} authFlowId="auth-flow-error" carrierFlowId="carrier-flow-error" onClose={() => {}} onReady={async () => {}} />)

    expect(screen.queryByText('Waiting for the host…')).toBeNull()
    expect(screen.getByText(/could not connect/i)).toBeDefined()
    expect(screen.getByRole('button', { name: 'Reconnect' })).toBeDefined()
    expect(screen.getByRole('button', { name: 'Reload DSH' })).toBeDefined()
    expect(screen.queryByLabelText('SSH response')).toBeNull()
  })

  it('turns a silent carrier handshake into an actionable timeout instead of waiting forever', async () => {
    vi.useFakeTimers()
    const client = makeClient({
      open: (_flowId, _onOutput, onState) => {
        onState?.('connecting')
        return { send: vi.fn(), close: vi.fn() }
      },
    })
    render(<AuthTerminal t={t} onRestart={() => {}} client={client} authFlowId="auth-flow-silent" carrierFlowId="carrier-flow-silent" onClose={() => {}} onReady={async () => {}} />)

    await act(async () => { await vi.advanceTimersByTimeAsync(8_000) })
    expect(screen.getByText(/taking too long to open/i)).toBeDefined()
    expect(screen.getByRole('button', { name: 'Reconnect' })).toBeDefined()
    expect(screen.getByRole('button', { name: 'Reload DSH' })).toBeDefined()
  })

  it('reopens the same flow and recovers the replayed host prompt after disconnect', async () => {
    const stateCallbacks: Array<(state: CarrierState) => void> = []
    const closes: Array<ReturnType<typeof vi.fn>> = []
    const open = vi.fn((_flowId: string, onOutput: (text: string) => void, onState?: (state: CarrierState) => void) => {
      if (onState !== undefined) stateCallbacks.push(onState)
      if (stateCallbacks.length === 1) onState?.('attached')
      else {
        onOutput('(alice@login.example.edu) Password: ')
        onState?.('attached')
      }
      const close = vi.fn()
      closes.push(close)
      return { send: vi.fn(), close }
    })
    const client = makeClient({ open })
    render(<AuthTerminal t={t} onRestart={() => {}} client={client} authFlowId="auth-flow-reconnect" carrierFlowId="carrier-flow-reconnect" onClose={() => {}} onReady={async () => {}} />)

    act(() => { stateCallbacks[0]?.('closed') })
    expect(screen.getAllByText(/terminal disconnected/i)).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }))

    await waitFor(() => { expect(open).toHaveBeenCalledTimes(2) })
    expect(closes[0]).toHaveBeenCalled()
    expect(open.mock.calls[1]?.[0]).toBe('carrier-flow-reconnect')
    expect(screen.getByText('Password:')).toBeDefined()
    expect((screen.getByLabelText('SSH response') as HTMLInputElement).autocomplete).toBe('off')
  })

  it('shows an expired auth lifecycle explicitly and invokes readiness once', async () => {
    vi.useFakeTimers()
    const onReady = vi.fn(async () => {})
    const close = vi.fn()
    const expired = makeClient({ open: (_flowId, _onOutput, onState) => { onState?.('attached'); return { send: vi.fn(), close } } }, 'expired')
    const first = render(<AuthTerminal t={t} onRestart={() => {}} client={expired} authFlowId="auth-flow-expired" carrierFlowId="carrier-flow-expired" onClose={() => {}} onReady={onReady} />)
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
    expect(screen.getByText('This sign-in expired.')).toBeDefined()
    expect(screen.getByRole('button', { name: 'Start again' })).toBeDefined()
    expect(close).toHaveBeenCalled()
    expect(onReady).not.toHaveBeenCalled()

    first.unmount()
    const ready = makeClient({ open: (_flowId, _onOutput, onState) => { onState?.('attached'); return { send: vi.fn(), close: vi.fn() } } }, 'ready')
    render(<AuthTerminal t={t} onRestart={() => {}} client={ready} authFlowId="auth-flow-ready" carrierFlowId="carrier-flow-ready" onClose={() => {}} onReady={onReady} />)
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
    expect(onReady).toHaveBeenCalledTimes(1)
    expect(screen.getByText('Signed in')).toBeDefined()
    expect(screen.queryByLabelText('SSH response')).toBeNull()
  })

  it('keeps the protected carrier id separate from lifecycle status and cancellation', async () => {
    vi.useFakeTimers()
    const open = vi.fn((_carrierFlowId: string, _onOutput: (text: string) => void, onState?: (state: CarrierState) => void) => {
      onState?.('attached')
      return { send: vi.fn(), close: vi.fn() }
    })
    const onClose = vi.fn()
    const client = makeClient({ open })
    render(<AuthTerminal t={t} onRestart={() => {}} client={client} authFlowId="auth-lifecycle-1" carrierFlowId="protected-carrier-1" onClose={onClose} onReady={async () => {}} />)

    expect(open).toHaveBeenCalledWith('protected-carrier-1', expect.any(Function), expect.any(Function))
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
    expect(client.call).toHaveBeenCalledWith('slop.authFlow.status', { authFlowId: 'auth-lifecycle-1' })

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Cancel' })) })
    expect(client.call).toHaveBeenCalledWith('slop.authFlow.cancel', { authFlowId: 'auth-lifecycle-1' })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('cancels a failed sign-in before starting again, because the Host would hand the ended one back', async () => {
    vi.useFakeTimers()
    const client = makeClient({ open: (_flowId, _onOutput, onState) => { onState?.('attached'); return { send: vi.fn(), close: vi.fn() } } }, 'failed')
    const onRestart = vi.fn(() => { expect(client.call).toHaveBeenCalledWith('slop.authFlow.cancel', { authFlowId: 'auth-flow-failed' }) })
    render(<AuthTerminal t={t} client={client} authFlowId="auth-flow-failed" carrierFlowId="carrier-flow-failed" onClose={() => {}} onRestart={onRestart} onReady={async () => {}} />)
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Start again' })) })
    expect(onRestart).toHaveBeenCalledOnce()
  })

  describe('SSH output', () => {
    const log = (): Element | null => document.querySelector('[data-slop-ssh-output]')
    const toggle = (): void => { fireEvent.click(screen.getByText('SSH output')) }
    function open(first: string): (text: string) => void {
      let print: (text: string) => void = () => {}
      const client = makeClient({ open: (_flowId, onOutput, onState) => {
        print = onOutput
        onState?.('attached')
        onOutput(first)
        return { send: vi.fn(), close: vi.fn() }
      } })
      render(<AuthTerminal t={t} client={client} authFlowId="auth-flow-output" carrierFlowId="carrier-flow-output" onClose={() => {}} onRestart={() => {}} onReady={async () => {}} />)
      return text => { act(() => { print(text) }) }
    }

    it('stays closed for a plain password prompt and opens on request', () => {
      open('(alice@login.example.edu) Password: ')
      expect(log()).toBeNull()
      toggle()
      expect(log()?.textContent).toContain('(alice@login.example.edu) Password:')
    })

    it('opens by itself for a Duo menu and keeps the answer field', () => {
      const print = open('Password: ')
      print('\r\nDuo two-factor login\r\n 1. Duo Push\r\nPasscode or option (1-1): ')
      expect(log()?.textContent).toContain('1. Duo Push')
      expect(screen.getByText('Passcode or option (1-1):')).toBeDefined()
      expect(screen.getByLabelText('SSH response')).toBeDefined()
    })

    it('opens again for new information after the user closed it', () => {
      const print = open('Maintenance on Friday.\r\nPassword: ')
      expect(log()).not.toBeNull()
      toggle()
      expect(log()).toBeNull()
      print('\r\nPassword: ')
      expect(log()).toBeNull()
      print('\r\nREMOTE HOST IDENTIFICATION HAS CHANGED!\r\n')
      expect(log()?.textContent).toContain('IDENTIFICATION HAS CHANGED')
    })
  })
})
