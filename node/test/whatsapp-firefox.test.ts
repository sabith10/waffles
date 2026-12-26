// WhatsApp Web in Firefox: photos, reactions and messages without a letter in
// them, from a made-up Firefox store (test/fake-wa-firefox.ts).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BridgeBatch } from '../src/bridges'
import { WhatsAppWebBridge } from '../src/bridges/whatsapp-web'
import { snappyUnframe } from '../src/lib/firefox-cache'
import { FirefoxWaIdb } from '../src/lib/firefox-idb'
import { login } from '../src/login'
import { startNode, type WafflesNode } from '../src/node'
import { saveConfig } from '../src/paths'
import { fakeServer, type FakeServer } from './fake-server'
import { fakeFirefox, frame, snappy } from './fake-wa-firefox'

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
const SAM = '111@lid', ANA = '222@lid', GROUP = '333@g.us'
const now = Math.floor(Date.now() / 1000) - 1000
const jpg = (s: string) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(s)])
const HASH = `${'a+/b'.repeat(10)}abc=`
const STICKER = `${'s/k+'.repeat(10)}abc=`
const webp = Buffer.from('RIFF\0\0\0\0WEBPanimated')
const framed = (b: Buffer) => Buffer.concat([frame(0xff, Buffer.from('sNaPpY')), frame(0, Buffer.concat([Buffer.alloc(4), snappy(b.subarray(0, 6))])), frame(1, Buffer.concat([Buffer.alloc(4), b.subarray(6)]))])

function store(dir: string) {
  const wa = fakeFirefox(dir)
  for (const [id, name] of [[SAM, 'Sam'], [ANA, 'Ana']]) wa.put('contact', id, { id, name })
  wa.put('chat', SAM, { id: SAM, unreadCount: 0, archive: true, muted: false, none: null, unset: undefined, half: 0.5, minus: -1 })
  wa.put('group-metadata', GROUP, { id: GROUP, subject: 'Trip' })
  wa.message({ id: `false_${SAM}_WORDS`, t: now, text: 'nice 😂' })
  wa.message({ id: `false_${SAM}_LAUGH`, t: now + 1, text: '😂😂' })
  wa.message({ id: `true_${SAM}_HUH`, t: now + 2, text: '??' })
  wa.message({ id: `false_${SAM}_FULL`, t: now + 3, type: 'image', thumb: jpg('small'), caption: '🌞', filehash: HASH })
  wa.message({ id: `false_${SAM}_SMALL`, t: now + 4, type: 'image', thumb: jpg('only this'), filehash: 'gone' })
  wa.message({ id: `false_${SAM}_ONCE`, t: now + 5, type: 'image', thumb: jpg('secret'), filehash: HASH, isViewOnce: true })
  wa.message({ id: `false_${SAM}_STICKER`, t: now + 5, type: 'sticker', filehash: STICKER })
  wa.message({ id: `false_${SAM}_OLDSTICKER`, t: now + 5, type: 'sticker', filehash: 'gone' })
  wa.picture(STICKER, framed(webp))
  wa.message({ id: `false_${GROUP}_PLAN_${SAM}`, t: now + 6, text: 'Leaving at nine' })
  wa.picture(HASH, framed(Buffer.from('{"note":"about the same file"}')))
  wa.picture(HASH, framed(jpg('the whole picture')))
  wa.react(`false_${GROUP}_PLAN_${SAM}`, ANA, '👍', 10)
  wa.react(`false_${GROUP}_PLAN_${SAM}`, '999@lid', '👍', 11, true)
  wa.react(`false_${SAM}_WORDS`, SAM, '', 12)
  return wa
}
const linked = (home: string, key: Buffer) => {
  const dir = join(home, 'bridges', 'whatsapp-web'); mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'key.json'), JSON.stringify({ key: key.toString('base64'), bits: 128, importedAt: 1 }))
  return dir
}

test('Snappy in frames: packed and plain chunks; anything cut short or unknown is refused', () => {
  expect(snappyUnframe(framed(jpg('hello'))).equals(jpg('hello'))).toBe(true)
  expect(() => snappyUnframe(framed(jpg('hello')).subarray(0, 30))).toThrow()
  expect(() => snappyUnframe(frame(2, Buffer.alloc(8)))).toThrow()
})

