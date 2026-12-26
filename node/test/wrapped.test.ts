// `waffles wrapped`: the counting, what is safe to post, and what an agent may see and add.

import { describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore } from '../src/store'
import { startNode, savePicture } from '../src/node'
import { agentCards, cards, datesOf, defaultYear, emojiIn, facts, inSeason, reachesBack, story, wrappedCmd } from '../src/wrapped'
import { draw } from '../src/wrapped-card'
import { demoYear, ME, put } from './wrapped-demo'

const home = () => mkdtempSync(join(tmpdir(), 'waffles-wrapped-'))
const at = (month: number, day: number, h = 12, m = 0) => new Date(2026, month - 1, day, h, m).getTime()
const NOW = at(12, 24)

function small() {
  const store = openStore(home())
  const mum = put(store, { id: 'wa:mum', name: 'Mum' })
  // Seven days in a row, across the spring clock change. Mum starts; the answer takes 10 minutes.
  for (let d = 26; d < 33; d++) { mum(false, at(3, d, 9), 'morning'); mum(true, at(3, d, 9, 10), d === 26 ? 'love you ❤️❤️' : 'haha hi') }
  for (const t of ['i love your coat', 'really', 'where from']) mum(true, at(1, 2, 23), t)
  mum(true, at(4, 20), 'gone', { deleted: true })
  mum(true, new Date(2025, 11, 31).getTime(), 'last year')
  const num = put(store, { id: 'wa:num', name: '+44 7700 900111' })
  for (let i = 0; i < 6; i++) { num(false, at(5, 1, 10, i), 'code'); num(true, at(5, 1, 11, i), 'ok') }
  const secret = put(store, { id: 'wa:secret', name: 'Hidden One', sees: false })
  for (let d = 1; d < 9; d++) for (let i = 0; i < 5; i++) { secret(true, at(2, d, 14, i * 2), '[Voice message]'); secret(false, at(2, d, 14, i * 2 + 1), 'yes') }
  return store
}

