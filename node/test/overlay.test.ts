// The overlay on WhatsApp, Slack, Discord and Teams (src/overlay.ts):
// which of the node's chats is open in the app (from its window title and
// the name in its open chat's header), what the strip shows for it, the
// off-by-default setting, and that it never sends: a suggestion is text
// the person may copy into their own app.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startApi } from '../src/api'
import { login } from '../src/login'
import { dmId, startNode, type WafflesNode } from '../src/node'
import { anchorOf, matchChat, namesFromTitle, normName, OVERLAY_DEFAULT, OVERLAY_STYLES, OVERLAY_TINTS, overlayFile, overlayView, parseOverlay, parseOverlayStyle, parseOverlayTint, readOverlay, writeOverlay, type ChatLike } from '../src/overlay'
import { saveConfig } from '../src/paths'
import { scriptedHarness, type Script } from '../src/agent/harness'
import { fakeServer, type FakeServer } from './fake-server'
import { fakeWhatsApp, type FakeWhatsApp } from './fake-wa-local'

delete process.env.WAFFLES_SERVER

const chats: ChatLike[] = [
  { id: 'wa:1', title: 'Priya Shah', transport: 'whatsapp', kind: 'dm' },
  { id: 'wa:2', title: 'Lisbon trip 🏖️', transport: 'whatsapp', kind: 'group' },
  { id: 'wa:3', title: 'Sam Okafor', transport: 'whatsapp', kind: 'dm' },
  { id: 'wa:4', title: 'Sam Okafor', transport: 'whatsapp', kind: 'dm' }, // two people with one name
  { id: 'sl:1', title: 'Sam Okafor', transport: 'slack', kind: 'dm' },
  { id: 'sl:2', title: '#design', transport: 'slack', kind: 'group' },
  { id: 'sl:3', title: '#general · Acme', transport: 'slack', kind: 'group' },
  { id: 'sl:4', title: '#general · Globex', transport: 'slack', kind: 'group' },
  { id: 'dc:1', title: 'Night Owls › #general', transport: 'discord', kind: 'group' },
  { id: 'dc:2', title: 'Builders › #general', transport: 'discord', kind: 'group' },
  { id: 'dc:3', title: 'Mira', transport: 'discord', kind: 'dm' },
  { id: 'y:1', title: 'Priya Shah', transport: 'waffles', kind: 'dm' },
]

