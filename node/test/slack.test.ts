// The Slack bridge against a pretend Slack (test/fake-slack.ts): linking with
// the person's own app's tokens, the bounded history import, following new
// messages by polling and over Socket Mode, read marks, and refusing to send.
// Nothing here reaches the real Slack.

import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createBridges } from '../src/bridges'
import type { BridgeBatch, BridgedMessage } from '../src/bridges'
import { SlackBridge, type SlackOptions } from '../src/bridges/slack'
import { slackCreateAppUrl, slackManifest } from '../src/bridges/slack-manifest'
import { blocksText, messageText, mrkdwnText } from '../src/bridges/slack-text'
import { login } from '../src/login'
import { startNode, type WafflesNode } from '../src/node'
import { saveConfig } from '../src/paths'
import { fakeServer, type FakeServer } from './fake-server'
import { fakeSlack, ts, type FakeSlack } from './fake-slack'

delete process.env.WAFFLES_SERVER
delete process.env.WAFFLES_SLACK_CHANNELS

const DAY = 86400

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

// A small workspace: a DM, a group DM, a private channel they write in, a
// busy public channel they never touch, and one where they're @mentioned.
function seed(s: FakeSlack) {
  s.user(s.me, 'me', 'Me Myself')
  s.user('UANA', 'ana', 'Ana Lima')
  s.user('UBEN', 'ben', 'Ben Ode')
  s.user('UCAT', 'cat', 'Cat Ng')
  const dm = s.conv({ id: 'DANA', kind: 'im', user: 'UANA' })
  s.conv({ id: 'GMP', kind: 'mpim', name: 'mpdm-me--ana--ben-1', members: ['UANA', 'UBEN'] })
  s.conv({ id: 'CPRIV', kind: 'private', name: 'launch' })
  s.conv({ id: 'CNOISE', kind: 'public', name: 'random' })
  s.conv({ id: 'CMENT', kind: 'public', name: 'eng' })
  s.conv({ id: 'DOLD', kind: 'im', user: 'UCAT' })

  s.post('DANA', { user: 'UANA', text: 'hey, lunch?', ts: ts(2 * DAY) })
  s.post('DANA', { user: s.me, text: 'yes! 1pm', ts: ts(2 * DAY - 10) })
  s.post('DANA', {
    user: 'UANA', ts: ts(DAY), text: 'fallback',
    blocks: [{ type: 'rich_text', elements: [
      { type: 'rich_text_section', elements: [{ type: 'text', text: 'see ' }, { type: 'link', url: 'https://x.test', text: 'the doc' }, { type: 'text', text: ' ' }, { type: 'emoji', name: 'thumbsup', unicode: '1f44d' }] },
      { type: 'rich_text_list', style: 'bullet', elements: [{ type: 'rich_text_section', elements: [{ type: 'text', text: 'one' }] }, { type: 'rich_text_section', elements: [{ type: 'text', text: 'two' }] }] },
    ] }],
  })
  dm.lastRead = dm.messages[1].ts // read up to their own reply: one unread after it

  s.post('GMP', { user: 'UBEN', text: 'friday drinks?', ts: ts(3 * DAY) })

  const root = s.post('CPRIV', { user: s.me, text: 'shipping thursday', ts: ts(4 * DAY) })
  s.post('CPRIV', { user: 'UBEN', text: 'need QA first', thread_ts: root.ts, ts: ts(4 * DAY - 60) })
  s.post('CPRIV', { user: 'UANA', text: 'joined', subtype: 'channel_join', ts: ts(4 * DAY - 30) })
  s.post('CPRIV', { bot_id: 'BGH', username: 'GitHub', text: '<https://gh.test/pr/1|PR #1> merged by <@UBEN>', ts: ts(3 * DAY) })

  for (let i = 0; i < 30; i++) s.post('CNOISE', { user: i % 2 ? 'UANA' : 'UBEN', text: `noise ${i}`, ts: ts(5 * DAY - i) })
  s.post('CMENT', { user: 'UCAT', text: `<@${s.me}> can you review?`, ts: ts(DAY) })
  s.post('CMENT', { user: 'UANA', text: 'unrelated', ts: ts(DAY - 5) })

  s.post('DOLD', { user: 'UCAT', text: 'ancient', ts: ts(400 * DAY) })
}