describe('waffles wrapped', () => {
  test('counts', async () => {
    const f = await facts(small().db, ME, { year: 2026, now: NOW })
    expect(f.wholeYear).toBe(true)
    expect(f.sent).toBe(7 + 3 + 6 + 40)
    expect(f.received).toBe(7 + 6 + 40)
    expect(f.people.map((p) => p.name)).toEqual(['Hidden One', 'Mum', null])
    expect(f.people[1].streak).toBe(7)
    expect(f.laughs).toBe(6)
    expect(f.emoji[0]).toEqual({ emoji: '❤️', count: 2 })
    expect(f.voice).toBe(40)
    // 1 + 7 with Mum (she started 7), 1 with the number, 8 with Hidden One (all mine).
    expect(f.startsPct).toBe(Math.round((9 / 17) * 100))
    expect(f.quiet?.name).toBe('Hidden One')
  })

  test('says so when the messages start later in the year', async () => {
    const store = openStore(home())
    put(store, { id: 'wa:a', name: 'A' })(true, at(8, 3), 'hi')
    const f = await facts(store.db, ME, { year: 2026, now: NOW })
    expect(f.wholeYear).toBe(false)
    expect(cards(f)[0].kicker).toBe('Since 3 August on WhatsApp')
  })

  test('a few stray old messages do not make a whole year', async () => {
    const store = openStore(home())
    const a = put(store, { id: 'wa:a', name: 'A' })
    put(store, { id: 'wa:old', name: 'Old' })(false, at(1, 3), 'the last of an older chat')
    a(true, at(1, 20), 'another')
    for (let d = 0; d < 200; d++) for (let i = 0; i < 20; i++) a(i % 2 === 0, at(2, 9 + d, 10, i), 'hi')
    const f = await facts(store.db, ME, { year: 2026, now: NOW })
    expect(f.wholeYear).toBe(false)
    expect(cards(f)[0].kicker).toBe('Since 9 February on WhatsApp')
    expect(f.sent + f.received).toBe(4000) // the strays are not counted
    expect(datesOf(f)).toBe('9 February – 24 December 2026')
    // Someone who hardly writes still has their whole year.
    expect(reachesBack([at(1, 4), at(3, 1), at(6, 1), at(11, 1)], at(1, 1, 0))).toBe(at(1, 1, 0))
  })

  test('left on read: only a question, only until you write, and not if it is still unread', async () => {
    const make = async (unread: boolean, last: string) => {
      const store = openStore(home())
      const p = put(store, { id: 'wa:p', name: 'Priya' })
      if (unread) store.putChat({ ...store.chat('wa:p')!, unread: { [ME]: 1 } })
      for (let i = 0; i < 25; i++) { p(false, at(1, 5 + i, 10), 'morning'); p(true, at(1, 5 + i, 11), 'hi') }
      p(false, at(3, 1), 'dinner friday?'); p(false, at(3, 2), 'hello'); p(true, at(3, 13), 'sorry!')
      p(false, at(12, 1), last)
      return (await facts(store.db, ME, { year: 2026, now: NOW })).waited
    }
    expect(await make(false, 'ok bye')).toMatchObject({ name: 'Priya', days: 12, open: false })
    expect(await make(false, 'see https://x.test/?a=1')).toMatchObject({ days: 12 })
    expect(await make(false, 'are you home?')).toMatchObject({ days: 23, open: true })
    expect(await make(true, 'are you home?')).toMatchObject({ days: 12, open: false })
  })

  test('the voice note warrior: across chats, named people only', async () => {
    const store = openStore(home())
    const p = put(store, { id: 'wa:p', name: 'Priya' }), n = put(store, { id: 'wa:n', name: '+44 7700 900111' }), g = put(store, { id: 'wa:g', name: 'Sunday', kind: 'group' })
    for (let i = 0; i < 9; i++) n(false, at(1, 2, 9, i), '[Voice message]')
    for (let i = 0; i < 4; i++) { p(false, at(1, 3, 9, i), '[Voice message]'); g(false, at(1, 4, 9, i), '[Voice message]', { from: 'wa:p/p' }) }
    p(true, at(1, 5), '[Voice message]')
    const f = await facts(store.db, ME, { year: 2026, now: NOW })
    expect(f.warrior).toEqual({ id: 'wa:p/p', name: 'Priya', count: 8 })
    expect(cards(f).find((c) => c.id === 'warrior')!.big).toBe('Priya')
  })

  test('photos and voice notes: named for whichever there is more of, one is singular', async () => {
    const f = await facts(small().db, ME, { year: 2026, now: NOW })
    const media = (voice: number, photos: number) => { const c = cards({ ...f, voice, photos }).find((c) => c.id === 'media')!; return `${c.kicker}: ${c.big} ${c.line}` }
    expect(media(1, 271)).toBe('Easier to show than tell: 271 photos sent, plus 1 voice note.')
    expect(media(40, 1)).toBe('Too long to type: 40 voice notes sent, plus 1 photo.')
    expect(media(0, 12)).toBe('Easier to show than tell: 12 photos sent.')
    expect(media(12, 0)).toBe('Too long to type: 12 voice notes sent.')
  })

  test('someone the user hasn’t talked to in a while, unless they have since the year ended', async () => {
    const store = small()
    const quiet = async () => cards(await facts(store.db, ME, { year: 2026, now: new Date(2027, 0, 9).getTime() })).find((c) => c.id === 'quiet')
    expect(await quiet()).toMatchObject({ kicker: 'You haven’t talked in a while', big: 'Hidden One', line: '80 messages between you, and none since 8 February. Been meaning to say hi?' })
    put(store, { id: 'wa:secret2', name: 'x' }) // another chat changes nothing
    store.putMessage({ id: 'wa:secret/new', chatId: 'wa:secret', from: ME, kind: 'text', text: 'happy new year', ts: new Date(2027, 0, 2).getTime(), via: 'whatsapp', reactions: {} })
    expect(await quiet()).toBeUndefined()
  })

  test('in January: the dates end with the year, and an answer given since then counts', async () => {
    const store = openStore(home())
    const jan = new Date(2027, 0, 9).getTime()
    const a = put(store, { id: 'wa:a', name: 'Ana' })
    for (let i = 0; i < 25; i++) { a(true, at(1, 2 + i, 9), 'hi'); a(false, at(1, 2 + i, 10), 'hello') }
    a(false, at(12, 10), 'are you coming?')
    const open = await facts(store.db, ME, { year: 2026, now: jan })
    expect(datesOf(open)).toBe('1 January – 31 December 2026')
    expect(open.waited).toMatchObject({ name: 'Ana', days: 22, open: true })
    a(true, new Date(2027, 0, 2, 12).getTime(), 'yes!')
    expect((await facts(store.db, ME, { year: 2026, now: jan })).waited).toMatchObject({ name: 'Ana', days: 23, open: false })
  })

  test('the agent gets no chat it may not see', async () => {
    const f = await facts(small().db, ME, { year: 2026, now: NOW, agent: true })
    expect(JSON.stringify(f)).not.toContain('Hidden One')
    expect(f.sent).toBe(16)
  })

  test('every card talks to the person, and the private one is marked', async () => {
    const h = home()
    demoYear(h, 2026)
    const all = cards(await facts(openStore(h).db, ME, { year: 2026, now: NOW }))
    expect(all.filter((c) => c.private).map((c) => [c.id, c.big])).toEqual([['quiet', 'Jo from uni']])
    for (const c of all) expect(`${c.kicker} ${c.big ?? ''} ${c.line}`).not.toMatch(/\b(I|I’m|me|my|mine|we|us|our)\b/i)
  })

  test('the story: the agent’s cards before the last', async () => {
    const h = home()
    demoYear(h, 2026)
    const file = join(h, 'mine.json')
    writeFileSync(file, JSON.stringify([{ kicker: 'Our joke', big: '<img src=x>', line: 'Nine months & counting.' }]))
    const out: string[] = []
    const say = (s = '') => void out.push(s)
    await wrappedCmd(h, ['add', file, '--year', '2026'], say)
    if (process.platform !== 'win32') expect(statSync(join(h, 'wrapped', 'cards-2026.json')).mode & 0o777).toBe(0o600)
    const { slides } = await story(h, 2026)
    expect(slides.at(-2)!.id).toBe('agent-1')
    expect(slides.at(-2)!.svg).toContain('Written by your AI')
    expect(slides.at(-2)!.svg).not.toContain('<img')
    await wrappedCmd(h, ['clear', '--year', '2026'], say)
    expect((await story(h, 2026)).slides.some((s) => s.id.startsWith('agent'))).toBe(false)
    out.length = 0
    await wrappedCmd(h, ['facts', '--year', '2026'], say)
    expect(JSON.parse(out.join('')).year).toBe(2026)
  })

  test('offered in December and January, until hidden, and only with messages to count', async () => {
    expect([0, 1, 5, 10, 11].map((m) => inSeason(new Date(2027, m, 15)))).toEqual([true, false, false, false, true])
    const h = home()
    demoYear(h, 2026)
    const node = await startNode({ home: h, bridges: { whatsapp: false } as any })
    try {
      const show = async () => ((await node.call('wrapped', { op: 'offer' }, { person: true })) as any).show
      expect(await show()).toBe(inSeason())
      await node.call('wrapped', { op: 'hide' }, { person: true })
      expect(await show()).toBe(false)
    } finally { await node.stop() }
  })

  test('only the person opens it, through the node', async () => {
    const h = home()
    demoYear(h, new Date().getFullYear(), Date.now())
    const node = await startNode({ home: h, bridges: { whatsapp: false } as any })
    try {
      await expect(node.call('wrapped', {}, { person: false })).rejects.toThrow('only the person')
      if (new Date().getMonth() > 0) expect(((await node.call('wrapped', {}, { person: true })) as any).slides.length).toBeGreaterThan(2)
    } finally { await node.stop() }
  })

  test('saves only a PNG, under a plain name, over nothing', () => {
    const d = home()
    const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from('x')]).toString('base64')
    expect(savePicture('waffles-wrapped-total', png, d)).toBe(join(d, 'waffles-wrapped-total.png'))
    expect(savePicture('waffles-wrapped-total', png, d)).toBe(join(d, 'waffles-wrapped-total-2.png'))
    expect(() => savePicture('../x', png, d)).toThrow('not a picture')
    expect(() => savePicture('x', Buffer.from('#!/bin/sh').toString('base64'), d)).toThrow('not a picture')
  })

  test('finds every kind of emoji, whole', () => {
    expect([...emojiIn('ok ❤️1️⃣ 👩🏽‍🚀 7 🇬🇧é👍🏿 caf\u00e9 😂😂 #️⃣ 10')]).toEqual(['❤️', '1️⃣', '👩🏽‍🚀', '🇬🇧', '👍🏿', '😂', '😂', '#️⃣'])
  })

  test('refuses cards of the wrong shape, and a home with nothing in it', async () => {
    expect(() => agentCards('{')).toThrow('not JSON')
    expect(() => agentCards('[]')).toThrow('1 to 6')
    expect(() => agentCards(JSON.stringify([{ kicker: 'a', big: 'b'.repeat(41), line: 'c' }]))).toThrow('"big"')
    const h = home()
    await expect(wrappedCmd(h, [], () => {})).rejects.toThrow('Sign in to Waffles')
    expect(existsSync(join(h, 'node.db'))).toBe(false)
  })

  test('long names are cut to fit, and January means last year', () => {
    const svg = draw({ id: 'x', tone: 'cream', kicker: 'k', line: 'l', rows: [{ label: 'W'.repeat(90), value: 3 }] }, 'f')
    expect(svg).toContain('…</text>')
    expect(defaultYear(new Date(2027, 0, 3))).toBe(2026)
    expect(defaultYear(new Date(2026, 11, 24))).toBe(2026)
  })
})
