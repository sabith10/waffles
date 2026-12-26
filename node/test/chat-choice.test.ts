// Choosing which chats come into Waffles (src/bridges/choice.ts,
// src/chat-choice.ts): the rule by itself, then a node reading a synthetic
// WhatsApp for Mac (test/fake-wa-local.ts), the `waffles whatsapp chats`
// command against a real daemon, and waffles_settings over `waffles mcp`.
// Fictional people only; nothing touches a real WhatsApp.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { startApi } from '../src/api'
import { chatChoice, quickPick, resolveChats } from '../src/bridges/choice'
import type { BridgeBatch, BridgedMessage } from '../src/bridges'
import { login } from '../src/login'
import { startNode, type WafflesNode } from '../src/node'
import { localToken, saveConfig } from '../src/paths'
import { fakeServer, type FakeServer } from './fake-server'
import { fakeWhatsApp, type FakeWhatsApp } from './fake-wa-local'

delete process.env.WAFFLES_SERVER
delete process.env.WAFFLES_AGENT
delete process.env.WAFFLES_WA_MODE
delete process.env.WAFFLES_WA_AX_BIN

const CLI = join(import.meta.dir, '..', 'src', 'cli.ts')
const DAY = 86400_000
const ME = '447700900000@s.whatsapp.net'
const MATT = '447700900111@s.whatsapp.net' // a DM
const SAM = '447700900222@s.whatsapp.net' // another DM
const TOM = '447700900333@s.whatsapp.net'
const JANE = '447700900444@s.whatsapp.net'
const ALI = '447700900555@s.whatsapp.net'
const FOOTBALL = '120363000000000001@g.us' // I write here
const BOOKS = '120363000000000002@g.us' // muted, thousands unread
const OLD = '120363000000000003@g.us' // archived, quiet for a year
const FAMILY = '120363000000000004@g.us' // I wrote here, 3 months ago
const wa_ = (j: string) => `wa:${j}`

async function until<T>(fn: () => T | Promise<T>, what = 'condition', ms = 8000): Promise<NonNullable<T>> {
  const end = Date.now() + ms
  for (;;) {
    let v: T | undefined
    try { v = await fn() } catch {}
    if (v) return v as NonNullable<T>
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await Bun.sleep(20)
  }
}

function seed(wa: FakeWhatsApp) {
  const t = Date.now() - DAY
  wa.chat(MATT, 'Matt'); wa.chat(SAM, 'Sam')
  wa.chat(FOOTBALL, 'Sunday football', 1); wa.chat(BOOKS, 'Book club', 1); wa.chat(OLD, 'Uni flat 2019', 1); wa.chat(FAMILY, 'Family', 1)
  for (const [g, who] of [[FOOTBALL, [TOM, ALI]], [BOOKS, [JANE, TOM, ALI]], [OLD, [JANE]], [FAMILY, [ALI]]] as const) for (const j of who) wa.member(g, j, j === TOM ? 'Tom' : j === JANE ? 'Jane' : 'Ali')
  for (let i = 0; i < 5; i++) wa.message(MATT, `matt ${i}`, { ts: t - i * 1000 })
  wa.message(SAM, 'hi from Sam', { ts: t - 5000 })
  for (let i = 0; i < 6; i++) wa.message(FOOTBALL, `kickoff ${i}`, { from: TOM, ts: t - 2000 - i * 1000 })
  wa.message(FOOTBALL, 'I can play', { fromMe: true, ts: t - 1500 })
  for (let i = 0; i < 8; i++) wa.message(BOOKS, `chapter ${i}`, { from: JANE, ts: t - 3000 - i * 1000 })
  wa.unread(BOOKS, 2400); wa.mute(BOOKS)
  wa.message(OLD, 'rent', { from: JANE, ts: Date.now() - 365 * DAY }); wa.archive(OLD)
  wa.message(FAMILY, 'dinner sunday?', { from: ALI, ts: t - 9000 })
  wa.message(FAMILY, 'yes', { fromMe: true, ts: Date.now() - 90 * DAY })
}

