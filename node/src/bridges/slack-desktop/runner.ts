// Following the Slack desktop app's cache (./reader.ts) for the Slack bridge.
//
// Looks at the cache's files every couple of seconds and decodes them only
// when they changed (Slack rewrites its state a few minutes after things
// happen, and only while it runs). Hands over what is new, edits as updates,
// and Slack's own read marks as unread counts. The ids are the same as the
// token route's (sl:<team>:<channel>:<ts>), so both can run and nothing comes
// in twice.

import { THIS } from '../../paths'
import { messageText } from '../slack-text'
import type { BridgeBatch, BridgedChatState, BridgedMessage, BridgedPerson } from '../types'
import { blobFiles, readSlackDesktop, type DesktopChannel, type DesktopMessage, type DesktopState } from './reader'

export type DesktopTeamState = { name: string; user: string; followed: string[]; firstDone: boolean; top?: string; sentUnread?: Record<string, number> }
export type DesktopStateFile = { enabled: boolean; dir: string; linkedAt: number; teams: Record<string, DesktopTeamState>; ignored?: string[] }

export interface DesktopHost {
  deliver(b: BridgeBatch): boolean
  holdBack(): void
  unheld(): void
  save(now?: boolean): void
  refreshStatus(force?: boolean): void
  log: (...a: unknown[]) => void
  channelsScope: 'involved' | 'all'
  multiTeam(): boolean
  hasTokenFor(team: string): boolean // the token route reads this workspace too: it owns the unread counts
}

const IGNORED = new Set(['channel_join', 'channel_leave', 'channel_topic', 'channel_purpose', 'channel_name', 'channel_archive', 'channel_unarchive', 'group_join', 'group_leave', 'group_topic', 'group_purpose', 'group_name', 'pinned_item', 'unpinned_item', 'bot_add', 'bot_remove', 'message_replied', 'reminder_add', 'joiner_notification', 'huddle_thread', 'tombstone', 'message_deleted', 'message_changed'])
const tsKey = (ts: string) => { const [s, f = ''] = String(ts).split('.'); return s.padStart(12, '0') + '.' + f.padEnd(6, '0') }
const after = (a: string | undefined, b: string | undefined) => !!a && (!b || tsKey(a) > tsKey(b))
const tsMs = (ts: string) => { const [s, f = '0'] = String(ts).split('.'); return Number(s) * 1000 + Math.floor(Number(f.padEnd(6, '0').slice(0, 6)) / 1000) }

export class DesktopRunner {
  error: { code: string; message: string } | null = null
  lastChangeAt: number | null = null
  private timer: ReturnType<typeof setInterval> | null = null
  private running = false
  private lastSig = ''
  private lastRead = 0
  private seen = new Map<string, string>() // message id → its edit ts ('' if never edited), this session
  private started = false

  constructor(private host: DesktopHost, private st: DesktopStateFile, private opts: { pollMs?: number; minGapMs?: number } = {}) {}

  start() {
    if (this.timer) return
    this.timer = setInterval(() => void this.look(), this.opts.pollMs ?? 2000)
    ;(this.timer as { unref?: () => void }).unref?.()
    queueMicrotask(() => void this.look())
  }
  stop() {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }
  teams(): { team: string; name: string; conversations: number }[] {
    return Object.entries(this.st.teams).filter(([id]) => !this.st.ignored?.includes(id)).map(([team, t]) => ({ team, name: t.name, conversations: t.followed.length }))
  }

  // Hand over the whole cache again, as history: chats switched back on lost
  // their messages here. What is new or edited since the last look goes first,
  // as such; the node keeps one of each. If it isn't taking messages now, the
  // next look offers them.
  async reread(): Promise<void> {
    await this.look(true)
    this.seen.clear()
    this.lastSig = ''
    for (const t of Object.values(this.st.teams)) { t.firstDone = false; t.sentUnread = {} }
    this.host.save(true)
    await this.look(true)
  }