type Rig = { s: FakeSlack; home: string; b: SlackBridge; batches: BridgeBatch[]; messages: () => BridgedMessage[]; take: { ok: boolean } }
const rigs: Rig[] = []
function rig(opts: Partial<SlackOptions> = {}, s = fakeSlack()): Rig {
  if (!s.users.size) seed(s)
  const home = mkdtempSync(join(tmpdir(), 'waffles-slack-'))
  const b = new SlackBridge({ home, api: s.url, pace: 0, tickMs: 5, ...opts })
  const batches: BridgeBatch[] = []
  const take = { ok: true }
  b.onBatch((x) => { if (!take.ok) return false; if (x.messages.length || x.updates?.length || x.removed?.length || x.chats?.length) batches.push(x); return true })
  const r = { s, home, b, batches, take, messages: () => batches.flatMap((x) => x.messages) }
  rigs.push(r)
  return r
}
afterEach(async () => {
  for (const r of rigs.splice(0)) { await r.b.stop(); r.s.stop() }
})

describe('Slack text', () => {
  const names = { user: (id: string) => ({ UANA: 'Ana Lima' } as Record<string, string>)[id] || '', channel: (id: string) => (id === 'C1' ? 'eng' : '') }
  test('mrkdwn: mentions, channels, links, specials and escapes', () => {
    expect(mrkdwnText('hi <@UANA> in <#C1> and <#C2|ops>: <https://a.test|the doc> <https://b.test> <!here> a &lt;b&gt; &amp;', names)).toBe('hi @Ana Lima in #eng and #ops: the doc https://b.test @here a <b> &')
    expect(mrkdwnText('<mailto:a@b.test|a@b.test> <!subteam^S1|@devs>', names)).toBe('a@b.test @devs')
  })
  test('rich text blocks: sections, lists, quotes, code, emoji, mentions', () => {
    const blocks = [{ type: 'rich_text', elements: [
      { type: 'rich_text_section', elements: [{ type: 'text', text: 'Plan for ' }, { type: 'user', user_id: 'UANA' }, { type: 'text', text: ':\n' }] },
      { type: 'rich_text_list', style: 'ordered', elements: [{ type: 'rich_text_section', elements: [{ type: 'text', text: 'build' }] }, { type: 'rich_text_section', elements: [{ type: 'text', text: 'ship ' }, { type: 'emoji', name: 'rocket', unicode: '1f680' }] }] },
      { type: 'rich_text_quote', elements: [{ type: 'text', text: 'quoted' }] },
      { type: 'rich_text_preformatted', elements: [{ type: 'text', text: 'code()' }] },
      { type: 'rich_text_section', elements: [{ type: 'channel', channel_id: 'C1' }, { type: 'text', text: ' ' }, { type: 'emoji', name: 'custom_one' }] },
    ] }]
    expect(blocksText(blocks, names)).toBe('Plan for @Ana Lima:\n1. build\n2. ship 🚀\n> quoted\n```\ncode()\n```\n#eng :custom_one:')
  })
  test('files and bot attachments become words', () => {
    expect(messageText({ text: 'look', files: [{ name: 'a.png', mimetype: 'image/png' }, { title: 'Q3 plan', name: 'q3.pdf' }] }, names)).toBe('look\n[Image] a.png\n[File] Q3 plan')
    expect(messageText({ text: '', attachments: [{ fallback: 'Build passed' }] }, names)).toBe('Build passed')
  })
})

