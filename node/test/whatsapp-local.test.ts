// The local WhatsApp bridge against a pretend WhatsApp (test/fake-wa-local.ts):
// a fixture database with WhatsApp's columns.
// Nothing here opens the real database or touches the real app.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createBridges, whatsappMode } from '../src/bridges'
import type { BridgeBatch, BridgedMessage } from '../src/bridges'
import { accessHint, WhatsAppLocalBridge } from '../src/bridges/whatsapp-local'
import { login } from '../src/login'
import { startNode, type WafflesNode } from '../src/node'
import { saveConfig } from '../src/paths'
import { fakeServer, type FakeServer } from './fake-server'
import { fakeWhatsApp, type FakeWhatsApp } from './fake-wa-local'

delete process.env.WAFFLES_SERVER
delete process.env.WAFFLES_AGENT
delete process.env.WAFFLES_WA_BIN
delete process.env.WAFFLES_WA_MODE
delete process.env.WAFFLES_WA_AX_BIN

const ME = '447700900000@s.whatsapp.net'
const MY_LID = '111111111111111@lid'
const MUM = '447700900111@s.whatsapp.net'
const SAM = '222222222222222@lid' // a DM WhatsApp keeps under a lid; his number is in LID.sqlite
const GROUP = '120363000000000001@g.us'
const DAY = 86400_000

async function until<T>(fn: () => T | Promise<T>, what = 'condition', ms = 5000): Promise<NonNullable<T>> {
  const end = Date.now() + ms
  for (;;) {
    let v: T | undefined
    try { v = await fn() } catch {}
    if (v) return v as NonNullable<T>
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await Bun.sleep(15)
  }
}

function seed(wa: FakeWhatsApp) {
  wa.chat(MUM, 'Mum')
  wa.chat(SAM, 'Sam Okafor')
  wa.chat(GROUP, 'Book club', 1)
  wa.chat(MY_LID, 'You')
  wa.chat('status@broadcast', 'Status', 3)
  wa.chat('120363999@newsletter', 'Some channel', 5)
  wa.chat('447700900999@s.whatsapp.net', 'Old friend')
  wa.chat('447700900888@s.whatsapp.net', 'Deleted chat', 0, { removed: true })
  wa.lidOf(SAM, '447700900222')
  wa.lidOf(MY_LID, '447700900000')
  wa.lidOf('333333333333333@lid', '447700900333')
  wa.member(GROUP, '333333333333333@lid', 'Priya')
  wa.member(GROUP, '447700900444@s.whatsapp.net', null, 'Tom')

  const t = Date.now() - 2 * DAY
  wa.message('447700900999@s.whatsapp.net', 'long ago', { ts: Date.now() - 90 * DAY })
  wa.message(MUM, 'are you coming sunday?', { ts: t })
  wa.message(MUM, 'yes!', { fromMe: true, ts: t + 1000 })
  wa.message(MUM, null, { ts: t + 2000, type: 1 }) // a photo
  wa.message(MUM, 'Mum added you', { ts: t + 2500, type: 6 }) // a system line
  wa.message(MUM, 'look https://example.com', { ts: t + 3000, type: 7 }) // text with a link preview
  wa.message(SAM, 'hey', { ts: t + 4000 })
  wa.message(GROUP, 'next book?', { from: '333333333333333@lid', ts: t + 5000 })
  wa.message(GROUP, 'dune', { from: '447700900444@s.whatsapp.net', push: 'Tommy', ts: t + 6000 })
  wa.message('status@broadcast', 'a status', { ts: t + 7000 })
  wa.message('120363999@newsletter', 'a channel post', { ts: t + 8000 })
  wa.message('447700900888@s.whatsapp.net', 'from a deleted chat', { ts: t + 9000 })
}

describe('which bridge runs', () => {
  test('a Mac gets the local bridge; elsewhere none (no linked device)', () => {
    const noFirefox = { WAFFLES_FIREFOX_DIR: process.env.WAFFLES_FIREFOX_DIR, WAFFLES_ZAPZAP_DIR: process.env.WAFFLES_ZAPZAP_DIR } // never the real profiles
    expect(whatsappMode({}, noFirefox, 'darwin')).toBe('local')
    expect(whatsappMode({}, noFirefox, 'linux')).toBeNull()
    expect(whatsappMode({}, { ...noFirefox, WAFFLES_WA_MODE: 'device' }, 'linux')).toBeNull()
    expect(createBridges({ home: '/nonexistent', platform: 'linux', whatsapp: {} }).has('whatsapp')).toBe(false)
    expect(whatsappMode({ mode: 'local' }, {}, 'linux')).toBe('local')
    expect(whatsappMode({ local: {} }, {}, 'linux')).toBe('local')
    const home = mkdtempSync(join(tmpdir(), 'waffles-wal-pick-'))
    const b = createBridges({ home, whatsapp: { mode: 'local', local: { dataDir: join(home, 'nope') } } }).get('whatsapp')
    expect(b).toBeInstanceOf(WhatsAppLocalBridge)
    expect(b!.current!()).toMatchObject({ status: 'unlinked', mode: 'local' })
    expect(b!.current!().warning).toBeUndefined()
  })
})

