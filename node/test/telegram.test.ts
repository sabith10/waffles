// The Telegram bridge against a pretend Telegram (test/fake-telegram.ts).
// Nothing here reaches Telegram: the suite has no app id (test/setup.ts).

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createBridges } from '../src/bridges'
import type { BridgeBatch, BridgedMessage } from '../src/bridges'
import { chatChoice } from '../src/bridges/choice'
import { TelegramBridge } from '../src/bridges/telegram'
import { telegramApp } from '../src/bridges/telegram-client'
import { login } from '../src/login'
import { startNode, type WafflesNode } from '../src/node'
import { saveConfig } from '../src/paths'
import { fakeServer, type FakeServer } from './fake-server'
import { fakeTelegram, type FakeTelegram } from './fake-telegram'

delete process.env.WAFFLES_SERVER
delete process.env.WAFFLES_AGENT

const MUM = 111, SAM = 222, CLUB = -1001, BIG = -1002003, BOT = 333, NEWS = -1009, SELF = 1000, SERVICE = 777000, SEALED = -1005
const tmp = (n: string) => mkdtempSync(join(tmpdir(), `waffles-tg-${n}-`))

async function until<T>(fn: () => T | Promise<T>, what = 'condition', ms = 5000): Promise<NonNullable<T>> {
  const end = Date.now() + ms
  for (;;) {
    let v: T | undefined
    try { v = await fn() } catch {}
    if (v) return v as NonNullable<T>
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await Bun.sleep(10)
  }
}

function seed(tg: FakeTelegram) {
  tg.chat({ id: MUM, title: 'Mum', handle: '+447700900111' })
  tg.chat({ id: SAM, title: 'Sam Okafor', handle: '@sam' })
  tg.chat({ id: CLUB, title: 'Book club', members: 5 })
  tg.chat({ id: BIG, title: 'Neighbours', members: 400, ownIds: true })
  tg.chat({ id: BOT, title: 'Some Bot', skip: 'bot' })
  tg.chat({ id: NEWS, title: 'News channel', skip: 'channel' })
  tg.chat({ id: SELF, title: 'Saved Messages', skip: 'self' })
  tg.chat({ id: SERVICE, title: 'Telegram', skip: 'service' })
  tg.chat({ id: SEALED, title: 'No copying', skip: 'protected' })
  const t = Date.now() - 86400_000
  tg.message(MUM, 'are you coming sunday?', { ts: t })
  tg.message(MUM, 'yes!', { fromMe: true, ts: t + 1000 })
  tg.message(MUM, '', { ts: t + 2000, media: 'Photo' })
  tg.message(MUM, 'Mum joined Telegram', { ts: t + 2500, skip: 'service' })
  tg.message(MUM, 'this one burns', { ts: t + 2600, skip: 'ttl' })
  tg.message(MUM, 'not for copying', { ts: t + 2700, skip: 'protected' })
  tg.message(SAM, 'hey', { ts: t + 3000 })
  tg.message(CLUB, 'next book?', { ts: t + 4000, sender: { id: 444, name: 'Priya', handle: '@priya' } })
  tg.message(BIG, 'bins tomorrow', { ts: t + 5000, sender: { id: 555, name: 'Tom' } })
  tg.message(SERVICE, 'Login code: 12345', { ts: t + 6000 })
  tg.message(BOT, 'beep', { ts: t + 7000 })
}

describe('which chats come in', () => {
  test('a source chosen chat by chat starts with nothing connected, and remembers what was switched on', () => {
    const kv = new Map<string, string>()
    const store = { get: (k: string) => kv.get(k), set: (k: string, v: string) => void kv.set(k, v) }
    const c = chatChoice({ network: 'telegram', kv: store, optIn: true })
    expect(c.isConnected('tg:1')).toBe(false)
    expect(c.anyOff).toBe(true)
    expect(c.change(['tg:1'], [])).toEqual({ connected: ['tg:1'], disconnected: [] })
    expect(c.isConnected('tg:1')).toBe(true)
    expect(chatChoice({ network: 'telegram', kv: store, optIn: true }).isConnected('tg:1')).toBe(true)
    expect(c.change([], ['tg:1'])).toEqual({ connected: [], disconnected: ['tg:1'] })
    expect(chatChoice({ network: 'telegram', kv: store, optIn: true }).isConnected('tg:1')).toBe(false)
    // The other sources are as before: everything, unless switched off.
    expect(chatChoice({ network: 'whatsapp', kv: store }).isConnected('wa:1')).toBe(true)
  })
})