describe('the app manifest', () => {
  test('reads only: user scopes that read, no bot, Socket Mode, no token rotation', () => {
    const m = slackManifest()
    const scopes = m.oauth_config.scopes.user
    expect(scopes.every((s) => /:(history|read)$/.test(s))).toBe(true)
    expect((m.oauth_config.scopes as any).bot).toBeUndefined()
    expect((m as any).features).toBeUndefined() // no bot user, no app home: nothing but what reads
    expect(m.settings.socket_mode_enabled).toBe(true)
    expect(m.settings.token_rotation_enabled).toBe(false)
    expect(m.settings.event_subscriptions.user_events).toEqual(['message.channels', 'message.groups', 'message.im', 'message.mpim'])
    expect(m.display_information.long_description.length).toBeGreaterThanOrEqual(175)
    const url = new URL(slackCreateAppUrl())
    expect(url.origin + url.pathname).toBe('https://api.slack.com/apps')
    expect(JSON.parse(url.searchParams.get('manifest_json')!)).toEqual(m)
  })
})

describe('linking', () => {
  test('without a token: what to create in Slack, and nothing is called', async () => {
    const { b, s } = rig()
    const r = await b.link()
    expect(r.status).toBe('needs_token')
    expect(r.manifestUrl).toStartWith('https://api.slack.com/apps?new_app=1&manifest_json=')
    expect(r.steps!.length).toBeGreaterThanOrEqual(3)
    expect(s.calls.length).toBe(0)
    expect(b.current()).toMatchObject({ status: 'unlinked', readOnly: true, mode: 'app' })
  })

  test('the wrong kind of token is refused before Slack is asked', async () => {
    const { b, s } = rig()
    for (const [token, word] of [['xoxb-1-2', 'bot token'], ['xoxc-1-2', 'signed-in Slack'], ['xapp-1-2', 'app-level'], ['hello', "doesn't look like"]]) {
      const e = await b.link({ token }).catch((x) => x)
      expect(e.code).toBe('slack_wrong_token')
      expect(e.message).toContain(word)
      expect(e.message).not.toContain(token.length > 6 ? token : '\u0000')
    }
    expect(s.calls.length).toBe(0)
  })

  test('a token without the read scopes says which are missing', async () => {
    const { b, s } = rig()
    s.scopes = ['channels:history', 'channels:read']
    const e = await b.link({ token: s.userToken }).catch((x) => x)
    expect(e.code).toBe('slack_missing_scope')
    expect(e.message).toContain('im:history')
    expect(b.current().status).toBe('unlinked')
  })

  test('a revoked token says so in plain words', async () => {
    const { b, s } = rig()
    s.revoked = true
    const e = await b.link({ token: s.userToken }).catch((x) => x)
    expect(e.code).toBe('slack_signed_out')
    expect(e.message).toContain('Connect Slack again')
  })

  test('a good token links the workspace; the tokens are kept private on disk', async () => {
    const { b, s, home } = rig()
    const r = await b.link({ token: s.userToken })
    expect(r).toMatchObject({ status: 'linked', account: 'Acme', accountName: 'Me Myself', team: 'T0TEAM', realtime: false })
    const file = join(home, 'bridges', 'slack', 'tokens.json')
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ T0TEAM: { user: s.userToken } })
    expect(readFileSync(join(home, 'bridges', 'slack', 'state.json'), 'utf8')).not.toContain(s.userToken)
    expect(b.current()).toMatchObject({ status: 'linked', account: 'Acme', readOnly: true })
  })

  test('an app-level token is checked with Slack; a user token in its place is refused', async () => {
    const { b, s } = rig()
    const e = await b.link({ token: s.userToken, appToken: 'xapp-1-wrong' }).catch((x) => x)
    expect(e.code).toBe('slack_bad_app_token')
    expect(b.current().status).toBe('unlinked')
    const r = await b.link({ token: s.userToken, appToken: s.appToken })
    expect(r.realtime).toBe(true)
  })
})

