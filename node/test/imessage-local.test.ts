// The iMessage bridge against a pretend Messages app (test/fake-imessage.ts):
// a fixture database with chat.db's columns. Nothing here opens the real
// database, the real Contacts, or touches the real app.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createBridges } from '../src/bridges'
import type { BridgeBatch, BridgedMessage } from '../src/bridges'
import { attributedText, defaultMessagesDir, IMessageLocalBridge, inspectMessages, isPersonAddress } from '../src/bridges/imessage-local'
import { login } from '../src/login'
import { startNode, type WafflesNode } from '../src/node'
import { saveConfig } from '../src/paths'
import { fakeServer, type FakeServer } from './fake-server'
import { attributedBody, fakeContacts, fakeMessages, type FakeMessages } from './fake-imessage'

delete process.env.WAFFLES_SERVER
delete process.env.WAFFLES_AGENT

const MUM = '+447700900111'
const SAM = 'sam@example.com'
const PRIYA = '+447700900333'
const GROUP = 'chat100000000000000001'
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

function seed(im: FakeMessages) {
  im.chat(MUM)
  im.chat(SAM)
  im.chat(GROUP, { name: 'Book club', members: [PRIYA, SAM] })
  im.chat('60123', { service: 'SMS' }) // a short code: one-time codes
  im.chat('MyBank', { service: 'SMS' }) // a named sender
  im.chat('+447700900999')

  const t = Date.now() - 2 * DAY
  im.message('+447700900999', 'long ago', { ts: Date.now() - 90 * DAY, read: true })
  im.message(MUM, 'are you coming sunday?', { ts: t, read: true })
  im.message(MUM, 'yes!', { fromMe: true, ts: t + 1000 })
  im.message(MUM, '\ufffc', { ts: t + 2000, read: true, attachments: [{ mime: 'image/heic', name: 'IMG_0001.heic' }] })
  im.message(MUM, null, { ts: t + 2500, read: true, itemType: 2 }) // "named the conversation"
  im.message(MUM, 'look https://example.com', { ts: t + 3000, read: true, plain: true, attachments: [{ mime: null, name: 'A1B2.pluginPayloadAttachment' }] })
  im.message(MUM, 'Loved “yes!”', { ts: t + 3500, read: true, tapback: 'p:0/FAKE-000003' })
  im.message(SAM, 'hey', { ts: t + 4000, read: true })
  im.message(GROUP, 'next book?', { from: PRIYA, ts: t + 5000, read: true })
  im.message(GROUP, 'dune', { from: SAM, ts: t + 6000, read: true })
  im.message('60123', 'Your code is 123456', { ts: t + 7000 })
  im.message('MyBank', 'A payment left your account', { ts: t + 8000 })
}

describe('reading the words', () => {
  test('the attributed body gives the text: short, long, and not at all from anything else', () => {
    expect(attributedText(attributedBody('hello'))).toBe('hello')
    expect(attributedText(attributedBody('naïve café ☕️'))).toBe('naïve café ☕️')
    const long = 'x'.repeat(300) + ' end'
    expect(attributedText(attributedBody(long))).toBe(long)
    expect(attributedText(null)).toBe('')
    expect(attributedText(new Uint8Array(40))).toBe('')
    expect(attributedText(Buffer.from('NSString but nothing after it that makes sense'))).toBe('')
    // A length that runs past the end is not trusted.
    const whole = Buffer.from(attributedBody('hello world'))
    expect(attributedText(whole.subarray(0, whole.indexOf('world') + 2))).toBe('')
  })

  test('archives made by macOS itself (NSArchiver, a mutable attributed string with a Messages attribute): one-byte and two-byte lengths', () => {
    const real = (b64: string) => attributedText(Buffer.from(b64, 'base64'))
    expect(real('BAtzdHJlYW10eXBlZIHoA4QBQISEhBlOU011dGFibGVBdHRyaWJ1dGVkU3RyaW5nAISEEk5TQXR0cmlidXRlZFN0cmluZwCEhAhOU09iamVjdACFkoSEhA9OU011dGFibGVTdHJpbmcBhIQITlNTdHJpbmcBlYQBKwVoZWxsb4aEAmlJAQWShISEDE5TRGljdGlvbmFyeQCVhAFpAZKEmJgdX19rSU1NZXNzYWdlUGFydEF0dHJpYnV0ZU5hbWWGkoSEhAhOU051bWJlcgCEhAdOU1ZhbHVlAJWEASqEhAFxnwCGhoY=')).toBe('hello')
    expect(real('BAtzdHJlYW10eXBlZIHoA4QBQISEhBlOU011dGFibGVBdHRyaWJ1dGVkU3RyaW5nAISEEk5TQXR0cmlidXRlZFN0cmluZwCEhAhOU09iamVjdACFkoSEhA9OU011dGFibGVTdHJpbmcBhIQITlNTdHJpbmcBlYQBK4GAAHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4hoQCaUkBgYAAkoSEhAxOU0RpY3Rpb25hcnkAlYQBaQGShJiYHV9fa0lNTWVzc2FnZVBhcnRBdHRyaWJ1dGVOYW1lhpKEhIQITlNOdW1iZXIAhIQHTlNWYWx1ZQCVhAEqhIQBcZ8AhoaG')).toBe('x'.repeat(128))
  })

  test('a person has a full number or an email address; short codes and named senders do not', () => {
    for (const a of [MUM, SAM, '447700900111']) expect(isPersonAddress(a)).toBe(true)
    for (const a of ['60123', 'MyBank', 'urn:biz:1234', '']) expect(isPersonAddress(a)).toBe(false)
  })
})