describe('which computers have it', () => {
  test('everywhere, off, and without an app id it says so and reaches nothing', async () => {
    expect(telegramApp()).toBeNull()
    const home = tmp('pick')
    for (const platform of ['darwin', 'linux', 'win32']) expect(createBridges({ home, platform, whatsapp: false }).has('telegram')).toBe(true)
    expect(createBridges({ home, whatsapp: false, telegram: false }).has('telegram')).toBe(false)
    const b = createBridges({ home, whatsapp: false }).get('telegram')!
    expect(b.current!()).toMatchObject({ network: 'telegram', status: 'unlinked', mode: 'account', readOnly: true, available: false })
    expect(b.chatsOptIn).toBe(true)
    await expect(b.link()).rejects.toMatchObject({ code: 'telegram_not_set_up' })
    expect((b as any).send).toBeUndefined() // read-only: there is no way to send into Telegram
  })
})

describe('the bridge by itself', () => {
  let tg: FakeTelegram
  let home: string
  let bridge: TelegramBridge
  const on = new Set<string>()
  const got: BridgedMessage[] = []
  const batches: BridgeBatch[] = []
  const make = (extra: Record<string, unknown> = {}, h = home) => {
    const b = new TelegramBridge({ home: h, api: () => tg.api(), qrSvg: (u) => `<svg>${u.length}</svg>`, pauseMs: 1, retryMs: 20, page: 2, ...extra })
    b.setChatFilter((id) => on.has(id))
    return b
  }
  const state = (id: string) => batches.flatMap((b) => b.chats || []).filter((c) => c.id === id).pop()
  const texts = () => got.map((m) => m.text)

  beforeAll(() => {
    home = tmp('bridge')
    tg = fakeTelegram()
    seed(tg)
    bridge = make()
    bridge.onMessage((m) => got.push(m))
    bridge.onBatch((b) => { batches.push(b) })
    bridge.start()
  })
  afterAll(async () => { await bridge.stop() })

  test('nothing happens until someone signs in: Telegram is not even reached', async () => {
    await Bun.sleep(50)
    expect(tg.calls.made).toBe(0)
    expect(await bridge.status()).toMatchObject({ status: 'unlinked', available: true })
    expect(await bridge.chats()).toEqual([])
  })

  test('signing in: a code to scan that keeps changing, then the two-step password, wrong once', async () => {
    tg.twoStep('hunter2')
    const r = await bridge.link()
    expect(r).toMatchObject({ status: 'linking', qr: { url: expect.stringContaining('tg://login?token='), svg: expect.stringContaining('<svg>') } })
    const first = r.qr!.url
    await until(() => bridge.current().qr?.url !== first, 'a fresh code')
    expect(await bridge.link()).toMatchObject({ status: 'linking' }) // asking again starts nothing new
    expect(tg.calls.made).toBe(1)
    tg.scan()
    await until(() => bridge.current().needsPassword, 'the password to be asked for')
    expect(bridge.current().qr).toBeNull()
    await bridge.link({ password: 'wrong' })
    await until(() => bridge.current().error?.code === 'telegram_wrong_password', 'the wrong password to be refused')
    await until(() => bridge.current().needsPassword, 'the password to be asked for again')
    await bridge.link({ password: 'hunter2' })
    await until(() => bridge.current().status === 'linked', 'signed in')
    expect(await bridge.status()).toMatchObject({ status: 'linked', account: '@alice', accountName: 'Alice', connected: true, qr: null, needsPassword: false, error: null })
    // The password is nowhere on disk.
    expect(readFileSync(join(home, 'bridges', 'telegram', 'state.json'), 'utf8')).not.toContain('hunter2')
  })

  test('signed in, and still nothing comes in: no chat is switched on', async () => {
    await Bun.sleep(60)
    expect(got).toEqual([])
    expect(batches.flatMap((b) => b.chats || [])).toEqual([])
    expect(tg.calls.history).toBe(0)
    tg.message(MUM, 'a message for a chat that is off', { live: true })
    await Bun.sleep(40)
    expect(got).toEqual([])
  })

  test('the chats to choose from leave out bots, channels, Saved Messages, Telegram\'s notices and protected chats', async () => {
    const list = await bridge.chats()
    expect(list.map((c) => c.title).sort()).toEqual(['Book club', 'Mum', 'Neighbours', 'Sam Okafor'])
    expect(list.find((c) => c.title === 'Book club')).toMatchObject({ id: `tg:${CLUB}`, kind: 'group', members: 5 })
    expect(bridge.leftOut()).toEqual({ 'a bot': 1, 'a channel': 1, 'Saved Messages': 1, "Telegram's own notices": 1, 'protected from copying': 1 })
  })

  test('a chat switched on brings in its history, a page at a time from the newest, without service lines, self-destructing or protected messages', async () => {
    on.add(`tg:${MUM}`)
    await bridge.importChats([`tg:${MUM}`])
    await until(async () => !(await bridge.status()).importing && got.length >= 4, 'the history')
    expect(got.slice().sort((a, b) => a.ts - b.ts).map((m) => m.text)).toEqual(['are you coming sunday?', 'yes!', '[Photo]', 'a message for a chat that is off'])
    expect(texts()[0]).toBe('a message for a chat that is off') // the newest page first
    const by = (t: string) => got.find((m) => m.text === t)!
    expect(got.every((m) => m.history && m.network === 'telegram')).toBe(true)
    expect(by('are you coming sunday?')).toMatchObject({ chat: { id: `tg:${MUM}`, kind: 'dm', title: 'Mum' }, from: `tg:${MUM}`, fromMe: false, sender: { name: 'Mum', handle: '+447700900111' } })
    expect(by('yes!')).toMatchObject({ from: '', fromMe: true })
    expect(got[0].id).toMatch(/^tg:m\d+$/)
    expect(state(`tg:${MUM}`)).toMatchObject({ unread: 6, readThereOnly: true })
    expect(batches.every((b) => b.ownsUnread === true)).toBe(true)
    expect(await bridge.status()).toMatchObject({ imported: { messages: 4, chats: 1 } })
  })

  test('new messages arrive for chats that are on, and only those', async () => {
    const before = got.length
    tg.message(MUM, 'call me', { live: true })
    tg.message(SAM, 'you there?', { live: true })
    tg.message(SERVICE, 'Login code: 99999', { live: true })
    const m = await until(() => got[before], 'the new message')
    expect(m).toMatchObject({ text: 'call me', chat: { id: `tg:${MUM}` } })
    expect(m.history).toBeUndefined()
    await Bun.sleep(40)
    expect(got.length).toBe(before + 1)
    expect(state(`tg:${MUM}`)?.unread).toBe(7)
    tg.read(MUM)
    await until(() => state(`tg:${MUM}`)?.unread === 0, 'read on the phone')
  })

  test('a supergroup numbers its own messages; edits and deletes follow', async () => {
    on.add(`tg:${BIG}`)
    await bridge.importChats([`tg:${BIG}`])
    const first = await until(() => got.find((m) => m.text === 'bins tomorrow'), 'the supergroup')
    expect(first).toMatchObject({ chat: { id: `tg:${BIG}`, kind: 'group', title: 'Neighbours' }, sender: { id: 'tg:555', name: 'Tom' } })
    expect(first.id).toMatch(new RegExp(`^tg:${BIG}/\\d+$`))
    const a = tg.message(BIG, 'bins on thursday', { live: true, sender: { id: 555, name: 'Tom' } })
    const reply = tg.message(BIG, 'thanks', { live: true, sender: { id: 444, name: 'Priya' }, replyTo: a.id })
    await until(() => got.find((m) => m.text === 'thanks'), 'the reply')
    expect(got.find((m) => m.text === 'thanks')!.replyTo).toBe(`tg:${BIG}/${a.id}`)
    tg.edit(a, 'bins on friday')
    await until(() => batches.some((b) => b.updates?.some((m) => m.id === `tg:${BIG}/${a.id}` && m.text === 'bins on friday')), 'the edit')
    tg.remove(reply)
    await until(() => batches.some((b) => b.removed?.includes(`tg:${BIG}/${reply.id}`)), 'the delete')
    // A message made to self-destruct after it was kept is taken away.
    tg.edit(a, 'bins on friday', { skip: 'ttl' })
    await until(() => batches.some((b) => b.removed?.includes(`tg:${BIG}/${a.id}`)), 'the self-destructing one to go')
    // A delete in a one-to-one chat names no chat: Telegram gives only the id.
    const d = tg.message(MUM, 'oops', { live: true })
    await until(() => got.find((m) => m.text === 'oops'), 'the message')
    tg.remove(d)
    await until(() => batches.some((b) => b.removed?.includes(`tg:m${d.id}`)), 'its delete')
  })

  test('after a restart: no signing in again, what arrived meanwhile comes in, nothing twice', async () => {
    await bridge.stop()
    tg.message(MUM, 'while you were out')
    tg.message(SAM, 'this chat is still off')
    const seen: string[] = []
    let take = false
    bridge = make()
    bridge.onBatch((b) => { if (!take) return false; for (const m of b.messages) seen.push(m.text || ''); return true })
    bridge.start()
    await until(() => bridge.current().connected, 'the session to come back')
    await Bun.sleep(80)
    expect(seen).toEqual([]) // not taken yet: held, not dropped
    expect((await bridge.status()).waiting).toBeTruthy()
    take = true
    await until(() => seen.includes('while you were out'), 'the held message')
    await Bun.sleep(60)
    expect(seen).toEqual(['while you were out'])
    expect((await bridge.status()).waiting).toBeFalsy()
  })

  test('history is bounded: a page at a time, so many a chat', async () => {
    const h = tmp('bounds')
    const t2 = fakeTelegram()
    t2.signedIn()
    t2.chat({ id: SAM, title: 'Sam' })
    for (let i = 1; i <= 9; i++) t2.message(SAM, `m${i}`, { ts: Date.now() - (10 - i) * 1000 })
    const out: string[] = []
    mkdirSync(join(h, 'bridges', 'telegram'), { recursive: true })
    writeFileSync(join(h, 'bridges', 'telegram', 'state.json'), JSON.stringify({ enabled: true })) // signed in before
    const b2 = new TelegramBridge({ home: h, api: () => t2.api(), pauseMs: 1, page: 2, historyPerChat: 5 })
    b2.setChatFilter(() => true)
    b2.onBatch((x) => { for (const m of x.messages) out.push(m.text || '') })
    b2.start()
    await until(() => b2.current().connected, 'connected')
    await b2.importChats([`tg:${SAM}`])
    await until(async () => (await b2.status()).imported, 'the import')
    expect(out.sort()).toEqual(['m5', 'm6', 'm7', 'm8', 'm9'])
    expect(t2.calls.history).toBe(3)
    out.length = 0
    expect(await b2.reimport({ perChat: null })).toEqual({ total: 1 })
    await until(() => out.length >= 9, 'everything')
    await b2.stop()
  })

  test('ended from Telegram: the bridge says so and forgets the session', async () => {
    tg.endSession()
    await until(() => bridge.current().status === 'unlinked', 'unlinked')
    expect(await bridge.status()).toMatchObject({ status: 'unlinked', reason: 'logged_out', account: null })
    const again = make()
    again.start()
    await Bun.sleep(50)
    expect(again.current().status).toBe('unlinked')
    await again.stop()
  })

  test('unlink signs out at Telegram too; cancelling a sign-in leaves nothing behind', async () => {
    const h = tmp('unlink')
    const t3 = fakeTelegram()
    const b = new TelegramBridge({ home: h, api: () => t3.api() })
    await b.link()
    await b.unlink() // not scanned: cancelled
    expect(await b.status()).toMatchObject({ status: 'unlinked', qr: null })
    await b.link()
    t3.scan()
    await until(() => b.current().status === 'linked', 'signed in')
    await b.unlink()
    expect(t3.calls.logOut).toBe(1)
    expect(await b.status()).toMatchObject({ status: 'unlinked', reason: 'unlinked' })
    expect(existsSync(join(h, 'bridges', 'telegram', 'session'))).toBe(false)
    await b.stop()
  })
})