const msg = (chat: string, kind: 'dm' | 'group', extra: Partial<BridgedMessage> = {}): BridgedMessage => ({ network: 'whatsapp', chat: { id: chat, kind, title: chat, members: [] }, id: `m-${Math.random()}`, from: 'wa:x', ts: Date.now(), text: 'hi', ...extra })

describe('the rule, by itself', () => {
  const kv = () => { const m = new Map<string, string>(); return { get: (k: string) => m.get(k), set: (k: string, v: string) => void m.set(k, v), m } }

  test('everything is connected until switched off: one-to-one chats and groups alike', () => {
    const c = chatChoice({ network: 'whatsapp', kv: kv() })
    const b: BridgeBatch = { network: 'whatsapp', messages: [msg('wa:dm', 'dm'), msg('wa:g', 'group')] }
    expect(c.filter(b)).toBe(b)
    c.change([], ['wa:dm', 'wa:g'])
    const out = c.filter({ network: 'whatsapp', messages: [msg('wa:dm', 'dm'), msg('wa:g', 'group', { fromMe: true }), msg('wa:other', 'dm')], chats: [{ id: 'wa:g', unread: 3, muted: true }, { id: 'wa:other', unread: 1 }] })
    expect(out.messages.map((m) => m.chat.id)).toEqual(['wa:other'])
    expect(out.chats!.map((s) => s.id)).toEqual(['wa:other'])
    const rows = Object.fromEntries(c.list().map((r) => [r.id, r]))
    expect(rows['wa:g']).toMatchObject({ kind: 'group', connected: false, muted: true })
    expect(rows['wa:dm']).toMatchObject({ kind: 'dm', connected: false })
    expect(c.keep('wa:dm')).toBe(false)
  })

  test('the choice outlasts a restart, and connecting again is what changed', () => {
    const store = kv()
    const c = chatChoice({ network: 'whatsapp', kv: store })
    expect(c.change([], ['wa:a', 'wa:b'])).toEqual({ connected: [], disconnected: ['wa:a', 'wa:b'] })
    expect(c.change(['wa:a'], [])).toEqual({ connected: ['wa:a'], disconnected: [] })
    const again = chatChoice({ network: 'whatsapp', kv: store })
    expect([again.isConnected('wa:a'), again.isConnected('wa:b'), again.isConnected('wa:c')]).toEqual([true, false, true])
  })

  test('the list: what the person switched on or off first, latest change first, then by latest message', () => {
    const store = kv()
    let t = 1000
    const c = chatChoice({ network: 'whatsapp', kv: store, now: () => t })
    const here = ['a', 'b', 'c', 'd', 'e'].map((x, i) => ({ id: `wa:${x}`, kind: 'group' as const, title: x, lastAt: 100 - i }))
    const order = (x = c) => x.list([], here).map((r) => r.title).join('')
    expect(order()).toBe('abcde')
    c.change([], ['wa:d'])
    t = 2000
    c.change([], ['wa:e', 'wa:c']) // together: by latest message
    expect(order()).toBe('cedab')
    t = 3000
    c.change(['wa:d'], []) // switching on counts too
    expect(order()).toBe('dceab')
    t = 4000
    c.change(['wa:d'], ['wa:c']) // already that way: not a change
    expect(order()).toBe('dceab')
    expect(c.list([], here)[0]).toMatchObject({ title: 'd', connected: true, byHand: true })
    expect(order(chatChoice({ network: 'whatsapp', kv: store }))).toBe('dceab')
  })

  test('a chat switched off before times were kept comes after the dated ones and before the rest', () => {
    const store = kv()
    store.set('chats:whatsapp', JSON.stringify({ v: 2, off: { 'wa:c': true } }))
    const c = chatChoice({ network: 'whatsapp', kv: store })
    const here = ['a', 'b', 'c'].map((x, i) => ({ id: `wa:${x}`, kind: 'group' as const, title: x, lastAt: 100 - i }))
    c.change([], ['wa:b'])
    expect(c.list([], here).map((r) => r.title)).toEqual(['b', 'c', 'a'])
  })

  test('a quick choice over the whole list does not count as switching each chat', () => {
    const store = kv()
    const c = chatChoice({ network: 'whatsapp', kv: store })
    const here = ['a', 'b', 'c', 'd'].map((x, i) => ({ id: `wa:${x}`, kind: 'group' as const, title: x, lastAt: 100 - i }))
    const byHand = (x = c) => x.list([], here).filter((r) => r.byHand).map((r) => r.title)
    c.change([], ['wa:b', 'wa:c', 'wa:d'], ['wa:b', 'wa:c'])
    expect(byHand()).toEqual(['d'])
    expect(c.list([], here).map((r) => r.title)).toEqual(['d', 'a', 'b', 'c'])
    expect(byHand(chatChoice({ network: 'whatsapp', kv: store }))).toEqual(['d'])
    c.change(['wa:d'], [], ['wa:d']) // "All" afterwards takes it back
    expect(byHand()).toEqual([])
    c.change(['wa:b'], [])
    expect(byHand()).toEqual(['b'])
  })

  test('names, and the quick choices', () => {
    const rows = [{ id: 'wa:1', kind: 'group' as const, title: 'Sunday football', mineAt: Date.now() - 86400_000 }, { id: 'wa:2', kind: 'group' as const, title: 'Football fans' }, { id: 'wa:3', kind: 'dm' as const, title: 'Matt' }]
    expect(resolveChats(rows, ['wa:3', 'sunday football']).ids).toEqual(['wa:3', 'wa:1'])
    const r = resolveChats(rows, ['football', 'chess'])
    expect(r.unknown).toEqual(['chess'])
    expect(r.ambiguous[0].matches).toHaveLength(2)
    expect(quickPick(rows, 'dms')).toEqual(['wa:3'])
    expect(quickPick(rows, 'groups')).toEqual(['wa:1', 'wa:2'])
    expect(quickPick(rows, 'recent')).toEqual(['wa:1'])
    expect(quickPick(rows, 'none')).toEqual([])
  })
})

