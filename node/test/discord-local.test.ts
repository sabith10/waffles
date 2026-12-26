// The local Discord bridge against a pretend Discord data folder: Chromium
// HTTP-cache files written by test/fixtures/discord-cache-writer.ts with
// made-up people, servers and messages. Never the real Discord folder
// (test/setup.ts points WAFFLES_DISCORD_DIR nowhere).

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createBridges, notSetUp } from '../src/bridges'
import type { BridgeBatch } from '../src/bridges'
import { discordDirs, findDiscordCaches, kindOf, readKey, urlOfKey, DiscordCache } from '../src/bridges/discord-cache'
import { buildModel, discordText, DiscordLocalBridge, inspectDiscordCache } from '../src/bridges/discord-local'
import { matchChat } from '../src/overlay'
import { login } from '../src/login'
import { startNode, type WafflesNode } from '../src/node'
import { saveConfig } from '../src/paths'
import { fakeServer, type FakeServer } from './fake-server'
import { blockfileCache, cacheFile, sid, type CacheSpec } from './fixtures/discord-cache-writer'
import { BlockfileReader, isBlockfileCache } from '../src/bridges/blockfile-cache'

delete process.env.WAFFLES_SERVER
delete process.env.WAFFLES_AGENT

const API = 'https://discord.com/api/v9'
const ME = sid(1), SAM = sid(2), ALEX = sid(3), JO = sid(4)
const DM = sid(100), GDM = sid(101), GENERAL = sid(102), MENTIONED = sid(103)
const GUILD = sid(200), OTHER_GUILD = sid(201)
const DAY = 86400_000
const iso = (daysAgo: number, plus = 0) => new Date(Date.now() - daysAgo * DAY + plus).toISOString()
const user = (id: string, name: string) => ({ id, username: name.toLowerCase().replace(/\s/g, ''), global_name: name, avatar: null, discriminator: '0' })
const U = { me: user(ME, 'Pat Doe'), sam: user(SAM, 'Sam Lee'), alex: user(ALEX, 'Alex Kim'), jo: user(JO, 'Jo Park') }
let n = 1000
const msg = (channel: string, author: Record<string, unknown>, content: string, ts: string, extra: Record<string, unknown> = {}) => ({ id: sid(++n), type: 0, channel_id: channel, author, content, timestamp: ts, edited_timestamp: null, attachments: [], embeds: [], mentions: [], mention_roles: [], pinned: false, mention_everyone: false, tts: false, flags: 0, components: [], ...extra })

async function until<T>(fn: () => T | Promise<T>, what = 'condition', ms = 8000): Promise<NonNullable<T>> {
  const end = Date.now() + ms
  for (;;) {
    let v: T | undefined
    try { v = await fn() } catch {}
    if (v) return v as NonNullable<T>
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await Bun.sleep(15)
  }
}

const dmMsgs = [
  msg(DM, U.sam, `hey <@${ME}>, plan is in <#${GENERAL}> <:wave:123>`, iso(3), { mentions: [U.me] }),
  msg(DM, U.me, 'thanks!', iso(2)),
]
const dmReply = msg(DM, U.sam, 'did you read it?', iso(1), { type: 19, message_reference: { channel_id: DM, message_id: dmMsgs[0].id } })
const gdmMsgs = [
  msg(GDM, U.sam, 'Trip', iso(5), { type: 4 }),
  msg(GDM, U.alex, 'photos', iso(5, 1000), { attachments: [{ id: sid(9), filename: 'beach.jpg', content_type: 'image/jpeg', url: 'https://cdn.example/beach.jpg' }] }),
  msg(GDM, U.jo, 'nice', iso(4)),
]
const genMsgs = [
  msg(GENERAL, U.alex, 'Launch at 9', iso(6), { message_reference: { channel_id: GENERAL, guild_id: GUILD, message_id: sid(5) } }),
  msg(GENERAL, U.me, 'ok', iso(6, 5000)),
]
const mention = msg(MENTIONED, U.jo, `<@${ME}> can you look?`, iso(7), { mentions: [U.me], mention_roles: [sid(7)] })