describe('names', () => {
  test('Slack with unread items, as on a real Mac (19 Dec)', () => {
    expect(namesFromTitle('slack', 'random (Channel) - EF Global Community - 2 new items - Slack')).toEqual([{ name: 'random', place: 'EF Global Community' }])
    expect(namesFromTitle('slack', 'Sam Lee (DM) - Acme - 1 new item - Slack')).toEqual([{ name: 'Sam Lee', place: 'Acme' }])
    expect(namesFromTitle('discord', '#general | TypeSafe AI - Discord')).toEqual([{ name: '#general', place: 'TypeSafe AI' }])
  })
  test('invisible marks, odd spaces and case do not matter', () => {
    expect(normName('\u200ePriya\u00a0 Shah\u200f')).toBe('priya shah')
    expect(normName('ＰＲＩＹＡ')).toBe('priya')
  })

  test('Slack titles, old and new, with unread marks', () => {
    expect(namesFromTitle('slack', 'design (Channel) - Acme - Slack')).toEqual([{ name: 'design', place: 'Acme' }])
    expect(namesFromTitle('slack', '* Sam Okafor (DM) - Acme - Slack')).toEqual([{ name: 'Sam Okafor', place: 'Acme' }])
    expect(namesFromTitle('slack', '(3) general (Private Channel) - Acme - Slack')).toEqual([{ name: 'general', place: 'Acme' }])
    expect(namesFromTitle('slack', 'Slack | design | Acme')).toEqual([{ name: 'design', place: 'Acme' }])
    expect(namesFromTitle('slack', 'Slack')).toEqual([])
    expect(namesFromTitle('slack', 'Slack - Acme')).toEqual([])
  })

  test('Discord titles', () => {
    expect(namesFromTitle('discord', '#general | Night Owls - Discord')).toEqual([{ name: '#general', place: 'Night Owls' }])
    expect(namesFromTitle('discord', 'Discord | #general | Night Owls')).toEqual([{ name: '#general', place: 'Night Owls' }])
    expect(namesFromTitle('discord', '@Mira - Discord')).toEqual([{ name: '@Mira', place: undefined }])
    expect(namesFromTitle('discord', '(2) Discord | Friends')).toEqual([])
    expect(namesFromTitle('discord', 'Discord')).toEqual([])
  })

  test('Teams titles: the view first, the app last; an address or a bare view names nothing', () => {
    expect(namesFromTitle('teams', 'Chat | Sam Lee | Microsoft Teams')).toEqual([{ name: 'Sam Lee', place: undefined }])
    expect(namesFromTitle('teams', 'Chat | Microsoft Teams')).toEqual([])
    expect(namesFromTitle('teams', 'Microsoft Teams')).toEqual([])
    expect(namesFromTitle('teams', 'Chat | Sam Lee | Acme | sam@example.test | Microsoft Teams')).toEqual([{ name: 'Sam Lee', place: 'Acme' }])
    expect(namesFromTitle('teams', 'Teams | General | Acme | Microsoft Teams')).toEqual([{ name: 'General', place: 'Acme' }])
    const tchats: ChatLike[] = [{ id: 'tm:1', title: 'Sam Lee', transport: 'teams', kind: 'dm' }, { id: 'tm:2', title: 'Acme › General', transport: 'teams', kind: 'group' }, { id: 'sl:9', title: 'Sam Lee', transport: 'slack', kind: 'dm' }]
    expect(matchChat('teams', { title: 'Chat | Sam Lee | Microsoft Teams' }, tchats)).toMatchObject({ chat: { id: 'tm:1' }, by: 'title' })
    expect(matchChat('teams', { title: 'Teams | General | Acme | Microsoft Teams' }, tchats)).toMatchObject({ chat: { id: 'tm:2' }, by: 'title' })
    expect(matchChat('teams', { title: 'Chat | Microsoft Teams' }, tchats)).toBeNull()
  })
  test("WhatsApp's title never names the chat", () => {
    expect(namesFromTitle('whatsapp', 'WhatsApp')).toEqual([])
    expect(namesFromTitle('whatsapp', 'Priya Shah')).toEqual([])
  })
})

describe('matchChat', () => {
  test('WhatsApp: by the header, only its own chats', () => {
    expect(matchChat('whatsapp', { header: '\u200ePriya Shah', title: 'WhatsApp' }, chats)).toEqual({ chat: chats[0], by: 'header' })
    expect(matchChat('whatsapp', { header: 'lisbon trip 🏖️' }, chats)?.chat.id).toBe('wa:2')
    expect(matchChat('whatsapp', { header: 'Mira' }, chats)).toBeNull() // a Discord chat
    expect(matchChat('whatsapp', { title: 'WhatsApp' }, chats)).toBeNull()
  })

  test('two chats with one name: the most recent, marked ambiguous', () => {
    expect(matchChat('whatsapp', { header: 'Sam Okafor' }, chats)).toEqual({ chat: chats[2], by: 'header', ambiguous: true })
  })

  test('"(You)" in the header is the chat with yourself', () => {
    const self: ChatLike[] = [{ id: 'wa:me', title: 'Alex Rivera', transport: 'whatsapp' }]
    expect(matchChat('whatsapp', { header: 'Alex Rivera (You)' }, self)?.chat.id).toBe('wa:me')
  })

  test('Slack: by the window title; the workspace picks between two #general', () => {
    expect(matchChat('slack', { title: 'design (Channel) - Acme - Slack' }, chats)).toEqual({ chat: chats[5], by: 'title' })
    expect(matchChat('slack', { title: 'Sam Okafor (DM) - Acme - Slack' }, chats)?.chat.id).toBe('sl:1')
    expect(matchChat('slack', { title: 'general (Channel) - Globex - Slack' }, chats)?.chat.id).toBe('sl:4')
    expect(matchChat('slack', { title: 'general (Channel) - Initech - Slack' }, chats)).toMatchObject({ ambiguous: true })
    expect(matchChat('slack', { title: 'random (Channel) - Acme - Slack' }, chats)).toBeNull()
  })

  test('Discord: channel in its server, and a DM', () => {
    expect(matchChat('discord', { title: '#general | Builders - Discord' }, chats)?.chat.id).toBe('dc:2')
    expect(matchChat('discord', { title: 'Discord | #general | Night Owls' }, chats)?.chat.id).toBe('dc:1')
    expect(matchChat('discord', { title: '@Mira - Discord' }, chats)?.chat.id).toBe('dc:3')
    expect(matchChat('discord', { title: 'Discord | Friends' }, chats)).toBeNull()
  })

  test('the header wins over the title', () => {
    expect(matchChat('slack', { header: '#design', title: 'Sam Okafor (DM) - Acme - Slack' }, chats)).toMatchObject({ chat: { id: 'sl:2' }, by: 'header' })
  })
})