describe('connecting WhatsApp, through the node', () => {
  let fake: FakeServer
  let wa: FakeWhatsApp
  let home: string
  let node: WafflesNode
  const rpc = (m: string, p: Record<string, unknown> = {}) => node.call(m, p) as Promise<any>
  const chat = async (jid: string) => (await rpc('state')).chats.find((c: any) => c.id === wa_(jid))
  const chats = (p: Record<string, unknown> = {}) => rpc('settings', { action: 'chats', network: 'whatsapp', ...p })
  const change = (g: Record<string, unknown>, confirm = false) => rpc('settings', { action: 'change', changes: { chats: { network: 'whatsapp', ...g } }, ...(confirm ? { confirm: true } : {}) })
  const texts = async (jid: string) => ((await rpc('read', { chat: wa_(jid), limit: 50 }).catch(() => null))?.messages || []).map((m: any) => m.text)

  beforeAll(async () => {
    fake = fakeServer()
    home = mkdtempSync(join(tmpdir(), 'waffles-chats-'))
    wa = fakeWhatsApp(join(home, 'wa'))
    seed(wa)
    saveConfig(home, { server: fake.url, deviceName: 'sam-mac' })
    fake.expectLogin({ id: 'u_sam', name: 'Sam' })
    await login({ home, openUrl: () => {}, say: () => {}, intervalMs: 5 })
    node = await startNode({ home, readingMs: 50, bridges: { whatsapp: { mode: 'local', local: { dataDir: wa.dir, account: { jid: ME, name: 'Sam' }, pollMs: 20, yieldMs: 1 } } } })
    await until(() => node.connected, 'node to connect')
    await rpc('bridge', { op: 'link', network: 'whatsapp' })
    await until(async () => (await chat(FOOTBALL)) && !(await rpc('bridge', { op: 'status', network: 'whatsapp' })).importing, 'the first import')
  })
  afterAll(async () => {
    await node?.stop().catch(() => {})
    fake.stop()
    wa.close()
  })

  test('connecting brings in everything: one-to-one chats and groups, nothing to confirm', async () => {
    const st = await rpc('state')
    expect(st.chats.filter((c: any) => c.transport === 'whatsapp')).toHaveLength(6)
    await until(async () => (await rpc('state')).bridges.whatsapp.chats?.total === 6, 'the counts')
    expect((await rpc('state')).bridges.whatsapp.chats).toMatchObject({ source: 'personal', connected: 6, total: 6, dms: 2, groups: 4 })
  })

  test('the list: every chat, most recent first, one-to-one and groups, with members, muted, archived and "you wrote lately"', async () => {
    const r = await chats()
    expect(r).toMatchObject({ network: 'whatsapp', source: 'personal', connected: 6, total: 6, dms: 2, groups: 4 })
    expect(r.chats.map((g: any) => g.title)).toEqual(['Matt', 'Sunday football', 'Book club', 'Sam', 'Family', 'Uni flat 2019'])
    const by = Object.fromEntries(r.chats.map((g: any) => [g.title, g]))
    expect(by['Matt']).toMatchObject({ kind: 'dm', connected: true })
    expect(by['Sunday football']).toMatchObject({ kind: 'group', members: 3, wroteRecently: true })
    expect(by['Book club']).toMatchObject({ members: 4, muted: true })
    expect(by['Uni flat 2019']).toMatchObject({ archived: true })
    expect((await chats({ kind: 'group' })).chats).toHaveLength(4)
    expect((await chats({ query: 'book' })).chats.map((g: any) => g.title)).toEqual(['Book club'])
    // The old name still lists.
    expect((await rpc('settings', { action: 'groups', network: 'whatsapp', kind: 'group' })).chats).toHaveLength(4)
  })

  test('disconnecting a one-to-one chat and a group needs no confirm, and removes them and what came with them', async () => {
    const r = await change({ disconnect: ['Sam', 'Book club'] })
    expect(r).toMatchObject({ changed: true, disconnected: ['Sam', 'Book club'] })
    expect(r.removed).toMatch(/removed from Waffles/)
    expect(await chat(SAM)).toBeUndefined()
    expect(await chat(BOOKS)).toBeUndefined()
    await expect(rpc('read', { chat: wa_(BOOKS) })).rejects.toThrow()
    const inbox = await rpc('inbox', { limit: 50 })
    expect(inbox.chats.some((c: any) => ['Book club', 'Sam'].includes(c.title))).toBe(false)
    // Jane was only in Book club and the old flat: still here through the flat. Nobody is lost who is elsewhere.
    expect((await rpc('state')).users[wa_(TOM)]).toBeDefined()
    expect((await chats()).chats.find((g: any) => g.title === 'Book club')).toMatchObject({ connected: false })
    // New messages there stay out.
    wa.message(BOOKS, 'chapter 9', { from: JANE })
    wa.message(SAM, 'are you there?')
    wa.message(MATT, 'after those two')
    await until(async () => (await texts(MATT)).includes('after those two'), 'the DM after')
    expect(await chat(BOOKS)).toBeUndefined()
    expect(await chat(SAM)).toBeUndefined()
  })

  test('connecting needs confirm; with it, history comes back', async () => {
    const no = await change({ connect: ['Book club'] })
    expect(no).toMatchObject({ changed: false, needsConfirm: [{ key: 'chats', connect: ['Book club'] }] })
    expect(await chat(BOOKS)).toBeUndefined()
    const yes = await change({ connect: ['Book club', wa_(SAM)] }, true)
    expect(yes).toMatchObject({ changed: true, connected: ['Book club', 'Sam'] })
    await until(async () => (await texts(BOOKS)).length === 9 && (await texts(SAM)).length === 2, 'both back')
    await until(async () => (await chat(BOOKS))?.unread?.u_sam === 2400 && (await chat(BOOKS))?.muted, 'book club count')
  })

  test('quick choices: only one-to-one, only groups, recent, none', async () => {
    const dms = await change({ set: 'dms' })
    expect(dms.disconnected.sort()).toEqual(['Book club', 'Family', 'Sunday football', 'Uni flat 2019'])
    expect((await chats()).connected).toBe(2)
    const groups = await change({ set: 'groups' })
    expect(groups.needsConfirm[0].connect.sort()).toEqual(['Book club', 'Family', 'Sunday football', 'Uni flat 2019'])
    const none = await change({ set: 'none' })
    expect(none.disconnected.sort()).toEqual(['Matt', 'Sam'])
    expect((await rpc('state')).chats.filter((c: any) => c.transport === 'whatsapp')).toHaveLength(0)
    const recent = await change({ set: 'recent' }, true)
    expect(recent.connected.sort()).toEqual(['Sunday football'])
    await until(async () => (await texts(FOOTBALL)).length >= 7, 'football back')
    await change({ set: 'all' }, true)
    await until(async () => (await rpc('state')).chats.filter((c: any) => c.transport === 'whatsapp').length === 6, 'all six again')
  })

  test('unknown and ambiguous names say so and change nothing', async () => {
    await expect(change({ connect: ['Chess'] }, true)).rejects.toThrow(/No WhatsApp chat matches "Chess"/)
    await expect(change({ connect: ['a'] }, true)).rejects.toThrow(/matches several/)
    await expect(rpc('settings', { action: 'change', changes: { chats: { connect: ['Family'] }, quietHours: 'off' }, confirm: true })).rejects.toThrow(/call of its own/)
  })

  test('Slack declares itself professional (Discord personal): it connects silently, with the same choice in settings', async () => {
    expect((await rpc('state')).bridges.slack.chats).toMatchObject({ source: 'professional' })
    expect(await rpc('settings', { action: 'chats', network: 'slack' })).toMatchObject({ source: 'professional', total: 0 })
    // Discord says personal, like WhatsApp: connecting it shows what comes in.
    expect((await rpc('state')).bridges.discord.chats).toMatchObject({ source: 'personal' })
  })
})

