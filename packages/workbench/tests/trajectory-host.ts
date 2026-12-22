import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { TrajectorySockets } from '../src/host/trajectory/socket.ts'
import { Trajectories } from '../src/host/trajectory/trajectories.ts'
import type { MemoryFiles } from './fixtures.ts'

/** The trajectory service on a port of its own, reading files from memory. */
export async function trajectoryHost(files: MemoryFiles, linger = 20) {
  let on = true
  const trajectories = new Trajectories(() => on ? files.api : undefined, linger)
  const warnings: unknown[] = [], nonce = 'n'.repeat(32)
  const sockets = new TrajectorySockets(trajectories, { nonce, trustedHosts: [] }, error => { warnings.push(error) })
  const server = createServer()
  server.on('upgrade', (request, stream, head) => { sockets.upgrade(request, stream, head) })
  await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve) })
  const { port } = server.address() as AddressInfo
  return {
    nonce, trajectories, warnings, address: `ws://127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}`,
    machineOff: () => { on = false; sockets.machineOff() },
    machineOn: () => { on = true },
    close: async () => { sockets.close(); await trajectories.close(); await new Promise(resolve => { server.close(resolve) }) },
  }
}