describe('the bridge by itself', () => {
  let wa: FakeWhatsApp
  let home: string
  let bridge: WhatsAppLocalBridge
  const got: BridgedMessage[] = []
  const make = (extra: Record<string, unknown> = {}) => new WhatsAppLocalBridge({ home, dataDir: wa.dir, autoLink: false, account: { jid: ME, name: 'Alice' }, pollMs: 20, ...extra })

  beforeAll(() => {
    home = mkdtempSync(join(tmpdir(), 'waffles-wal-'))
    wa = fakeWhatsApp(join(home, 'wa'))
    seed(wa)
    bridge = make()
    bridge.onMessage((m) => got.push(m))
    bridge.start()
  })
  afterAll(async () => { await bridge.stop(); wa.close() })

  test('nothing is read until it is switched on', async () => {
    await Bun.sleep(80)
    expect(got).toEqual([])
    expect(await bridge.status()).toMatchObject({ status: 'unlinked', mode: 'local', account: null })
    expect((bridge as any).send).toBeUndefined() // read-only: there is no way to send into WhatsApp
  })

  test('link says what is missing: no WhatsApp', async () => {
    const none = make({ dataDir: join(home, 'missing') })
    await expect(none.link()).rejects.toMatchObject({ code: 'wa_not_installed' })
    expect((await bridge.status()).status).toBe('unlinked')
    expect(got).toEqual([])
  })

  test('link checks access and turns on: no code, no warning', async () => {
    const r = await bridge.link()
    expect(r).toMatchObject({ status: 'linked', account: '+447700900000', accountName: 'Alice' })
    expect((r as any).qr).toBeUndefined()
    expect(await bridge.status()).toMatchObject({ status: 'linked', account: '+447700900000', connected: true })
    expect((await bridge.status()).warning).toBeUndefined()
  })

  test('the first import: everything, the most recent chat first, photos as a word, all marked as history', async () => {
    await until(() => got.length >= 8, 'first import')
    await Bun.sleep(60)
    expect(got.every((m) => m.history && m.network === 'whatsapp')).toBe(true)
    // Chats by their latest message, newest first; inside a chat, oldest first. The photo
    // comes as what it is; system lines, statuses, channels and deleted chats don't come.
    expect(got.map((m) => m.text)).toEqual(['next book?', 'dune', 'hey', 'are you coming sunday?', 'yes!', '[Photo]', 'look https://example.com', 'long ago'])
    const by = (t: string) => got.find((m) => m.text === t)!
    const [m1, m2] = [by('are you coming sunday?'), by('yes!')]
    expect(m1).toMatchObject({ chat: { id: `wa:${MUM}`, kind: 'dm', title: 'Mum', members: [{ id: `wa:${MUM}`, name: 'Mum', handle: '+447700900111' }] }, from: `wa:${MUM}`, fromMe: false })
    expect(m1.id).toMatch(/^wa:3EB0FAKE/)
    expect(Math.abs(m1.ts - (Date.now() - 2 * DAY))).toBeLessThan(5000)
    expect(m2).toMatchObject({ from: '', fromMe: true })
    // A lid chat keeps its lid as the id; the phone number comes from WhatsApp's own table.
    expect(by('hey')).toMatchObject({ chat: { id: `wa:${SAM}`, title: 'Sam Okafor' }, sender: { id: `wa:${SAM}`, name: 'Sam Okafor', handle: '+447700900222' } })
    // Groups: who spoke, by the name WhatsApp has for them.
    expect(by('next book?')).toMatchObject({ chat: { id: `wa:${GROUP}`, kind: 'group', title: 'Book club' }, sender: { id: 'wa:333333333333333@lid', name: 'Priya', handle: '+447700900333' } })
    expect(by('dune')).toMatchObject({ sender: { id: 'wa:447700900444@s.whatsapp.net', name: 'Tom', handle: '+447700900444' } })
    const state = await until(() => { const s = JSON.parse(readFileSync(join(home, 'bridges', 'whatsapp-local', 'state.json'), 'utf8')); return s.import ? null : s }, 'import to finish')
    expect(state).toMatchObject({ enabled: true, cursor: 12, imported: { messages: 8, chats: 4, kind: 'first' } })
    expect(bridge.current()).toMatchObject({ importing: null, imported: { messages: 8, chats: 4 } })
  })

  test('the first import keeps to its limits', async () => {
    const h2 = mkdtempSync(join(tmpdir(), 'waffles-wal-lim-'))
    const b2 = new WhatsAppLocalBridge({ home: h2, dataDir: wa.dir, autoLink: false, account: { jid: ME }, historyPerChat: 1, historyChats: 2, pollMs: 20 })
    const seen: BridgedMessage[] = []
    b2.onMessage((m) => seen.push(m))
    await b2.link()
    await until(() => seen.length >= 2, 'limited import')
    await Bun.sleep(50)
    expect(seen.map((m) => m.text)).toEqual(['dune', 'hey'])
    await b2.stop()
    // And to a number of days: the chat from 90 days ago is outside the last 30.
    const b3 = new WhatsAppLocalBridge({ home: mkdtempSync(join(tmpdir(), 'waffles-wal-lim-')), dataDir: wa.dir, account: { jid: ME }, historyDays: 30, pollMs: 20 })
    const seen3: BridgedMessage[] = []
    b3.onMessage((m) => seen3.push(m))
    await b3.link()
    await until(() => b3.current().imported, 'import by days')
    expect(seen3.length).toBe(7)
    expect(seen3.some((m) => m.text === 'long ago')).toBe(false)
    await b3.stop()
  })

  test('new rows arrive as they are written, once each; other kinds of chat are skipped', async () => {
    got.length = 0
    wa.message(MUM, 'bring cake', {})
    wa.message('status@broadcast', 'another status', {})
    wa.message(GROUP, 'ok dune it is', { from: '333333333333333@lid' })
    wa.message(MUM, null, { type: 1 })
    await until(() => got.length >= 3, 'new messages')
    await Bun.sleep(80)
    expect(got.map((m) => [m.chat.id, m.text, !!m.history])).toEqual([[`wa:${MUM}`, 'bring cake', false], [`wa:${GROUP}`, 'ok dune it is', false], [`wa:${MUM}`, '[Photo]', false]])
  })

  test('a restart picks up where it was: nothing twice, nothing missed', async () => {
    await bridge.stop()
    await Bun.sleep(50)
    wa.message(MUM, 'while you were away', {})
    got.length = 0
    bridge = make()
    bridge.onMessage((m) => got.push(m))
    expect(bridge.current()).toMatchObject({ status: 'linked', account: '+447700900000' })
    bridge.start()
    await until(() => got.length >= 1, 'catch-up')
    await Bun.sleep(80)
    expect(got.map((m) => [m.text, !!m.history])).toEqual([['while you were away', false]])
  })

  test('the database is never written to', () => {
    // The bridge opens it read-only: a write through such a handle fails.
    const { Database } = require('bun:sqlite')
    const ro = new Database(join(wa.dir, 'ChatStorage.sqlite'), { readonly: true })
    expect(() => ro.exec("UPDATE ZWAMESSAGE SET ZTEXT = 'x'")).toThrow()
    ro.close()
    const src = readFileSync(join(import.meta.dir, '..', 'src', 'bridges', 'whatsapp-local.ts'), 'utf8')
    expect(src.match(/new Database\([^)]*\)/g)!.every((c) => c.includes('readonly: true'))).toBe(true)
    expect(/\b(INSERT|UPDATE|DELETE|CREATE|DROP|ALTER)\b/.test(src.replace(/\/\/.*$/gm, ''))).toBe(false)
  })

  test('unlink stops following and forgets the cursor, remembering only "off"; WhatsApp is left alone', async () => {
    await bridge.unlink()
    expect(await bridge.status()).toMatchObject({ status: 'unlinked', account: null, reason: 'unlinked' })
    // Nothing of the account or the place in its history is kept: only that it was switched off, so it doesn't switch itself back on.
    expect(JSON.parse(readFileSync(join(home, 'bridges', 'whatsapp-local', 'state.json'), 'utf8'))).toEqual({ enabled: false })
    const again = make()
    again.start()
    await Bun.sleep(60)
    expect(again.current().status).toBe('unlinked')
    await again.stop()
    got.length = 0
    wa.message(MUM, 'after unlink', {})
    await Bun.sleep(100)
    expect(got).toEqual([])
  })
})