describe('an install from before the rule', () => {
  test('keeps every chat it had', async () => {
    const fake = fakeServer()
    const home = mkdtempSync(join(tmpdir(), 'waffles-chats-old-'))
    const wa = fakeWhatsApp(join(home, 'wa'))
    seed(wa)
    saveConfig(home, { server: fake.url, deviceName: 'ali-mac' })
    fake.expectLogin({ id: 'u_ali', name: 'Ali' })
    await login({ home, openUrl: () => {}, say: () => {}, intervalMs: 5 })
    const local = { dataDir: wa.dir, account: { jid: ME, name: 'Ali' }, pollMs: 20, yieldMs: 1 }
    let node = await startNode({ home, readingMs: 50, bridges: { whatsapp: { mode: 'local', local } } })
    try {
      await until(() => node.connected, 'node')
      await node.call('bridge', { op: 'link', network: 'whatsapp' })
      await until(async () => ((await node.call('state')) as any).chats.filter((c: any) => c.transport === 'whatsapp').length === 6, 'all six chats')
    } finally { await node.stop() }
    // As if the choice had never existed (an install from before it).
    const { openStore } = await import('../src/store')
    const st = openStore(home)
    st.db.exec("delete from kv where key like 'chats%'")
    st.db.close()
    node = await startNode({ home, readingMs: 50, bridges: { whatsapp: { mode: 'local', local } } })
    try {
      await until(() => node.connected, 'node again')
      const r: any = await until(async () => { const x: any = await node.call('settings', { action: 'chats', network: 'whatsapp' }); return x.total === 6 && x })
      expect(r).toMatchObject({ connected: 6, total: 6 })
      wa.message(OLD, 'still here', { from: JANE })
      await until(async () => ((await node.call('read', { chat: wa_(OLD), limit: 50 })) as any)?.messages?.some((m: any) => m.text === 'still here'), 'a new message in an old group')
    } finally { await node.stop(); fake.stop(); wa.close() }
  }, 30_000)
})

