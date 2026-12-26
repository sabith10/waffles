// The connection to Telegram that ./telegram.ts reads through: Telegram's own
// API for apps that sign in as the person (MTProto), spoken by the mtcute
// library. Only reading calls are made here: the account, the chat list, a
// chat's messages, and the updates Telegram sends. Nothing is sent, nothing is
// marked read, and the account is never shown as online.
//
// Telegram asks every such app to sign in with its own app id
// (core.telegram.org/api/obtaining_api_id). Ours is given to the build
// (WAFFLES_TELEGRAM_API_ID and WAFFLES_TELEGRAM_API_HASH; build.sh writes them
// into the program), or to a copy run from source in the environment. Without
// one there is no Telegram here.

import { hostname } from 'node:os'
import { join } from 'node:path'
import type { TelegramApi, TgChat, TgHandlers, TgMessage, TgPerson } from './telegram'

export function telegramApp(): { id: number; hash: string } | null {
  // Spelled out so the build can write the values in.
  const id = Number(process.env.WAFFLES_TELEGRAM_API_ID || 0)
  const hash = process.env.WAFFLES_TELEGRAM_API_HASH || ''
  return id > 0 && hash ? { id, hash } : null
}

const MEDIA: Record<string, string> = {
  photo: 'Photo', video: 'Video', voice: 'Voice message', audio: 'Audio', document: 'File', sticker: 'Sticker', contact: 'Contact',
  location: 'Location', live_location: 'Location', venue: 'Location', poll: 'Poll', todo: 'List', dice: 'Dice', game: 'Game', invoice: 'Invoice', story: 'Story', paid: 'Paid media',
}
const GONE = new Set(['AUTH_KEY_UNREGISTERED', 'SESSION_REVOKED', 'USER_DEACTIVATED', 'USER_DEACTIVATED_BAN', 'AUTH_KEY_DUPLICATED'])
const gone = (e: unknown) => GONE.has(String((e as { text?: string })?.text || ''))

export async function telegramClient(dir: string, app: { id: number; hash: string }, o: { version?: string; log?: (...a: unknown[]) => void } = {}): Promise<TelegramApi> {
  // Loaded only when Telegram is used: it is a large library.
  const { TelegramClient } = await import('@mtcute/bun')
  const tg = new TelegramClient({
    apiId: app.id,
    apiHash: app.hash,
    storage: join(dir, 'session'),
    // What the person sees under Settings › Devices.
    initConnectionOptions: { deviceModel: `Waffles on ${hostname().replace(/\.local$/, '')}`, appVersion: o.version || '0' },
  })
  tg.log.mgr.level = 0

  const person = (u: any): TgPerson => ({ id: u.id, name: u.displayName || '', ...(u.username ? { handle: `@${u.username}` } : u.phoneNumber ? { handle: `+${u.phoneNumber}` } : {}) })
  const chat = (d: any): TgChat => {
    const p = d.peer
    const base = { id: p.id as number, title: (p.displayName as string) || 'Telegram chat', unread: d.unreadCount || 0, ...(d.isMuted ? { muted: true } : {}), ...(d.isArchived ? { archived: true } : {}), ...(d.lastMessage?.date ? { lastAt: d.lastMessage.date.getTime() } : {}) }
    if (p.type === 'user') {
      const skip = p.isSelf ? 'self' : p.isBot ? 'bot' : p.isSupport || p.id === 777000 ? 'service' : p.isDeleted ? 'deleted' : undefined
      const h = person(p).handle
      return { ...base, kind: 'dm', ...(h ? { handle: h } : {}), ...(skip ? { skip } : {}) }
    }
    const t = p.chatType
    const skip = t !== 'group' && t !== 'supergroup' && t !== 'gigagroup' ? 'channel' : p.hasContentProtection ? 'protected' : undefined
    return { ...base, kind: 'group', ...(p.membersCount ? { members: p.membersCount } : {}), ...(t !== 'group' ? { ownIds: true } : {}), ...(skip ? { skip } : {}) }
  }
  const message = (m: any): TgMessage => {
    const media = m.media
    const skip = m.isService ? 'service' : m.isContentProtected ? 'protected' : m.ttlPeriod != null || media?.ttlSeconds != null ? 'ttl' : undefined
    const s = m.sender
    return {
      id: m.id, chat: m.chat.id, ts: m.date.getTime(), text: m.text || '', fromMe: !!m.isOutgoing,
      ...(media && MEDIA[media.type] ? { media: MEDIA[media.type] } : {}),
      ...(s && !m.isOutgoing ? { sender: s.type === 'user' ? person(s) : { id: s.id, name: s.displayName || '' } } : {}),
      ...(m.replyToMessage?.id ? { replyTo: m.replyToMessage.id } : {}),
      ...(skip ? { skip } : {}),
    }
  }

  return {
    async resume() {
      try {
        const me = await tg.getMe()
        await tg.notifyLoggedIn(me.raw)
        await tg.startUpdatesLoop()
        return person(me)
      } catch (e) {
        if (gone(e)) return null
        throw e
      }
    },
    async signIn(s) {
      const me = await tg.signInQr({
        onUrlUpdated: (url, expires) => s.onQr(url, expires.getTime()),
        password: s.password,
        invalidPasswordCallback: s.wrongPassword,
        abortSignal: s.signal,
      })
      await tg.startUpdatesLoop()
      return person(me)
    },
    async chats() {
      const out: TgChat[] = []
      for await (const d of tg.iterDialogs({ archived: 'keep' })) out.push(chat(d))
      return out
    },
    async history(id, h) {
      return (await tg.getHistory(id, { limit: h.limit, ...(h.before ? { offset: { id: h.before, date: 0 } } : {}) })).map(message)
    },
    listen(h: TgHandlers) {
      const safe = <T>(fn: (v: T) => void) => (v: T) => { try { fn(v) } catch (e) { o.log?.('telegram: an update could not be read:', (e as Error).message) } }
      tg.onNewMessage.add(safe((m) => h.message(message(m))))
      tg.onEditMessage.add(safe((m) => h.edited(message(m))))
      tg.onDeleteMessage.add(safe((u) => h.deleted(u.messageIds, u.channelId)))
      tg.onHistoryRead.add(safe((u) => { if (!u.isOutbox && !u.isDiscussion) h.read(u.chatId, u.unreadCount) }))
      tg.onError.add((e) => { if (gone(e)) h.loggedOut(); else o.log?.('telegram:', (e as Error).message) })
    },
    async logOut() { await tg.logOut() },
    async close() { await tg.destroy() },
  }
}