// The seed's responses (some never read: other services' tokens, anything off the list, a failed fetch).
const seedSpecs = (): CacheSpec[] => [
  { url: `${API}/channels/${DM}/messages?limit=50`, body: [...dmMsgs].reverse() },
  { url: `${API}/channels/${GDM}/messages?limit=50`, body: [...gdmMsgs].reverse() },
  { url: `${API}/channels/${GENERAL}/messages?limit=50`, body: [...genMsgs].reverse(), gzip: false },
  { url: `${API}/users/@me/mentions?limit=25`, body: [mention] },
  { url: `${API}/users/@me`, body: { ...U.me, email: 'pat@example.com', phone: '+15550000000' } },
  { url: `${API}/invites/abcDEF12?with_counts=true`, body: { code: 'abcDEF12', guild: { id: GUILD, name: 'Contoso' }, channel: { id: GENERAL, name: 'general', type: 0 } } },
  { url: `${API}/guilds/${OTHER_GUILD}/profile`, body: { id: OTHER_GUILD, name: 'Northwind' } },
  { url: `${API}/users/@me/connections/spotify/x/access-token`, body: { access_token: 'SECRET-NEVER-READ' } },
  { url: `${API}/users/@me/billing/subscriptions`, body: [{ id: 'x' }] },
  { url: `${API}/channels/${sid(999)}/messages?limit=50`, body: { message: 'Missing Access' }, status: 403 },
]
function seed(dir: string) {
  seedSpecs().forEach((spec, i) => cacheFile(dir, `a00000000000000${(i + 1).toString(16)}`, spec))
}

describe('the cache files', () => {
  test('keys, kinds, and which responses are ever decoded', () => {
    const dir = mkdtempSync(join(tmpdir(), 'waffles-dc-'))
    seed(dir)
    const f = join(dir, 'Cache', 'Cache_Data', 'a000000000000001_0')
    expect(urlOfKey(readKey(f)!)).toBe(`${API}/channels/${DM}/messages?limit=50`)
    expect(kindOf(`${API}/channels/${DM}/messages?limit=50&before=1`)).toBe('messages')
    expect(kindOf(`${API}/users/@me`)).toBe('me')
    expect(kindOf(`${API}/users/@me/connections/spotify/x/access-token`)).toBeNull()
    expect(kindOf(`${API}/oauth2/authorize?client_id=1`)).toBeNull()
    expect(kindOf('https://cdn.discordapp.com/attachments/1/2/a.png')).toBeNull()
    const c = new DiscordCache(dir)
    const { entries } = c.scan()
    expect(entries.map((e) => e.kind).sort()).toEqual(['guild', 'invite', 'me', 'mentions', 'messages', 'messages', 'messages', 'messages'])
    // Nothing else is opened past its key.
    expect(entries.some((e) => /access-token|billing/.test(e.url || ''))).toBe(false)
    const second = c.scan()
    expect(second.changed).toHaveLength(0)
  })

  test('where the Discord apps keep their data', () => {
    expect(discordDirs({ WAFFLES_DISCORD_DIR: '/a,/b' })).toEqual(['/a', '/b'])
    expect(discordDirs({}, 'darwin')[0]).toMatch(/Library\/Application Support\/discord$/)
    expect(discordDirs({ APPDATA: 'C:\\Users\\p\\AppData\\Roaming' }, 'win32')[0]).toContain('discord')
    expect(discordDirs({}, 'linux').some((d) => d.includes('com.discordapp.Discord'))).toBe(true)
    expect(discordDirs({}, 'linux').some((d) => d.includes('/snap/discord/'))).toBe(true)
    // Vesktop keeps the same cache under sessionData, on every platform (and as a Flatpak on Linux).
    for (const p of ['darwin', 'win32', 'linux']) expect(discordDirs({}, p).some((d) => /vesktop[\\/]sessionData$/.test(d))).toBe(true)
    expect(discordDirs({}, 'linux').some((d) => d.includes('dev.vencord.Vesktop'))).toBe(true)
    expect(discordDirs({}, 'linux')[0]).toMatch(/discord$/)
    const dir = mkdtempSync(join(tmpdir(), 'waffles-dc-'))
    seed(dir)
    expect(findDiscordCaches({ WAFFLES_DISCORD_DIR: `${dir},/nowhere` })).toEqual([dir])
  })
})

