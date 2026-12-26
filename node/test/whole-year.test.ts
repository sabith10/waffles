// A question about a whole year: an agent must be able to see that a chat has
// more than its newest page, start from any date, and pick chats by how much
// was said, not by who wrote last.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { login } from '../src/login'
import { startNode, type WafflesNode } from '../src/node'
import { saveConfig } from '../src/paths'
import { fakeServer, type FakeServer } from './fake-server'
import { fakeWhatsApp, type FakeWhatsApp } from './fake-wa-local'

const ME = '447700900000@s.whatsapp.net'
const YEAR = '447700900111@s.whatsapp.net' // written in all year
const SPRING = '447700900222@s.whatsapp.net' // busy in spring, quiet since
const LATEST = '447700900333@s.whatsapp.net' // one message, today
const START = Date.UTC(2025, 0, 1)
const DAY = 86400_000
const id = (jid: string) => `wa:${jid}`

describe('a question about a whole year', () => {
  let fake: FakeServer, home: string, node: WafflesNode, wa: FakeWhatsApp
  const ask = (m: string, p: Record<string, unknown> = {}) => node.call(m, p, { person: false }) as Promise<any>
  const months = (r: any) => [...new Set(r.messages.map((m: any) => m.time.slice(0, 7)))]
  beforeAll(async () => {
    fake = fakeServer()
    home = mkdtempSync(join(tmpdir(), 'waffles-year-'))
    wa = fakeWhatsApp(join(home, 'wa'))
    for (const [jid, name] of [[YEAR, 'All Year'], [SPRING, 'Spring Friend'], [LATEST, 'Just Now']]) wa.chat(jid, name, 0)
    for (let d = 0; d < 360; d++) for (let k = 0; k < 3; k++) wa.message(YEAR, `day ${d} number ${k}`, { ts: START + d * DAY + k * 1000 })
    for (let i = 0; i < 1500; i++) wa.message(SPRING, `spring ${i}`, { ts: START + 70 * DAY + Math.floor(i / 5) * 1000 }) // five to a second, as in a burst
    wa.message(LATEST, 'hi', { ts: START + 361 * DAY })
    saveConfig(home, { server: fake.url, deviceName: 'test' })
    fake.expectLogin({ id: 'u_me', name: 'Me' })
    await login({ home, openUrl: () => {}, say: () => {}, intervalMs: 5 })
    node = await startNode({ home, readingMs: 5, bridges: { whatsapp: { mode: 'local', local: { dataDir: wa.dir, account: { jid: ME, name: 'Me' }, pollMs: 20, historyDays: 0 } } } })
    for (const end = Date.now() + 4000; Date.now() < end;) { const r = await ask('inbox').catch(() => null); if (r?.chats?.length === 3 && !r.notices) break; await Bun.sleep(20) }
  })
  afterAll(async () => { await node?.stop().catch(() => {}); fake?.stop(); rmSync(home, { recursive: true, force: true }) })

  test('a page says how much of the chat it is not', async () => {
    const r = await ask('read', { chat: id(YEAR), limit: 200 })
    expect(r.history).toEqual({ messages: 1080, first: '2025-01-01', last: '2025-12-26' })
    expect(r.messages[0].time.slice(0, 10) > '2025-11-01').toBe(true) // the largest page is only the last weeks
    expect(r).toMatchObject({ more: true, before: r.messages[0].id })
    expect(r.note).toContain(`before ${r.messages[0].time.slice(0, 10)}`)
  })

  test('any month is one call away', async () => {
    const r = await ask('read', { chat: id(YEAR), after: '2025-03-01', before: '2025-04-01', limit: 200 })
    expect(months(r)).toEqual(['2025-03'])
    expect(r.messages[0].text).toBe('day 59 number 0') // from the start of the period, oldest first
    // Read on to the end of the period, and no further.
    const texts = r.messages.map((m: any) => m.text)
    for (let x = r; x.more;) { x = await ask('read', { chat: id(YEAR), after: x.after, before: '2025-04-01', limit: 200 }); texts.push(...x.messages.map((m: any) => m.text)) }
    expect(texts).toHaveLength(31 * 3)
    expect(new Set(texts).size).toBe(31 * 3)
    expect(texts.at(-1)).toBe('day 89 number 2')
    expect(await ask('read', { chat: id(YEAR), after: '2026-06-01' })).toMatchObject({ messages: [], history: { last: '2025-12-26' } })
  })

  test('a date that means nothing is an error, not the newest messages', async () => {
    for (const p of [{ before: 'the end of March' }, { after: 'spring' }]) await expect(ask('read', { chat: id(YEAR), ...p })).rejects.toMatchObject({ code: 'bad_request' })
    await expect(ask('inbox', { since: 'last spring' })).rejects.toMatchObject({ code: 'bad_request' })
  })

  test('paging misses nothing when many messages share a second', async () => {
    for (const way of ['before', 'after'] as const) {
      const got: string[] = []
      let r = await ask('read', { chat: id(SPRING), limit: 200, ...(way === 'after' ? { after: '2025-01-01' } : {}) })
      for (;;) { got.push(...r.messages.map((m: any) => m.text)); if (!r.more) break; r = await ask('read', { chat: id(SPRING), limit: 200, [way]: r[way] }) }
      expect(got).toHaveLength(1500)
      expect(new Set(got).size).toBe(1500)
    }
  })

  test('the inbox shows which chats were busy, whoever wrote last', async () => {
    const of = (r: any) => Object.fromEntries(r.chats.map((c: any) => [c.title, c.history]))
    expect(of(await ask('inbox'))).toMatchObject({ 'Just Now': { messages: 1 }, 'Spring Friend': { messages: 1500, first: '2025-03-12' } })
    expect(of(await ask('inbox', { since: '2025-12-01' }))['All Year']).toEqual({ messages: 1080, first: '2025-01-01', last: '2025-12-26', since: 26 * 3 })
  })
})