describe('through the node', () => {
  let fake: FakeServer
  let node: WafflesNode
  let tg: FakeTelegram
  const rpc = (method: string, params: Record<string, unknown> = {}) => node.call(method, params) as Promise<any>

  beforeAll(async () => {
    fake = fakeServer()
    const home = tmp('node')
    tg = fakeTelegram()
    seed(tg)
    saveConfig(home, { server: fake.url, deviceName: 'alice-mac' })
    fake.expectLogin({ id: 'u_alice', name: 'Alice' })
    await login({ home, openUrl: () => {}, say: () => {}, intervalMs: 5 })
    node = await startNode({ home, readingMs: 50, bridges: { whatsapp: false, telegram: { api: () => tg.api(), pauseMs: 1, retryMs: 20 } } })
    await until(() => node.connected, 'node to connect')
  })
  afterAll(async () => { await node?.stop().catch(() => {}); fake.stop() })

  test('sign in, choose a chat, read it, and never answer in it', async () => {
    expect((await rpc('state')).bridges.telegram).toMatchObject({ status: 'unlinked', mode: 'account', available: true })
    expect(await rpc('bridge', { op: 'link', network: 'telegram' })).toMatchObject({ network: 'telegram', status: 'linking', qr: { url: expect.any(String) } })
    tg.scan()
    await until(async () => (await rpc('bridge', { op: 'status', network: 'telegram' })).status === 'linked', 'signed in')
    await Bun.sleep(60)
    expect((await rpc('state')).chats.filter((c: any) => c.transport === 'telegram')).toEqual([])

    const list = await rpc('settings', { action: 'chats', network: 'telegram' })
    expect(list).toMatchObject({ network: 'telegram', connected: 0, total: 4 })
    expect(list.rule).toContain('No chat is connected until the user switches it on')
    // The AI can't switch a chat on by itself.
    const asked = await rpc('settings', { action: 'change', changes: { chats: { network: 'telegram', connect: ['Mum'] } } })
    expect(JSON.stringify(asked)).toContain('needsConfirm')
    await rpc('settings', { action: 'change', changes: { chats: { network: 'telegram', connect: ['Mum'] } }, confirm: true })
    const chat = await until(async () => (await rpc('state')).chats.find((c: any) => c.id === `tg:${MUM}`), 'the chat')
    expect(chat).toMatchObject({ transport: 'telegram', kind: 'dm', title: 'Mum' })
    await until(async () => (await rpc('state')).messages[`tg:${MUM}`]?.length >= 3, 'its messages')
    tg.message(SAM, 'still off', { live: true })
    await Bun.sleep(50)
    expect((await rpc('state')).chats.filter((c: any) => c.transport === 'telegram').map((c: any) => c.id)).toEqual([`tg:${MUM}`])
    await expect(rpc('send', { chat: `tg:${MUM}`, text: 'calling in 5' })).rejects.toMatchObject({ code: 'telegram_read_only', message: expect.stringContaining('Reply in Telegram itself') })
    // Switched off again: its messages leave Waffles.
    await rpc('settings', { action: 'change', changes: { chats: { network: 'telegram', disconnect: ['Mum'] } } })
    expect((await rpc('state')).chats.some((c: any) => c.id === `tg:${MUM}`)).toBe(false)
    expect(await rpc('bridge', { op: 'unlink', network: 'telegram' })).toMatchObject({ ok: true, status: 'unlinked' })
    expect(tg.calls.logOut).toBe(1)
  })
})