describe('Windows: the blockfile cache', () => {
  // Chromium on Windows keeps the same responses in index + data_N + f_XXXXXX.
  const modelOf = (dir: string) => {
    const c = new DiscordCache(dir)
    return buildModel(c.scan().entries.map((e) => ({ e, j: c.json(e) })).filter((x) => x.j).map((x) => ({ kind: x.e.kind!, value: x.j!.value, date: x.j!.date, url: x.e.url })))
  }
  const summary = (m: ReturnType<typeof buildModel>) => ({ me: m.me, chats: m.chats.map((c) => [c.id, c.kind, c.title, c.messages.length]).sort() })

  test('reads the same chats as the simple cache, through every kind of address', () => {
    const simple = mkdtempSync(join(tmpdir(), 'waffles-dc-'))
    seed(simple)
    const block = mkdtempSync(join(tmpdir(), 'waffles-dcb-'))
    // A long key (kept outside the entry) and a big body (in its own f_ file) too.
    const many = Array.from({ length: 300 }, (_, i) => msg(DM, U.sam, `older ${i} ${'x'.repeat(60)}`, iso(30, i)))
    const extra: CacheSpec[] = [{ url: `${API}/channels/${DM}/messages?limit=50&before=${sid(5)}&${'pad=1&'.repeat(30)}x=1`, body: many, gzip: false }]
    const dir = blockfileCache(block, [...seedSpecs(), ...extra])
    expect(isBlockfileCache(dir)).toBe(true)
    expect(isBlockfileCache(join(simple, 'Cache', 'Cache_Data'))).toBe(false)
    expect(readdirSync(dir).some((n) => /^f_0+1$/.test(n))).toBe(true)
    const r = new BlockfileReader(dir)
    expect(r.entries().some((e) => e.key.length > 160)).toBe(true)
    const a = summary(modelOf(simple)), b = summary(modelOf(block))
    expect(b.me).toBe(a.me)
    expect(b.chats.filter((c) => c[0] !== DM)).toEqual(a.chats.filter((c) => c[0] !== DM))
    const dmA = a.chats.find((c) => c[0] === DM)!, dmB = b.chats.find((c) => c[0] === DM)!
    expect(dmB[3]).toBe((dmA[3] as number) + 300)
  })

  test('chained buckets, evicted entries, a second look sees no change, and tokens stay unread', () => {
    const block = mkdtempSync(join(tmpdir(), 'waffles-dcb-'))
    const specs = seedSpecs()
    blockfileCache(block, specs, { collide: true, evicted: [1] })
    const c = new DiscordCache(block)
    const { entries } = c.scan()
    // The group DM's page (index 1) was evicted: gone. The rest come through one chain.
    expect(entries.map((e) => e.kind).sort()).toEqual(['guild', 'invite', 'me', 'mentions', 'messages', 'messages', 'messages'])
    expect(entries.some((e) => /access-token|billing/.test(e.url || ''))).toBe(false)
    expect(c.scan().changed).toHaveLength(0)
    // Rewritten with a newer fetch: that shows as changed.
    blockfileCache(block, specs, { collide: true, evicted: [1], created: Date.now() + 60_000 })
    expect(c.scan().changed.length).toBe(7)
  })

  test('a damaged folder reads as empty, never throws', () => {
    const block = mkdtempSync(join(tmpdir(), 'waffles-dcb-'))
    const dir = blockfileCache(block, seedSpecs())
    writeFileSync(join(dir, 'data_1'), Buffer.alloc(100))
    expect(new DiscordCache(block).scan().entries).toHaveLength(0)
    writeFileSync(join(dir, 'index'), Buffer.from([0xc3, 0xca, 0x03, 0xc1]))
    expect(() => new DiscordCache(block).scan()).not.toThrow()
  })
})