describe('through the node', () => {
  let fake: FakeServer
  let wa: FakeWhatsApp
  let home: string
  let node: WafflesNode
  const rpc = (m: string, p: Record<string, unknown> = {}) => node.call(m, p) as Promise<any>
  const chatOf = (st: any, id: string) => st.chats.find((c: any) => c.id === id)

  beforeAll(async () => {
    fake = fakeServer()
    home = mkdtempSync(join(tmpdir(), 'waffles-wal-node-'))
    wa = fakeWhatsApp(join(home, 'wa'))
    seed(wa)
    saveConfig(home, { server: fake.url, deviceName: 'alice-mac' })
    fake.expectLogin({ id: 'u_alice', name: 'Alice' })
    await login({ home, openUrl: () => {}, say: () => {}, intervalMs: 5 })
    node = await startNode({ home, readingMs: 50, bridges: { whatsapp: { mode: 'local', local: { dataDir: wa.dir, autoLink: false, account: { jid: ME, name: 'Alice' }, pollMs: 20 } } } })
    await until(() => node.connected, 'node to connect')
  })
  afterAll(async () => {
    await node?.stop().catch(() => {})
    fake.stop()
    wa.close()
  })

  test('before linking: unlinked, local, and no ban warning anywhere', async () => {
    const s = (await rpc('state')).bridges.whatsapp
    expect(s).toMatchObject({ name: 'WhatsApp', status: 'unlinked', mode: 'local', account: null })
    expect(s.warning).toBeUndefined()
    const st = await rpc('bridge', { op: 'status', network: 'whatsapp' })
    expect(st).toMatchObject({ network: 'whatsapp', status: 'unlinked', mode: 'local' })
    expect(st.warning).toBeUndefined()
  })

  test('linking needs no code: it is linked at once', async () => {
    const r = await rpc('bridge', { op: 'link', network: 'whatsapp' })
    expect(r).toMatchObject({ network: 'whatsapp', status: 'linked', account: '+447700900000' })
    expect(r.warning).toBeUndefined()
    expect(r.qr).toBeUndefined()
  })

  test('chats come in as whatsapp chats; history is not unread', async () => {
    const s = await until(async () => {
      const st = await rpc('state')
      return chatOf(st, `wa:${GROUP}`) && chatOf(st, `wa:${MUM}`) && chatOf(st, `wa:${SAM}`) ? st : null
    }, 'imported chats')
    await Bun.sleep(250)
    const st = await rpc('state')
    expect(chatOf(st, `wa:${MUM}`)).toMatchObject({ kind: 'dm', title: 'Mum', transport: 'whatsapp' })
    expect(chatOf(st, `wa:${MUM}`).unread.u_alice).toBe(0)
    expect(chatOf(st, `wa:${GROUP}`)).toMatchObject({ kind: 'group', title: 'Book club', transport: 'whatsapp' })
    expect(st.users[`wa:${SAM}`]).toMatchObject({ name: 'Sam Okafor', handle: '+447700900222', bridge: 'whatsapp' })
    expect(s.bridges.whatsapp).toMatchObject({ status: 'linked', mode: 'local' })
    // The photo in Mum's chat is there as a word; the import said so once, not once a message.
    expect(st.messages[`wa:${MUM}`].map((m: any) => m.text)).toContain('[Photo]')
    // Unread is WhatsApp's own count: a message it counts as unread is unread here…
    wa.message(MUM, 'call me', { unread: true })
    await until(async () => chatOf(await rpc('state'), `wa:${MUM}`).unread.u_alice === 1, 'unread to count')
    wa.message(MUM, 'are you there', { unread: true })
    await until(async () => chatOf(await rpc('state'), `wa:${MUM}`).unread.u_alice === 2, 'unread to count again')
    // …and reading it on the phone (WhatsApp's count goes to 0) makes it read here, with no new message.
    wa.unread(MUM, 0)
    await until(async () => chatOf(await rpc('state'), `wa:${MUM}`).unread.u_alice === 0, 'read on the phone')
    // A message WhatsApp doesn't count (the chat was open there) isn't unread here either.
    wa.message(MUM, 'seen already', {})
    await until(async () => (await rpc('state')).messages[`wa:${MUM}`].some((m: any) => m.text === 'seen already'), 'the message')
    await Bun.sleep(100)
    expect(chatOf(await rpc('state'), `wa:${MUM}`).unread.u_alice).toBe(0)
  })

  test('a photo opens from WhatsApp\'s own files, for the person and for an agent that can see the chat', async () => {
    const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3])
    const SMALL = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 9])
    const folder = join(wa.dir, 'Message', 'Media', MUM, 'a', 'b')
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, 'x.thumb'), SMALL)
    writeFileSync(join(wa.dir, 'secret.jpg'), JPEG)
    writeFileSync(join(folder, 'page.jpg'), '<html>')
    const rel = `Media/${MUM}/a/b`
    expect((await rpc('state')).bridges.whatsapp.photos).toBe(true)

    const id = wa.message(MUM, null, { type: 1, caption: 'the dog' })
    const words = wa.message(MUM, '[Photo] typed by hand', {})
    const msgId = `wa:${id}`
    await until(async () => (await rpc('state')).messages[`wa:${MUM}`].some((m: any) => m.id === `wa:${words}`), 'the messages')
    const open = (m = msgId) => node.call('fetch_file', { msgId: m }) as Promise<any>
    const asAgent = () => node.call('waffles_fetch_file', { msgId }, { person: false }) as Promise<any>

    // Nothing on this Mac yet; then WhatsApp's small preview; then the photo.
    await expect(open()).rejects.toMatchObject({ code: 'no_photo' })
    wa.media(id, { thumb: `${rel}/x.thumb` })
    expect(await open()).toMatchObject({ mime: 'image/jpeg', preview: true, data: SMALL.toString('base64') })
    wa.media(id, { thumb: `${rel}/x.thumb`, file: `${rel}/x.jpg` })
    expect(await open()).toMatchObject({ preview: true }) // named in the database, not downloaded yet
    writeFileSync(join(folder, 'x.jpg'), JPEG)
    const full = await open()
    expect(full).toMatchObject({ mime: 'image/jpeg', size: JPEG.length, data: JPEG.toString('base64') })
    expect(full.name).toMatch(/^WhatsApp photo \d{4}-\d\d-\d\d\.jpg$/)
    expect(full.preview).toBeUndefined()
    expect(full.path).toBeUndefined() // no copy is kept
    // WhatsApp's folder for media is the only place read, and only pictures come out of it.
    for (const file of ['../secret.jpg', join(wa.dir, 'secret.jpg'), `${rel}/page.jpg`]) {
      wa.media(id, { file })
      await expect(open()).rejects.toMatchObject({ code: 'no_photo' })
    }
    wa.media(id, { file: `${rel}/x.jpg` })
    // Words that only look like a photo have none.
    await expect(open(`wa:${words}`)).rejects.toMatchObject({ code: 'no_photo' })

    // An agent: told there is a photo, may open it, and not once the chat is hidden from it.
    const read = (await node.call('read', { chat: `wa:${MUM}` })) as any
    expect(read.messages.find((m: any) => m.id === msgId)).toMatchObject({ text: '[Photo] the dog', photo: true })
    expect(await asAgent()).toMatchObject({ data: JPEG.toString('base64') })
    await rpc('set_sees', { chat: `wa:${MUM}`, on: false })
    await expect(asAgent()).rejects.toMatchObject({ code: 'sees_off' })
    expect(await open()).toMatchObject({ size: JPEG.length }) // the person still can
    await rpc('set_sees', { chat: `wa:${MUM}`, on: true })
  })

  test('edits, deletes and late captions reach the copy here', async () => {
    const texts = async () => (await rpc('state')).messages[`wa:${MUM}`] as any[]
    const id = wa.message(MUM, 'see you at 6', {})
    await until(async () => (await texts()).some((m) => m.text === 'see you at 6'), 'the message')
    wa.edit(id, 'see you at 7')
    const edited = await until(async () => (await texts()).find((m) => m.text === 'see you at 7'), 'the edit')
    expect(edited).toMatchObject({ id: `wa:${id}`, edited: true })
    expect((await texts()).some((m) => m.text === 'see you at 6')).toBe(false)
    // A photo first, its caption a moment later.
    const photo = wa.message(MUM, null, { type: 1 })
    await until(async () => (await texts()).some((m) => m.id === `wa:${photo}` && m.text === '[Photo]'), 'the photo')
    wa.caption(photo, 'the garden')
    await until(async () => (await texts()).some((m) => m.id === `wa:${photo}` && m.text === '[Photo] the garden'), 'the caption')
    // A row written with no words yet, filled in afterwards: not missed for having been passed.
    const late = wa.message(MUM, null, {})
    await Bun.sleep(80)
    expect((await texts()).some((m) => m.id === `wa:${late}`)).toBe(false)
    wa.edit(late, 'sorry, here it is')
    await until(async () => (await texts()).some((m) => m.id === `wa:${late}` && m.text === 'sorry, here it is'), 'the late text')
    // Deleted for everyone: kept as a marker, without its words.
    wa.revoke(id)
    const gone = await until(async () => (await texts()).find((m) => m.id === `wa:${id}` && m.deleted), 'the delete')
    expect(gone.text).toBe('')
    const read = await rpc('read', { chat: `wa:${MUM}` })
    expect(read.messages.find((m: any) => m.id === `wa:${id}`)).toMatchObject({ deleted: true, text: '' })
    // None of that made anything unread.
    expect(chatOf(await rpc('state'), `wa:${MUM}`).unread.u_alice).toBe(0)
  })

  test('nothing is sent into WhatsApp: the chat is a read-only copy, for people and for agents', async () => {
    const framesBefore = fake.frames.filter((f) => f.includes('"env"')).length
    await expect(rpc('send', { chat: `wa:${MUM}`, text: 'calling in 5' })).rejects.toMatchObject({ code: 'wa_read_only', message: expect.stringContaining('Reply in WhatsApp itself') })
    await expect(rpc('send', { chat: `wa:${MUM}`, text: 'calling in 5', agent: true })).rejects.toMatchObject({ code: 'wa_read_only' })
    await expect(rpc('propose', { chat: `wa:${MUM}`, label: 'Tell Mum?', payload: { kind: 'text', text: 'calling in 5' } })).rejects.toMatchObject({ code: 'read_only' })
    const s = await rpc('state')
    expect(s.messages[`wa:${MUM}`].some((m: any) => m.text === 'calling in 5')).toBe(false)
    expect(fake.frames.filter((f) => f.includes('"env"')).length).toBe(framesBefore)
  })

  test('unlink turns it off', async () => {
    expect(await rpc('bridge', { op: 'unlink', network: 'whatsapp' })).toMatchObject({ ok: true, status: 'unlinked' })
    expect((await rpc('state')).bridges.whatsapp).toMatchObject({ status: 'unlinked', account: null })
  })
})