describe('reading', () => {
  test('the first import: DMs, group DMs, and only the channels they take part in', async () => {
    const r = rig()
    await r.b.link({ token: r.s.userToken })
    r.b.start()
    await until(() => r.b.current().imported, 'the import to finish')
    const ms = r.messages()
    const byChat = (id: string) => ms.filter((m) => m.chat.id === `sl:T0TEAM:${id}`)

    // DM: names resolved, ids as promised, history (not new arrivals), rich text as words.
    const dm = byChat('DANA')
    expect(dm.map((m) => m.text)).toEqual(['hey, lunch?', 'yes! 1pm', 'see the doc 👍\n• one\n• two'])
    expect(dm[0]).toMatchObject({ network: 'slack', from: 'sl:T0TEAM:UANA', fromMe: false, history: true, sender: { id: 'sl:T0TEAM:UANA', name: 'Ana Lima', handle: '@ana' }, chat: { kind: 'dm', title: 'Ana Lima' } })
    expect(dm[0].id).toMatch(/^sl:T0TEAM:DANA:\d+\.\d{6}$/)
    expect(dm[1]).toMatchObject({ fromMe: true, from: '' })

    // Group DM: titled by first names, members known.
    const g = byChat('GMP')
    expect(g[0].chat).toMatchObject({ kind: 'group', title: 'Ana, Ben' })
    expect(g[0].chat.members.map((p) => p.name).sort()).toEqual(['Ana Lima', 'Ben Ode'])

    // A private channel they wrote in: thread reply points at its root, joins left out, bots kept.
    const priv = byChat('CPRIV')
    const root = priv.find((m) => m.text === 'shipping thursday')!
    expect(priv.find((m) => m.text === 'need QA first')!.replyTo).toBe(root.id)
    expect(priv.some((m) => m.text === 'joined')).toBe(false)
    expect(priv.find((m) => m.from === 'sl:T0TEAM:BGH')).toMatchObject({ text: 'PR #1 merged by @Ben Ode', sender: { name: 'GitHub' } })
    expect(root.chat.title).toBe('#launch')

    // A channel where they were @mentioned comes in; the noisy one they never touch doesn't.
    expect(byChat('CMENT').map((m) => m.text)).toEqual(['@Me Myself can you review?', 'unrelated'])
    expect(byChat('CNOISE')).toEqual([])
    // Older than the window: not imported.
    expect(byChat('DOLD')).toEqual([])

    // Slack's read mark is the unread count: one message after their own reply.
    const states = r.batches.flatMap((x) => x.chats || [])
    expect(states.find((c) => c.id === 'sl:T0TEAM:DANA')).toEqual({ id: 'sl:T0TEAM:DANA', unread: 1 })
    expect(r.batches.every((x) => x.ownsUnread)).toBe(true)
    expect(r.b.current().imported).toMatchObject({ messages: ms.length, chats: 4 })

    // Only methods that read, and every call with the user's own token.
    expect([...new Set(r.s.calls.map((c) => c.method))].every((m) => /^(auth\.test|users\.(info|conversations)|conversations\.(history|replies|info|members))$/.test(m))).toBe(true)
    // Every history read is bounded to the window.
    expect(r.s.calls.filter((c) => c.method === 'conversations.history').every((c) => c.params.oldest || c.params.limit === '50')).toBe(true)
  })

  test('WAFFLES_SLACK_CHANNELS=all brings in every channel', async () => {
    const r = rig({ channels: 'all' })
    await r.b.link({ token: r.s.userToken })
    r.b.start()
    await until(() => r.b.current().imported, 'the import')
    expect(r.messages().filter((m) => m.chat.id === 'sl:T0TEAM:CNOISE').length).toBe(30)
  })

  test('nothing is read before the node takes messages, and nothing is lost meanwhile', async () => {
    const r = rig()
    r.take.ok = false
    await r.b.link({ token: r.s.userToken })
    r.b.start()
    await until(() => r.b.current().waiting, 'waiting')
    expect(r.s.calls.filter((c) => c.method !== 'auth.test' && c.method !== 'users.info').length).toBe(0)
    r.take.ok = true
    await until(() => r.b.current().imported, 'the import')
    expect(r.b.current().waiting).toBeNull()
    expect(r.messages().some((m) => m.text === 'hey, lunch?')).toBe(true)
  })

  test('an import stopped half-way carries on where it was after a restart', async () => {
    const s = fakeSlack()
    seed(s)
    for (let i = 0; i < 8; i++) { s.conv({ id: `DX${i}`, kind: 'im', user: 'UBEN' }); s.post(`DX${i}`, { user: 'UBEN', text: `dm ${i}`, ts: ts(DAY + i) }) }
    const r1 = rig({}, s)
    await r1.b.link({ token: s.userToken })
    r1.b.start()
    await until(() => (r1.b.current().importing?.done ?? 0) >= 4, 'part of the import')
    await r1.b.stop()
    const had = new Set(r1.messages().map((m) => m.id))
    const st = JSON.parse(readFileSync(join(r1.home, 'bridges', 'slack', 'state.json'), 'utf8'))
    expect(st.teams.T0TEAM.import.queue.length).toBeGreaterThan(0)
    const calls = s.calls.length

    const r2 = new SlackBridge({ home: r1.home, api: s.url, pace: 0, tickMs: 5 })
    const got: BridgedMessage[] = []
    r2.onBatch((x) => { got.push(...x.messages); return true })
    r2.start()
    await until(() => r2.current().imported, 'the rest of the import')
    await r2.stop()
    // Nothing listed again, nothing already in read again.
    expect(s.calls.slice(calls).some((c) => c.method === 'users.conversations')).toBe(false)
    expect(got.filter((m) => had.has(m.id))).toEqual([])
    expect(new Set([...had, ...got.map((m) => m.id)]).size).toBe(r1.messages().length + got.length)
    expect([...had, ...got.map((m) => m.id)].filter((id) => /:DX\d:/.test(id)).length).toBe(8)
  })

  test('a 429 waits as Slack asks, then carries on', async () => {
    const r = rig()
    r.s.rateLimitOnce.add('conversations.history')
    await r.b.link({ token: r.s.userToken })
    r.b.start()
    await until(() => r.b.current().imported, 'the import', 8000)
    expect(r.messages().some((m) => m.text === 'hey, lunch?')).toBe(true)
  })

  test('read-only: the bridge has no way to send', async () => {
    const r = rig()
    await r.b.link({ token: r.s.userToken })
    expect((r.b as any).send).toBeUndefined()
  })
})