describe('the model', () => {
  const dir = mkdtempSync(join(tmpdir(), 'waffles-dc-'))
  seed(dir)
  const c = new DiscordCache(dir)
  const items = c.scan().entries.map((e) => ({ e, j: c.json(e) })).filter((x) => x.j).map((x) => ({ kind: x.e.kind!, value: x.j!.value, date: x.j!.date, url: x.e.url }))
  const m = buildModel(items)
  const chat = (id: string) => m.chats.find((x) => x.id === id)!

  test('DMs, group DMs and server channels, named', () => {
    expect(m.me).toBe(ME)
    expect(chat(DM)).toMatchObject({ kind: 'dm', title: 'Sam Lee' })
    expect(chat(DM).members.map((p) => p.id)).toEqual([`dc:${SAM}`])
    expect(chat(GDM)).toMatchObject({ kind: 'group', title: 'Trip' })
    expect(chat(GENERAL)).toMatchObject({ kind: 'channel', title: 'Contoso › #general' })
    expect(chat(MENTIONED)).toMatchObject({ kind: 'channel', title: 'Discord channel' })
    expect(m.chats.find((x) => x.id === sid(999))).toBeUndefined()
  })

  test('text: mentions and channels by name, emoji, files', () => {
    const names = { person: (id: string) => m.people.get(id) || null, channel: (id: string) => (id === GENERAL ? 'general' : null) }
    expect(discordText(dmMsgs[0], names)).toBe('hey @Pat Doe, plan is in #general :wave:')
    expect(discordText(gdmMsgs[1], names)).toBe('photos\n[Photo: beach.jpg]')
    expect(discordText({ content: '', embeds: [{ title: 'A link', description: 'about it' }] }, names)).toBe('A link: about it')
  })

  test('inspect gives counts only: no words, names or ids', () => {
    const out = inspectDiscordCache(dir)
    expect(out.chats).toMatchObject({ total: 4, dm: 1, group: 1, channel: 2 })
    expect(out.messages.total).toBe(8)
    const text = JSON.stringify(out)
    for (const leak of ['Sam', 'Contoso', 'general', 'thanks', ME, DM, 'pat@example.com', 'SECRET']) expect(text).not.toContain(leak)
  })
})