// ── What the first outside install found ─────────────────────────────────
describe('nothing is lost, skipped or imported twice', () => {
  let wa: FakeWhatsApp
  let home: string
  const stateOf = (h: string) => JSON.parse(readFileSync(join(h, 'bridges', 'whatsapp-local', 'state.json'), 'utf8'))
  const writeState = (h: string, s: string | object) => {
    mkdirSync(join(h, 'bridges', 'whatsapp-local'), { recursive: true })
    writeFileSync(join(h, 'bridges', 'whatsapp-local', 'state.json'), typeof s === 'string' ? s : JSON.stringify(s))
  }
  const fresh = () => mkdtempSync(join(tmpdir(), 'waffles-wal-x-'))
  const make = (h: string, extra: Record<string, unknown> = {}) => new WhatsAppLocalBridge({ home: h, dataDir: wa.dir, account: { jid: ME, name: 'Alice' }, pollMs: 20, yieldMs: 1, ...extra })

  beforeAll(() => {
    home = fresh()
    wa = fakeWhatsApp(join(home, 'wa'))
    seed(wa)
  })
  afterAll(() => wa.close())

  test('with nobody to take them, nothing is read and the cursor does not move; it starts by itself when someone is', async () => {
    const h = fresh()
    const logs: string[] = []
    const b = make(h, { log: (...a: unknown[]) => logs.push(a.join(' ')) })
    let ready = false
    const got: BridgeBatch[] = []
    b.onBatch((batch) => { if (!ready) return false; got.push(batch) })
    await b.link()
    await Bun.sleep(150)
    // Linked, but holding back: no cursor, no import planned, and one line in the log however long it waits.
    expect(stateOf(h).cursor).toBeUndefined()
    expect(stateOf(h).import).toBeUndefined()
    expect(b.current()).toMatchObject({ status: 'linked', waiting: expect.any(String) })
    expect(logs.filter((l) => /waiting/.test(l)).length).toBe(1)
    expect(logs.some((l) => /dropped/.test(l))).toBe(false)
    ready = true
    await until(() => b.current().imported, 'the import, once someone listens')
    expect(got.flatMap((x) => x.messages).length).toBe(8)
    expect(stateOf(h).cursor).toBe(12)
    expect(b.current().waiting).toBeFalsy()
    await b.stop()
  })

  test('a batch that is refused part-way is offered again from the same place', async () => {
    const h = fresh()
    const b = make(h, { batch: 3 })
    let refuse = 0
    const taken: string[] = []
    b.onBatch((batch) => {
      if (batch.messages.length && taken.length >= 3 && refuse++ < 3) return false
      for (const m of batch.messages) taken.push(m.text!)
    })
    await b.link()
    await until(() => b.current().imported, 'the import')
    expect(refuse).toBeGreaterThanOrEqual(3)
    expect(taken.sort()).toEqual(['[Photo]', 'are you coming sunday?', 'dune', 'hey', 'long ago', 'look https://example.com', 'next book?', 'yes!'])
    await b.stop()
  })

  test('new rows are not passed over when they are refused', async () => {
    const h = fresh()
    const b = make(h)
    let ready = true
    const got: string[] = []
    b.onBatch((batch) => { if (!ready) return false; for (const m of batch.messages) if (!batch.history) got.push(m.text!) })
    await b.link()
    await until(() => b.current().imported, 'the import')
    const before = stateOf(h).cursor
    ready = false
    wa.message(MUM, 'while nobody listened', {})
    await Bun.sleep(120)
    expect(stateOf(h).cursor).toBe(before)
    ready = true
    await until(() => got.includes('while nobody listened'), 'the held-back message')
    expect(stateOf(h).cursor).toBeGreaterThan(before)
    expect(got.filter((t) => t === 'while nobody listened').length).toBe(1)
    await b.stop()
  })

  test('cursor 0, no cursor or a damaged state file all mean "import again", within the same bounds, as history', async () => {
    const total = (wa.db.query('SELECT COUNT(*) n FROM ZWAMESSAGE').get() as { n: number }).n
    for (const state of [{ enabled: true, cursor: 0 }, { enabled: true }, { enabled: true, cursor: 'x' }, '{"enabled": true, "cursor": 13305', '']) {
      const h = fresh()
      writeState(h, state)
      const b = make(h, { historyDays: 30 })
      const got: BridgeBatch[] = []
      b.onBatch((batch) => { got.push(batch) })
      b.start()
      await until(() => b.current().imported, `the import for ${JSON.stringify(state)}`)
      const msgs = got.flatMap((x) => x.messages)
      // The last 30 days, not everything; and none of it as a new arrival.
      expect(msgs.some((m) => m.text === 'long ago')).toBe(false)
      expect(msgs.length).toBeGreaterThan(5)
      expect(got.filter((x) => x.messages.length).every((x) => x.history)).toBe(true)
      expect(stateOf(h).cursor).toBe(total)
      await b.stop()
    }
    // A state file that says "off" stays off even when the rest of it is damaged.
    const h = fresh()
    writeState(h, '{"enabled": false, "cursor": ')
    const b = make(h)
    b.start()
    await Bun.sleep(60)
    expect(b.current().status).toBe('unlinked')
    await b.stop()
  })

  // A fixture of their own, for tests that count: the eight messages of `seed`, whatever ran before.
  const own = () => { const h = fresh(); const w = fakeWhatsApp(join(h, 'wa')); seed(w); return { h, w } }

  test('an import says how far it is, and a restart carries on from there', async () => {
    const { h, w } = own()
    const make = (hh: string, extra: Record<string, unknown> = {}) => new WhatsAppLocalBridge({ home: hh, dataDir: w.dir, account: { jid: ME, name: 'Alice' }, pollMs: 20, yieldMs: 1, ...extra })
    const logs: string[] = []
    const seen: string[] = []
    const progress: { done: number; total: number }[] = []
    let b = make(h, { batch: 2, yieldMs: 25, log: (...a: unknown[]) => logs.push(a.join(' ')) })
    b.onBatch((batch) => { for (const m of batch.messages) seen.push(m.id) })
    b.onStatus((s) => { if (s.importing) progress.push(s.importing) })
    await b.link()
    await until(() => seen.length >= 4, 'part of the import')
    await b.stop() // as if the node was stopped (or crashed) in the middle
    const mid = stateOf(h)
    expect(mid.import).toMatchObject({ total: 8, kind: 'first' })
    expect(mid.import.done).toBeGreaterThanOrEqual(4)
    expect(mid.import.done).toBeLessThan(8)
    expect(mid.import.queue.length).toBeGreaterThan(0)
    expect(progress[0]).toMatchObject({ total: 8 })
    const first = seen.length

    b = make(h, { batch: 2, log: (...a: unknown[]) => logs.push(a.join(' ')) })
    expect(b.current().importing).toMatchObject({ total: 8, done: mid.import.done }) // known before it reads anything
    b.onBatch((batch) => { for (const m of batch.messages) seen.push(m.id) })
    b.start()
    await until(() => b.current().imported, 'the rest')
    // Everything once: nothing skipped by the stop, nothing read again.
    expect(seen.length).toBe(8)
    expect(new Set(seen).size).toBe(8)
    expect(seen.length - first).toBe(8 - first)
    expect(b.current().importing).toBeNull()
    expect(logs.some((l) => /first import: 8 messages from 4 chats/.test(l))).toBe(true)
    expect(logs.some((l) => /first import done: 8 messages/.test(l))).toBe(true)
    await b.stop()
    w.close()
  })

  test('by default the first import is everything: years-old chats too', async () => {
    const { h, w } = own()
    w.chat('447700900777@s.whatsapp.net', 'School friend')
    w.message('447700900777@s.whatsapp.net', 'three years ago', { ts: Date.now() - 1100 * DAY })
    const b = new WhatsAppLocalBridge({ home: h, dataDir: w.dir, account: { jid: ME, name: 'Alice' }, pollMs: 20, yieldMs: 1 })
    const got: string[] = []
    b.onBatch((batch) => { for (const m of batch.messages) got.push(m.text!) })
    await b.link()
    await until(() => b.current().imported, 'the first import')
    expect(got).toContain('three years ago')
    expect(got.length).toBe(9)
    // It says it covered everything, so a later build never widens it again.
    expect(stateOf(h).imported).toMatchObject({ messages: 9, kind: 'first', days: 0 })
    expect(stateOf(h).bounds).toBeUndefined() // a default is not remembered as a choice
    await b.stop()
    w.close()
  })

  test('an install whose first import read the old default (the last year) brings in the rest, once', async () => {
    const { h, w } = own()
    w.chat('447700900777@s.whatsapp.net', 'School friend')
    w.message('447700900777@s.whatsapp.net', 'three years ago', { ts: Date.now() - 1100 * DAY })
    // As a build before this one did it: the last 365 days, and no `days` in `imported`.
    let b = new WhatsAppLocalBridge({ home: h, dataDir: w.dir, account: { jid: ME, name: 'Alice' }, pollMs: 20, yieldMs: 1, historyDays: 365 })
    await b.link()
    await until(() => b.current().imported, 'the old first import')
    await b.stop()
    const old = stateOf(h)
    delete old.imported.days
    writeState(h, old)
    const before = stateOf(h).cursor

    const logs: string[] = []
    const got: string[] = []
    b = new WhatsAppLocalBridge({ home: h, dataDir: w.dir, account: { jid: ME, name: 'Alice' }, pollMs: 20, yieldMs: 1, log: (...a: unknown[]) => logs.push(a.join(' ')) })
    b.onBatch((batch) => { for (const m of batch.messages) got.push(m.text!) })
    b.start()
    await until(() => got.includes('three years ago'), 'the older history')
    await until(() => !b.current().importing, 'the import to finish')
    expect(logs.some((l) => /old default/.test(l))).toBe(true)
    expect(stateOf(h).cursor).toBe(before) // new rows were never in question
    expect(stateOf(h).bounds).toMatchObject({ days: 0 })
    await b.stop()

    // Once: a restart doesn't read it all again.
    const again: string[] = []
    b = new WhatsAppLocalBridge({ home: h, dataDir: w.dir, account: { jid: ME, name: 'Alice' }, pollMs: 20, yieldMs: 1 })
    b.onBatch((batch) => { for (const m of batch.messages) again.push(m.text!) })
    b.start()
    await Bun.sleep(150)
    expect(again).toEqual([])
    await b.stop()
    w.close()
  })

  // The 16 Dec build: 30 days, 50 a chat, 200 chats, and state.json was only
  // {enabled, linkedAt, cursor}: no `imported`, so the widening above never ran.
  const earlyBuild = async (h: string, w: FakeWhatsApp) => {
    const b = new WhatsAppLocalBridge({ home: h, dataDir: w.dir, account: { jid: ME, name: 'Alice' }, pollMs: 20, yieldMs: 1, historyDays: 30, historyPerChat: 2, historyChats: 200 })
    const got: string[] = []
    b.onBatch((batch) => { for (const m of batch.messages) got.push(m.text!) })
    await b.link()
    await until(() => b.current().imported, 'the early first import')
    await b.stop()
    const st = stateOf(h)
    writeState(h, { enabled: true, linkedAt: st.linkedAt, cursor: st.cursor })
    return got
  }

  test('an install from the 16 Dec build (no import record, only a cursor) says it is partial, then widens itself once', async () => {
    const { h, w } = own()
    w.chat('447700900777@s.whatsapp.net', 'School friend')
    w.message('447700900777@s.whatsapp.net', 'three years ago', { ts: Date.now() - 1100 * DAY })
    const first = await earlyBuild(h, w)
    expect(first).not.toContain('three years ago')
    expect(first).not.toContain('long ago')
    const before = stateOf(h).cursor
    // What status says about such an install, before it starts.
    const idle = new WhatsAppLocalBridge({ home: h, dataDir: w.dir, account: { jid: ME, name: 'Alice' } })
    expect(idle.current().history).toEqual({ partial: true, days: 30, perChat: 50, chats: 200 })

    const logs: string[] = []
    const got: string[] = []
    let b = new WhatsAppLocalBridge({ home: h, dataDir: w.dir, account: { jid: ME, name: 'Alice' }, pollMs: 20, yieldMs: 1, log: (...a: unknown[]) => logs.push(a.join(' ')) })
    b.onBatch((batch) => { for (const m of batch.messages) got.push(m.text!) })
    const t0 = Date.now()
    b.start()
    expect(Date.now() - t0).toBeLessThan(50) // start() doesn't wait for it
    await until(() => got.includes('three years ago') && got.includes('long ago'), 'the older history')
    await until(() => !b.current().importing && b.current().imported, 'the import to finish')
    expect(logs.some((l) => /early build/.test(l))).toBe(true)
    expect(stateOf(h).cursor).toBe(before)
    expect(stateOf(h).imported).toMatchObject({ kind: 'reimport', days: 0 })
    expect(b.current().history).toEqual({ partial: false, days: 0, perChat: 0, chats: 0 })
    await b.stop()

    // Once: a restart doesn't read it all again.
    const again: string[] = []
    b = new WhatsAppLocalBridge({ home: h, dataDir: w.dir, account: { jid: ME, name: 'Alice' }, pollMs: 20, yieldMs: 1 })
    b.onBatch((batch) => { for (const m of batch.messages) again.push(m.text!) })
    b.start()
    await Bun.sleep(150)
    expect(again).toEqual([])
    await b.stop()
    w.close()
  })

  test('an early-build install where the environment asks for less is left be, and status says how to get the rest', async () => {
    const { h, w } = own()
    await earlyBuild(h, w)
    const got: string[] = []
    const b = new WhatsAppLocalBridge({ home: h, dataDir: w.dir, account: { jid: ME, name: 'Alice' }, pollMs: 20, yieldMs: 1, historyDays: 7 })
    b.onBatch((batch) => { for (const m of batch.messages) got.push(m.text!) })
    b.start()
    await Bun.sleep(150)
    expect(got).toEqual([])
    expect(b.current().history).toEqual({ partial: true, days: 30, perChat: 50, chats: 200 })
    await b.stop()
    w.close()
  })

  test('status: partial only until everything was read once; a narrower reimport later keeps it whole', async () => {
    const { h, w } = own()
    const b = new WhatsAppLocalBridge({ home: h, dataDir: w.dir, account: { jid: ME, name: 'Alice' }, pollMs: 20, yieldMs: 1, historyDays: 30 })
    await b.link()
    await until(() => b.current().imported, 'a 30-day first import')
    expect(b.current().history).toMatchObject({ partial: true, days: 30 })
    await b.reimport({ days: null })
    await until(() => !b.current().importing && b.current().history && !b.current().history!.partial, 'the full reimport')
    expect(stateOf(h).fullAt).toBeGreaterThan(0)
    await b.reimport({ days: 7 })
    await until(() => !b.current().importing && b.current().history, 'the narrower reimport')
    expect(b.current().history?.partial).toBe(false)
    await b.stop()
    w.close()
  })

  test('someone who asked for less keeps it: no widening', async () => {
    const { h, w } = own()
    w.chat('447700900777@s.whatsapp.net', 'School friend')
    w.message('447700900777@s.whatsapp.net', 'three years ago', { ts: Date.now() - 1100 * DAY })
    let b = new WhatsAppLocalBridge({ home: h, dataDir: w.dir, account: { jid: ME, name: 'Alice' }, pollMs: 20, yieldMs: 1 })
    await b.link()
    await until(() => b.current().imported, 'the first import')
    await b.reimport({ days: 30 })
    await until(() => !b.current().importing, 'the reimport')
    await b.stop()
    const st = stateOf(h)
    delete st.imported.days // even looking like an old build's
    writeState(h, st)
    const got: string[] = []
    b = new WhatsAppLocalBridge({ home: h, dataDir: w.dir, account: { jid: ME, name: 'Alice' }, pollMs: 20, yieldMs: 1 })
    b.onBatch((batch) => { for (const m of batch.messages) got.push(m.text!) })
    b.start()
    await Bun.sleep(150)
    expect(got).toEqual([])
    expect(stateOf(h).bounds).toMatchObject({ days: 30 })
    await b.stop()
    w.close()
  })

  test('reimport reads again on purpose, with new bounds, and keeps them', async () => {
    const { h, w } = own()
    const b = new WhatsAppLocalBridge({ home: h, dataDir: w.dir, account: { jid: ME, name: 'Alice' }, pollMs: 20, yieldMs: 1, historyDays: 30 })
    const got: string[] = []
    b.onBatch((batch) => { for (const m of batch.messages) got.push(m.text!) })
    await b.link()
    await until(() => b.current().imported, 'the first import')
    expect(got).not.toContain('long ago')
    const r = await b.reimport({ days: 0 })
    expect(r.total).toBe(8)
    await until(() => got.includes('long ago'), 'all history')
    await until(() => !b.current().importing, 'the reimport to finish')
    expect(stateOf(h)).toMatchObject({ bounds: { days: 0 }, imported: { kind: 'reimport', messages: 8 } })
    expect(stateOf(h).cursor).toBe((w.db.query('SELECT MAX(Z_PK) n FROM ZWAMESSAGE').get() as { n: number }).n)
    await b.stop()
    w.close()
  })

  test('says so when the WhatsApp app is closed, or open and silent for long', async () => {
    let open: boolean | null = false
    const h = fresh()
    const b = make(h, { appRunning: () => open, quietAfterMs: 150 })
    await b.link()
    await until(() => b.current().stalled?.code === 'wa_app_closed', 'app closed')
    expect(b.current().stalled!.message).toContain("isn't open")
    expect(b.current().connected).toBe(true) // reading works; there is just nothing new to read
    open = true
    await until(() => !b.current().stalled, 'app open again')
    await until(() => b.current().stalled?.code === 'wa_quiet', 'a long silence')
    wa.message(MUM, 'anyone there', {})
    await until(() => !b.current().stalled, 'a write ends the silence')
    expect(b.current().lastChangeAt).toBeGreaterThan(Date.now() - 5000)
    await b.stop()
  })

  test('connecting opens WhatsApp if it is closed, and leaves an open one alone', async () => {
    let open: boolean | null = false
    const opened: boolean[] = []
    const b = make(fresh(), { appRunning: () => open, openApp: (front: boolean) => { opened.push(front); open = true } })
    await b.link()
    expect(opened).toEqual([false]) // behind what the person is doing
    await b.link()
    expect(opened).toEqual([false])
    open = false
    await b.link() // pressed again while connected
    expect(opened).toEqual([false, false])
    await b.stop()
    // Never signed in on: in front, to sign in.
    const dir = join(fresh(), 'wa')
    mkdirSync(dir, { recursive: true })
    open = false
    const c = new WhatsAppLocalBridge({ home: fresh(), dataDir: dir, account: { jid: ME }, appRunning: () => open, openApp: (front: boolean) => { opened.push(front) } })
    await expect(c.link()).rejects.toMatchObject({ code: 'wa_not_signed_in' })
    expect(opened).toEqual([false, false, true])
  })

  test('a database that cannot be read says exactly which program to let in', async () => {
    const dir = join(fresh(), 'wa')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'ChatStorage.sqlite'), 'this is not a database')
    const b = new WhatsAppLocalBridge({ home: fresh(), dataDir: dir, account: { jid: ME } })
    const err = await b.link().catch((e) => e)
    expect(err).toMatchObject({ code: 'wa_db_unreadable' })
    expect(err.message).toContain('Full Disk Access')
    expect(err.message).toContain(process.execPath)
    expect(err.message).toContain(join(dir, 'ChatStorage.sqlite'))
    expect(accessHint('/Users/x/.waffles/bin/waffles', {})).toContain('paste /Users/x/.waffles/bin/waffles')
    expect(b.current()).toMatchObject({ status: 'unlinked', problem: 'wa_db_unreadable', error: { code: 'wa_db_unreadable' } })
    // Started by the Mac app: its name, and no path to type.
    expect(accessHint('/x/waffles', { WAFFLES_APP: '/Applications/Waffles.app' })).toBe('Open System Settings › Privacy & Security › Full Disk Access and switch Waffles on, then try again.')
    // Running from inside an app bundle: the app is what System Settings lists.
    expect(accessHint('/Applications/Waffles.app/Contents/MacOS/waffles', {})).toContain('switch on Waffles') // the app's own name
    expect(accessHint('/Applications/Waffles.app/Contents/MacOS/waffles', {})).toContain('paste /Applications/Waffles.app)')
  })
})

