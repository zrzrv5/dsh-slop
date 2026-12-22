import { LOCAL_OWNER_PRINCIPAL_ID as OWNER, type ConnectionLeaseId, type MachineId } from '@dsh-slop/core'
import { MachineIoError } from '@dsh-slop/workbench-contract'
import type { SshBroker } from '../native-ssh-broker.ts'
import { SshConnectionError } from '../ssh-broker.ts'
import { ChannelRefusedError } from './channels.ts'

const RENEW_INTERVAL_MS = 30 * 60_000

/** Lease a ready connection for one long-lived channel. The lease is renewed until released. */
export async function leaseChannel(broker: Pick<SshBroker, 'leaseReady' | 'renewReadyLease' | 'status' | 'release'>, machineId: MachineId): Promise<{ readonly lease: ConnectionLeaseId; release(): Promise<void> }> {
  try {
    const { id } = await broker.leaseReady(machineId, OWNER)
    const renewal = setInterval(() => broker.renewReadyLease(id, OWNER), RENEW_INTERVAL_MS)
    renewal.unref()
    return { lease: id, release: async () => { clearInterval(renewal); await broker.release(id, OWNER) } }
  } catch (error) {
    if (!(error instanceof SshConnectionError)) throw error
    // A ready connection without a free lease is busy, not disconnected.
    if (broker.status(machineId).state === 'ready') throw new ChannelRefusedError(error.message, { cause: error })
    throw new MachineIoError('not-connected', 'This Machine is not connected. Sign in to it first.', { cause: error })
  }
}