// The bug of 19 Dec: three channels of one server, each read from its own
// page of messages, were all titled "Discord channel" (a page of messages names
// neither its channel nor its server), so the channel open in Discord
// ("#general | Fabrikam Labs - Discord") matched none of them.
describe('server channels: names from what else the cache holds', () => {
  const G = sid(300), CH_GENERAL = sid(301), CH_DEV = sid(302), CH_RANDOM = sid(303), CH_IDEAS = sid(304), THREAD = sid(305), CH_PLAIN = sid(306)
  const G2 = sid(310)
  const pageOf = (ch: string, ...ms: Record<string, unknown>[]) => ms.map((x) => ({ ...x, channel_id: ch }))
  function seedServer(dir: string, { names = true } = {}) {
    // Three channels the app opened: plain message pages, nothing in them names the channel or server.
    cacheFile(dir, 'b000000000000001', { url: `${API}/channels/${CH_GENERAL}/messages?limit=50`, body: pageOf(CH_GENERAL, msg(CH_GENERAL, U.sam, 'standup in 5', iso(2), { mention_roles: [sid(8)] }), msg(CH_GENERAL, U.alex, 'ok', iso(2, 1000))) })
    cacheFile(dir, 'b000000000000002', { url: `${API}/channels/${CH_DEV}/messages?limit=50`, body: pageOf(CH_DEV, msg(CH_DEV, U.jo, 'build is green', iso(3), { mention_roles: [sid(8)] })) })
    cacheFile(dir, 'b000000000000003', { url: `${API}/channels/${CH_RANDOM}/messages?limit=50`, body: pageOf(CH_RANDOM, msg(CH_RANDOM, U.sam, 'lunch?', iso(4), { mention_roles: [sid(8)] })) })
    cacheFile(dir, 'b000000000000004', { url: `${API}/channels/${CH_IDEAS}/messages?limit=50`, body: pageOf(CH_IDEAS, msg(CH_IDEAS, U.jo, 'see the thread', iso(5), { mention_roles: [sid(8)] })) })
    cacheFile(dir, 'b000000000000009', { url: `${API}/channels/${CH_PLAIN}/messages?limit=50`, body: pageOf(CH_PLAIN, msg(CH_PLAIN, U.alex, 'pinned the doc', iso(6), { mention_roles: [sid(8)] })) })
    if (!names) return
    // What names them: the server's channel list, one channel object, a server search, a thread, the server list.
    cacheFile(dir, 'b000000000000005', { url: `${API}/guilds/${G}/channels`, body: [{ id: sid(399), type: 4, name: 'Text', guild_id: G }, { id: CH_GENERAL, type: 0, name: 'general', parent_id: sid(399) }, { id: CH_DEV, type: 0, name: 'dev' }] })
    cacheFile(dir, 'b000000000000006', { url: `${API}/channels/${CH_RANDOM}`, body: { id: CH_RANDOM, type: 0, name: 'random', guild_id: G } })
    cacheFile(dir, 'b000000000000007', { url: `${API}/users/%40me/guilds`, body: [{ id: G, name: 'Fabrikam Labs' }, { id: G2, name: 'Tailspin' }] })
    cacheFile(dir, 'b000000000000008', { url: `${API}/channels/${CH_IDEAS}/threads/search?archived=true`, body: { threads: [{ id: THREAD, type: 11, name: 'roadmap', parent_id: CH_IDEAS, guild_id: G2 }], first_messages: [] } })
    cacheFile(dir, 'b00000000000000a', { url: `${API}/guilds/${G2}/messages/search?content=doc`, body: { total_results: 1, messages: [[msg(CH_PLAIN, U.alex, 'pinned the doc', iso(6))]], threads: [] } })
  }
  const modelOf = (dir: string) => {
    const c = new DiscordCache(dir)
    return buildModel(c.scan().entries.map((e) => ({ e, j: c.json(e) })).filter((x) => x.j).map((x) => ({ kind: x.e.kind!, value: x.j!.value, date: x.j!.date, url: x.e.url })))
  }

  test('without anything naming them: the placeholder (what the founder\'s Mac showed)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'waffles-dc-'))
    seedServer(dir, { names: false })
    const m = modelOf(dir)
    expect([CH_GENERAL, CH_DEV, CH_RANDOM, CH_PLAIN].map((id) => m.chats.find((x) => x.id === id)?.title)).toEqual(['Discord channel', 'Discord channel', 'Discord channel', 'Discord channel'])
    const chats = m.chats.map((c) => ({ id: `dc:${c.id}`, title: c.title, transport: 'discord', kind: 'group' }))
    expect(matchChat('discord', { title: '#general | Fabrikam Labs - Discord' }, chats)).toBeNull()
  })

  test('each channel gets its server and name, and the open one is matched', () => {
    const dir = mkdtempSync(join(tmpdir(), 'waffles-dc-'))
    seedServer(dir)
    const m = modelOf(dir)
    const title = (id: string) => m.chats.find((x) => x.id === id)?.title
    expect(title(CH_GENERAL)).toBe('Fabrikam Labs › #general')
    expect(title(CH_DEV)).toBe('Fabrikam Labs › #dev')
    expect(title(CH_RANDOM)).toBe('Fabrikam Labs › #random')
    // A thread's server is its parent's; a server search's results are that server's.
    expect(title(CH_IDEAS)).toBe('Tailspin › Discord channel')
    expect(title(CH_PLAIN)).toBe('Tailspin › Discord channel')
    for (const id of [CH_GENERAL, CH_DEV, CH_RANDOM, CH_IDEAS, CH_PLAIN]) expect(m.chats.find((x) => x.id === id)?.kind).toBe('channel')
    const chats = m.chats.map((c) => ({ id: `dc:${c.id}`, title: c.title, transport: 'discord', kind: 'group' }))
    expect(matchChat('discord', { title: '#general | Fabrikam Labs - Discord' }, chats)?.chat.id).toBe(`dc:${CH_GENERAL}`)
    expect(matchChat('discord', { title: 'Discord | #dev | Fabrikam Labs' }, chats)?.chat.id).toBe(`dc:${CH_DEV}`)
    expect(matchChat('discord', { title: '(2) #random | Fabrikam Labs - Discord' }, chats)?.chat.id).toBe(`dc:${CH_RANDOM}`)
  })

  test('a reply that points at another channel names that channel\'s server', () => {
    const OTHER = sid(320)
    const m = buildModel([
      { kind: 'messages', value: [msg(CH_DEV, U.sam, 'as said there', iso(1), { type: 19, message_reference: { channel_id: OTHER, guild_id: G, message_id: sid(321) } })], date: Date.now() },
      { kind: 'messages', value: [msg(OTHER, U.jo, 'the plan', iso(2))], date: Date.now() },
      { kind: 'guild', value: { id: G, name: 'Fabrikam Labs' }, date: Date.now(), url: `${API}/guilds/${G}` },
    ])
    expect(m.chats.find((x) => x.id === OTHER)?.title).toBe('Fabrikam Labs › Discord channel')
  })

  test('the new responses are on the allow-list; tokens still are not', () => {
    expect(kindOf(`${API}/guilds/${G}/channels`)).toBe('channels')
    expect(kindOf(`${API}/channels/${G}`)).toBe('channel')
    expect(kindOf(`${API}/guilds/${G}`)).toBe('guild')
    expect(kindOf(`${API}/users/@me/guilds`)).toBe('guilds')
    expect(kindOf(`${API}/users/%40me/channels`)).toBe('channels')
    expect(kindOf(`${API}/channels/${G}/messages?limit=50`)).toBe('messages')
    expect(kindOf(`${API}/channels/${G}/webhooks`)).toBeNull()
    expect(kindOf(`${API}/users/@me/connections/spotify/x/access-token`)).toBeNull()
  })
})