describe('signing in after the node has started', () => {
  test('WhatsApp waits for sign-in, then comes in by itself, with nothing dropped and no restart', async () => {
    const fake = fakeServer()
    const home = mkdtempSync(join(tmpdir(), 'waffles-wal-signin-'))
    const wa = fakeWhatsApp(join(home, 'wa'))
    seed(wa)
    saveConfig(home, { server: fake.url, deviceName: 'new-mac' })
    const logs: string[] = []
    // The install order that lost the first import: the node starts first, signed out.
    const node = await startNode({ home, loginPollMs: 20, log: (...a) => logs.push(a.join(' ')), bridges: { whatsapp: { mode: 'local', local: { dataDir: wa.dir, account: { jid: ME, name: 'Alice' }, pollMs: 20 } } } })
    const statePath = join(home, 'bridges', 'whatsapp-local', 'state.json')
    try {
      await Bun.sleep(200)
      expect(existsSync(statePath)).toBe(false) // not switched on, nothing read, no cursor
      expect(node.store.chats()).toEqual([])
      expect(logs.some((l) => /dropped/.test(l))).toBe(false)
      // `waffles login` in another process: only the config file changes.
      fake.expectLogin({ id: 'u_alice', name: 'Alice' })
      await login({ home, openUrl: () => {}, say: () => {}, intervalMs: 5 })
      await until(() => node.store.chats().length >= 4, 'the chats, with no restart')
      await until(() => node.store.countsFor('wa:').messages === 8, 'every message')
      const st = await node.call('state') as any
      expect(st.chats.every((c: any) => c.unread.u_alice === 0)).toBe(true) // imported history is not unread
      expect(JSON.parse(readFileSync(statePath, 'utf8')).cursor).toBe(12)
      expect(logs.filter((l) => /dropped/.test(l))).toEqual([])
    } finally {
      await node.stop().catch(() => {})
      fake.stop()
      wa.close()
    }
  })
})

