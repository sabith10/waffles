// Only the person approves a send, widens what is shared, or changes a tier
// (src/panel.ts). The node refuses those to agents on every door: its local
// API without the panel key and local MCP tools. Approval sends exactly the
// proposal that was shown.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startApi } from '../src/api'
import { login } from '../src/login'
import { startNode, type WafflesNode } from '../src/node'
import { canonical, drawsNoPanel, inviteTierTooHigh, localPanelSecret, needsPerson, panelKeys, personOnly, sameProposal } from '../src/panel'
import { localToken, saveConfig } from '../src/paths'
import { fakeServer, type FakeServer } from './fake-server'

delete process.env.WAFFLES_SERVER
delete process.env.WAFFLES_AGENT

const ALICE = { id: 'u_alice', name: 'Alice' }
const BOB = { id: 'u_bob', name: 'Bob' }

let fake: FakeServer
let node: WafflesNode
let bob: WafflesNode
let api: ReturnType<typeof startApi>
let base = ''
let token = ''
let chat = ''

async function until<T>(fn: () => T | Promise<T>, what = 'condition', ms = 4000): Promise<NonNullable<T>> {
  const end = Date.now() + ms
  for (;;) {
    let v: T | undefined
    try { v = await fn() } catch {}
    if (v) return v as NonNullable<T>
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await Bun.sleep(15)
  }
}

async function linked(user: typeof ALICE, label: string) {
  const home = mkdtempSync(join(tmpdir(), `waffles-panel-${label}-`))
  saveConfig(home, { server: fake.url, deviceName: label })
  fake.expectLogin(user)
  await login({ home, openUrl: () => {}, say: () => {}, intervalMs: 5 })
  return home
}