describe('the local bridge', () => {
  test('reads nothing until linked; then the history, then what the app fetches next; never sends', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'waffles-dc-'))
    seed(dir)
    const home = mkdtempSync(join(tmpdir(), 'waffles-dc-home-'))
    const b = new DiscordLocalBridge({ home, dirs: [dir], pollMs: 20, appRunning: () => true })
    const got: BridgeBatch[] = []
    b.onBatch((x) => { got.push(x); return true })
    b.start()
    await Bun.sleep(80)
    expect(got.filter((x) => x.messages.length)).toHaveLength(0)
    expect(b.current()).toMatchObject({ network: 'discord', status: 'unlinked', mode: 'local', readOnly: true, available: true })

    expect(await b.link()).toMatchObject({ status: 'linked', account: ME, accountName: 'Pat Doe' })
    const first = await until(() => got.filter((x) => x.messages.length).flatMap((x) => x.messages).length >= 7 ? got : null, 'the first read')
    const all = first.flatMap((x) => x.messages)
    expect(all.every((x) => x.history)).toBe(true)
    // The rename notice is not a message; everything else is.
    expect(all.map((x) => x.text)).not.toContain('Trip')
    const reply = all.find((x) => x.text === 'thanks!')!
    expect(reply).toMatchObject({ fromMe: true, from: '', chat: { id: `dc:${DM}`, kind: 'dm', title: 'Sam Lee' } })
    expect(all.find((x) => x.text === 'nice')).toMatchObject({ sender: { id: `dc:${JO}`, name: 'Jo Park' }, chat: { kind: 'group', title: 'Trip' } })
    await until(() => b.current().imported, 'the import record')
    expect(b.current().cache).toMatchObject({ dms: 1, groups: 1, channels: 2 })

    // The app opens the DM again: one new message, and an edit.
    got.length = 0
    const edited = { ...dmMsgs[1], content: 'thanks!!', edited_timestamp: new Date().toISOString() }
    cacheFile(dir, 'a000000000000001', { url: `${API}/channels/${DM}/messages?limit=50`, body: [dmReply, edited, dmMsgs[0]] })
    const next = await until(() => (got.some((x) => x.messages.length || x.updates?.length) ? got : null), 'the next read')
    const fresh = next.flatMap((x) => x.messages)
    expect(fresh.map((x) => x.text)).toEqual(['did you read it?'])
    expect(fresh[0]).toMatchObject({ replyTo: `dc:${DM}/${dmMsgs[0].id}` })
    expect(fresh[0].history).toBeFalsy()
    expect(next.flatMap((x) => x.updates || []).map((x) => x.text)).toEqual(['thanks!!'])

    expect((b as any).send).toBeUndefined() // read-only: nothing can send into Discord
    await b.unlink()
    expect(b.current()).toMatchObject({ status: 'unlinked' })
    expect(JSON.parse(readFileSync(join(home, 'bridges', 'discord-local', 'state.json'), 'utf8'))).toEqual({ enabled: false })
    await b.stop()
  })

  test('says what is wrong: no Discord, Discord closed, the Mac rule', async () => {
    const home = mkdtempSync(join(tmpdir(), 'waffles-dc-home-'))
    await expect(new DiscordLocalBridge({ home, dirs: [] }).link()).rejects.toMatchObject({ code: 'discord_not_found' })
    const empty = mkdtempSync(join(tmpdir(), 'waffles-dc-'))
    cacheFile(empty, 'b000000000000001', { url: `${API}/users/@me`, body: U.me })
    await expect(new DiscordLocalBridge({ home, dirs: [empty] }).link()).rejects.toMatchObject({ code: 'discord_no_messages' })
    const blocked = new DiscordLocalBridge({ home, dirs: [empty], blocked: { code: 'discord_needs_app', message: 'Open Waffles for Mac' } })
    await expect(blocked.link()).rejects.toMatchObject({ code: 'discord_needs_app' })
    expect(blocked.current()).toMatchObject({ available: false, problem: 'discord_needs_app' })

    const dir = mkdtempSync(join(tmpdir(), 'waffles-dc-'))
    seed(dir)
    const closed = new DiscordLocalBridge({ home: mkdtempSync(join(tmpdir(), 'waffles-dc-home-')), dirs: [dir], pollMs: 20, appRunning: () => false })
    closed.onBatch(() => true)
    await closed.link()
    await until(() => closed.current().stalled?.code === 'discord_app_closed', 'stalled')
    await closed.stop()
    rmSync(dir, { recursive: true, force: true })
  })

  test('there on every node, off until linked; on a Mac only the app reads it', () => {
    const home = mkdtempSync(join(tmpdir(), 'waffles-dc-home-'))
    expect(createBridges({ home, whatsapp: false, slack: false, teams: false }).get('discord')).toBeInstanceOf(DiscordLocalBridge)
    expect(createBridges({ home, whatsapp: false, discord: false }).get('discord')).toBeUndefined()
    expect(notSetUp('discord').message).toBe("Discord bridging isn't set up yet.")
  })
})