describe('names', () => {
  test('a new group member whose push name arrives with their first message is named, not shown as a number', async () => {
    const home = mkdtempSync(join(tmpdir(), 'waffles-wal-names-'))
    const wa = fakeWhatsApp(join(home, 'wa'))
    seed(wa)
    wa.pushName('447700900111@s.whatsapp.net', 'Mum') // the table exists from the start
    let clock = Date.now()
    const realNow = Date.now
    const got: BridgedMessage[] = []
    const b = new WhatsAppLocalBridge({ home, dataDir: wa.dir, account: { jid: ME, name: 'Alice' }, pollMs: 20, yieldMs: 1 })
    b.onBatch((batch) => { got.push(...batch.messages) })
    try {
      await b.link()
      await until(() => b.current().imported, 'the first import')
      // A minute later, someone new speaks in the group; their push name lands with the message.
      clock = realNow() + 60_000
      Date.now = () => clock
      const NEW = '447700900555@s.whatsapp.net'
      wa.member(GROUP, NEW, null)
      wa.pushName(NEW, 'Nadia New')
      wa.message(GROUP, 'hi all', { from: NEW, ts: realNow() })
      const m = await until(() => got.find((x) => x.text === 'hi all'), 'the new message')
      expect(m.sender?.name).toBe('Nadia New')
    } finally {
      Date.now = realNow
      await b.stop()
      wa.close()
    }
  })
})