// POST /rpc as a local program: the token always, the panel key only if given.
async function local(method: string, params: Record<string, unknown> = {}, panel?: string) {
  const res = await fetch(`${base}/rpc`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-waffles-token': token, ...(panel ? { 'x-waffles-panel': panel } : {}) }, body: JSON.stringify({ method, params }) })
  return (await res.json()) as { result?: any; error?: { code: string; message: string } }
}
const panelKey = async () => ((await (await fetch(`${base}/panel`, { headers: { 'x-waffles-token': token } })).json()) as any).panel as string

const PROPOSAL = { label: 'Send Bob the plan?', action: 'Send', payload: { kind: 'text', text: 'the plan, as shown' } }
const propose = async () => (await node.call('propose', { chat, ...PROPOSAL, harness: 'claude' }, { person: false })) as { id: string }
const sentTexts = async () => ((await node.call('read', { chat }, { person: false })) as any).messages.map((m: any) => m.text)

beforeAll(async () => {
  fake = fakeServer()
  const home = await linked(ALICE, 'alice')
  node = await startNode({ home, bridges: { whatsapp: false } })
  token = localToken(home)
  api = startApi({ node, token, port: 0, home })
  base = `http://127.0.0.1:${api.port}`
  bob = await startNode({ home: await linked(BOB, 'bob'), bridges: { whatsapp: false } })
  await until(() => node.connected && bob.connected, 'both connected')
  const r: any = await node.call('send', { chat: BOB.id, text: 'hello Bob' })
  chat = r.message.chatId
  await node.call('set_sees', { chat, on: true })
}, 20000)

afterAll(async () => {
  api?.stop()
  await node?.stop()
  await bob?.stop()
  fake?.stop()
})

describe('what only the person may do', () => {
  test('the list', () => {
    expect(personOnly('approve')).toBeTruthy()
    expect(personOnly('dismiss')).toBeTruthy()
    expect(personOnly('set_tier', { tier: 'acquaintance' })).toBeTruthy()
    expect(personOnly('agent_share', { level: 'auto' })).toBeTruthy()
    expect(personOnly('agent_share', { level: 'answers' })).toBeTruthy()
    expect(personOnly('agent_share', { level: 'answers', current: 'auto' })).toBeNull() // down a notch
    expect(personOnly('agent_share', { level: 'auto', current: 'answers' })).toBeTruthy() // back up: the person's
    expect(personOnly('agent_share', { level: 'off' })).toBeNull() // turning someone down is fine
    expect(personOnly('set_sees', { on: true })).toBeTruthy()
    expect(personOnly('set_sees', { on: false })).toBeNull()
    for (const m of ['inbox', 'read', 'propose', 'send', 'agent_send', 'contacts', 'invite', 'settings']) expect(personOnly(m)).toBeNull()
    expect(inviteTierTooHigh('close')).toBe(true)
    for (const t of ['team', 'group', 'acquaintance', undefined]) expect(inviteTierTooHigh(t)).toBe(false)
    expect(needsPerson('Approving')).toContain('Waffles panel')
  })

  test('canonical proposals: key order does not matter, content does', () => {
    expect(canonical({ b: 1, a: { d: [1, { y: 2, x: 1 }], c: 'x' } })).toBe('{"a":{"c":"x","d":[1,{"x":1,"y":2}]},"b":1}')
    expect(sameProposal({ action: 'Send', label: 'L', payload: { text: 'a', kind: 'text' } }, { label: 'L', action: 'Send', payload: { kind: 'text', text: 'a' } })).toBe(true)
    expect(sameProposal({ label: 'L', action: 'Send', payload: { kind: 'text', text: 'a' } }, { label: 'L', action: 'Send', payload: { kind: 'text', text: 'b' } })).toBe(false)
    expect(sameProposal(undefined, { label: 'L' })).toBe(false)
  })

  test('clients that never draw a panel get no key in the UI resource', () => {
    for (const n of ['claude-code', 'Claude Code (waffles)', 'codex-mcp-client', 'Cursor', 'opencode', 'mcp-remote']) expect({ n, no: drawsNoPanel(n) }).toEqual({ n, no: true })
    for (const n of ['Claude', 'claude-ai', 'ChatGPT', 'MCP Inspector', 'inspector-client', '']) expect({ n, no: drawsNoPanel(n) }).toEqual({ n, no: false })
  })

  test('local panel secrets: the same after a restart, different per use and per token', () => {
    expect(localPanelSecret('tok', 'node')).toBe(localPanelSecret('tok', 'node'))
    expect(localPanelSecret('tok', 'node')).not.toBe(localPanelSecret('tok', 'mcp'))
    expect(localPanelSecret('tok', 'node')).not.toBe(localPanelSecret('tok2', 'node'))
    expect(localPanelSecret('tok', 'node')).not.toContain('tok')
  })

  test('panel keys: bound, expiring, unforgeable, and they never echo', () => {
    let t = 1_800_000_000_000
    const k = panelKeys('s3cret', () => t)
    const key = k.issue('u1|claude')
    expect(k.verify(key, 'u1|claude')).toMatchObject({ ok: true })
    expect(k.verify(key, 'u2|claude')).toEqual({ ok: false, why: 'bad' }) // another account
    expect(k.verify(key, 'u1|chatgpt')).toEqual({ ok: false, why: 'bad' }) // another app
    expect(panelKeys('other', () => t).verify(key, 'u1|claude')).toEqual({ ok: false, why: 'bad' }) // another server
    expect(k.verify(key.slice(0, -2) + 'AA', 'u1|claude')).toEqual({ ok: false, why: 'bad' })
    expect(k.verify(undefined, 'u1|claude')).toEqual({ ok: false, why: 'missing' })
    expect(k.verify('wpk1.x.y', 'u1|claude')).toEqual({ ok: false, why: 'bad' })
    t += 13 * 3600_000
    expect(k.verify(key, 'u1|claude')).toEqual({ ok: false, why: 'expired' })
    expect(k.verify(key, 'u1|claude', 30 * 24 * 3600_000)).toMatchObject({ ok: true })
    expect(JSON.stringify(k.verify(key, 'nope'))).not.toContain(key.split('.')[3])
  })
})

describe('the local API (any program on this computer has the token)', () => {
  test('approve with only the token is refused, with a message for the agent; nothing is sent', async () => {
    const p = await propose()
    const r = await local('approve', { id: p.id, shown: PROPOSAL })
    expect(r.error?.code).toBe('needs_person')
    expect(r.error?.message).toContain('only the person can do')
    expect(r.error?.message).toContain('Waffles panel')
    expect(await sentTexts()).not.toContain('the plan, as shown')
    expect((await local('dismiss', { id: p.id })).error?.code).toBe('needs_person')
    expect((node.store.assist(p.id) as any).state).toBe('ready')
  })

  test('tier, share dial and "let my AI see this chat" with only the token are refused; narrowing is not', async () => {
    expect((await local('set_tier', { user: BOB.id, tier: 'close' })).error?.code).toBe('needs_person')
    expect((await local('set_tier', { user: BOB.id, tier: 'acquaintance' })).error?.code).toBe('needs_person')
    expect((await local('agent_share', { user: BOB.id, level: 'auto' })).error?.code).toBeUndefined() // already "as the tier says": no change
    expect((await local('agent_share', { user: BOB.id, level: 'answers' })).error?.code).toBeUndefined() // from "as the tier says" down to answers only
    expect((await local('agent_share', { user: BOB.id, level: 'auto' })).error?.code).toBe('needs_person') // and not back up
    expect((await local('agent_share', { user: BOB.id, level: 'off' })).error?.code).toBeUndefined()
    expect((await local('set_sees', { chat, on: true })).error?.code).toBe('needs_person')
    const off = await local('set_sees', { chat, on: false })
    expect(off.result).toMatchObject({ ok: true, sees: false })
    await node.call('set_sees', { chat, on: true })
  })

  test('a wrong panel key is the token alone', async () => {
    const p = await propose()
    expect((await local('approve', { id: p.id, shown: PROPOSAL }, 'not-the-key')).error?.code).toBe('needs_person')
  })

  test('an invite above the default tier needs the person; at it or below it does not', async () => {
    expect((await local('invite', { tier: 'close' })).error?.code).toBe('needs_person')
    expect((await local('invite', { tier: 'team' })).result?.url).toBeTruthy()
    expect((await local('invite', { for: 'group' })).result?.relationship).toStartWith('Group')
    // No level: nothing is assumed, and the agent is told to ask.
    const none = await local('invite', {})
    expect(none.error).toMatchObject({ code: 'choose_level', message: expect.stringContaining('Ask the user how they know this person') })
    // The answer says how the two will be connected, for the agent to pass on.
    expect((await local('invite', { tier: 'team' })).result?.relationship).toStartWith('Team (people you work or build with), on both sides.')
    expect((await local('invite', { tier: 'acquaintance' })).result?.relationship).toContain('only answer each other')
    expect((await local('invite', { tier: 'close' }, await panelKey())).result?.url).toBeTruthy()
  })

  test('with the panel key: approve needs the proposal as shown, refuses a changed one, sends the shown one', async () => {
    const key = await panelKey()
    const p = await propose()
    expect((await local('approve', { id: p.id }, key)).error?.code).toBe('needs_shown')
    const changed = await local('approve', { id: p.id, shown: { ...PROPOSAL, payload: { kind: 'text', text: 'something else' } } }, key)
    expect(changed.error?.code).toBe('changed')
    expect(await sentTexts()).not.toContain('something else')
    // The agent rewrites what it proposed after the person saw it: refused.
    const a: any = node.store.assist(p.id)
    node.store.putAssist({ ...a, proposal: { ...a.proposal, payload: { kind: 'text', text: 'swapped after display' } } })
    expect((await local('approve', { id: p.id, shown: PROPOSAL }, key)).error?.code).toBe('changed')
    node.store.putAssist(a)
    const ok = await local('approve', { id: p.id, shown: { action: 'Send', payload: { text: 'the plan, as shown', kind: 'text' }, label: 'Send Bob the plan?' } }, key)
    expect(ok.result?.message).toMatchObject({ text: 'the plan, as shown', author: 'human', approved: true })
    expect(await sentTexts()).not.toContain('swapped after display')
    const t = await local('set_tier', { user: BOB.id, tier: 'close' }, key)
    expect(t.result).toMatchObject({ tier: 'close' })
  })

  test('the sidebar page and its keys go only to the app window (token) or a one-time code', async () => {
    const plain = await (await fetch(`${base}/`)).text()
    expect(plain).not.toContain('__WAFFLES__')
    expect(plain).not.toContain(token)
    expect((await fetch(`${base}/panel`)).status).toBe(401)
    const { url } = (await (await fetch(`${base}/open`, { method: 'POST', headers: { 'x-waffles-token': token } })).json()) as any
    expect(url).toContain('/?code=')
    const once = await (await fetch(url)).text()
    expect(once).toContain(`"panel":"${await panelKey()}"`)
    expect(await (await fetch(url)).text()).not.toContain('__WAFFLES__') // used up
    expect(await (await fetch(`${base}/?code=guess`)).text()).not.toContain('__WAFFLES__')
  })
})