describe('following new messages', () => {
  test('polling: new messages, thread replies, a channel that starts involving them, read in Slack', async () => {
    const r = rig()
    await r.b.link({ token: r.s.userToken })
    r.b.start()
    await until(() => r.b.current().imported, 'the import')
    const before = r.messages().length

    const fresh = r.s.post('DANA', { user: 'UANA', text: 'still on for 1?' })
    const root = r.s.convs.get('CPRIV')!.messages.find((m) => m.text === 'shipping thursday')!
    r.s.post('CPRIV', { user: 'UANA', text: 'QA done', thread_ts: root.ts })
    r.s.post('CNOISE', { user: 'UBEN', text: `<@${r.s.me}> thoughts?` })
    // Everything is "due" straight away in this test.
    for (const c of Object.values((r.b as any).state.teams.T0TEAM.convs) as any[]) c.checkedAt = 0

    const dmNew = await until(() => r.messages().find((m) => m.text === 'still on for 1?'), 'the new DM')
    expect(dmNew.history).toBeUndefined()
    expect(dmNew.id).toBe(`sl:T0TEAM:DANA:${fresh.ts}`)
    const reply = await until(() => r.messages().find((m) => m.text === 'QA done'), 'the thread reply')
    expect(reply.replyTo).toBe(`sl:T0TEAM:CPRIV:${root.ts}`)
    // The noisy channel now involves them: it comes in, what led up to it as history.
    const ping = await until(() => r.messages().find((m) => m.text === '@Me Myself thoughts?'), 'the channel that now involves them')
    expect(ping.history).toBeUndefined()
    expect(r.messages().filter((m) => m.chat.id === 'sl:T0TEAM:CNOISE' && m.history).length).toBeGreaterThan(0)
    expect(r.messages().length).toBeGreaterThan(before + 3)

    // Unread follows Slack: two now; read it in Slack and it drops to zero here.
    await until(() => r.batches.flatMap((x) => x.chats || []).find((c) => c.id === 'sl:T0TEAM:DANA' && c.unread === 2), 'unread 2')
    r.s.convs.get('DANA')!.lastRead = fresh.ts
    ;(r.b as any).state.teams.T0TEAM.convs.DANA.readAt = 0
    await until(() => r.batches.flatMap((x) => x.chats || []).filter((c) => c.id === 'sl:T0TEAM:DANA').pop()?.unread === 0, 'read in Slack')
  })

  test('Socket Mode: new messages at once, edits, deletes, acknowledgements; polling only as a safety net', async () => {
    const r = rig()
    await r.b.link({ token: r.s.userToken, appToken: r.s.appToken })
    r.b.start()
    await until(() => r.b.current().imported, 'the import')
    await until(() => r.s.sockets() === 1 && (r.b.current() as any).workspaces[0].live, 'the live connection')
    const t = ts()
    r.s.emit({ type: 'message', channel: 'DANA', channel_type: 'im', user: 'UANA', text: 'live one', ts: t })
    const m = await until(() => r.messages().find((x) => x.text === 'live one'), 'the live message', 2000)
    expect(m).toMatchObject({ id: `sl:T0TEAM:DANA:${t}`, from: 'sl:T0TEAM:UANA' })
    expect(m.history).toBeUndefined()
    expect(r.s.acks.length).toBeGreaterThan(0)

    r.s.emit({ type: 'message', subtype: 'message_changed', channel: 'DANA', message: { type: 'message', user: 'UANA', text: 'live one (edited)', ts: t }, ts: ts() })
    await until(() => r.batches.flatMap((x) => x.updates || []).find((u) => u.id === `sl:T0TEAM:DANA:${t}` && u.text === 'live one (edited)'), 'the edit')
    r.s.emit({ type: 'message', subtype: 'message_deleted', channel: 'DANA', deleted_ts: t, ts: ts() })
    await until(() => r.batches.flatMap((x) => x.removed || []).includes(`sl:T0TEAM:DANA:${t}`), 'the delete')

    // A channel they don't take part in stays out, until something involves them.
    r.s.emit({ type: 'message', channel: 'CNOISE', channel_type: 'channel', user: 'UANA', text: 'more noise', ts: ts() })
    r.s.emit({ type: 'message', channel: 'CNOISE', channel_type: 'channel', user: 'UCAT', text: `<@${r.s.me}> look`, ts: ts() })
    await until(() => r.messages().find((x) => x.text === '@Me Myself look'), 'the mention')
    expect(r.messages().some((x) => x.text === 'more noise' && !x.history)).toBe(false)

    // Slack asks for a reconnect now and then: it reconnects.
    r.s.dropSockets()
    await until(() => r.s.sockets() === 1, 'the reconnect', 4000)
    const t2 = ts()
    r.s.emit({ type: 'message', channel: 'GMP', channel_type: 'mpim', user: 'UBEN', text: 'after reconnect', ts: t2 })
    await until(() => r.messages().find((x) => x.text === 'after reconnect'), 'a message after the reconnect')
  })
})