describe('an install from the 16 Dec build, through a running node', () => {
  test('widens once after the update, keeps one copy of every message, and the node answers meanwhile', async () => {
    const fake = fakeServer()
    const home = mkdtempSync(join(tmpdir(), 'waffles-wal-early-'))
    const wa = fakeWhatsApp(join(home, 'wa'))
    seed(wa)
    for (let i = 0; i < 30; i++) wa.message(MUM, `older ${i}`, { ts: Date.now() - (40 + i) * DAY })
    saveConfig(home, { server: fake.url, deviceName: 'early-mac' })
    fake.expectLogin({ id: 'u_alice', name: 'Alice' })
    await login({ home, openUrl: () => {}, say: () => {}, intervalMs: 5 })
    const local = { dataDir: wa.dir, account: { jid: ME, name: 'Alice' }, pollMs: 20 }
    // The early build: 30 days, a few a chat.
    let node = await startNode({ home, bridges: { whatsapp: { mode: 'local', local: { ...local, historyDays: 30, historyPerChat: 2 } } } })
    const statePath = join(home, 'bridges', 'whatsapp-local', 'state.json')
    try {
      await node.bridges.get('whatsapp')!.link()
      await until(() => (node.bridges.get('whatsapp')!.current!() as any).imported, 'the early import')
      const early = node.store.countsFor('wa:').messages
      await node.stop()
      const st = JSON.parse(readFileSync(statePath, 'utf8'))
      writeFileSync(statePath, JSON.stringify({ enabled: true, linkedAt: st.linkedAt, cursor: st.cursor }))
      // The update: same home, today's defaults.
      node = await startNode({ home, bridges: { whatsapp: { mode: 'local', local } } })
      expect(await node.call('state')).toBeTruthy() // answers straight away
      await until(() => (node.bridges.get('whatsapp')!.current!() as any).history?.partial === false, 'the widened import', 15000)
      const all = node.store.countsFor('wa:').messages
      expect(all).toBeGreaterThan(early)
      expect(all).toBe(8 + 30) // seed's eight messages in imported chats, plus the thirty older ones: each once
      const mum = node.store.messages(`wa:${MUM}`).map((m) => m.text)
      expect(new Set(mum).size).toBe(mum.length)
    } finally {
      await node.stop().catch(() => {})
      fake.stop()
      wa.close()
    }
  }, 30_000)
})