describe('overlayView', () => {
  const now = Date.now()
  const assists = [
    { id: 'a1', chatId: 'wa:1', msgId: 'm1', owner: 'u_me', state: 'ready', line: 'Send Priya the deck?', proposal: { label: 'Send Priya the deck?', action: 'Send', payload: { kind: 'text', text: 'Here it is: deck v3' } }, agents: [{ owner: 'u_me', harness: 'claude' }, { owner: 'u_priya', harness: 'codex' }], log: [{ who: 'me', text: 'Asked about the deck' }, { who: 'them', text: 'Priya needs it by Friday' }, { who: 'me', text: 'Found deck v3' }], startedAt: now - 1000 },
    { id: 'a2', chatId: 'wa:1', msgId: 'm1', owner: 'u_me', state: 'done', line: 'Told her agent you are free Thursday', agents: [{ owner: 'u_me', harness: 'claude' }], log: [], startedAt: now - 5000 },
    { id: 'a3', chatId: 'wa:2', msgId: null, owner: 'u_me', state: 'talking', line: 'Talking to Sam’s agent', agents: [{ owner: 'u_me', harness: 'claude' }, { owner: 'u_sam', harness: 'claude' }], log: [], startedAt: now - 2000 },
    { id: 'a4', chatId: 'sl:1', msgId: null, owner: 'u_me', state: 'done', line: 'Slack one', log: [], startedAt: now - 100 },
    { id: 'a5', chatId: 'wa:1', msgId: null, owner: 'u_me', state: 'done', line: 'Old', log: [], startedAt: now - 30 * 86400_000 },
    { id: 'a6', chatId: 'wa:1', msgId: null, owner: 'u_other', state: 'ready', line: 'Not mine', proposal: { label: 'x', payload: { kind: 'text', text: 'x' } }, log: [], startedAt: now },
  ]
  const src = {
    me: 'u_me',
    chats: () => chats,
    assists: (chatId?: string) => assists.filter((a) => !chatId || a.chatId === chatId),
    message: (id: string) => (id === 'm1' ? { id: 'm1', from: 'u_priya', text: 'can you send the deck?', ts: now - 9000 } : null),
    user: (id: string) => ({ u_priya: { name: 'Priya' }, u_sam: { name: 'Sam' } } as Record<string, { name: string }>)[id] ?? null,
  }

  test('the open chat: what is happening now first, then the suggestion as words to copy, then recent activity', () => {
    const v = overlayView(src, { app: 'whatsapp', header: 'Priya Shah' })
    expect(v).toMatchObject({ app: 'whatsapp', chat: { id: 'wa:1', title: 'Priya Shah' }, matchedBy: 'header', across: false, live: false, waiting: true })
    expect((v.items as any[]).map((i) => i.id)).toEqual(['a1', 'a2']) // not a month-old one, not someone else's
    expect(v.items[0]).toMatchObject({ who: 'Claude', peer: 'Priya’s Codex', state: 'ready', active: false, suggestion: { label: 'Send Priya the deck?', text: 'Here it is: deck v3' }, about: { from: 'Priya' } })
    // Never the message's own words: the strip doesn't need them.
    expect(JSON.stringify(v)).not.toContain('can you send the deck?')
    expect((v.items as any[])[0].steps.map((x: any) => [x.who, x.name, x.text])).toEqual([['me', 'Claude', 'Asked about the deck'], ['them', 'Priya’s Codex', 'Priya needs it by Friday'], ['me', 'Claude', 'Found deck v3']])
    expect((v.items as any[])[1].suggestion).toBeNull()
    expect(JSON.stringify(v)).not.toContain('"proposal"')
  })

  test("nothing placed: no other chat's words or names, only counts", () => {
    const v = overlayView(src, { app: 'whatsapp', title: 'WhatsApp' })
    expect(v).toMatchObject({ chat: null, across: true, live: false, items: [], elsewhere: { live: 1, waiting: 1, recent: 3 } })
    expect(JSON.stringify(v)).not.toMatch(/Priya|Lisbon|deck/)
  })

  test("the chat with yourself: WhatsApp's header says \"My notes (You)\", its database \"You\"", () => {
    const withSelf = [...chats, { id: 'wa:9@lid', title: 'You', transport: 'whatsapp', kind: 'dm' }]
    expect(matchChat('whatsapp', { header: '\u200eMy notes (You)' }, withSelf)).toMatchObject({ chat: { id: 'wa:9@lid' }, by: 'header' })
    expect(matchChat('whatsapp', { header: 'Alex Rivera (You)' }, withSelf)).toMatchObject({ chat: { id: 'wa:9@lid' } })
    expect(matchChat('whatsapp', { header: 'My notes (You)' }, chats)).toBeNull()
    // A self chat with nothing going on: no items, so the quiet state, never another chat's.
    expect(overlayView({ ...src, chats: () => withSelf }, { app: 'whatsapp', header: 'My notes (You)' })).toMatchObject({ chat: { id: 'wa:9@lid' }, across: false, items: [] })
  })

  test("the exchange in the Waffles chat with that person counts for their WhatsApp, Slack or Discord chat", () => {
    const DM = 'dm:u_me,u_sam'
    let busy = true
    const msgs = [{ id: 'g1', from: 'u_me', author: 'agent', text: 'Is Sam free Thursday?', ts: now - 5000 }, { id: 'g2', from: 'u_sam', author: 'agent', text: 'After 3', ts: now - 4000 }]
    const linkedSrc = { ...src, linked: (_app: string, c: ChatLike) => (c.id === 'wa:3' || c.id === 'sl:1' ? DM : null), agentMessages: (id: string) => (id === DM ? msgs : []), busy: (id: string) => busy && id === DM, myHarness: 'claude', user: (id: string) => ({ u_sam: { name: 'Sam', agent: 'claude' } } as Record<string, { name: string; agent?: string }>)[id] ?? null }
    for (const [app, hint] of [['whatsapp', { header: 'Sam Okafor' }], ['slack', { title: 'Sam Okafor (DM) - Acme - Slack' }]] as const) {
      const v = overlayView(linkedSrc, { app, ...hint })
      expect(v).toMatchObject({ linked: DM, live: true })
      expect(v.items[0]).toMatchObject({ exchange: true, active: true, who: 'Claude', peer: 'Sam’s Claude', line: '', steps: [{ who: 'me', name: 'Claude', text: 'Is Sam free Thursday?' }, { who: 'them', name: 'Sam’s Claude', text: 'After 3' }] })
    }
    // The turn ended with their answer in: settled at once (an answer wakes no reply).
    busy = false
    expect(overlayView(linkedSrc, { app: 'whatsapp', header: 'Sam Okafor' })).toMatchObject({ live: false, state: 'settled', items: [{ exchange: true, active: false, state: 'done' }] })
    // Their answer not in yet, the question asked a moment ago: still now for a while (it is on its way), then settled.
    const answer = msgs.pop()!
    expect(overlayView(linkedSrc, { app: 'whatsapp', header: 'Sam Okafor' })).toMatchObject({ live: true, state: 'live' })
    expect(overlayView(linkedSrc, { app: 'whatsapp', header: 'Sam Okafor', liveMs: 1000 })).toMatchObject({ live: false, state: 'settled' })
    // Context given (share_context) wakes no answer either: settled at once.
    msgs[0] = { ...msgs[0], intent: 'share_context' } as any
    expect(overlayView(linkedSrc, { app: 'whatsapp', header: 'Sam Okafor' })).toMatchObject({ live: false, state: 'settled' })
    msgs[0] = { ...msgs[0], intent: undefined } as any
    msgs.push(answer)
    // Not linked: none of it.
    expect(overlayView(linkedSrc, { app: 'whatsapp', header: 'Priya Shah' }).items.map((i: any) => i.id)).toEqual(['a1', 'a2'])
    // Across the app: counts only.
    busy = true
    expect(overlayView(linkedSrc, { app: 'slack', title: 'Slack' })).toMatchObject({ items: [], elsewhere: { live: 1, recent: 2 } })
  })

  test('one exchange is one item: its sorted line (under the chat-app message) and its suggestion (in the Waffles chat) fold into it', () => {
    const DM = 'dm:u_me,u_sam'
    const pair = [{ owner: 'u_me', harness: 'claude' }, { owner: 'u_sam', harness: 'claude' }]
    const more = [
      { id: 's1', chatId: 'wa:3', msgId: 'm9', owner: 'u_me', sorted: true, state: 'done', line: 'Your agents sorted: Thursday works', agents: pair, log: [], startedAt: now - 2000 },
      { id: 'r1', chatId: DM, msgId: null, owner: 'u_me', by: 'always-on', state: 'ready', line: 'Reply to Sam', proposal: { label: 'Reply to Sam', payload: { kind: 'text', text: 'Thursday then?' } }, agents: pair, log: [], startedAt: now - 1500 },
      { id: 'o1', chatId: 'wa:3', msgId: null, owner: 'u_me', state: 'done', line: 'Something of its own', log: [], startedAt: now - 9000 },
    ]
    const msgs = [{ id: 'g1', from: 'u_me', author: 'agent', text: 'Matt is free Thursday', ts: now - 5000 }, { id: 'g2', from: 'u_sam', author: 'agent', text: 'Sam too', ts: now - 4000 }]
    const s2 = { ...src, assists: (chatId?: string) => [...assists, ...more].filter((a) => !chatId || a.chatId === chatId), linked: (_a: string, c: ChatLike) => (c.id === 'wa:3' ? DM : null), agentMessages: (id: string) => (id === DM ? msgs : []), busy: () => false }
    const v = overlayView(s2, { app: 'whatsapp', header: 'Sam Okafor', liveMs: 0 })
    expect((v.items as any[]).map((i) => i.id)).toEqual(['r1', 'o1'])
    expect(v.items[0]).toMatchObject({ exchange: true, state: 'ready', line: 'Your agents sorted: Thursday works', suggestion: { text: 'Thursday then?' }, steps: [{ text: 'Matt is free Thursday' }, { text: 'Sam too' }] })
  })

  test('a chat with nothing going on: no items', () => {
    expect(overlayView(src, { app: 'discord', title: '@Mira - Discord' })).toMatchObject({ chat: { id: 'dc:3' }, items: [] })
  })

  test('an app it does not know is refused', () => {
    expect(() => overlayView(src, { app: 'telegram' })).toThrow()
  })
})