  // One look. Returns how many new messages were handed over.
  async look(force = false): Promise<number> {
    if (this.running) return 0
    this.running = true
    try {
      if (!this.host.deliver({ network: 'slack', messages: [] })) { this.host.holdBack(); return 0 }
      this.host.unheld()
      let files: ReturnType<typeof blobFiles>
      try { files = blobFiles(this.st.dir) } catch (e) { throw accessError(e, this.st.dir) }
      const sig = files.map((f) => `${f.path}:${f.size}:${f.mtimeMs}`).join('|')
      if (!force && sig === this.lastSig) return 0
      if (!force && this.started && Date.now() - this.lastRead < (this.opts.minGapMs ?? 4000)) return 0
      this.lastRead = Date.now()
      const r = readSlackDesktop(this.st.dir)
      for (const s of r.skipped) this.host.log(`slack: desktop cache: skipped a file it couldn't read (${s.why})`)
      let n = 0
      let ok = true
      for (const s of r.states) {
        if (this.st.ignored?.includes(s.team)) continue
        const got = this.take(s)
        if (got < 0) { ok = false; break }
        n += got
      }
      if (ok) {
        this.lastSig = sig
        this.started = true
        this.lastChangeAt = Math.max(0, ...files.map((f) => f.mtimeMs)) || null
      }
      if (this.error) { this.error = null; this.host.refreshStatus(true) }
      this.host.save()
      return n
    } catch (e) {
      const err = e as Error & { code?: string }
      const next = { code: err.code && /^slack_/.test(err.code) ? err.code : 'slack_desktop_unreadable', message: err.message }
      if (this.error?.code !== next.code) this.host.log(`slack: desktop cache: ${next.code}: ${next.message}`)
      this.error = next
      this.host.refreshStatus(true)
      return 0
    } finally { this.running = false }
  }

  // One workspace's cached state → batches. -1 when the node didn't take them.
  private take(s: DesktopState): number {
    const t = this.st.teams[s.team] ||= { name: s.teamName, user: s.user, followed: [], firstDone: false }
    t.name = s.teamName
    t.user = s.user
    const followed = new Set(t.followed)
    const me = s.user
    const involves = (m: DesktopMessage) => m.user === me || String(m.text || '').includes(`<@${me}`) || (Array.isArray(m.reply_users) && m.reply_users.includes(me)) || (Array.isArray(m.blocks) && JSON.stringify(m.blocks).includes(`"${me}"`))
    const byConv = new Map<string, DesktopMessage[]>()
    for (const m of s.messages) { const a = byConv.get(m.channel) || []; a.push(m); byConv.set(m.channel, a) }
    for (const [ch, ms] of byConv) {
      const c = s.channels.get(ch)
      const kind = c?.kind ?? (ch.startsWith('D') ? 'im' : 'public')
      if (kind === 'im' || kind === 'mpim' || this.host.channelsScope === 'all' || ms.some(involves)) followed.add(ch)
    }
    t.followed = [...followed]
    const names = { user: (id: string) => s.members.get(id)?.name || '', channel: (id: string) => s.channels.get(id)?.name || '' }
    const messages: BridgedMessage[] = []
    const updates: BridgedMessage[] = []
    let top = t.top
    const first = !t.firstDone
    for (const m of s.messages.sort((a, b) => (tsKey(a.ts) < tsKey(b.ts) ? -1 : 1))) {
      if (!followed.has(m.channel) || (m.subtype && IGNORED.has(m.subtype))) continue
      const c = s.channels.get(m.channel) || { id: m.channel, kind: m.channel.startsWith('D') ? 'im' : 'public' } as DesktopChannel
      const id = `sl:${s.team}:${m.channel}:${m.ts}`
      const edit = String(m.edited?.ts || '')
      const prev = this.seen.get(id)
      if (prev !== undefined && prev === edit) continue
      const b = this.toBridged(s, c, m, names, first || !after(m.ts, t.top) || tsMs(m.ts) < this.st.linkedAt)
      if (!b) continue
      // Seen before this session (or edited since): an update, which the node applies only if the words changed.
      if (prev !== undefined || (!first && !after(m.ts, t.top))) updates.push({ ...b, history: true })
      else messages.push(b)
      this.seen.set(id, edit)
      if (after(m.ts, top)) top = m.ts
    }
    // Slack's own read marks (unless the token route reads this workspace and owns them).
    const chats: BridgedChatState[] = []
    if (!this.host.hasTokenFor(s.team)) {
      const sent = t.sentUnread ||= {}
      for (const ch of followed) {
        const c = s.channels.get(ch)
        if (!c?.lastRead && c?.unread === undefined) continue
        const unread = c.unread ?? (byConv.get(ch) || []).filter((m) => m.user !== me && (!m.thread_ts || m.thread_ts === m.ts || m.subtype === 'thread_broadcast') && after(m.ts, c.lastRead) && !(m.subtype && IGNORED.has(m.subtype))).length
        if (sent[ch] !== unread) chats.push({ id: `sl:${s.team}:${ch}`, unread })
      }
    }
    // In batches the node can take in one go each.
    const size = 1000
    for (let i = 0; i < Math.max(messages.length, 1); i += size) {
      const part = messages.slice(i, i + size)
      const last = i + size >= messages.length
      const b: BridgeBatch = { network: 'slack', messages: part, ...(first ? { history: true } : {}), ...(last && updates.length ? { updates } : {}), ...(last && chats.length ? { chats, ownsUnread: true } : {}) }
      if (!part.length && !b.updates && !b.chats) break
      if (!this.host.deliver(b)) {
        // Offer all of it again next time.
        for (const m of messages) this.seen.delete(m.id)
        this.host.holdBack()
        return -1
      }
    }
    for (const c of chats) (t.sentUnread ||= {})[c.id.split(':')[2]] = c.unread
    if (first && !messages.length && !s.messages.length) return 0
    t.firstDone = true
    t.top = top
    if (messages.length && !first) this.host.log(`slack: desktop cache: ${messages.length} new from ${s.teamName}`)
    return messages.length
  }

