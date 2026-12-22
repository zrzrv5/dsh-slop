// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SetupMachineCard, SetupMachineSubmissionCard, SetupMachineSubmissionMarker } from '../src/SetupConversationCard.tsx'
import { parseSetupMachineCardInput } from '../src/machine-setup-draft.ts'
import type { SetupMachineCardProps } from '../src/SetupConversationCard.tsx'
import { SlopUiProvider } from '../src/context.tsx'
import { createMockSlopClient } from '../src/mock.ts'
import type { RemoteResponse, SlopRemoteClient } from '../src/remote-client.ts'
import type { RemoteResult } from '../src/types.ts'
import { createSlopStore } from '../src/store.ts'
import { t } from './machine-card-text.ts'

afterEach(() => { cleanup() })

interface ComposerStateOverride {
  draft?: string
  phase?: 'plain' | 'adjudicating' | 'claimed' | 'submitting'
}

function inputElement(label: string): HTMLInputElement {
  const element = screen.getByLabelText(label)
  if (!(element instanceof HTMLInputElement)) throw new Error(`${label} is not an input.`)
  return element
}

function selectElement(label: string): HTMLSelectElement {
  const element = screen.getByLabelText(label)
  if (!(element instanceof HTMLSelectElement)) throw new Error(`${label} is not a select.`)
  return element
}

function buttonElement(label: string): HTMLButtonElement {
  const element = screen.getByRole('button', { name: label })
  if (!(element instanceof HTMLButtonElement)) throw new Error(`${label} is not a button.`)
  return element
}

async function renderCard(input: unknown = {}, composer: ComposerStateOverride = {}, client: SlopRemoteClient = createMockSlopClient()) {
  const setDraft = vi.fn()
  const submit = vi.fn()
  const inputActions: SetupMachineCardProps['inputActions'] = {
    setDraft,
    persistDraft: vi.fn(),
    submit,
    addAttachments: vi.fn(() => true),
    removeAttachment: vi.fn(),
    pruneAttachments: vi.fn(),
    captureInsertion: vi.fn(),
    insertText: vi.fn(),
    insertQuote: vi.fn(() => true),
  }
  const useInput: SetupMachineCardProps['useInput'] = selector => selector({
    draft: composer.draft ?? '',
    attachmentIds: [],
    draftRev: 0,
    phase: composer.phase ?? 'plain',
    occurrences: [],
    queue: [],
  })
  const view = render(<SlopUiProvider client={client} store={createSlopStore(client)}><SetupMachineCard
    t={t}
    cardId="setup-card-1"
    input={input}
    useInput={useInput}
    inputActions={inputActions}
  /></SlopUiProvider>)
  await act(async () => {})
  return { ...view, setDraft, submit }
}

/** A client whose saved Machines are exactly this answer. */
function listing(answer: RemoteResult<RemoteResponse<'slop.machine.list'>>): SlopRemoteClient {
  const client = createMockSlopClient()
  vi.spyOn(client, 'call').mockImplementation(async () => answer as never)
  return client
}

const openOptions = (): void => { fireEvent.click(screen.getByText('More options')) }

function chooseRequiredFields(authentication: 'requires-2fa' | 'passwordless-key' = 'requires-2fa'): void {
  fireEvent.change(screen.getByLabelText('SSH target'), { target: { value: 'alice@login.cluster.example.edu' } })
  fireEvent.change(screen.getByLabelText('Authentication'), { target: { value: authentication } })
}

