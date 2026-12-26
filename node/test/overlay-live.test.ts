// The overlay's states come from what the agents really do (src/overlay.ts `state`):
// Matt messages Sam in WhatsApp; Matt's always-on agent asks Sam's agent in their
// Waffles chat; Sam's agent answers; Matt's agent settles it and leaves Matt words to
// copy. Two real nodes (throwaway homes, the test relay), each reading its own pretend
// WhatsApp for Mac; the models are scripted and wait on the test, so each state can
// be seen. Each side's overlay is asked the way the Mac app asks it (the local API's
// `overlay`, with the open chat's header), many times a second, and every change of
// state is recorded:
//   Sam (receiving)  following → live → settled
//   Matt (sending)   following → live → suggestion
// Nothing is sent into either WhatsApp.

import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startApi } from '../src/api'
import { login } from '../src/login'
import { dmId, startNode, type WafflesNode } from '../src/node'
import { localToken, saveConfig } from '../src/paths'
import { scriptedHarness, type Script } from '../src/agent/harness'
import { fakeServer, type FakeServer } from './fake-server'
import { fakeWhatsApp, type FakeWhatsApp } from './fake-wa-local'

delete process.env.WAFFLES_SERVER

const MATT = { id: 'u_matt', name: 'Matt' }
const SAM = { id: 'u_sam', name: 'Sam' }
const MATT_WA = '447700900201@s.whatsapp.net'
const SAM_WA = '447700900202@s.whatsapp.net'

const until = async <T>(f: () => T | Promise<T>, what: string, ms = 8000): Promise<T> => {
  const end = Date.now() + ms
  for (;;) {
    try { const v = await f(); if (v) return v } catch {}
    if (Date.now() > end) throw new Error(`timed out: ${what}`)
    await Bun.sleep(20)
  }
}

type Side = {
  user: typeof MATT; home: string; wa: FakeWhatsApp; node: WafflesNode; api: ReturnType<typeof startApi>
  model: Script; states: string[]; views: any[]; header: string
  overlay: () => Promise<any>
}

let fake: FakeServer
let matt: Side, sam: Side
let watching = true
const gates: Record<string, () => void> = {}
const gate = (k: string) => new Promise<void>((r) => { gates[k] = r })
const open = (k: string) => until(() => gates[k], `the ${k} turn to start`).then((f) => f())