describe('the bridge by itself', () => {
  let home: string, wa: ReturnType<typeof store>, bridge: WhatsAppWebBridge, dir: string
  const got: BridgeBatch[] = []
  let take = true
  const text = (id: string) => got.flatMap((b) => b.messages).find((m) => m.id === `wa:${id}`)?.text
  const reactions = () => got.splice(0).flatMap((b) => b.reactions || [])
  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'waffles-waff-'))
    wa = store(join(home, 'wa')); dir = linked(home, wa.key)
    bridge = new WhatsAppWebBridge({ home, dataDir: join(home, 'wa'), pollMs: 60_000 })
    bridge.onBatch((b) => { if (take) got.push(b); return take })
    await bridge.link(); await bridge.poll()
  })
  afterAll(async () => { await bridge.stop(); wa.close(); try { rmSync(home, { recursive: true, force: true }) } catch {} })

  test('yes, no and nothing are read as such; an archived chat comes across as archived', () => {
    const chat = [...FirefoxWaIdb.open(join(home, 'wa')).records('chat')][0].value
    expect(chat).toStrictEqual({ id: SAM, unreadCount: 0, archive: true, muted: false, none: null, unset: undefined, half: 0.5, minus: -1 })
    expect(got.flatMap((b) => b.chats || []).find((c) => c.id === `wa:${SAM}`)?.archived).toBe(true)
  })
  test('messages that are only an emoji or signs keep them', () => {
    expect(['WORDS', 'LAUGH', 'HUH', 'FULL', 'PLAN'].map(text)).toEqual(['nice 😂', '😂😂', '??', '[Photo] 🌞', 'Leaving at nine'])
  })
  test('reactions: who and what, the owner as themselves; later only what changed, and none when taken back', async () => {
    const plan = { chat: `wa:${GROUP}`, id: 'wa:PLAN' }
    expect(reactions()).toContainEqual({ ...plan, by: { '👍': [`wa:${ANA}`, ''] }, people: [{ id: `wa:${ANA}`, name: 'Ana', handle: undefined }] })
    await bridge.poll(true)
    expect(reactions()).toEqual([])
    wa.react(`false_${GROUP}_PLAN_${SAM}`, ANA, '❤️', 20)
    take = false; await bridge.poll(true); take = true // not taken now: offered again
    await bridge.poll(true)
    expect(reactions()).toMatchObject([{ ...plan, by: { '👍': [''], '❤️': [`wa:${ANA}`] } }])
    wa.unreact(`false_${GROUP}_PLAN_${SAM}`, ANA); wa.unreact(`false_${GROUP}_PLAN_${SAM}`, '999@lid')
    await bridge.poll(true)
    expect(reactions()).toEqual([{ ...plan, by: {}, people: [] }])
  })
  test('photos: the one Firefox kept, else the small preview; never a view-once one, or for another chat', async () => {
    const photo = (id: string, chatId = `wa:${SAM}`) => bridge.photo({ id: `wa:${id}`, chatId })
    expect(await photo('FULL')).toEqual({ data: jpg('the whole picture'), mime: 'image/jpeg' })
    expect(await photo('SMALL')).toEqual({ data: jpg('only this'), mime: 'image/jpeg', preview: true })
    expect(await photo('STICKER')).toEqual({ data: webp, mime: 'image/webp' })
    for (const p of [photo('OLDSTICKER'), photo('ONCE'), photo('WORDS'), photo('NOPE'), photo('FULL', `wa:${ANA}`)]) expect(await p).toBeNull()
    expect(bridge.current().photos).toBe(true)
  })
  test('a store read before emoji-only messages were understood hands them over once', async () => {
    const s = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')); delete s.symbols
    await bridge.stop(); writeFileSync(join(dir, 'state.json'), JSON.stringify(s)); got.length = 0
    bridge = new WhatsAppWebBridge({ home, dataDir: join(home, 'wa'), pollMs: 60_000 })
    bridge.onBatch((b) => { got.push(b); return true })
    await bridge.link(); await bridge.poll(true)
    expect(got.flatMap((b) => b.messages).map((m) => m.text)).toEqual(['😂😂', '??'])
    got.length = 0; await bridge.poll(true)
    expect(got.flatMap((b) => b.messages)).toEqual([])
  })
})

describe('in a node', () => {
  let fake: FakeServer, home: string, node: WafflesNode, wa: ReturnType<typeof store>
  const rpc = (m: string, p: Record<string, unknown> = {}) => node.call(m, p) as Promise<any>
  const message = async (chat: string, id: string) => ((await rpc('messages', { chat, limit: 20 })).messages as any[]).find((m) => m.id === `wa:${id}`)
  beforeAll(async () => {
    fake = fakeServer()
    home = mkdtempSync(join(tmpdir(), 'waffles-waff-node-'))
    wa = store(join(home, 'wa')); linked(home, wa.key)
    saveConfig(home, { server: fake.url, deviceName: 'friend-pc' })
    fake.expectLogin({ id: 'u_friend', name: 'Friend' })
    await login({ home, openUrl: () => {}, say: () => {}, intervalMs: 5 })
    node = await startNode({ home, bridges: { slack: false, teams: false, discord: false, whatsapp: { web: { dataDir: join(home, 'wa'), pollMs: 30 } } } as any })
    await until(() => node.connected, 'node to connect')
    await rpc('bridge', { op: 'link', network: 'whatsapp' })
    await until(() => message(`wa:${GROUP}`, 'PLAN'), 'the chats')
  })
  afterAll(async () => { await node?.stop().catch(() => {}); fake.stop(); wa.close(); try { rmSync(home, { recursive: true, force: true }) } catch {} })

  test('reactions show on the message, change with WhatsApp, and an AI reads them with names', async () => {
    const plan = await until(async () => { const m = await message(`wa:${GROUP}`, 'PLAN'); return m?.reactions?.['👍'] && m }, 'the reactions')
    expect(plan.reactions).toEqual({ '👍': [`wa:${ANA}`, 'u_friend'] })
    expect((await rpc('read', { chat: `wa:${GROUP}` })).messages[0].reactions).toEqual({ '👍': ['Ana', 'Friend (you)'] })
    wa.unreact(`false_${GROUP}_PLAN_${SAM}`, ANA)
    await until(async () => (await message(`wa:${GROUP}`, 'PLAN')).reactions['👍'].length === 1, 'the change')
  })
  test('a photo opens, and an emoji-only message is there', async () => {
    const f = await rpc('fetch_file', { msgId: 'wa:FULL' })
    expect(Buffer.from(f.data, 'base64').equals(jpg('the whole picture'))).toBe(true)
    expect((await rpc('fetch_file', { msgId: 'wa:SMALL' })).preview).toBe(true)
    expect(await rpc('fetch_file', { msgId: 'wa:STICKER' })).toMatchObject({ mime: 'image/webp', name: expect.stringContaining('sticker') })
    await expect(rpc('fetch_file', { msgId: 'wa:OLDSTICKER' })).rejects.toThrow('That sticker')
    expect((await message(`wa:${SAM}`, 'LAUGH')).text).toBe('😂😂')
  })
})