describe('one message in many chats', () => {
  test('a broadcast (the same id in every recipient\'s chat) is kept in each of them, once', async () => {
    const fake = fakeServer()
    const home = mkdtempSync(join(tmpdir(), 'waffles-wal-bc-'))
    const wa = fakeWhatsApp(join(home, 'wa'))
    const people = ['447700900001@s.whatsapp.net', '447700900002@s.whatsapp.net', '447700900003@s.whatsapp.net']
    people.forEach((p, i) => wa.chat(p, `Friend ${i}`))
    for (const p of people) wa.message(p, 'happy new year everyone', { fromMe: true, id: '3EB0BROADCAST', ts: Date.now() - 1000 })
    saveConfig(home, { server: fake.url, deviceName: 'bc-mac' })
    fake.expectLogin({ id: 'u_alice', name: 'Alice' })
    await login({ home, openUrl: () => {}, say: () => {}, intervalMs: 5 })
    const opts = { home, bridges: { whatsapp: { mode: 'local' as const, local: { dataDir: wa.dir, account: { jid: ME, name: 'Alice' }, pollMs: 20 } } } }
    let node = await startNode(opts)
    try {
      await node.bridges.get('whatsapp')!.link()
      await until(() => node.store.countsFor('wa:').messages === 3, 'a copy in each chat')
      for (const p of people) expect(node.store.messages(`wa:${p}`).map((m) => m.text)).toEqual(['happy new year everyone'])
      // Reading it all again adds nothing.
      await node.call('bridge', { op: 'reimport', network: 'whatsapp', all: true })
      await until(() => !node.bridges.get('whatsapp')!.current!().importing, 'the reimport')
      await node.stop()
      node = await startNode(opts)
      await Bun.sleep(150)
      expect(node.store.countsFor('wa:').messages).toBe(3)
    } finally {
      await node.stop().catch(() => {})
      fake.stop()
      wa.close()
    }
  })
})