describe('the setting', () => {
  const S = 'thread' as const
  test('off by default; on, off and per app', () => {
    const home = mkdtempSync(join(tmpdir(), 'waffles-overlay-set-'))
    expect(readOverlay(home)).toEqual(OVERLAY_DEFAULT)
    expect(OVERLAY_DEFAULT.on).toBe(false)
    expect(parseOverlay('on', OVERLAY_DEFAULT)).toEqual({ on: true, apps: { whatsapp: true, slack: true, discord: true, teams: true }, style: S, tint: 'midnight' })
    expect(parseOverlay({ slack: false }, { ...OVERLAY_DEFAULT, on: true })).toEqual({ on: true, apps: { whatsapp: true, slack: false, discord: true, teams: true }, style: S, tint: 'midnight' })
    expect(parseOverlay('whatsapp,-discord', OVERLAY_DEFAULT)).toEqual({ on: true, apps: { whatsapp: true, slack: true, discord: false, teams: true }, style: S, tint: 'midnight' })
    expect(() => parseOverlay('sometimes', OVERLAY_DEFAULT)).toThrow()
    writeOverlay(home, { on: true, apps: { whatsapp: true, slack: false, discord: true, teams: true }, style: 'halo', tint: 'mono' })
    expect(readOverlay(home)).toEqual({ on: true, apps: { whatsapp: true, slack: false, discord: true, teams: true }, style: 'halo', tint: 'mono' })
  })
  test('styles: each one by name, nothing else; an old file without one reads as the default', () => {
    expect([...OVERLAY_STYLES]).toEqual(['thread', 'halo', 'companion', 'ink'])
    for (const st of OVERLAY_STYLES) {
      expect(parseOverlayStyle(st.toUpperCase())).toBe(st)
      expect(parseOverlay({ style: st }, OVERLAY_DEFAULT).style).toBe(st)
    }
    expect(() => parseOverlayStyle('sparkles')).toThrow(/thread, halo, companion, ink/)
    const home = mkdtempSync(join(tmpdir(), 'waffles-overlay-style-'))
    require('node:fs').writeFileSync(overlayFile(home), JSON.stringify({ on: true, apps: { whatsapp: true } }))
    expect(readOverlay(home).style).toBe('thread')
  })
  test('tints: each one by name, nothing else; unknown and retired tints use midnight', () => {
    expect([...OVERLAY_TINTS]).toEqual(['midnight', 'oxblood', 'mono'])
    for (const t of OVERLAY_TINTS) {
      expect(parseOverlayTint(` ${t.toUpperCase()} `)).toBe(t)
      expect(parseOverlay({ tint: t }, OVERLAY_DEFAULT).tint).toBe(t)
    }
    expect(() => parseOverlayTint('yellow')).toThrow(/midnight, oxblood, mono/)
    // Turning it on or off keeps the tint.
    expect(parseOverlay('off', { ...OVERLAY_DEFAULT, on: true, tint: 'oxblood' }).tint).toBe('oxblood')
    const home = mkdtempSync(join(tmpdir(), 'waffles-overlay-tint-'))
    for (const tint of [undefined, 'glitter', 'peach']) {
      const original = JSON.stringify({ on: true, apps: { slack: false }, style: 'ink', tint })
      require('node:fs').writeFileSync(overlayFile(home), original)
      expect(readOverlay(home)).toMatchObject({ on: true, apps: { slack: false }, style: 'ink', tint: 'midnight' })
      expect(readFileSync(overlayFile(home), 'utf8')).toBe(original)
    }
  })
})