describe('which computers have it', () => {
  test('a Mac, or a folder given on purpose; off until linked; never the real Messages in tests', () => {
    expect(defaultMessagesDir().startsWith(tmpdir())).toBe(true)
    const home = mkdtempSync(join(tmpdir(), 'waffles-im-pick-'))
    expect(createBridges({ home, platform: 'linux', whatsapp: false }).has('imessage')).toBe(false)
    expect(createBridges({ home, platform: 'win32', whatsapp: false }).has('imessage')).toBe(false)
    expect(createBridges({ home, platform: 'darwin', whatsapp: false, imessage: false }).has('imessage')).toBe(false)
    const b = createBridges({ home, platform: 'darwin', whatsapp: false }).get('imessage')
    expect(b).toBeInstanceOf(IMessageLocalBridge)
    expect(b!.current!()).toMatchObject({ network: 'imessage', status: 'unlinked', mode: 'local', readOnly: true })
    expect(createBridges({ home, platform: 'linux', whatsapp: false, imessage: { dataDir: join(home, 'nope') } }).has('imessage')).toBe(true)
  })
})

describe('the bridge by itself', () => {
  let im: FakeMessages
  let home: string
  let bridge: IMessageLocalBridge
  const got: BridgedMessage[] = []
  const batches: BridgeBatch[] = []
  let contacts: string
  const make = (extra: Record<string, unknown> = {}) => new IMessageLocalBridge({ home, dataDir: im.dir, contactsDir: contacts, pollMs: 20, ...extra })
  const state = (id: string) => batches.flatMap((b) => b.chats || []).filter((c) => c.id === id).pop()

  beforeAll(() => {
    home = mkdtempSync(join(tmpdir(), 'waffles-im-'))
    im = fakeMessages(join(home, 'Messages'))
    contacts = fakeContacts(join(home, 'AddressBook'), [
      { first: 'Mum', phones: ['07700 900111'] }, // as typed, not as Messages writes it
      { first: 'Sam', last: 'Okafor', emails: ['Sam@Example.com'] },
      { org: 'Dentist', phones: ['+44 20 7946 0000'] },
    ])
    seed(im)
    bridge = make()
    bridge.onMessage((m) => got.push(m))
    bridge.onBatch((b) => { batches.push(b) })
    bridge.start()
  })
  afterAll(async () => { await bridge.stop(); im.close() })

  test('nothing is read until it is switched on', async () => {
    await Bun.sleep(80)
    expect(got).toEqual([])
    expect(await bridge.status()).toMatchObject({ status: 'unlinked', mode: 'local', account: null })
    expect((bridge as any).send).toBeUndefined() // read-only: there is no way to send into Messages
  })

  test('link says what is missing: no Messages database', async () => {
    const none = make({ dataDir: join(home, 'missing') })
    await expect(none.link()).rejects.toMatchObject({ code: 'imessage_not_set_up' })
    expect(none.current().error?.code).toBe('imessage_not_set_up')
  })

  test('a process that may not read other apps says so and touches nothing', async () => {
    const blocked = make({ blocked: { code: 'imessage_needs_app', message: 'Use Waffles for Mac.' } })
    expect(blocked.current()).toMatchObject({ status: 'unlinked', available: false, problem: 'imessage_needs_app' })
    await expect(blocked.link()).rejects.toMatchObject({ code: 'imessage_needs_app' })
    await expect(blocked.unlink()).rejects.toMatchObject({ code: 'imessage_needs_app' })
    expect(blocked.chats()).toEqual([])
  })

  test('link checks access and turns on', async () => {
    expect(await bridge.link()).toMatchObject({ status: 'linked', account: 'me@example.com' })
    expect(await bridge.status()).toMatchObject({ status: 'linked', connected: true, account: 'me@example.com' })
  })

  test('the first import: people and groups, most recent chat first, names from Contacts; codes, tapbacks and system lines left out', async () => {
    await until(() => got.length >= 8, 'first import')
    await until(async () => !(await bridge.status()).importing, 'the import to finish')
    expect(got.every((m) => m.history && m.network === 'imessage')).toBe(true)
    expect(got.map((m) => m.text)).toEqual(['next book?', 'dune', 'hey', 'are you coming sunday?', 'yes!', '[Photo]', 'look https://example.com', 'long ago'])
    const by = (t: string) => got.find((m) => m.text === t)!
    expect(by('are you coming sunday?')).toMatchObject({ chat: { id: `im:${MUM}`, kind: 'dm', title: 'Mum' }, from: `im:${MUM}`, fromMe: false, sender: { name: 'Mum', handle: MUM } })
    expect(by('yes!')).toMatchObject({ chat: { id: `im:${MUM}` }, from: '', fromMe: true })
    expect(by('yes!').sender).toBeUndefined()
    expect(by('hey')).toMatchObject({ chat: { id: `im:${SAM}`, title: 'Sam Okafor' }, sender: { id: `im:${SAM}`, name: 'Sam Okafor' } })
    expect(by('dune')).toMatchObject({ chat: { id: `im:${GROUP}`, kind: 'group', title: 'Book club' }, from: `im:${SAM}` })
    expect(by('next book?').sender).toMatchObject({ id: `im:${PRIYA}`, name: PRIYA }) // not in Contacts: her number
    expect(by('dune').chat.members.map((p) => p.id).sort()).toEqual([`im:${PRIYA}`, `im:${SAM}`].sort())
    expect(by('long ago').chat.title).toBe('+447700900999')
    expect(Math.abs(by('are you coming sunday?').ts - (Date.now() - 2 * DAY))).toBeLessThan(60_000)
    expect(got.some((m) => /code|payment|Loved/.test(m.text || ''))).toBe(false)
    expect(await bridge.status()).toMatchObject({ imported: { messages: 8, chats: 4 }, history: { partial: false } })
  })

  test('a new message arrives, with a reply pointing at what it answers', async () => {
    const before = got.length
    const first = got.find((m) => m.text === 'hey')!
    im.message(SAM, 'you there?', { reply: first.id.slice(3) })
    const m = await until(() => got[before], 'the new message')
    expect(m).toMatchObject({ text: 'you there?', chat: { id: `im:${SAM}` }, replyTo: first.id })
    expect(m.history).toBeUndefined()
  })

  test('unread counts are the Messages app\'s own, and clear when read there', async () => {
    await until(() => state(`im:${SAM}`)?.unread === 1, 'the unread count')
    expect(state(`im:${SAM}`)).toMatchObject({ unread: 1, readThereOnly: true })
    expect(batches.every((b) => b.ownsUnread === true)).toBe(true)
    im.message(SAM, 'hello??')
    await until(() => state(`im:${SAM}`)?.unread === 2, 'the count to go up')
    im.read(SAM)
    await until(() => state(`im:${SAM}`)?.unread === 0, 'read in Messages')
    im.archive(SAM)
    await until(() => state(`im:${SAM}`)?.archived === true, 'archived')
    expect(state('im:60123')).toBeUndefined()
  })

  test('an edit changes the words; an unsend and a delete take the message away', async () => {
    const a = im.message(MUM, 'see you at 6')
    const b = im.message(MUM, 'oops wrong chat')
    const c = im.message(MUM, 'delete me')
    await until(() => got.some((m) => m.text === 'delete me'), 'the three messages')
    await bridge.poll(true) // remembered as they are
    im.edit(a, 'see you at 7')
    await until(() => batches.some((x) => x.updates?.some((m) => m.id === `im:${a}` && m.text === 'see you at 7')), 'the edit')
    im.unsend(b)
    await until(() => batches.some((x) => x.removed?.includes(`im:${b}`)), 'the unsend')
    im.remove(c)
    await until(() => batches.some((x) => x.removed?.includes(`im:${c}`)), 'the delete')
  })

  test('what was not taken is offered again, and nothing comes twice after a restart', async () => {
    await bridge.stop()
    const seen: string[] = []
    let take = false
    const again = make()
    again.onBatch((b) => { if (!take) return false; for (const m of b.messages) seen.push(m.text || ''); return true })
    again.start()
    im.message(MUM, 'while you were out')
    await Bun.sleep(120)
    expect(seen).toEqual([])
    expect((await again.status()).waiting).toBeTruthy()
    take = true
    await until(() => seen.includes('while you were out'), 'the held message')
    await Bun.sleep(80)
    expect(seen).toEqual(['while you were out'])
    expect((await again.status()).waiting).toBeFalsy()
    await again.stop()
  })

  test('chats to choose from, and a chat switched off stays out of an import', async () => {
    const b2 = make({ home: mkdtempSync(join(tmpdir(), 'waffles-im-choice-')) })
    const texts: string[] = []
    b2.onBatch((b) => { for (const m of b.messages) texts.push(m.text || '') })
    b2.setChatFilter((id) => id !== `im:${GROUP}`)
    await b2.link()
    await until(async () => (await b2.status()).imported, 'the import')
    expect(texts).toContain('hey')
    expect(texts).not.toContain('dune')
    const list = b2.chats()
    expect(list.map((c) => c.id).sort()).toEqual([`im:${GROUP}`, `im:${MUM}`, `im:${SAM}`, 'im:+447700900999'].sort())
    expect(list.find((c) => c.id === `im:${GROUP}`)).toMatchObject({ kind: 'group', title: 'Book club', members: 3 })
    expect(list.find((c) => c.id === `im:${MUM}`)).toMatchObject({ kind: 'dm', title: 'Mum', mineAt: expect.any(Number), lastAt: expect.any(Number) })
    // Connected again: its history comes in.
    b2.setChatFilter(() => true)
    expect(await b2.importChats([`im:${GROUP}`])).toEqual({ total: 2 })
    await until(() => texts.includes('dune'), 'the group\'s history')
    await b2.stop()
  })

  test('reimport reads again within bounds; unlink stops and remembers it is off', async () => {
    const b3 = make({ home: mkdtempSync(join(tmpdir(), 'waffles-im-re-')) })
    const texts: string[] = []
    b3.onBatch((b) => { for (const m of b.messages) texts.push(m.text || '') })
    await b3.link()
    await until(async () => (await b3.status()).imported, 'the import')
    texts.length = 0
    await b3.reimport({ days: 30 })
    await until(async () => ((await b3.status()).imported as { kind?: string } | null | undefined)?.kind === 'reimport', 'the reimport')
    expect(texts).toContain('hey')
    expect(texts).not.toContain('long ago')
    expect((await b3.status()).history).toMatchObject({ partial: false }) // everything was read once
    await b3.unlink()
    expect(await b3.status()).toMatchObject({ status: 'unlinked', account: null })
    const after = make({ home: (b3 as any).opts.home })
    after.start()
    await Bun.sleep(60)
    expect((await after.status()).status).toBe('unlinked')
    await after.stop()
  })

  test('inspect: counts only', () => {
    const r = inspectMessages(im.dir) as any
    expect(r).toMatchObject({ readable: true, chats: 6, groups: 1, columns: { date_edited: true } })
    expect(JSON.stringify(r)).not.toContain('sunday')
    expect(inspectMessages(join(home, 'missing'))).toMatchObject({ readable: false })
  })
})

