// The Windows WhatsApp bridge: activity only, from a pretend WhatsApp for
// Windows (test/fake-wa-windows.ts). Who wrote, when, in which chat, unread
// and archive; never words (the real app keeps them encrypted).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createBridges, whatsappMode, type BridgeBatch } from '../src/bridges'
import { normJid, parseMsgKey, TEXT_NOTE, WhatsAppWindowsBridge } from '../src/bridges/whatsapp-windows'
import { login } from '../src/login'
import { startNode, type WafflesNode } from '../src/node'
import { saveConfig } from '../src/paths'
import { fakeServer, type FakeServer } from './fake-server'
import { FAMILY, fakeWhatsAppWindows, ME, msg, MUM, SAM_LID, SAM_PHONE, takeKey } from './fake-wa-windows'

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

describe('reading WhatsApp for Windows', () => {
  test('message keys and jids as WhatsApp Web writes them', () => {
    expect(parseMsgKey('false_447700900111@c.us_3EB0ABC')).toEqual({ fromMe: false, chat: '447700900111@c.us', stanza: '3EB0ABC', participant: null })
    expect(parseMsgKey('true_120363@g.us_ABC_98765@lid')).toEqual({ fromMe: true, chat: '120363@g.us', stanza: 'ABC', participant: '98765@lid' })
    expect(parseMsgKey('nonsense')).toBeNull()
    expect(normJid('447700900111@c.us')).toBe('447700900111@s.whatsapp.net')
    expect(normJid('447700900111:12@c.us')).toBe('447700900111@s.whatsapp.net')
    expect(normJid('98765@lid')).toBe('98765@lid')
  })

  test('on Windows the local bridge is this one; the Mac and Linux are as before', () => {
    const noFirefox = { WAFFLES_FIREFOX_DIR: process.env.WAFFLES_FIREFOX_DIR, WAFFLES_ZAPZAP_DIR: process.env.WAFFLES_ZAPZAP_DIR } // never the real profiles
    expect(whatsappMode({}, noFirefox, 'win32')).toBe('local')
    expect(whatsappMode({}, noFirefox, 'linux')).toBeNull()
    const home = mkdtempSync(join(tmpdir(), 'waffles-waw-mode-'))
    try {
      const b = createBridges({ home, platform: 'win32', whatsapp: { local: { dataDir: join(home, 'nowhere', 'IndexedDB') } } }).get('whatsapp')
      expect(b).toBeInstanceOf(WhatsAppWindowsBridge)
      expect(b!.current!()).toMatchObject({ mode: 'local', readOnly: true, activityOnly: false, note: TEXT_NOTE, status: 'unlinked', available: false })
    } finally { rmSync(home, { recursive: true, force: true }) }
  })

  test('on Windows, Firefox is read when the WhatsApp app has no data here', () => {
    const home = mkdtempSync(join(tmpdir(), 'waffles-waw-ff-'))
    try {
      const env = { LOCALAPPDATA: join(home, 'Local'), APPDATA: join(home, 'Roaming'), HOME: home }
      expect(whatsappMode({}, env, 'win32')).toBe('local') // neither
      const store = join(env.APPDATA, 'Mozilla', 'Firefox', 'Profiles', 'x.default-release', 'storage', 'default', 'https+++web.whatsapp.com')
      mkdirSync(join(store, 'idb'), { recursive: true })
      expect(whatsappMode({}, env, 'win32')).toBe('web') // Firefox only
      const b = createBridges({ home, platform: 'win32', whatsapp: { mode: 'web', web: { dataDir: store } } }).get('whatsapp')
      expect(b!.current!()).toMatchObject({ via: 'firefox', activityOnly: false, available: true })
      const app = join(env.LOCALAPPDATA, 'Packages', '5319275A.WhatsAppDesktop_cv1g1gvanyjgm', 'LocalCache', 'EBWebView', 'Default', 'IndexedDB', 'https_web.whatsapp.com_0.indexeddb.leveldb')
      mkdirSync(app, { recursive: true })
      expect(whatsappMode({}, env, 'win32')).toBe('local') // both: the app
    } finally { rmSync(home, { recursive: true, force: true }) }
  })

  test('on Linux, Firefox is read when it has WhatsApp Web data', () => {
    const home = mkdtempSync(join(tmpdir(), 'waffles-waw-linux-'))
    try {
      const env = { HOME: home, APPDATA: join(home, 'Roaming') }
      expect(whatsappMode({}, env, 'linux')).toBeNull()
      mkdirSync(join(home, '.mozilla', 'firefox', 'x.default', 'storage', 'default', 'https+++web.whatsapp.com', 'idb'), { recursive: true })
      expect(whatsappMode({}, env, 'linux')).toBe('web')
    } finally { rmSync(home, { recursive: true, force: true }) }
  })

  test('not installed, or installed and never signed in: says which', async () => {
    const home = mkdtempSync(join(tmpdir(), 'waffles-waw-none-'))
    try {
      const none = new WhatsAppWindowsBridge({ home, dataDir: join(home, 'nowhere') })
      await expect(none.link()).rejects.toMatchObject({ code: 'wa_not_installed' })
      // A WebView2 folder with IndexedDB but no WhatsApp data in it yet.
      const { writeIndexedDb } = await import('./fixtures/idb-writer')
      const dir = join(home, 'empty')
      writeIndexedDb(join(dir, 'https_web.whatsapp.com_0.indexeddb.leveldb'), [{ id: 1, name: 'wawc', stores: [{ name: 'user', records: [] }] }], { origin: 'https_web.whatsapp.com_0@1' })
      await expect(new WhatsAppWindowsBridge({ home, dataDir: dir }).link()).rejects.toMatchObject({ code: 'wa_not_signed_in' })
    } finally { rmSync(home, { recursive: true, force: true }) }
  })

  test('a message whose value Chromium moved to a blob file is read too', async () => {
    const home = mkdtempSync(join(tmpdir(), 'waffles-waw-blob-'))
    try {
      const { writeIndexedDb } = await import('./fixtures/idb-writer')
      const dir = join(home, 'IndexedDB')
      const now = Math.floor(Date.now() / 1000)
      const big = msg({ chat: MUM, stanza: 'BIG1', type: 'document', t: now - 60 })
      writeIndexedDb(join(dir, 'https_web.whatsapp.com_0.indexeddb.leveldb'), [{ id: 2, name: 'model-storage', stores: [
        { name: 'message', records: [{ key: big.id, value: big, wrap: 'blob' }, { key: msg({ chat: MUM, stanza: 'SMALL1', t: now - 30 }).id, value: msg({ chat: MUM, stanza: 'SMALL1', t: now - 30 }) }] },
        { name: 'chat', records: [] }, { name: 'contact', records: [] }, { name: 'group-metadata', records: [] },
      ] }], { origin: 'https_web.whatsapp.com_0@1' })
      const got: string[] = []
      const b = new WhatsAppWindowsBridge({ home, dataDir: dir, pollMs: 30, takeKey })
      b.onBatch((x) => { for (const m of x.messages) got.push(`${m.id} ${m.text}`); return true })
      await b.link()
      await until(() => got.length >= 2, 'both messages')
      await b.stop()
      expect(got).toEqual(['wa:BIG1 [Document]', 'wa:SMALL1 hello'])
    } finally { rmSync(home, { recursive: true, force: true }) }
  })

  describe('the bridge by itself', () => {
    let root: string
    let wa: ReturnType<typeof fakeWhatsAppWindows>
    let bridge: WhatsAppWindowsBridge
    const batches: BridgeBatch[] = []
    beforeAll(async () => {
      root = mkdtempSync(join(tmpdir(), 'waffles-waw-'))
      wa = fakeWhatsAppWindows(join(root, 'wa'))
      bridge = new WhatsAppWindowsBridge({ home: join(root, 'home'), dataDir: wa.dir, pollMs: 30, takeKey })
      bridge.onBatch((b) => { batches.push(b); return true })
    })
    afterAll(async () => { await bridge.stop(); rmSync(root, { recursive: true, force: true }) })

    test('link: takes the key, reads the owner\'s number, and the first import brings in everything, oldest first, with its words', async () => {
      const r = await bridge.link()
      expect(r).toMatchObject({ status: 'linked', account: `+${ME}` })
      await until(() => batches.some((b) => b.history && b.messages.length), 'the import')
      const history = batches.filter((b) => b.history).flatMap((b) => b.messages)
      // Everything, as on the Mac: the message from 400 days ago too.
      expect(history.map((m) => m.id)).toEqual(['wa:OLD1', 'wa:MUM1', 'wa:MUM2', 'wa:MUM3', 'wa:SAM1', 'wa:FAM1'])
      const [, mum1, mum2, mum3, sam1, fam1] = history
      // DMs: the saved name, the number, @c.us written as on the other bridges.
      expect(mum1).toMatchObject({ chat: { id: 'wa:447700900111@s.whatsapp.net', kind: 'dm', title: 'Mum' }, from: 'wa:447700900111@s.whatsapp.net', fromMe: false, text: 'are you coming on Sunday?', history: true })
      expect(mum1.sender).toEqual({ id: 'wa:447700900111@s.whatsapp.net', name: 'Mum', handle: '+447700900111' })
      expect(mum1.ts).toBe((wa.now - 3 * 86400) * 1000)
      expect(mum2).toMatchObject({ fromMe: true, from: '', replyTo: 'wa:MUM1', text: 'yes, at two' })
      expect(mum3.text).toBe('[Photo] the garden') // a caption
      // Someone known by a lid: their own name, and the number WhatsApp has for them.
      expect(sam1).toMatchObject({ chat: { id: `wa:${SAM_LID}`, title: 'Sam' }, text: '[Voice message]', sender: { name: 'Sam', handle: `+${SAM_PHONE}` } })
      // Groups: the group's name, and who in it wrote.
      expect(fam1).toMatchObject({ chat: { id: `wa:${FAMILY}`, kind: 'group', title: 'Family' }, from: `wa:${SAM_LID}`, sender: { name: 'Sam' } })
      // Never the encrypted field itself, nor the key.
      expect(JSON.stringify(batches)).not.toContain('_data')
      expect(JSON.stringify(batches)).not.toContain('msgRowOpaqueData')
    })

    test('WhatsApp\'s own unread counts and archive flags come across; channels don\'t', async () => {
      await until(() => batches.some((b) => b.chats?.length), 'chat states')
      const chats = batches.flatMap((b) => b.chats || [])
      expect(chats).toContainEqual({ id: 'wa:447700900111@s.whatsapp.net', unread: 1, archived: false })
      expect(chats).toContainEqual({ id: `wa:${SAM_LID}`, unread: 0, archived: true })
      expect(chats).toContainEqual({ id: `wa:${FAMILY}`, unread: 1, archived: false }) // -1: marked as unread
      expect(chats.some((c) => c.id.includes('newsletter'))).toBe(false)
      expect(batches.every((b) => b.ownsUnread)).toBe(true)
    })

    test('status: linked, local, read-only, with text', () => {
      expect(bridge.current()).toMatchObject({ status: 'linked', mode: 'local', readOnly: true, activityOnly: false, note: TEXT_NOTE, account: `+${ME}`, connected: true, imported: { messages: 6, chats: 3 } })
    })

    test('a new message is a new arrival; a message re-written later (a tick) or an old one turning up is history; deleted for everyone is removed', async () => {
      const seen = batches.length
      wa.put('message', msg({ chat: MUM, stanza: 'MUM4', t: wa.now + 5 }).id, msg({ chat: MUM, stanza: 'MUM4', t: wa.now + 5 }))
      const fresh = await until(() => batches.slice(seen).flatMap((b) => b.messages).find((m) => m.id === 'wa:MUM4'), 'the new message')
      expect(fresh.history).toBeUndefined()
      expect(fresh.text).toBe('hello')
      const n = batches.length
      // The same old message written again (its tick changed): history, never a new arrival.
      wa.put('message', msg({ chat: MUM, stanza: 'MUM1', t: wa.now - 3 * 86400 }).id, { ...msg({ chat: MUM, stanza: 'MUM1', t: wa.now - 3 * 86400 }), ack: 3 })
      const again = await until(() => batches.slice(n).flatMap((b) => b.messages).find((m) => m.id === 'wa:MUM1'), 'the re-written message')
      expect(again.history).toBe(true)
      // Deleted for everyone: WhatsApp rewrites it as `revoked`.
      const r = batches.length
      wa.put('message', msg({ chat: MUM, stanza: 'MUM3', t: wa.now - 2 * 86400 }).id, { ...msg({ chat: MUM, stanza: 'MUM3', t: wa.now - 2 * 86400 }), type: 'revoked' })
      await until(() => batches.slice(r).some((b) => b.removed?.includes('wa:MUM3')), 'the deletion')
      // Deleted "for me": the record itself goes.
      const d = batches.length
      wa.put('message', msg({ chat: MUM, stanza: 'MUM2', fromMe: true, t: wa.now - 3 * 86400 + 60 }).id, null, { deleted: true })
      await until(() => batches.slice(d).some((b) => b.removed?.includes('wa:MUM2')), 'the record deleted')
    })

    test('read on the phone, read here: a changed unread count comes across by itself', async () => {
      const n = batches.length
      wa.put('chat', MUM, { id: MUM, t: wa.now + 5, unreadCount: 0, archive: false })
      await until(() => batches.slice(n).flatMap((b) => b.chats || []).find((c) => c.id === 'wa:447700900111@s.whatsapp.net' && c.unread === 0), 'the read chat')
    })

    test('it can\'t send: replies happen in WhatsApp itself', async () => {
      expect((bridge as any).send).toBeUndefined()
    })
  })

  describe('in a node', () => {
    let fake: FakeServer
    let home: string
    let node: WafflesNode
    let wa: ReturnType<typeof fakeWhatsAppWindows>
    const rpc = (m: string, p: Record<string, unknown> = {}) => node.call(m, p) as Promise<any>
    beforeAll(async () => {
      fake = fakeServer()
      home = mkdtempSync(join(tmpdir(), 'waffles-waw-node-'))
      wa = fakeWhatsAppWindows(join(home, 'wa'))
      saveConfig(home, { server: fake.url, deviceName: 'friend-pc' })
      fake.expectLogin({ id: 'u_friend', name: 'Friend' })
      await login({ home, openUrl: () => {}, say: () => {}, intervalMs: 5 })
      node = await startNode({ home, readingMs: 50, bridges: { platform: 'win32', whatsapp: { mode: 'local', local: { dataDir: wa.dir, pollMs: 30, takeKey } as any } } })
      await until(() => node.connected, 'node to connect')
    })
    afterAll(async () => {
      await node?.stop().catch(() => {})
      fake.stop()
      try { rmSync(home, { recursive: true, force: true }) } catch {} // Windows: a file the stopped node had open may linger a moment
    })

    test('nothing is read until it is connected; then the chats come in with their words and WhatsApp\'s unread counts', async () => {
      // Connecting restarts the person's WhatsApp to take its key, so it never happens by itself.
      await Bun.sleep(150)
      const before = await rpc('state')
      expect(before.bridges.whatsapp).toMatchObject({ status: 'unlinked', available: true })
      expect(before.chats.some((c: any) => c.transport === 'whatsapp')).toBe(false)
      expect(await rpc('bridge', { op: 'link', network: 'whatsapp' })).toMatchObject({ status: 'linked' })
      const st = await until(async () => { const s = await rpc('state'); return s.chats.some((c: any) => c.id === `wa:${FAMILY}`) && s }, 'WhatsApp chats in the node')
      expect(st.bridges.whatsapp).toMatchObject({ status: 'linked', mode: 'local', activityOnly: false, note: TEXT_NOTE, readOnly: true })
      const fam = st.chats.find((c: any) => c.id === `wa:${FAMILY}`)
      expect(fam).toMatchObject({ kind: 'group', title: 'Family', transport: 'whatsapp' })
      const mum = await until(async () => { const s = await rpc('state'); const c = s.chats.find((x: any) => x.id === 'wa:447700900111@s.whatsapp.net'); return c?.unread?.u_friend === 1 && c }, 'Mum unread as WhatsApp has it')
      expect(mum.title).toBe('Mum')
      const read = await rpc('read', { chat: 'wa:447700900111@s.whatsapp.net' })
      expect(read.messages.map((m: any) => m.text)).toEqual(['hello', 'are you coming on Sunday?', 'yes, at two', '[Photo] the garden']) // the first from 400 days ago
    })

    test('a message whose words come later gets them', async () => {
      const text = async () => ((await rpc('messages', { chat: 'wa:447700900111@s.whatsapp.net', limit: 5 })).messages as any[]).find((m) => m.id === 'wa:BLANK')?.text
      const v = msg({ chat: MUM, stanza: 'BLANK', fromMe: true, t: wa.now + 1, words: 'on my way' })
      wa.put('message', v.id, { ...v, msgRowOpaqueData: undefined })
      await until(async () => (await text()) === '[Message]', 'the message without its words')
      wa.put('message', v.id, v)
      await until(async () => (await text()) === 'on my way', 'its words')
    })

    // After signing in again WhatsApp fetches its old messages from the phone, thousands at a time.
    test('old messages that turn up late reload the window once; a new one among them still arrives by itself', async () => {
      const events: any[] = []
      const off = node.subscribe((e: any) => events.push(e))
      const put = (o: Parameters<typeof msg>[0]) => { const v = msg(o); wa.put('message', v.id, v) }
      const old = (i: number) => ({ chat: i % 2 ? FAMILY : MUM, stanza: `LATE${i}`, t: wa.now - 200 * 86400 + i, words: `old ${i}`, ...(i % 2 ? { participant: SAM_LID } : {}) })
      const has = async (chat: string, text: string) => ((await rpc('messages', { chat, limit: 100 })).messages as any[]).some((m) => m.text === text)
      for (let i = 0; i < 300; i++) {
        put(old(i))
        if (i === 150) put({ chat: MUM, stanza: 'NOW1', t: wa.now + 5, words: 'are you up?' })
      }
      await until(() => has('wa:447700900111@s.whatsapp.net', 'are you up?'), 'the new message')
      await until(() => events.some((e) => e.type === 'resync'), 'the reload')
      expect(events.filter((e) => e.type === 'message').map((e) => e.message.text)).toEqual(['are you up?'])
      expect(events.filter((e) => e.type === 'resync')).toHaveLength(1)
      expect(events.length).toBeLessThan(10)
      expect(await has('wa:447700900111@s.whatsapp.net', 'old 298')).toBe(true) // the old ones are in as well
      expect(await has(`wa:${FAMILY}`, 'old 299')).toBe(true)
      // The import is over, but an agent is told that old messages are still turning up.
      expect((await rpc('inbox')).notices.join()).toContain('still fetching older messages')
      expect((await rpc('read', { chat: `wa:${FAMILY}` })).notices.join()).toContain('still fetching older messages')

      // Written again (a tick): known already, so nothing more is said about them.
      events.length = 0
      for (let i = 0; i < 300; i++) put(old(i))
      put({ chat: MUM, stanza: 'NOW2', t: wa.now + 10, words: 'hello?' })
      await until(() => events.some((e) => e.type === 'message'), 'the next new message')
      expect(events.filter((e) => e.type === 'message').map((e) => e.message.text)).toEqual(['hello?'])
      off()
    })
  })
})