describe('anchors: which bubble an item is about, by order only', () => {
  const me = 'me'
  const msgs = [
    { id: 'a', ts: 1000, from: 'sam' },
    { id: 'b', ts: 2000, from: me },
    { id: 'c', ts: 3000, from: 'sam' },
    { id: 'd', ts: 4000, from: me },
  ]
  test('an assist names its message', () => {
    expect(anchorOf(msgs, me, { startedAt: 0 }, 'c')).toEqual({ fromEnd: 1, mine: false })
  })
  test('an exchange: the person\'s last message before it began', () => {
    expect(anchorOf(msgs, me, { startedAt: 3500 })).toEqual({ fromEnd: 2, mine: true })
    expect(anchorOf(msgs, me, { startedAt: 9000 })).toEqual({ fromEnd: 0, mine: true })
  })
  test('nothing of theirs before it: the newest message before it; no messages: none', () => {
    expect(anchorOf(msgs, me, { startedAt: 1500 })).toEqual({ fromEnd: 3, mine: false })
    expect(anchorOf([], me, { startedAt: 1 })).toBeNull()
  })
})

// ── On a real node, with a pretend WhatsApp for Mac ─────────────────────
const ME = '447700900000@s.whatsapp.net'
const PRIYA = '447700900111@s.whatsapp.net'
const until = async <T>(f: () => T | Promise<T>, what: string, ms = 8000): Promise<T> => {
  const end = Date.now() + ms
  for (;;) {
    try { const v = await f(); if (v) return v } catch {}
    if (Date.now() > end) throw new Error(`timed out: ${what}`)
    await Bun.sleep(25)
  }
}