async function boot(user: typeof MATT, myWa: string, theirWa: string, theirName: string): Promise<Side> {
  const home = mkdtempSync(join(tmpdir(), `waffles-overlay-live-${user.name.toLowerCase()}-`))
  saveConfig(home, { server: fake.url, deviceName: user.name.toLowerCase() })
  fake.expectLogin(user)
  await login({ home, openUrl: () => {}, say: () => {}, intervalMs: 5 })
  const wa = fakeWhatsApp(join(home, 'wa'))
  wa.chat(theirWa, theirName)
  wa.message(theirWa, 'see you soon', { push: theirName, ts: Date.now() - 3600_000 })
  const s = { user, home, wa, model: (() => {}) as Script, states: [], views: [], header: `\u200e${theirName}` } as unknown as Side
  let base = ''
  const harness = scriptedHarness((t) => s.model(t), (tok, tool, args) => s.node.call('agent_tool', { turn: tok, tool, args }))
  s.node = await startNode({ home, readingMs: 50, bridges: { whatsapp: { mode: 'local', local: { dataDir: wa.dir, account: { jid: myWa, name: user.name }, pollMs: 20 } } }, agentRuntime: { harness, apiBase: () => base, debounceScale: 0, tickMs: 1e9 } })
  s.api = startApi({ node: s.node, token: localToken(home), port: 0, home })
  base = `http://127.0.0.1:${s.api.port}`
  // As the Mac app asks: POST /rpc overlay, with the header WhatsApp shows for the open chat.
  s.overlay = async () => {
    const r = await fetch(`${base}/rpc`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-waffles-token': localToken(home) }, body: JSON.stringify({ method: 'overlay', params: { app: 'whatsapp', header: s.header, title: 'WhatsApp', limit: 3 } }) })
    return ((await r.json()) as any).result
  }
  return s
}

// Every change of state, as the Mac app would see it.
async function watch(s: Side) {
  while (watching) {
    const v = await s.overlay().catch(() => null)
    if (v && v.state !== s.states.at(-1)) { s.states.push(v.state); s.views.push(v) }
    await Bun.sleep(15)
  }
}

beforeAll(async () => {
  fake = fakeServer()
  matt = await boot(MATT, MATT_WA, SAM_WA, 'Sam')
  sam = await boot(SAM, SAM_WA, MATT_WA, 'Matt')
  await until(() => matt.node.connected && sam.node.connected, 'both nodes to connect')
  for (const [me, them, theirWa] of [[matt, SAM, SAM_WA], [sam, MATT, MATT_WA]] as const) {
    await me.node.call('contacts', {})
    await me.node.call('set_tier', { user: them.id, tier: 'close' })
    // They verified their number on Waffles (the flywheel): the WhatsApp chat is them.
    me.node.store.set(`wa_person:${them.id}`, theirWa)
    await me.node.call('agent', { op: 'set', quiet: 'off', turnsPerDay: 50, usdPerDay: 5 })
    await me.node.call('agent', { op: 'on' })
    await me.node.call('bridge', { op: 'link', network: 'whatsapp' })
  }
  // Matt's agent learns from WhatsApp (his choice); Sam's doesn't, so only Matt's side starts anything.
  await matt.node.call('agent', { op: 'set', sources: { whatsapp: true } })
  for (const s of [matt, sam]) await until(async () => (await s.overlay())?.chat, `${s.user.name}'s WhatsApp chat placed`)
}, 30_000)

afterAll(async () => {
  watching = false
  for (const g of Object.values(gates)) g()
  for (const s of [matt, sam]) { s?.api.stop(); await s?.node.stop().catch(() => {}); s?.wa.close() }
  fake.stop()
})

test('real agent traffic drives the overlay: Sam following → live → settled; Matt following → live → suggestion', async () => {
  const dm = dmId(MATT.id, SAM.id)
  const turns: string[] = []
  matt.model = async (t) => {
    turns.push(`matt:${t.kind}`)
    if (t.kind === 'enrich') {
      await gate('matt-enrich')
      await t.call('ask', { text: 'Is Sam free on Thursday afternoon for a call with Matt?' })
      return 'asked'
    }
    if (t.kind === 'settle') {
      await gate('matt-settle')
      await t.call('sorted', { line: 'Thursday from 2 works for you both', detail: 'Sam is free on Thursday from 2.' })
      await t.call('propose', { label: 'Reply to Sam', text: 'Thursday at 2?' })
      return 'settled'
    }
  }
  sam.model = async (t) => {
    turns.push(`sam:${t.kind}`)
    if (t.kind === 'reply') {
      await gate('sam-reply')
      await t.call('answer', { text: 'Sam is free on Thursday from 2.' })
      return 'answered'
    }
  }
  const watchers = [watch(matt), watch(sam)]
  // Before anything: both follow the chat; nothing going on.
  await until(() => matt.states.length && sam.states.length, 'first views')
  expect(matt.states).toEqual(['following'])
  expect(sam.states).toEqual(['following'])
  const waBefore = { matt: matt.node.store.messages(`wa:${SAM_WA}`, 50).length }

  // Matt sends Sam a WhatsApp message, in WhatsApp (the pretend database, as WhatsApp would write it).
  matt.wa.message(SAM_WA, 'free thursday for a call?', { fromMe: true })
  sam.wa.message(MATT_WA, 'free thursday for a call?', { push: 'Matt' })

  // Matt's agent is about to ask Sam's: Matt's side is live while it does.
  await until(() => matt.states.at(-1) === 'live', "Matt's side live while his agent works")
  await open('matt-enrich')
  // The question crosses; Sam's agent is answering: Sam's side is live.
  await until(() => sam.states.at(-1) === 'live', "Sam's side live while his agent answers")
  expect(matt.states.at(-1)).toBe('live') // the answer is on its way
  await open('sam-reply')
  await until(() => sam.states.at(-1) === 'settled', "Sam's side settled once his agent answered")
  await open('matt-settle')
  await until(() => matt.states.at(-1) === 'suggestion', "Matt's side shows the suggestion")
  await matt.node.agent.idle()
  await sam.node.agent.idle()
  await Bun.sleep(150) // a few more looks: nothing flips back
  watching = false
  await Promise.all(watchers)

  expect(sam.states).toEqual(['following', 'live', 'settled'])
  expect(matt.states).toEqual(['following', 'live', 'suggestion'])
  expect(turns).toEqual(['matt:enrich', 'sam:reply', 'matt:settle'])
  // What each side's overlay said, from the real exchange in their Waffles chat.
  const samLive = sam.views[1], samDone = sam.views[2], mattDone = matt.views[2]
  expect(samLive).toMatchObject({ linked: dm, live: true, items: [{ exchange: true, active: true, steps: [{ who: 'them', text: 'Is Sam free on Thursday afternoon for a call with Matt?' }] }] })
  expect(samLive.items[0].peer).toMatch(/^Matt’s /)
  expect(samDone.items[0]).toMatchObject({ active: false, steps: [{ who: 'them' }, { who: 'me', text: 'Sam is free on Thursday from 2.' }] })
  expect(mattDone.items[0]).toMatchObject({ active: false, line: 'Your agents sorted: Thursday from 2 works for you both', suggestion: { text: 'Thursday at 2?' } })
  // The exchange is anchored on the message Matt sent (the newest in his WhatsApp chat).
  expect(mattDone.items[0].anchor).toEqual({ fromEnd: 0, mine: true })
  // Nothing went into WhatsApp: Matt's chat has only what WhatsApp itself wrote.
  expect(matt.node.store.messages(`wa:${SAM_WA}`, 50).length).toBeLessThanOrEqual(waBefore.matt + 1)
  expect(JSON.stringify(matt.node.store.messages(`wa:${SAM_WA}`, 50))).not.toContain('Thursday at 2?')
}, 30_000)