describe('Setup Machine Chat card', () => {
  it('uses an invisible marker for the submitted protocol message', () => {
    const { container } = render(<SetupMachineSubmissionMarker messageId="message-setup-1" />)

    expect(container.querySelector('[data-setup-machine-message-id="message-setup-1"]')).not.toBeNull()
    expect(screen.queryByRole('article')).toBeNull()
    expect(container.textContent).toBe('')
  })

  it('renders a projected submission as one read-only line that opens to the submitted values', async () => {
    const client = createMockSlopClient()
    const { container } = render(<SlopUiProvider client={client} store={createSlopStore(client)}><SetupMachineSubmissionCard
      t={t}
      cardId="message-setup-1"
      values={{
        machineAlias: 'Nova',
        sshTarget: 'alice@login.cluster.example.edu',
        authentication: { kind: 'requires-2fa' },
        scheduler: 'slurm',
        paths: { work: '/work/alice' },
        deepDiscovery: false,
      }}
    /></SlopUiProvider>)
    await act(async () => {})

    expect(container.textContent).toBe('NovaConnection requested')
    fireEvent.click(screen.getByText('Nova'))
    expect(screen.getByText('alice@login.cluster.example.edu')).toBeDefined()
    expect(container.querySelector('[data-setup-machine-submission]')).not.toBeNull()
    expect(container.textContent).not.toContain('<dsh-slop-machine-setup>')
    expect(screen.queryByRole('textbox')).toBeNull()
  })

  it('asks only for the SSH target and how to sign in, with neither guessed', async () => {
    const { container } = await renderCard()

    expect(screen.getByRole('article', { name: 'Connect a machine' })).toBeDefined()
    expect(container.querySelector('[data-setup-machine-entry]')).not.toBeNull()
    expect(screen.getAllByRole('textbox')).toEqual([inputElement('SSH target')])
    expect(screen.getAllByRole('combobox')).toEqual([selectElement('Authentication')])
    openOptions()
    expect(selectElement('Scheduler').selectedOptions[0]?.text).toBe('Unknown')
    expect(screen.getByLabelText('Machine alias')).toBeDefined()
    expect(screen.getByLabelText('Home path')).toBeDefined()
    expect(screen.getByLabelText('Work path')).toBeDefined()
    expect(screen.getByLabelText('Scratch path')).toBeDefined()
    expect(screen.getByLabelText('Custom notes')).toBeDefined()
    expect(selectElement('Authentication').value).toBe('')
    expect(selectElement('Scheduler').value).toBe('unknown')
    const deepDiscovery = screen.getByRole('checkbox', { name: /Deep Discovery/ })
    if (!(deepDiscovery instanceof HTMLInputElement)) throw new Error('Deep Discovery is not a checkbox.')
    expect(deepDiscovery.checked).toBe(false)
    expect(buttonElement('Connect').disabled).toBe(true)
    expect(screen.queryByLabelText(/VPN/i)).toBeNull()
    expect(screen.queryByLabelText(/Account/i)).toBeNull()
    expect(screen.queryByLabelText(/Queue/i)).toBeNull()
    expect(screen.queryByRole('button', { name: /cancel|close/i })).toBeNull()
    expect(container.querySelector('[role="dialog"]')).toBeNull()
  })

  it('uses only the accepted validation conditions', async () => {
    await renderCard()
    openOptions()
    const connect = buttonElement('Connect')

    fireEvent.change(screen.getByLabelText('SSH target'), { target: { value: 'cluster-alias' } })
    expect(connect.disabled).toBe(true)
    fireEvent.change(screen.getByLabelText('Authentication'), { target: { value: 'requires-2fa' } })
    expect(connect.disabled).toBe(false)

    fireEvent.change(screen.getByLabelText('Home path'), { target: { value: 'relative path with spaces' } })
    fireEvent.change(screen.getByLabelText('Custom notes'), { target: { value: 'Account qan, queue debug.' } })
    expect(connect.disabled).toBe(false)

    fireEvent.change(screen.getByLabelText('Authentication'), { target: { value: 'passwordless-key' } })
    expect(screen.getByLabelText('Local key file path')).toBeDefined()
    expect(connect.disabled).toBe(true)
    fireEvent.change(screen.getByLabelText('Local key file path'), { target: { value: '~/.ssh/id_ed25519' } })
    expect(connect.disabled).toBe(false)

    fireEvent.change(screen.getByLabelText('Authentication'), { target: { value: 'requires-2fa' } })
    expect(screen.queryByLabelText('Local key file path')).toBeNull()
    expect(connect.disabled).toBe(false)
  })

  it('shows Agent prefill without submitting it', async () => {
    const { setDraft, submit } = await renderCard({
      machineAlias: 'Nova',
      sshTarget: 'alice@login.cluster.example.edu',
      authentication: { kind: 'passwordless-key', keyPath: '~/.ssh/nova' },
      scheduler: 'pbs',
      paths: { home: '/home/alice', work: '/work/alice' },
      customNotes: 'Use allocation mat123.',
      deepDiscovery: true,
    })

    expect(screen.getByText('Nova · PBS · Paths · Custom notes · Deep Discovery')).toBeDefined()
    openOptions()
    expect(inputElement('Machine alias').value).toBe('Nova')
    expect(inputElement('Local key file path').value).toBe('~/.ssh/nova')
    expect(selectElement('Scheduler').value).toBe('pbs')
    const deepDiscovery = screen.getByRole('checkbox', { name: /Deep Discovery/ })
    if (!(deepDiscovery instanceof HTMLInputElement)) throw new Error('Deep Discovery is not a checkbox.')
    expect(deepDiscovery.checked).toBe(true)
    expect(buttonElement('Connect').disabled).toBe(false)
    expect(setDraft).not.toHaveBeenCalled()
    expect(submit).not.toHaveBeenCalled()
  })

  it('submits one tagged structured message to the current Chat and becomes read-only', async () => {
    const { setDraft, submit } = await renderCard()
    chooseRequiredFields('passwordless-key')
    openOptions()
    fireEvent.change(screen.getByLabelText('Scheduler'), { target: { value: 'slurm' } })
    fireEvent.change(screen.getByLabelText('Machine alias'), { target: { value: ' Nova ' } })
    fireEvent.change(screen.getByLabelText('Local key file path'), { target: { value: ' ~/.ssh/id_nova ' } })
    fireEvent.change(screen.getByLabelText('Work path'), { target: { value: ' /work/alice ' } })
    fireEvent.change(screen.getByLabelText('Custom notes'), { target: { value: ' Use allocation mat123. ' } })
    fireEvent.click(screen.getByRole('checkbox', { name: /Deep Discovery/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }))

    expect(setDraft).toHaveBeenCalledOnce()
    expect(submit).toHaveBeenCalledOnce()
    const setDraftOrder = setDraft.mock.invocationCallOrder.at(0)
    const submitOrder = submit.mock.invocationCallOrder.at(0)
    if (setDraftOrder === undefined || submitOrder === undefined) throw new Error('Chat submission actions did not run.')
    expect(setDraftOrder).toBeLessThan(submitOrder)
    const message: unknown = setDraft.mock.calls[0]?.[0]
    const parsed = parseSetupMachineCardInput(message)
    expect(parsed).toEqual({
      kind: 'submitted',
      values: {
        machineAlias: 'Nova',
        sshTarget: 'alice@login.cluster.example.edu',
        authentication: { kind: 'passwordless-key', keyPath: '~/.ssh/id_nova' },
        scheduler: 'slurm',
        paths: { work: '/work/alice' },
        customNotes: 'Use allocation mat123.',
        deepDiscovery: true,
      },
    })

    expect(screen.queryByRole('textbox')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Connect' })).toBeNull()
    fireEvent.click(screen.getByText('Nova'))
    expect(screen.getByText('alice@login.cluster.example.edu')).toBeDefined()
    expect(screen.getByText('~/.ssh/id_nova')).toBeDefined()
    expect(screen.getByText('Use allocation mat123.')).toBeDefined()
  })

  it.each([['slurm', 'slurm'], ['pbs', 'pbs'], ['direct', 'none'], [undefined, 'unknown']] as const)('sends the %s scheduler already saved for the same target', async (saved, sent) => {
    const machines = await createMockSlopClient().call('slop.machine.list', {})
    if (!machines.ok) throw new Error('The fixture has no Machines.')
    const client = listing({ ok: true, value: machines.value.map(machine => ({ ...machine, ...(saved === undefined ? {} : { schedulerPreference: saved }) })) })
    const { setDraft } = await renderCard({ sshTarget: 'atlas', authentication: 'requires-2fa' }, {}, client)
    fireEvent.click(buttonElement('Connect'))
    expect(parseSetupMachineCardInput(setDraft.mock.calls[0]?.[0])).toMatchObject({ kind: 'submitted', values: { sshTarget: 'atlas', scheduler: sent } })
  })

  it('asks for the scheduler when the saved Machines cannot be read, so it never erases one', async () => {
    const client = listing({ ok: false, error: { code: 'FAILED', message: 'Unavailable', retryable: true } })
    await renderCard({ sshTarget: 'atlas', authentication: 'requires-2fa' }, {}, client)
    expect(screen.getByText('Choose a scheduler')).toBeDefined()
    expect(buttonElement('Connect').disabled).toBe(true)
  })

  it('does not overwrite another composer draft', async () => {
    const { setDraft, submit } = await renderCard({}, { draft: 'Keep this draft' })
    chooseRequiredFields()
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }))

    expect(screen.getByText(/Send or clear the message/)).toBeDefined()
    expect(setDraft).not.toHaveBeenCalled()
    expect(submit).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Connect' })).toBeDefined()
  })
})