describe('unlinking and the node', () => {
  test('unlink forgets the keys; what came in stays', async () => {
    const r = rig()
    await r.b.link({ token: r.s.userToken })
    await r.b.unlink()
    expect(existsSync(join(r.home, 'bridges', 'slack', 'tokens.json'))).toBe(false)
    expect(r.b.current()).toMatchObject({ status: 'unlinked', account: null, reason: 'unlinked' })
  })

  test('createBridges: Slack on by default, off when asked', () => {
    const home = mkdtempSync(join(tmpdir(), 'waffles-slack-cb-'))
    expect(createBridges({ home, whatsapp: false }).has('slack')).toBe(true)
    expect(createBridges({ home, whatsapp: false, slack: false }).has('slack')).toBe(false)
  })
})

describe('through the node', () => {
  let fake: FakeServer
  let s: FakeSlack
  let home: string
  let node: WafflesNode
  const rpc = (m: string, p: Record<string, unknown> = {}) => node.call(m, p) as Promise<any>

  beforeAll(async () => {
    fake = fakeServer()
    s = fakeSlack()
    seed(s)
    home = mkdtempSync(join(tmpdir(), 'waffles-slack-node-'))
    saveConfig(home, { server: fake.url, deviceName: 'alice-mac' })
    fake.expectLogin({ id: 'u_alice', name: 'Alice' })
    await login({ home, openUrl: () => {}, say: () => {}, intervalMs: 5 })
    node = await startNode({ home, readingMs: 50, bridges: { whatsapp: false, slack: { api: s.url, pace: 0, tickMs: 5 } } })
    await until(() => node.connected, 'node to connect')
  })
  afterAll(async () => {
    await node?.stop().catch(() => {})
    fake.stop()
    s.stop()
  })

  test('status before linking; link without a token gives the app to create', async () => {
    expect(await rpc('bridge', { op: 'status', network: 'slack' })).toMatchObject({ network: 'slack', status: 'unlinked', readOnly: true })
    const r = await rpc('bridge', { op: 'link', network: 'slack' })
    expect(r).toMatchObject({ network: 'slack', status: 'needs_token' })
    expect(r.manifestUrl).toContain('manifest_json=')
  })

  test('linking brings the chats in, read-only, unread from Slack; sending says reply in Slack', async () => {
    const r = await rpc('bridge', { op: 'link', network: 'slack', token: s.userToken })
    expect(r).toMatchObject({ network: 'slack', status: 'linked', account: 'Acme' })
    await until(async () => (await rpc('bridge', { op: 'status', network: 'slack' })).imported, 'the import')
    const st = await rpc('state')
    expect(st.bridges.slack).toMatchObject({ status: 'linked', readOnly: true, account: 'Acme' })
    const dm = st.chats.find((c: any) => c.id === 'sl:T0TEAM:DANA')
    expect(dm).toMatchObject({ transport: 'slack', kind: 'dm', title: 'Ana Lima' })
    expect(dm.unread?.u_alice ?? dm.unread).toBe(1)
    expect(st.chats.some((c: any) => c.id === 'sl:T0TEAM:CNOISE')).toBe(false)
    const status = await rpc('bridge', { op: 'status', network: 'slack' })
    expect(status.here.chats).toBe(4)
    const e = await rpc('send', { chat: 'sl:T0TEAM:DANA', text: 'hi' }).catch((x) => x)
    expect(e.code).toBe('slack_read_only')
    // The token is nowhere in what the node shows.
    expect(JSON.stringify(st)).not.toContain(s.userToken)
    expect(JSON.stringify(status)).not.toContain(s.userToken)
  })

  test('unlink through the node', async () => {
    expect(await rpc('bridge', { op: 'unlink', network: 'slack' })).toMatchObject({ ok: true, status: 'unlinked' })
    expect((await rpc('bridge', { op: 'status', network: 'slack' })).status).toBe('unlinked')
  })
})