describe('through the node', () => {
  let fake: FakeServer
  let node: WafflesNode
  let im: FakeMessages
  let home: string
  const rpc = (method: string, params: Record<string, unknown> = {}) => node.call(method, params) as Promise<any>

  beforeAll(async () => {
    fake = fakeServer()
    home = mkdtempSync(join(tmpdir(), 'waffles-im-node-'))
    im = fakeMessages(join(home, 'Messages'))
    seed(im)
    saveConfig(home, { server: fake.url, deviceName: 'alice-mac' })
    fake.expectLogin({ id: 'u_alice', name: 'Alice' })
    await login({ home, openUrl: () => {}, say: () => {}, intervalMs: 5 })
    node = await startNode({ home, readingMs: 50, bridges: { whatsapp: false, imessage: { dataDir: im.dir, pollMs: 20 } } })
    await until(() => node.connected, 'node to connect')
  })
  afterAll(async () => { await node?.stop().catch(() => {}); fake.stop(); im.close() })

  test('off until linked; then the chats are in the inbox as copies that can be read and not answered', async () => {
    expect((await rpc('state')).bridges.imessage).toMatchObject({ status: 'unlinked', mode: 'local' })
    expect(await rpc('bridge', { op: 'link', network: 'imessage' })).toMatchObject({ network: 'imessage', status: 'linked' })
    const chat = await until(async () => (await rpc('state')).chats.find((c: any) => c.id === `im:${MUM}`), 'the chat')
    expect(chat).toMatchObject({ transport: 'imessage', kind: 'dm' })
    await until(async () => (await rpc('state')).messages[`im:${MUM}`]?.length >= 4, 'its messages')
    const st = await rpc('bridge', { op: 'status', network: 'imessage' })
    expect(st).toMatchObject({ network: 'imessage', status: 'linked', here: { chats: 4 } })
    await expect(rpc('send', { chat: `im:${MUM}`, text: 'calling in 5' })).rejects.toMatchObject({ code: 'imessage_read_only', message: expect.stringContaining('Reply in the Messages app') })
    expect((await rpc('state')).chats.some((c: any) => c.id === 'im:60123')).toBe(false)
    expect(await rpc('bridge', { op: 'unlink', network: 'imessage' })).toMatchObject({ ok: true, status: 'unlinked' })
  })
})