describe('the command line and the AI tool', () => {
  let fake: FakeServer
  let wa: FakeWhatsApp
  let home: string
  let node: WafflesNode
  let api: ReturnType<typeof startApi>
  const env = () => ({ ...(process.env as Record<string, string>), WAFFLES_HOME: home, WAFFLES_PORT: String(api.port), WAFFLES_NO_BROWSER: '1', WAFFLES_AGENT: 'claude', NO_COLOR: '1' })
  const waffles = async (...args: string[]) => {
    const p = Bun.spawn(['bun', CLI, ...args], { env: env(), stdout: 'pipe', stderr: 'pipe' })
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
    return out + err
  }

  beforeAll(async () => {
    fake = fakeServer()
    home = mkdtempSync(join(tmpdir(), 'waffles-chats-cli-'))
    wa = fakeWhatsApp(join(home, 'wa'))
    seed(wa)
    saveConfig(home, { server: fake.url, deviceName: 'jane-mac' })
    fake.expectLogin({ id: 'u_jane', name: 'Jane' })
    await login({ home, openUrl: () => {}, say: () => {}, intervalMs: 5 })
    node = await startNode({ home, readingMs: 50, bridges: { whatsapp: { mode: 'local', local: { dataDir: wa.dir, account: { jid: ME, name: 'Jane' }, pollMs: 20, yieldMs: 1 } } } })
    api = startApi({ node, token: localToken(home), port: 0, home })
    await until(() => node.connected, 'node')
    await node.call('bridge', { op: 'link', network: 'whatsapp' })
    await until(async () => ((await node.call('state')) as any).bridges.whatsapp.chats?.total === 6, 'chats known')
  })
  afterAll(async () => {
    api?.stop()
    await node?.stop().catch(() => {})
    fake.stop()
    wa.close()
  })

  test('`waffles whatsapp chats` lists them; disconnect needs nothing; connect needs --confirm; `groups` lists only groups', async () => {
    const list = await waffles('whatsapp', 'chats')
    expect(list).toContain('[x] Matt  · one-to-one')
    expect(list).toContain('[x] Book club  · group, 4 members · muted')
    expect(list).toContain('6 of 6 chats connected (2 one-to-one, 4 groups).')
    const off = await waffles('whatsapp', 'chats', 'disconnect', 'Matt', 'Family')
    expect(off).toContain('Disconnected: Matt, Family. Their messages were removed from Waffles.')
    expect(off).toContain('4 of 6 chats connected.')
    const no = await waffles('whatsapp', 'chats', 'connect', 'Matt')
    expect(no).toContain('Nothing changed yet')
    expect(no).toContain('--confirm')
    expect(await waffles('whatsapp', 'chats', 'connect', 'Matt', '--confirm')).toContain('Connected: Matt')
    const groups = await waffles('whatsapp', 'groups')
    expect(groups).toContain('[ ] Family')
    expect(groups).not.toContain('Matt')
    expect(await waffles('whatsapp', 'chats', 'set', 'dms')).toContain('Disconnected:')
    expect(await waffles('whatsapp', 'chats', 'connect', 'Chess', '--confirm')).toContain('No WhatsApp chat matches "Chess"')
  }, 30_000)

  test('waffles_settings over `waffles mcp`: chats, then change with and without confirm', async () => {
    const transport = new StdioClientTransport({ command: process.execPath, args: [CLI, 'mcp'], env: env(), stderr: 'pipe' })
    const client = new Client({ name: 'claude-code', version: 'test' })
    await client.connect(transport)
    try {
      const t = (await client.listTools()).tools.find((x) => x.name === 'waffles_settings')!
      expect(t.description).toContain('action "chats"')
      const call = async (args: Record<string, unknown>) => { const r: any = await client.callTool({ name: 'waffles_settings', arguments: args }); return { isError: !!r.isError, body: r.isError ? r.content[0].text : JSON.parse(r.content[0].text) } }
      const list = await call({ action: 'chats', network: 'whatsapp' })
      expect(list.body.chats.find((g: any) => g.title === 'Book club')).toMatchObject({ connected: false, muted: true })
      const ask = await call({ action: 'change', changes: { chats: { connect: ['Book club'] } } })
      expect(ask.body).toMatchObject({ changed: false, needsConfirm: [{ key: 'chats', connect: ['Book club'] }] })
      const yes = await call({ action: 'change', changes: { chats: { connect: ['Book club'] } }, confirm: true })
      expect(yes.body).toMatchObject({ changed: true, connected: ['Book club'] })
      const off = await call({ action: 'change', changes: { chats: { disconnect: ['Book club', 'Matt'] } } })
      expect(off.body).toMatchObject({ changed: true, disconnected: ['Book club', 'Matt'] })
      const back = await call({ action: 'change', changes: { chats: { set: 'all' } }, confirm: true })
      expect(back.body.now).toMatchObject({ connected: 6, total: 6 })
    } finally { await client.close() }
  }, 30_000)
})
