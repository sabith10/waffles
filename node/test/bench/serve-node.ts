// A node for latency benchmarks (server/bench/tools-latency.ts): the real
// node, reading a fixture WhatsApp folder, serving the local API, in its own
// process so the numbers include the hops a real Mac has.
//
//   WAFFLES_HOME=<home> WAFFLES_PORT=<port> WAFFLES_MAC_APP=none bun node/test/bench/serve-node.ts <waDir> <accountJid>
//
// Prints one line `READY {...}` once the WhatsApp import has finished.

import { claimApi } from '../../src/api'
import { startNode, type WafflesNode } from '../../src/node'
import { localToken } from '../../src/paths'

const home = process.env.WAFFLES_HOME!
const [waDir, jid] = process.argv.slice(2)
if (!home || !waDir || !jid) { console.error('usage: WAFFLES_HOME=… serve-node.ts <waDir> <jid>'); process.exit(2) }

let node: WafflesNode | null = null
const log = (...a: unknown[]) => { if (process.env.BENCH_VERBOSE) console.error('[node]', ...a) }
const claim = await claimApi({ node: () => node, token: localToken(home), home, log })
if ('running' in claim) { console.error('a node already runs for this home'); process.exit(1) }
const t0 = performance.now()
node = await startNode({
  home, log, openUrl: () => {},
  bridges: { whatsapp: { mode: 'local', local: { dataDir: waDir, account: { jid, name: 'Bench Owner' }, send: false, pollMs: 500, historyDays: 0 } }, slack: false, teams: false, email: false } as any,
  agentRuntime: { harness: () => null },
})
for (;;) {
  const cur = node.bridges.get('whatsapp')?.current?.()
  if (cur?.imported) break
  await Bun.sleep(100)
}
await Bun.sleep(300)
console.log('READY ' + JSON.stringify({ importMs: Math.round(performance.now() - t0), port: claim.api.port, ...node.store.countsFor('wa:') }))
process.on('SIGTERM', async () => { await node?.stop(); claim.api.stop(); process.exit(0) })
