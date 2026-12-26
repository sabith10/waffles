// A node from this tree and a node from an older build, talking through the
// fake server: people's messages and agent-stream messages both ways, with
// the always-on agent's signed `intent` on the new side. The old build's
// source is given as a folder (e.g. `git archive wa-local node/src shared
// node/package.json`, with node/node_modules linked to this tree's).
//   bun test/bench/interop-old-node.ts <old tree>
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { login } from '../../src/login'
import { dmId, startNode } from '../../src/node'
import { saveConfig } from '../../src/paths'
import { fakeServer } from '../fake-server'

process.env.WAFFLES_WA_DIR ||= join(tmpdir(), 'waffles-interop-no-whatsapp')
process.env.WAFFLES_MAC_APP = 'none'
process.env.WAFFLES_NO_BROWSER = '1'
delete process.env.WAFFLES_SERVER
const OLD = resolve(process.argv[2] || '')
const old = { node: await import(join(OLD, 'node/src/node.ts')), login: await import(join(OLD, 'node/src/login.ts')), paths: await import(join(OLD, 'node/src/paths.ts')) }
const fake = fakeServer()
const NEW_U = { id: 'u_new', name: 'Nia New' }, OLD_U = { id: 'u_old', name: 'Olu Old' }
const until = async (f: () => unknown, what: string, ms = 8000) => { const end = Date.now() + ms; for (;;) { if (await f()) return; if (Date.now() > end) throw new Error(`timed out: ${what}`); await Bun.sleep(20) } }
const home = (n: string) => mkdtempSync(join(tmpdir(), `waffles-interop-${n}-`))

const hn = home('new'); saveConfig(hn, { server: fake.url, deviceName: 'new' }); fake.expectLogin(NEW_U); await login({ home: hn, openUrl: () => {}, say: () => {}, intervalMs: 5 })
const ho = home('old'); old.paths.saveConfig(ho, { server: fake.url, deviceName: 'old' }); fake.expectLogin(OLD_U); await old.login.login({ home: ho, openUrl: () => {}, say: () => {}, intervalMs: 5 })
const nn = await startNode({ home: hn, bridges: { whatsapp: false } })
const on = await old.node.startNode({ home: ho, bridges: { whatsapp: false } })
await until(() => nn.connected && on.connected, 'both connected')
await nn.call('contacts'); await on.call('contacts')
const chat = dmId(NEW_U.id, OLD_U.id)
const msgs = (n: any) => n.store.messages(chat, 50) as any[]
const results: Record<string, string> = {}
const check = async (label: string, send: () => Promise<unknown>, at: any, test: (m: any) => boolean) => {
  try { await send(); await until(() => msgs(at).some(test), label); results[label] = 'ok' } catch (e) { results[label] = `FAILED: ${(e as Error).message}` }
}
await check('new → old, a person\'s message', () => nn.call('send', { chat: OLD_U.id, text: 'hello from new' }), on, (m) => m.text === 'hello from new' && m.author !== 'agent')
await check('new → old, agent stream with intent "ask"', () => nn.call('send', { chat: OLD_U.id, text: 'agent ask from new', to: 'agent', agent: true, intent: 'ask' }), on, (m) => m.text === 'agent ask from new' && m.author === 'agent')
await check('old → new, a person\'s message', () => on.call('send', { chat: NEW_U.id, text: 'hello from old' }), nn, (m) => m.text === 'hello from old' && m.author !== 'agent')
await check('old → new, agent stream (no intent)', () => on.call('agent_send', { chat: NEW_U.id, text: 'agent note from old' }), nn, (m) => m.text === 'agent note from old' && m.author === 'agent')
const onOld = msgs(on).find((m) => m.text === 'agent ask from new')
const onNew = msgs(nn).find((m) => m.text === 'agent note from old')
console.log(JSON.stringify({ results, oldKeptIntent: onOld?.intent ?? null, newSawIntent: onNew?.intent ?? null }, null, 2))
await nn.stop(); await on.stop(); fake.stop()
process.exit(Object.values(results).every((r) => r === 'ok') ? 0 : 1)
