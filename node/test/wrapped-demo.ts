// A made-up year of WhatsApp in a throwaway home, for wrapped.test.ts and for
// looking at the story: bun test/wrapped-demo.ts <new folder>, then
// WAFFLES_HOME=<that folder> bun src/cli.ts daemon --here

import { existsSync } from 'node:fs'
import { saveConfig } from '../src/paths'
import { openStore } from '../src/store'

export const ME = 'u_me'
export function put(store: ReturnType<typeof openStore>, chat: { id: string; name: string; kind?: 'dm' | 'group'; sees?: boolean }) {
  const other = `${chat.id}/p`
  const kind = chat.kind ?? 'dm'
  store.putUser({ id: other, name: kind === 'dm' ? chat.name : 'Someone' })
  store.putChat({ id: chat.id, kind, title: chat.name, transport: 'whatsapp', members: [ME, other], sees: { [ME]: chat.sees ?? true } })
  let n = 0
  return (mine: boolean, ts: number, text: string, extra = {}) => store.putMessage({ id: `${chat.id}/${n++}`, chatId: chat.id, from: mine ? ME : other, kind: 'text', text, ts, via: 'whatsapp', reactions: {}, ...extra })
}

export function demoYear(home: string, year: number, until = new Date(year, 11, 24, 12).getTime()) {
  const store = openStore(home)
  saveConfig(home, { server: 'http://127.0.0.1:9', user: { id: ME, name: 'Demo' } })
  let seed = 7
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff)
  const pick = <T>(xs: T[]) => xs[Math.floor(rnd() * xs.length)]
  const lines = ['on my way', 'hahaha stop', 'love you ❤️', 'did you eat?', 'miss you', 'thank you so much', 'call me later?', '[Photo]', '[Voice message]', 'lol 😂', 'proud of you 🥹', 'see you sunday', 'ok ❤️', 'what time', 'good luck today 🍀', 'home safe']
  const chats = [
    { id: 'wa:1', name: 'Mum', often: 0.93, much: 9 }, { id: 'wa:2', name: 'Theo', often: 0.7, much: 8 }, { id: 'wa:3', name: 'Priya', often: 0.5, much: 8 },
    { id: 'wa:4', name: 'Nana', often: 0.35, much: 5 }, { id: 'wa:5', name: 'Sam', often: 0.3, much: 6 }, { id: 'wa:6', name: 'Jo from uni', often: 0.4, much: 6, ends: 5 },
    { id: 'wa:7', name: 'Sunday dinner', often: 0.6, much: 10, kind: 'group' as const },
  ]
  store.tx(() => {
    for (const c of chats) {
      const say = put(store, c)
      for (let d = new Date(year, 0, 1); d.getTime() < until && d.getMonth() < (c.ends ?? 12); d.setDate(d.getDate() + 1)) {
        if (rnd() > c.often) continue
        let ts = new Date(year, d.getMonth(), d.getDate(), pick([8, 9, 12, 13, 17, 18, 19, 20, 21, 21, 21, 22, 23]), Math.floor(rnd() * 59)).getTime()
        for (let i = 0, n = 2 + Math.floor(rnd() * c.much * 2), mine = rnd() < 0.55; i < n && ts < until; i++, mine = !mine) { say(mine, ts, pick(lines)); ts += Math.floor(rnd() * 9 * 60_000) }
      }
    }
  })
  store.db.close()
}

if (import.meta.main) {
  const home = process.argv[2]
  if (!home || existsSync(home)) { console.error('Give a folder that does not exist yet.'); process.exit(1) }
  demoYear(home, 2026)
}
