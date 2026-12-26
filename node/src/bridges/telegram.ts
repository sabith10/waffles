// The Telegram bridge: Waffles signs in to the person's own Telegram account,
// as one more device, and reads. It never sends, never marks anything read,
// and never shows the account as online.
//
// Telegram's desktop app keeps no message history on the computer, so there is
// nothing local to read (unlike WhatsApp or iMessage). Telegram's API is open
// to other clients that sign in with their own app id (./telegram-client.ts);
// the person scans a code with the Telegram app on their phone, and types the
// account's two-step password if it has one. The session is kept in
// bridges/telegram/ on this computer and nowhere else; it shows in Telegram
// under Settings › Devices, and can be ended there or with `unlink`.
//
//   chosen chats only   Nothing comes in when Telegram is connected. The person
//            switches chats on one by one (./choice.ts, `chatsOptIn`), and only
//            those are fetched, kept, or shown to their AI. A message for any
//            other chat is dropped here, the moment it arrives.
//   left out bots, channels (broadcasts), Saved Messages, Telegram's own
//            service account (login codes), chats and messages with content
//            protection, self-destructing messages, and service lines ("X
//            joined"). Secret chats never reach another device at all.
//   history  a chat switched on brings in its latest messages (2,000 by
//            default; `reimport --all` for everything), a page at a time.
//            Edits and deletes follow while the node runs.
//
// Ids: chats and people `tg:<telegram id>`, messages `tg:m<id>` (one-to-one
// chats and small groups, where ids are the account's own) or
// `tg:<chat id>/<id>` (supergroups, which number their own).

import { mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { writePrivate } from '../paths'
import type { Bridge, BridgeBatch, BridgedChatState, BridgedMessage, BridgedPerson, BridgeStatus } from './types'
import type { ChatInfo } from './choice'

// ── What the bridge needs from Telegram (./telegram-client.ts; tests pass a fake) ──
export type TgPerson = { id: number; name: string; handle?: string }
export type TgChat = {
  id: number // Telegram's own id for the chat: a person's id, or a group's (negative)
  kind: 'dm' | 'group'
  title: string
  handle?: string // one-to-one: @username or number
  members?: number
  ownIds?: boolean // a supergroup: its messages have their own numbering
  unread: number
  muted?: boolean
  archived?: boolean
  lastAt?: number
  // Why this chat is never read: a bot, a channel, Saved Messages, Telegram's service account, content protection.
  skip?: 'bot' | 'channel' | 'self' | 'service' | 'protected' | 'deleted'
}
export type TgMessage = {
  id: number
  chat: number
  ts: number
  text: string
  media?: string // "Photo", "Video", "Voice message"…
  fromMe: boolean
  sender?: TgPerson
  replyTo?: number
  // Why this message is never kept: a service line, content protection, self-destructing.
  skip?: 'service' | 'protected' | 'ttl'
}
export type TgHandlers = {
  message(m: TgMessage): void
  edited(m: TgMessage): void
  deleted(ids: number[], chat: number | null): void // chat: only for supergroups
  read(chat: number, unread: number): void // read on another device
  loggedOut(): void // the session was ended from Telegram
}
export interface TelegramApi {
  // A session from before, if it still works: who it is. Null: sign in.
  resume(): Promise<TgPerson | null>
  // Sign in by a code shown to the phone. `onQr` is called again whenever the code changes.
  signIn(o: { onQr(url: string, expiresAt: number): void; password(): Promise<string>; wrongPassword(): void; signal: AbortSignal }): Promise<TgPerson>
  chats(): Promise<TgChat[]>
  // A page of a chat's messages, newest first, older than `before` (a message id) when given.
  history(chat: number, o: { before?: number; limit: number }): Promise<TgMessage[]>
  listen(h: TgHandlers): void
  logOut(): Promise<void> // end the session at Telegram
  close(): Promise<void>
}

export type TelegramOptions = {
  home: string
  log?: (...a: unknown[]) => void
  // The connection to Telegram. Absent: this build has no Telegram app id, and the bridge says so.
  api?: (dir: string) => TelegramApi | Promise<TelegramApi>
  available?: boolean // an app id is there (so `api` can be made): default, whether `api` was given
  qrSvg?: (url: string) => string // the code as a picture (tests leave it out)
  historyPerChat?: number // a chat switched on brings in this many messages at most (default 2,000; 0: all)
  historyDays?: number // …and only this recent (default 0: no limit)
  page?: number // messages asked for at a time (default 100, Telegram's most)
  pauseMs?: number // between pages, so Telegram isn't hurried (default 400)
  retryMs?: number // how soon to offer again what the node didn't take (default 2000)
  chatsEveryMs?: number // how often the chat list and unread counts are read again (default 10 minutes)
}

class BridgeError extends Error {
  constructor(public code: string, message: string) {
    super(message)
  }
}

const TG = 'tg:'
const chatId = (id: number) => `${TG}${id}`
export const tgMessageId = (id: number, chat?: { id: number; ownIds?: boolean } | null) => (chat?.ownIds ? `${TG}${chat.id}/${id}` : `${TG}m${id}`)
const SKIP_WHY: Record<string, string> = { bot: 'a bot', channel: 'a channel', self: 'Saved Messages', service: "Telegram's own notices", protected: 'protected from copying', deleted: 'a deleted account' }

type Bounds = { perChat: number; days: number }
type ImportState = { queue: number[]; before: number; taken: number; done: number; total: number; kind: 'chats' | 'reimport'; startedAt: number }
type State = {
  enabled?: boolean
  account?: string | null
  accountName?: string | null
  linkedAt?: number
  last?: Record<string, number> // per chat: the newest message id handed over
  import?: ImportState | null
  bounds?: Bounds
  imported?: { at: number; messages: number; chats: number }
}

export class TelegramBridge implements Bridge {
  readonly network = 'telegram' as const
  readonly source = 'personal' as const
  readonly chatsOptIn = true
  private dir: string
  private stateFile: string
  private log: (...a: unknown[]) => void
  private st: BridgeStatus
  private state: State
  private api: TelegramApi | null = null
  private msgFns = new Set<(m: BridgedMessage) => void>()
  private batchFns = new Set<(b: BridgeBatch) => boolean | void>()
  private statusFns = new Set<(s: BridgeStatus) => void>()
  private keep: (chatId: string) => boolean = () => false
  private list = new Map<number, TgChat>()
  private listAt = 0
  private unread = new Map<number, number>()
  private known = new Map<string, string>()
  private held: BridgeBatch[] = [] // what the node didn't take yet
  private timers = new Set<ReturnType<typeof setTimeout>>()
  private signing: { abort: AbortController; password: ((p: string) => void) | null } | null = null
  private importing: Promise<void> | null = null
  private stopped = false
  private starting: Promise<void> | null = null

  constructor(private opts: TelegramOptions) {
    this.dir = join(opts.home, 'bridges', 'telegram')
    this.stateFile = join(this.dir, 'state.json')
    this.log = opts.log || (() => {})
    this.state = this.readState()
    this.st = { network: 'telegram', mode: 'account', readOnly: true, status: this.state.enabled ? 'linked' : 'unlinked', account: this.state.enabled ? this.state.account ?? null : null, accountName: this.state.enabled ? this.state.accountName ?? null : null, connected: false }
  }

  // ── State on disk ───────────────────────────────────────────────────────
  private readState(): State {
    try {
      const st = JSON.parse(readFileSync(this.stateFile, 'utf8'))
      if (st && typeof st === 'object' && !Array.isArray(st)) {
        if (st.import && !Array.isArray(st.import.queue)) delete st.import
        return st
      }
    } catch {}
    return {}
  }
  private saveState(patch: State) {
    this.state = { ...this.state, ...patch }
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    const tmp = `${this.stateFile}.tmp`
    writePrivate(tmp, JSON.stringify(this.state))
    renameSync(tmp, this.stateFile)
  }

  // ── Status ──────────────────────────────────────────────────────────────
  private get available() { return this.opts.available ?? !!this.opts.api }
  current(): BridgeStatus {
    return { ...this.st, available: this.available, problem: this.st.error?.code ?? null, import: this.st.importing ?? null, ...(this.state.imported ? { imported: this.state.imported } : {}) }
  }
  async status(): Promise<BridgeStatus> { return this.current() }
  private setStatus(patch: Partial<BridgeStatus>) {
    this.st = { ...this.st, ...patch }
    if (this.st.status !== 'unlinked') delete this.st.reason
    const out = this.current()
    for (const fn of this.statusFns) try { fn(out) } catch (e) { this.log('telegram status listener:', e) }
  }
  onStatus(fn: (s: BridgeStatus) => void) { this.statusFns.add(fn); return () => { this.statusFns.delete(fn) } }
  onMessage(fn: (m: BridgedMessage) => void) { this.msgFns.add(fn); return () => { this.msgFns.delete(fn) } }
  onBatch(fn: (b: BridgeBatch) => boolean | void) { this.batchFns.add(fn); return () => { this.batchFns.delete(fn) } }
  private later(fn: () => void, ms: number) {
    const t = setTimeout(() => { this.timers.delete(t); if (!this.stopped) fn() }, ms)
    ;(t as { unref?: () => void }).unref?.()
    this.timers.add(t)
  }

  // ── Telegram's shapes → ours ────────────────────────────────────────────
  private person(p: TgPerson): BridgedPerson {
    return { id: chatId(p.id), name: p.name || p.handle || 'Someone', ...(p.handle ? { handle: p.handle } : {}) }
  }
  // Is this a chat the person switched on, and one we read at all?
  private wanted(c: TgChat | undefined): c is TgChat {
    return !!c && !c.skip && this.keep(chatId(c.id))
  }
  private toBridged(m: TgMessage, history: boolean): BridgedMessage | null {
    const c = this.list.get(m.chat)
    if (!this.wanted(c) || m.skip) return null
    const text = m.media ? (m.text ? `[${m.media}] ${m.text}` : `[${m.media}]`) : m.text
    if (!text) return null
    const other: BridgedPerson = { id: chatId(c.id), name: c.title, ...(c.handle ? { handle: c.handle } : {}) }
    const sender = m.fromMe ? undefined : m.sender ? this.person(m.sender) : c.kind === 'dm' ? other : { id: chatId(c.id) + '/unknown', name: 'Someone' }
    return {
      network: 'telegram',
      chat: { id: chatId(c.id), kind: c.kind, title: c.title, members: c.kind === 'dm' ? [other] : sender ? [sender] : [] },
      id: tgMessageId(m.id, c),
      from: sender ? sender.id : '',
      fromMe: m.fromMe,
      ...(sender ? { sender } : {}),
      ts: m.ts,
      text,
      ...(m.replyTo ? { replyTo: tgMessageId(m.replyTo, c) } : {}),
      ...(history ? { history: true } : {}),
    }
  }
  private stateOf(c: TgChat): BridgedChatState {
    return { id: chatId(c.id), unread: Math.max(0, this.unread.get(c.id) ?? c.unread ?? 0), archived: !!c.archived, ...(c.muted ? { muted: true } : {}), readThereOnly: true }
  }

  // ── Handing things over ─────────────────────────────────────────────────
  // What the node doesn't take (not signed in to Waffles yet) is held and offered again, in order.
  // `hold: false` (history, which can be read again): not kept, just refused.
  private deliver(b: BridgeBatch, hold = true): boolean {
    b.ownsUnread = true
    if (this.held.length) { if (hold) this.held.push(b); return false }
    if (this.offer(b)) return true
    if (!hold) return false
    this.held.push(b)
    if (!this.st.waiting) { this.log("telegram: waiting: the node isn't taking messages yet (not signed in?)"); this.setStatus({ waiting: 'The node is not taking messages yet.' }) }
    this.later(() => this.flush(), this.opts.retryMs ?? 2000)
    return false
  }
  private offer(b: BridgeBatch): boolean {
    for (const fn of this.batchFns) {
      try { if (fn(b) === false) return false } catch (e) { this.log('telegram batch listener:', (e as Error).message); return false }
    }
    for (const m of b.messages) {
      const n = Number(m.chat.id.slice(TG.length))
      const id = Number(m.id.split(/[m/]/).pop())
      if (id > (this.state.last?.[n] || 0)) this.state.last = { ...(this.state.last || {}), [n]: id }
      for (const fn of this.msgFns) try { fn(m) } catch (e) { this.log('telegram message listener:', e) }
    }
    if (b.messages.length) this.saveState({})
    return true
  }
  private flush() {
    while (this.held.length) {
      if (!this.offer(this.held[0])) return this.later(() => this.flush(), this.opts.retryMs ?? 2000)
      this.held.shift()
    }
    if (this.st.waiting) this.setStatus({ waiting: null })
  }
  private syncStates(only?: number[]) {
    const chats: BridgedChatState[] = []
    for (const c of this.list.values()) {
      if (!this.wanted(c) || (only && !only.includes(c.id))) continue
      const s = this.stateOf(c)
      const k = `${s.unread}|${s.archived ? 1 : 0}|${s.muted ? 1 : 0}`
      if (this.known.get(s.id) !== k) { this.known.set(s.id, k); chats.push(s) }
    }
    if (chats.length) this.deliver({ network: 'telegram', messages: [], chats })
  }

  // ── Telegram tells us things ────────────────────────────────────────────
  private handlers(): TgHandlers {
    return {
      message: (m) => {
        const c = this.list.get(m.chat)
        if (!c) { void this.loadChats(true).then(() => { if (this.list.has(m.chat)) this.handlers().message(m) }).catch(() => {}); return }
        if (!m.fromMe) this.unread.set(c.id, (this.unread.get(c.id) ?? c.unread ?? 0) + 1)
        c.lastAt = Math.max(c.lastAt || 0, m.ts)
        const b = this.toBridged(m, false)
        if (!b) return
        this.known.delete(b.chat.id)
        this.deliver({ network: 'telegram', messages: [b], chats: [this.stateOf(c)] })
        this.known.set(b.chat.id, `${this.stateOf(c).unread}|${c.archived ? 1 : 0}|${c.muted ? 1 : 0}`)
      },
      edited: (m) => {
        const c = this.list.get(m.chat)
        if (!this.wanted(c)) return
        const b = this.toBridged(m, true)
        // Edited into something we don't keep (emptied, or made to self-destruct): it goes.
        this.deliver(b ? { network: 'telegram', messages: [], history: true, updates: [b] } : { network: 'telegram', messages: [], history: true, removed: [tgMessageId(m.id, c)] })
      },
      deleted: (ids, chat) => {
        const c = chat === null ? null : this.list.get(chat)
        if (chat !== null && !this.wanted(c ?? undefined)) return
        if (ids.length) this.deliver({ network: 'telegram', messages: [], history: true, removed: ids.map((id) => tgMessageId(id, c)) })
      },
      read: (chat, unread) => {
        if (!this.list.has(chat)) return
        this.unread.set(chat, Math.max(0, unread))
        this.syncStates([chat])
      },
      loggedOut: () => {
        this.log('telegram: the session was ended from Telegram')
        void this.shut('logged_out', false)
      },
    }
  }

  // The chat list: every chat on the account, with Telegram's own unread counts. Kept, and read again now and then.
  private async loadChats(force = false) {
    if (!this.api || (!force && Date.now() - this.listAt < 30_000)) return
    this.listAt = Date.now()
    const got = await this.api.chats()
    this.list = new Map(got.map((c) => [c.id, c]))
    this.unread = new Map(got.map((c) => [c.id, c.unread]))
  }

  // ── Lifecycle ───────────────────────────────────────────────────────────
  private async makeApi(): Promise<TelegramApi> {
    if (this.api) return this.api
    if (!this.opts.api) throw new BridgeError('telegram_not_set_up', "This copy of Waffles has no Telegram app id, so it can't sign in to Telegram.")
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    this.api = await this.opts.api(this.dir)
    return this.api
  }
  start() {
    this.stopped = false
    if (!this.state.enabled || this.starting || this.st.connected) return
    this.starting = (async () => {
      try {
        const api = await this.makeApi()
        const me = await api.resume()
        if (!me) return void (await this.shut('logged_out', false))
        await this.begin(me)
      } catch (e) {
        const err = e instanceof BridgeError ? e : new BridgeError('telegram_unreachable', `Waffles couldn't reach Telegram: ${(e as Error).message}`)
        this.log(`telegram: ${err.code}: ${err.message}`)
        this.setStatus({ connected: false, error: { code: err.code, message: err.message } })
        // Offline is not "signed out": try again in a while.
        if (err.code === 'telegram_unreachable') this.later(() => this.start(), 30_000)
      }
    })().finally(() => { this.starting = null })
  }
  // Signed in: listen, read the chat list, catch up on the chats that are on, carry on any import.
  private async begin(me: TgPerson) {
    const account = me.handle ?? null
    this.saveState({ enabled: true, account, accountName: me.name || null, linkedAt: this.state.linkedAt ?? Date.now() })
    this.api!.listen(this.handlers())
    this.setStatus({ status: 'linked', account, accountName: me.name || null, connected: true, error: null, qr: null, needsPassword: false, importing: this.progress() })
    await this.loadChats(true)
    this.syncStates()
    await this.catchUp()
    this.runImport()
    const every = this.opts.chatsEveryMs ?? 10 * 60_000
    const tick = () => { void this.loadChats(true).then(() => this.syncStates()).catch((e) => this.log('telegram: reading the chat list:', (e as Error).message)); this.later(tick, every) }
    this.later(tick, every)
  }
  // What arrived in the chats that are on while the node was off: newer than the last message handed over.
  private async catchUp() {
    const page = this.opts.page ?? 100
    for (const c of this.list.values()) {
      const last = this.state.last?.[c.id]
      if (!this.wanted(c) || !last || this.stopped || !this.api) continue
      const fresh: TgMessage[] = []
      let before: number | undefined
      for (let i = 0; i < 5; i++) { // at most five pages a chat: a long absence is not an import
        const got = await this.api.history(c.id, { before, limit: page })
        const newer = got.filter((m) => m.id > last)
        fresh.push(...newer)
        if (newer.length < got.length || got.length < page) break
        before = got[got.length - 1].id
      }
      const messages = fresh.reverse().map((m) => this.toBridged(m, false)).filter((m): m is BridgedMessage => !!m)
      if (messages.length) this.deliver({ network: 'telegram', messages })
    }
  }
  async stop() {
    this.stopped = true
    for (const t of this.timers) clearTimeout(t)
    this.timers.clear()
    this.signing?.abort.abort()
    this.signing = null
    await this.importing?.catch(() => {})
    await this.api?.close().catch(() => {})
    this.api = null
    this.starting = null
  }
  // No longer signed in (unlinked here, or the session was ended from Telegram): forget the session, remember it is off.
  private async shut(reason: string, logOut: boolean) {
    for (const t of this.timers) clearTimeout(t)
    this.timers.clear()
    const api = this.api
    this.api = null
    this.starting = null
    if (api) {
      if (logOut) await api.logOut().catch((e) => this.log('telegram: ending the session:', (e as Error).message))
      await api.close().catch(() => {})
    }
    for (const f of ['session', 'session-wal', 'session-shm']) rmSync(join(this.dir, f), { force: true })
    rmSync(this.stateFile, { force: true })
    this.state = {}
    this.saveState({ enabled: false })
    this.list.clear(); this.unread.clear(); this.known.clear(); this.held = []
    this.setStatus({ status: 'unlinked', account: null, accountName: null, connected: false, error: null, importing: null, waiting: null, qr: null, needsPassword: false, reason })
  }

  // ── Signing in ──────────────────────────────────────────────────────────
  // Answers with the code to scan; the bridge links itself once the phone has
  // accepted it. Called again with `password` when the account has a two-step password.
  async link(o: { password?: string } = {}) {
    if (this.st.status === 'linked') return { status: 'linked', account: this.st.account ?? null, accountName: this.st.accountName ?? null }
    if (this.signing) {
      if (o.password !== undefined && this.signing.password) {
        const give = this.signing.password
        this.signing.password = null
        this.setStatus({ needsPassword: false, error: null })
        give(o.password)
      }
      return { status: 'linking', qr: this.st.qr ?? null, needsPassword: !!this.st.needsPassword }
    }
    const api = await this.makeApi().catch((e) => { this.st = { ...this.st, error: { code: (e as BridgeError).code, message: (e as Error).message } }; throw e })
    this.stopped = false
    const abort = new AbortController()
    const signing = (this.signing = { abort, password: null as ((p: string) => void) | null })
    let first: (v?: unknown) => void = () => {}
    const shown = new Promise((r) => { first = r })
    this.setStatus({ status: 'linking', error: null, qr: null, needsPassword: false })
    const done = api.signIn({
      signal: abort.signal,
      onQr: (url, expiresAt) => {
        if (this.signing !== signing) return
        this.setStatus({ qr: { url, svg: this.opts.qrSvg?.(url) ?? '', expiresAt } })
        first()
      },
      password: () => new Promise<string>((resolve) => {
        signing.password = resolve
        this.setStatus({ qr: null, needsPassword: true })
        first()
      }),
      wrongPassword: () => this.setStatus({ error: { code: 'telegram_wrong_password', message: "That isn't the account's two-step password. Try again." } }),
    })
    done.then(async (me) => {
      if (this.signing !== signing) return
      this.signing = null
      this.log(`telegram: signed in as ${me.name}`)
      await this.begin(me)
    }).catch(async (e) => {
      if (this.signing !== signing) return
      this.signing = null
      await this.api?.close().catch(() => {})
      this.api = null
      const message = abort.signal.aborted ? 'Signing in was cancelled.' : `Telegram didn't sign in: ${(e as Error).message}`
      this.log(`telegram: ${message}`)
      this.setStatus({ status: 'unlinked', qr: null, needsPassword: false, ...(abort.signal.aborted ? {} : { error: { code: 'telegram_link_failed', message } }) })
    }).finally(() => first())
    await shown
    if (this.st.status === 'unlinked') throw new BridgeError(this.st.error?.code || 'telegram_link_failed', this.st.error?.message || "Telegram didn't sign in.")
    if ((this.st.status as string) === 'linked') return { status: 'linked', account: this.st.account ?? null, accountName: this.st.accountName ?? null }
    return { status: 'linking', qr: this.st.qr ?? null, needsPassword: !!this.st.needsPassword }
  }

  // Sign out: the session is ended at Telegram too, so it leaves Settings › Devices.
  async unlink() {
    if (this.signing) { this.signing.abort.abort(); this.signing = null }
    await this.importing?.catch(() => {})
    if (this.state.enabled && !this.api) await this.makeApi().then((a) => a.resume()).catch(() => {})
    await this.shut('unlinked', !!this.state.enabled) // a sign-in never finished has no session to end
  }

  // ── Choosing chats (./choice.ts) ────────────────────────────────────────
  setChatFilter(keep: (chatId: string) => boolean) { this.keep = keep }

  // Every chat that can be switched on. The ones never read (bots, channels…) are not offered.
  async chats(): Promise<ChatInfo[]> {
    if (this.st.status !== 'linked' || !this.api) return []
    await this.loadChats().catch((e) => this.log('telegram: reading the chat list:', (e as Error).message))
    return [...this.list.values()].filter((c) => !c.skip).map((c) => ({
      id: chatId(c.id), kind: c.kind, title: c.title,
      ...(c.members ? { members: c.members } : {}), ...(c.lastAt ? { lastAt: c.lastAt } : {}), ...(c.muted ? { muted: true } : {}), ...(c.archived ? { archived: true } : {}),
    }))
  }
  // Why some chats aren't in the list, as counts (for the status).
  leftOut(): Record<string, number> {
    const out: Record<string, number> = {}
    for (const c of this.list.values()) if (c.skip) out[SKIP_WHY[c.skip]] = (out[SKIP_WHY[c.skip]] || 0) + 1
    return out
  }

  // ── History ─────────────────────────────────────────────────────────────
  private bounds(): Bounds {
    const b = this.state.bounds
    return { perChat: b?.perChat ?? this.opts.historyPerChat ?? 2000, days: b?.days ?? this.opts.historyDays ?? 0 }
  }
  private progress() {
    const im = this.state.import
    return im ? { done: im.done, total: im.total } : null
  }
  // Chats just switched on: bring in their history. Counted in chats (Telegram doesn't say how many messages a chat has).
  async importChats(ids: string[]): Promise<{ total: number }> {
    if (this.st.status !== 'linked') throw new BridgeError('not_linked', "Telegram isn't connected here.")
    await this.loadChats().catch(() => {})
    const add = ids.filter((id) => id.startsWith(TG)).map((id) => Number(id.slice(TG.length))).filter((n) => this.wanted(this.list.get(n)) && !this.state.import?.queue.includes(n))
    if (!add.length) return { total: 0 }
    const im = this.state.import
    this.saveState({ import: im ? { ...im, queue: [...im.queue, ...add], total: im.total + add.length } : { queue: add, before: 0, taken: 0, done: 0, total: add.length, kind: 'chats', startedAt: Date.now() } })
    this.setStatus({ importing: this.progress() })
    this.syncStates(add)
    this.runImport()
    return { total: 0 }
  }
  // Read the chats that are on again: `days` back, `perChat` at most (0 or null: no limit).
  async reimport(o: { days?: number | null; perChat?: number | null } = {}) {
    if (this.st.status !== 'linked') throw new BridgeError('not_linked', "Telegram isn't connected here.")
    const cur = this.bounds()
    const num = (v: number | null | undefined, d: number) => (v === undefined ? d : v === null ? 0 : Math.max(0, Math.floor(Number(v) || 0)))
    await this.loadChats(true)
    const queue = [...this.list.values()].filter((c) => this.wanted(c)).sort((a, b) => (b.lastAt || 0) - (a.lastAt || 0)).map((c) => c.id)
    this.saveState({ bounds: { perChat: num(o.perChat, cur.perChat), days: num(o.days, cur.days) }, import: queue.length ? { queue, before: 0, taken: 0, done: 0, total: queue.length, kind: 'reimport', startedAt: Date.now() } : null })
    this.setStatus({ importing: this.progress() })
    this.runImport()
    return { total: queue.length }
  }
  private runImport() {
    if (this.importing || !this.state.import) return
    this.importing = this.importLoop().catch((e) => {
      this.log('telegram: import stopped:', (e as Error).message)
      this.setStatus({ error: { code: 'telegram_read_failed', message: `Reading Telegram history stopped: ${(e as Error).message}` } })
      this.later(() => this.runImport(), 60_000)
    }).finally(() => { this.importing = null })
  }
  // A page at a time, newest first within a chat, writing down where we are after each page that was taken.
  private async importLoop() {
    const page = Math.max(1, this.opts.page ?? 100)
    let messages = 0
    while (this.state.import && !this.stopped && this.api) {
      const im = this.state.import
      const id = im.queue[0]
      if (id === undefined) break
      const c = this.list.get(id)
      const b = this.bounds()
      const next = () => this.saveState({ import: { ...im, queue: im.queue.slice(1), before: 0, taken: 0, done: im.done + 1 } })
      if (!this.wanted(c)) { next(); continue } // switched off meanwhile
      if (this.held.length) { await Bun.sleep(this.opts.retryMs ?? 2000); continue }
      const room = b.perChat ? Math.min(page, b.perChat - im.taken) : page
      const got = room > 0 ? await this.api.history(id, { ...(im.before ? { before: im.before } : {}), limit: room }) : []
      const since = b.days ? Date.now() - b.days * 86400_000 : 0
      const inside = got.filter((m) => m.ts >= since)
      const out = inside.slice().reverse().map((m) => this.toBridged(m, true)).filter((m): m is BridgedMessage => !!m)
      if (out.length && !this.deliver({ network: 'telegram', messages: out, history: true }, false)) { await Bun.sleep(this.opts.retryMs ?? 2000); continue }
      messages += out.length
      const finished = got.length < room || inside.length < got.length || (!!b.perChat && im.taken + got.length >= b.perChat) || room <= 0
      if (finished) next()
      else this.saveState({ import: { ...im, before: got[got.length - 1].id, taken: im.taken + got.length } })
      this.setStatus({ importing: this.progress() })
      await Bun.sleep(this.opts.pauseMs ?? 400)
    }
    const im = this.state.import
    if (!im || im.queue.length) return // stopped part-way: it carries on next time
    this.saveState({ import: null, imported: { at: Date.now(), messages: (im.kind === 'chats' ? this.state.imported?.messages || 0 : 0) + messages, chats: im.total } })
    this.log(`telegram: brought in ${messages} messages from ${im.total} chat${im.total === 1 ? '' : 's'}`)
    this.setStatus({ importing: null })
  }
}

export function telegramBridge(opts: TelegramOptions): TelegramBridge {
  return new TelegramBridge(opts)
}