  private person(s: DesktopState, user: string): BridgedPerson {
    const m = s.members.get(user)
    return { id: `sl:${s.team}:${user}`, name: m?.name || 'Someone', ...(m?.handle ? { handle: m.handle } : {}) }
  }

  private toBridged(s: DesktopState, c: DesktopChannel, m: DesktopMessage, names: { user: (id: string) => string; channel: (id: string) => string }, history: boolean): BridgedMessage | null {
    const text = messageText(m, names)
    if (!text) return null
    const id = `sl:${s.team}:${c.id}`
    let chat: BridgedMessage['chat']
    if (c.kind === 'im') { const p = this.person(s, c.user || (m.user !== s.user ? m.user : '') || ''); chat = { id, kind: 'dm', title: p.name, members: [p] } }
    else if (c.kind === 'mpim') {
      const people = (c.members || []).filter((u) => u !== s.user).map((u) => this.person(s, u))
      chat = { id, kind: 'group', title: people.map((p) => p.name.split(/\s+/)[0]).join(', ') || 'Group DM', members: people }
    } else chat = { id, kind: 'group', title: `#${c.name || c.id}${this.host.multiTeam() ? ` · ${s.teamName}` : ''}`, members: [] }
    const fromMe = m.user === s.user
    let sender: BridgedPerson | undefined
    if (!fromMe) {
      if (m.user) sender = this.person(s, m.user)
      else if (m.bot_id) sender = { id: `sl:${s.team}:${m.bot_id}`, name: String(m.username || m.bot_profile?.name || 'An app') }
      else return null
      if (chat.kind === 'group' && !chat.members.some((p) => p.id === sender!.id)) chat.members = [...chat.members, sender]
    }
    const replyTo = m.thread_ts && String(m.thread_ts) !== m.ts ? `sl:${s.team}:${c.id}:${m.thread_ts}` : undefined
    return {
      network: 'slack', chat, id: `sl:${s.team}:${c.id}:${m.ts}`,
      from: sender ? sender.id : '', fromMe, ...(sender ? { sender } : {}),
      ts: tsMs(m.ts), text, ...(replyTo ? { replyTo } : {}), ...(history ? { history: true } : {}),
    }
  }
}

// Reading another app's files, refused: what to switch on.
function accessError(e: unknown, dir: string): Error {
  const err = e as NodeJS.ErrnoException
  if (err?.code === 'EPERM' || err?.code === 'EACCES') {
    const hint = process.platform !== 'darwin' ? 'Check that your account can open that folder, then try again.' : process.env.WAFFLES_APP ? 'Open System Settings › Privacy & Security › Full Disk Access and switch Waffles on, then try again.' : `Open System Settings › Privacy & Security › Full Disk Access and add ${process.execPath}, then try again.`
    return Object.assign(new Error(`Waffles can't read the Slack app's files on ${THIS} (${dir}). ${hint}`), { code: 'slack_desktop_unreadable' })
  }
  if (err?.code === 'ENOENT') return Object.assign(new Error("The Slack app's data isn't on this computer any more (was Slack removed, or signed out?)."), { code: 'slack_desktop_gone' })
  return err instanceof Error ? err : new Error(String(e))
}