describe('in a node', () => {
  let fake: FakeServer
  let node: WafflesNode
  const dir = mkdtempSync(join(tmpdir(), 'waffles-dc-'))
  const home = mkdtempSync(join(tmpdir(), 'waffles-dc-home-'))
  beforeAll(async () => {
    seed(dir)
    fake = fakeServer()
    saveConfig(home, { server: fake.url, deviceName: 'pat-mac' })
    fake.expectLogin({ id: 'u_pat', name: 'Pat' })
    await login({ home, openUrl: () => {}, say: () => {}, intervalMs: 5 })
    node = await startNode({ home, readingMs: 50, bridges: { whatsapp: false, slack: false, teams: false, discord: { dirs: [dir], pollMs: 20, appRunning: () => true, blocked: null } } })
    await until(() => node.connected, 'node to connect')
  })
  afterAll(async () => { await node?.stop().catch(() => {}); fake?.stop() })
  const rpc = (m: string, p: Record<string, unknown> = {}) => node.call(m, p) as Promise<any>

  test('linking brings the chats in, on the discord network, read-only', async () => {
    expect((await rpc('state')).bridges.discord).toMatchObject({ status: 'unlinked', mode: 'local' })
    expect(await rpc('bridge', { op: 'link', network: 'discord' })).toMatchObject({ network: 'discord', status: 'linked' })
    const s = await until(async () => { const x = await rpc('bridge', { op: 'status', network: 'discord' }); return x.here?.messages >= 7 ? x : null }, 'the first read')
    expect(s.here).toMatchObject({ chats: 4 })
    const st = await rpc('state')
    const chats = st.chats.filter((c: any) => c.transport === 'discord')
    expect(chats.map((c: any) => c.title).sort()).toEqual(['Contoso › #general', 'Discord channel', 'Sam Lee', 'Trip'])
    await expect(rpc('send', { chat: `dc:${DM}`, text: 'hi' })).rejects.toMatchObject({ code: 'discord_read_only' })
    expect(await rpc('bridge', { op: 'reimport', network: 'discord' })).toMatchObject({ ok: true, network: 'discord' })
  })
})
