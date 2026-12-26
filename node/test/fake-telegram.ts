// A pretend Telegram: an account with chats and messages, behind the same
// interface the bridge reads the real one through (TelegramApi). Nothing here
// can reach Telegram.

import type { TelegramApi, TgChat, TgHandlers, TgMessage, TgPerson } from '../src/bridges/telegram'

export type FakeTelegram = ReturnType<typeof fakeTelegram>

export function fakeTelegram(me: TgPerson = { id: 1000, name: 'Alice', handle: '@alice' }) {
  const chats = new Map<number, TgChat>()
  const messages = new Map<number, TgMessage[]>()
  let handlers: TgHandlers | null = null
  let nextId = 0
  let signedIn = false
  const calls = { history: 0, chats: 0, logOut: 0, close: 0, made: 0 }
  // Signing in: what the phone does.
  let twoStep: string | null = null
  let scan: (() => void) | null = null
  let qrs = 0

  const api = (): TelegramApi => {
    calls.made++
    return {
      async resume() { return signedIn ? me : null },
      async signIn(o) {
        const timer = setInterval(() => o.onQr(`tg://login?token=fake-${++qrs}`, Date.now() + 30_000), 40)
        o.onQr(`tg://login?token=fake-${++qrs}`, Date.now() + 30_000)
        try {
          await new Promise<void>((resolve, reject) => {
            scan = resolve
            o.signal.addEventListener('abort', () => reject(new Error('aborted')))
          })
        } finally { clearInterval(timer) }
        if (twoStep !== null) for (;;) {
          if ((await o.password()) === twoStep) break
          o.wrongPassword()
        }
        signedIn = true
        return me
      },
      async chats() { calls.chats++; return [...chats.values()].map((c) => ({ ...c })) },
      async history(chat, o) {
        calls.history++
        const all = (messages.get(chat) || []).slice().sort((a, b) => b.id - a.id)
        return all.filter((m) => !o.before || m.id < o.before).slice(0, o.limit).map((m) => ({ ...m }))
      },
      listen(h) { handlers = h },
      async logOut() { calls.logOut++; signedIn = false },
      async close() { calls.close++; handlers = null },
    }
  }

  function chat(c: Partial<TgChat> & { id: number; title: string }) {
    const full: TgChat = { kind: c.id < 0 ? 'group' : 'dm', unread: 0, ...c }
    chats.set(c.id, full)
    if (!messages.has(c.id)) messages.set(c.id, [])
    return full
  }
  // A message as Telegram has it. `live`: it arrives now (the bridge hears of it); otherwise it is history.
  function message(chatId: number, text: string, o: Partial<TgMessage> & { live?: boolean } = {}) {
    const c = chats.get(chatId)
    if (!c) throw new Error(`no chat ${chatId}`)
    const { live, ...rest } = o
    const m: TgMessage = { id: ++nextId, chat: chatId, ts: Date.now(), text, fromMe: false, ...(c.kind === 'dm' || rest.fromMe ? {} : { sender: { id: 2000, name: 'Someone Else' } }), ...rest }
    messages.get(chatId)!.push(m)
    c.lastAt = Math.max(c.lastAt || 0, m.ts)
    if (!m.fromMe) c.unread++
    if (live) handlers?.message({ ...m })
    return m
  }
  return {
    api, calls, chat, message, me,
    get listening() { return !!handlers },
    get qrs() { return qrs },
    signedIn: (on = true) => { signedIn = on },
    twoStep: (p: string | null) => { twoStep = p },
    scan: () => { const s = scan; scan = null; s?.() },
    edit(m: TgMessage, text: string, extra: Partial<TgMessage> = {}) { Object.assign(m, { text, ...extra }); handlers?.edited({ ...m }) },
    remove(m: TgMessage) {
      const c = chats.get(m.chat)!
      messages.set(m.chat, messages.get(m.chat)!.filter((x) => x !== m))
      handlers?.deleted([m.id], c.ownIds ? c.id : null)
    },
    read(chatId: number) { chats.get(chatId)!.unread = 0; handlers?.read(chatId, 0) },
    endSession() { signedIn = false; handlers?.loggedOut() },
  }
}