describe('on a node, with a real exchange between two agents', () => {
  const ALEX = { id: 'u_alex', name: 'Alex' }
  const PRIYA_U = { id: 'u_priya', name: 'Priya Shah' }
  let fake: FakeServer
  let wa: FakeWhatsApp
  let home: string
  let node: WafflesNode, priya: WafflesNode
  let api: ReturnType<typeof startApi>
  let release: () => void = () => {}
  let model: Script = async () => {}
  const token = 'tok-overlay-test'
  const rpc = async (method: string, params: Record<string, unknown>) => {
    const r = await fetch(`http://127.0.0.1:${api.port}/rpc`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-waffles-token': token }, body: JSON.stringify({ method, params }) })
    return r.json() as Promise<any>
  }
  const signIn = async (user: { id: string; name: string }, h: string) => {
    saveConfig(h, { server: fake.url, deviceName: user.name.toLowerCase() })
    fake.expectLogin(user)
    await login({ home: h, openUrl: () => {}, say: () => {}, intervalMs: 5 })
  }

  beforeAll(async () => {
    fake = fakeServer()
    home = mkdtempSync(join(tmpdir(), 'waffles-overlay-node-'))
    wa = fakeWhatsApp(join(home, 'wa'))
    wa.chat(PRIYA, 'Priya Shah')
    wa.message(PRIYA, 'can you send the deck before friday?', { push: 'Priya' })
    await signIn(ALEX, home)
    const harness = scriptedHarness((t) => model(t), (tok, tool, args) => node.call('agent_tool', { turn: tok, tool, args }))
    node = await startNode({ home, readingMs: 50, bridges: { whatsapp: { mode: 'local', local: { dataDir: wa.dir, account: { jid: ME, name: 'Alex' }, pollMs: 20 } } }, agentRuntime: { harness, apiBase: () => `http://127.0.0.1:${api?.port}`, debounceScale: 0, tickMs: 1e9 } })
    api = startApi({ node, token, port: 0, home })
    const ph = mkdtempSync(join(tmpdir(), 'waffles-overlay-priya-'))
    await signIn(PRIYA_U, ph)
    priya = await startNode({ home: ph, readingMs: 50, bridges: { whatsapp: false } })
    await until(() => node.connected && priya.connected, 'both nodes to connect')
    await node.call('contacts', {})
    await priya.call('contacts', {})
    await node.call('agent', { op: 'set', quiet: 'off', turnsPerDay: 50, usdPerDay: 5 })
    await node.call('agent', { op: 'on' })
    await node.call('bridge', { op: 'link', network: 'whatsapp' })
    await until(async () => ((await node.call('state', {})) as any).chats.some((c: any) => c.title === 'Priya Shah'), 'the WhatsApp chat to come in')
  }, 30_000)
  afterAll(async () => {
    release()
    api?.stop()
    await node?.stop().catch(() => {})
    await priya?.stop().catch(() => {})
    fake.stop()
    wa.close()
  })

  test("the strip finds the open chat and the live exchange with that person's agent; asking changes nothing and sends nothing", async () => {
    const chat = ((await node.call('state', {})) as any).chats.find((c: any) => c.title === 'Priya Shah')
    // Before Priya verified her number: her WhatsApp chat is just a chat. Nothing going on.
    expect((await rpc('overlay', { app: 'whatsapp', header: 'Priya Shah' })).result).toMatchObject({ chat: { id: chat.id }, linked: null, live: false, items: [] })
    // Priya verified her number on Waffles (the flywheel): her WhatsApp chat is her.
    node.store.set('wa_chat:u_priya', chat.id)
    const dm = dmId(ALEX.id, PRIYA_U.id)
    // Alex's agent answers, but not before the test says so: the exchange is happening now.
    const gate = new Promise<void>((r) => { release = r })
    model = async (t) => {
      if (t.kind !== 'reply') return
      await gate
      await t.call('answer', { text: 'The pricing deck from the demo.' })
      return 'answered'
    }
    await priya.call('agent_send', { chat: ALEX.id, text: 'Which deck does Alex mean?' })
    const snapshot = () => JSON.stringify([node.store.chatRows(), node.store.messages(chat.id, 50)])
    const before = snapshot()

    const live = await until(async () => { const v = (await rpc('overlay', { app: 'whatsapp', header: '\u200ePriya Shah', title: 'WhatsApp' })).result; return v.live ? v : null }, 'the exchange to show as happening now')
    expect(live).toMatchObject({ chat: { id: chat.id }, matchedBy: 'header', linked: dm })
    expect(live.items[0]).toMatchObject({ exchange: true, active: true, line: '', steps: [{ who: 'them', text: 'Which deck does Alex mean?' }] })
    expect(live.items[0].peer).toMatch(/^Priya Shah’s /)
    expect(JSON.stringify(live)).not.toContain('deck before friday') // no message text from the chat app

    release()
    await until(() => node.store.messages(dm, 20).some((m) => m.author === 'agent' && m.from === ALEX.id), "Alex's agent's answer")
    await node.agent.idle()
    const after = (await rpc('overlay', { app: 'whatsapp', header: 'Priya Shah', liveMs: 0 })).result
    expect(after).toMatchObject({ live: false, items: [{ exchange: true, active: false, steps: [{ who: 'them', text: 'Which deck does Alex mean?' }, { who: 'me', text: 'The pricing deck from the demo.' }] }] })
    // Priya's side got the answer through the relay.
    await until(() => priya.store.messages(dm, 20).some((m) => m.author === 'agent' && m.from === ALEX.id), 'the answer at Priya')
    // Asking the strip changed nothing in the WhatsApp chat; and the node can't send into WhatsApp.
    expect(snapshot().includes('pricing deck')).toBe(false)
    expect(node.store.messages(chat.id, 50).length).toBe(JSON.parse(before)[1].length)
    const refused = await rpc('propose', { chat: chat.id, label: 'Send Priya the deck?', payload: { kind: 'text', text: 'Here it is' } })
    expect(refused.error).toBeTruthy()
  }, 20_000)

  test('the setting is off until changed, and turning it on needs the person’s yes', async () => {
    expect((await rpc('overlay', { op: 'setting' })).result.on).toBe(false)
    expect(existsSync(overlayFile(home))).toBe(false)
    const ask = (await node.call('settings', { action: 'change', changes: { overlay: 'on' } }, { person: false })) as any
    expect(ask).toMatchObject({ changed: false, needsConfirm: [{ key: 'overlay' }] })
    expect(existsSync(overlayFile(home))).toBe(false)
    const yes = (await node.call('settings', { action: 'change', changes: { overlay: 'on' }, confirm: true }, { person: false })) as any
    expect(yes.changed).toBe(true)
    expect(JSON.parse(readFileSync(overlayFile(home), 'utf8'))).toEqual({ on: true, apps: { whatsapp: true, slack: true, discord: true, teams: true }, style: 'thread', tint: 'midnight' })
    // The style changes at once, from the CLI or their AI, without a yes; a wrong name changes nothing.
    const st = (await node.call('settings', { action: 'change', changes: { overlayStyle: 'companion' } }, { person: false })) as any
    expect(st.changed).toBe(true)
    expect(readOverlay(home)).toMatchObject({ on: true, style: 'companion' })
    await expect(node.call('settings', { action: 'change', changes: { overlayStyle: 'glitter' } }, { person: false })).rejects.toThrow(/thread, halo, companion, ink/)
    expect(readOverlay(home).style).toBe('companion')
    const rd = (await node.call("settings", { action: "read" }, { person: false })) as any
    expect(rd.settings.find((x: any) => x.key === "overlayStyle")).toMatchObject({ value: 'companion' })
    await node.call('settings', { action: 'change', changes: { overlayStyle: 'thread' } }, { person: false })
    // The tint too, at once and without a yes; style and tint together; a wrong name changes nothing.
    const tn = (await node.call('settings', { action: 'change', changes: { overlayTint: 'oxblood', overlayStyle: 'ink' } }, { person: false })) as any
    expect(tn.changed).toBe(true)
    expect(readOverlay(home)).toMatchObject({ on: true, style: 'ink', tint: 'oxblood' })
    await expect(node.call('settings', { action: 'change', changes: { overlayTint: 'yellow' } }, { person: false })).rejects.toThrow(/midnight, oxblood, mono/)
    expect((await node.call('settings', { action: 'read' }, { person: false }) as any).settings.find((x: any) => x.key === 'overlayTint')).toMatchObject({ value: 'oxblood' })
    await node.call('settings', { action: 'change', changes: { overlayStyle: 'thread', overlayTint: 'midnight' } }, { person: false })
    const read = (await node.call('settings', { action: 'read' })) as any
    expect(read.settings.find((s: any) => s.key === 'overlay')).toMatchObject({ value: { on: true } })
    // Turning it off (or one app off) needs nobody's yes.
    const off = (await node.call('settings', { action: 'change', changes: { overlay: { slack: false } } }, { person: false })) as any
    expect(off.changed).toBe(true)
    expect(readOverlay(home)).toEqual({ on: true, apps: { whatsapp: true, slack: false, discord: true, teams: true }, style: 'thread', tint: 'midnight' })
  })
})
