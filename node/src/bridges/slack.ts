// The Slack bridge: read-only. Two ways in, local first:
//
//   desktop   the Slack desktop app's own cache on this computer
//             (./slack-desktop/): nothing to create or paste, no admin. It holds
//             what the app has loaded (recent and active conversations), and
//             changes only while Slack runs. "Connect Slack" switches it on
//             when the app's data is here.
//   app       a Slack app the person owns (below): complete history and
//             instant messages. The good second way, and the only one for
//             people who use Slack in a browser.
//
// Both use the same ids, so they can run together and nothing comes in twice.
//
// The app route: the person creates a small app in their workspace from our manifest
// (./slack-manifest.ts), installs it, and pastes its user token (xoxp-…)
// into Waffles; optionally also an app-level token (xapp-…) for real time.
// Everything below runs on their computer and talks to Slack directly: no
// message passes through Waffles's server. Nothing here writes to Slack.
//
//   reading   a bounded, resumable history import per workspace (direct
//             messages and group DMs, then the channels they take part in),
//             then new messages: over Socket Mode when there is an app-level
//             token, else by polling, busiest conversations most often.
//             Thread replies carry `replyTo` (the thread's first message).
//             Slack's own "last read" mark is mirrored as the unread count.
//   sending   refused: "read-only for now". People reply in Slack.
//
// Ids: chats `sl:<team>:<channel>`, messages `sl:<team>:<channel>:<ts>`,
// people `sl:<team>:<user>`.
//
// State in bridges/slack/state.json; the tokens in bridges/slack/tokens.json
// (0600, never logged, never sent anywhere but Slack).
//
// Channels: by default only the ones the person takes part in (they wrote
// there, were @mentioned, or replied in a thread) are brought in; DMs and
// group DMs always are. WAFFLES_SLACK_CHANNELS=all brings in every channel they
// are a member of.

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { THIS, writePrivate } from '../paths'
import { openSocket, SlackApi, SlackError, type SocketEnvelope } from './slack-api'
import { slackCreateAppUrl, SLACK_STEPS, SLACK_USER_SCOPES } from './slack-manifest'
import { messageText, redactTokens, type Names } from './slack-text'
import { findSlackDesktop, inContainer, readSlackDesktop } from './slack-desktop/reader'
import { DesktopRunner, type DesktopStateFile } from './slack-desktop/runner'
import type { Bridge, BridgeBatch, BridgedChatState, BridgedMessage, BridgedPerson, BridgeStatus } from './types'

export const SLACK_HISTORY_DAYS = 90

export type SlackOptions = {
  home: string
  log?: (...a: unknown[]) => void
  api?: string // the Web API base (tests: a fake server)
  pace?: number // scales the pacing between calls (tests: 0)
  tickMs?: number // the gap between two steps of the work loop (default 250)
  historyDays?: number // how far back an import reads (default 90; 0: no limit)
  historyPerChat?: number // at most this many messages a conversation (default 1000; 0: no limit)
  threadsPerChat?: number // at most this many threads read a conversation during an import (default 50)
  channels?: 'involved' | 'all'
  socket?: boolean // use Socket Mode when there is an app-level token (default true)
  listEveryMs?: number // how often to look for new conversations (default 10 minutes)
  // The Slack desktop app's data folder. Default: found by itself
  // (WAFFLES_SLACK_DESKTOP_DIR overrides); null: don't use it.
  desktopDir?: string | null
  desktopPollMs?: number // how often to look at its files (default 2 s)
  desktopMinGapMs?: number // and at most this often decode them (default 4 s)
  appRunning?: () => boolean | null // is the Slack app running? (tests; default: ask the system)
  // Why this process may not read other apps' protected folders (mac.ts), or
  // null. Only the App Store build keeps Slack's data in one; then only
  // Waffles.app's node reads it, and other processes offer the app route.
  blocked?: { code: string; message: string } | null
}

class BridgeError extends Error {
  constructor(public code: string, message: string) {
    super(message)
  }
}

// Slack timestamps ("1700000000.000100") compared exactly, not as floats.
const tsKey = (ts: string) => { const [s, f = ''] = String(ts).split('.'); return s.padStart(12, '0') + '.' + f.padEnd(6, '0') }
const after = (a: string | undefined, b: string | undefined) => !!a && (!b || tsKey(a) > tsKey(b))
const maxTs = (a: string | undefined, b: string | undefined) => (after(a, b) ? a : b)
const tsMs = (ts: string) => { const [s, f = '0'] = String(ts).split('.'); return Number(s) * 1000 + Math.floor(Number(f.padEnd(6, '0').slice(0, 6)) / 1000) }
const nowTs = () => { const n = Date.now(); return `${Math.floor(n / 1000)}.${String((n % 1000) * 1000).padStart(6, '0')}` }

type Kind = 'im' | 'mpim' | 'private' | 'public'
type Conv = {
  kind: Kind
  name?: string // a channel's name
  user?: string // a DM's other person
  members?: string[] // a group DM's people, the owner left out
  followed: boolean // brought into Waffles
  followedAt?: number // ms; messages older than this are history, not new arrivals
  imported?: boolean
  top?: string // the newest top-level message seen
  threads?: Record<string, string> // thread ts → the newest reply handed over
  lastRead?: string // Slack's own read mark
  recent?: [string, number][] // the latest messages: ts, 1 if the owner wrote it
  sentUnread?: number // the unread count last handed over
  checkedAt?: number // last polled (ms)
  activeAt?: number // newest message (ms)
  readAt?: number // last asked Slack for the read mark (ms)
  backfill?: boolean // just started following: bring in what led up to it, as history
  noRead?: boolean // Slack gave no read mark for it: the node counts new arrivals instead
}
type ImportState = { kind: 'first' | 'reimport'; since: string | null; top: string; perChat: number; queue: string[]; done: number; total: number; messages: number; chats?: number; startedAt: number }
type Team = {
  id: string
  name: string
  url?: string
  user: string // the owner's member id
  userName?: string
  linkedAt: number
  liveFrom: number // ms: anything older is history
  convs: Record<string, Conv>
  listedAt?: number
  import?: ImportState | null
  imported?: { at: number; messages: number; chats: number; kind: string }
  names?: Record<string, [string, string]> // member id → [display name, username]
}
type State = { enabled?: boolean; teams?: Record<string, Team>; bounds?: { days: number; perChat: number }; desktop?: DesktopStateFile }
type Tokens = Record<string, { user: string; app?: string }>

const IGNORED = new Set(['channel_join', 'channel_leave', 'channel_topic', 'channel_purpose', 'channel_name', 'channel_archive', 'channel_unarchive', 'group_join', 'group_leave', 'group_topic', 'group_purpose', 'group_name', 'group_archive', 'group_unarchive', 'pinned_item', 'unpinned_item', 'bot_add', 'bot_remove', 'message_replied', 'reminder_add', 'joiner_notification', 'ekm_access_denied', 'channel_convert_to_private', 'channel_convert_to_public', 'huddle_thread', 'assistant_app_thread', 'sh_room_created', 'tombstone'])

export class SlackBridge implements Bridge {
  readonly network = 'slack' as const
  // How connecting it looks (./choice.ts).
  readonly source = 'professional' as const
  private dir: string
  private stateFile: string
  private tokenFile: string
  private log: (...a: unknown[]) => void
  private state: State
  private tokens: Tokens
  private st: BridgeStatus
  private msgFns = new Set<(m: BridgedMessage) => void>()
  private batchFns = new Set<(b: BridgeBatch) => boolean | void>()
  private statusFns = new Set<(s: BridgeStatus) => void>()
  private runners = new Map<string, TeamRunner>()
  private statusAt = 0
  private dirty = false
  private savedAt = 0
  private desktop: DesktopRunner | null = null
  private app: { at: number; running: boolean | null } = { at: 0, running: null }

  constructor(private opts: SlackOptions) {
    this.dir = join(opts.home, 'bridges', 'slack')
    this.stateFile = join(this.dir, 'state.json')
    this.tokenFile = join(this.dir, 'tokens.json')
    this.log = opts.log || (() => {})
    this.state = this.readJson<State>(this.stateFile) || {}
    this.tokens = this.readJson<Tokens>(this.tokenFile) || {}
    // A workspace without its token can't be read: forget it.
    for (const id of Object.keys(this.state.teams || {})) if (!this.tokens[id]?.user) delete this.state.teams![id]
    this.st = { network: 'slack', mode: 'app', readOnly: true, status: this.teamList().length || this.desktopOn ? 'linked' : 'unlinked', connected: false }
    this.st.account = this.accountLine()
    this.st.accountName = this.teamList()[0]?.userName ?? null
  }

  // ── State on disk ───────────────────────────────────────────────────────
  private readJson<T>(path: string): T | null {
    try { const v = JSON.parse(readFileSync(path, 'utf8')); return v && typeof v === 'object' && !Array.isArray(v) ? v : null } catch { return null }
  }
  private writeJson(path: string, v: unknown) {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    const tmp = `${path}.tmp`
    writePrivate(tmp, JSON.stringify(v))
    renameSync(tmp, path)
  }
  // Written now, or soon: polling changes a little all the time.
  save(now = false) {
    this.dirty = true
    if (!now && Date.now() - this.savedAt < 1000) return
    this.dirty = false
    this.savedAt = Date.now()
    this.writeJson(this.stateFile, this.state)
  }
  private flush() { if (this.dirty) this.save(true) }
  teamList(): Team[] { return Object.values(this.state.teams || {}) }
  // Every workspace read here, by either route.
  private allTeams(): Map<string, string> {
    const out = new Map<string, string>()
    for (const t of this.teamList()) out.set(t.id, t.name)
    if (this.desktopOn) for (const w of this.desktopRunner().teams()) if (!out.has(w.team)) out.set(w.team, w.name)
    return out
  }
  multiTeam() { return this.allTeams().size > 1 }
  private accountLine(): string | null { const t = [...this.allTeams().values()]; return t.length ? t.join(', ') : null }
  // Reading the Slack app's own files here: on a Mac only Waffles.app's node
  // does (mac.ts), so a blocked node never even looks for them; it can still
  // use the app route (a token: Slack's API, not another app's files).
  private get desktopOn() { return !!this.state.desktop?.enabled && !this.opts.blocked }
  desktopDir(): string | null {
    if (this.opts.desktopDir === null) return null
    if (this.opts.desktopDir) return existsSync(this.opts.desktopDir) ? this.opts.desktopDir : null
    if (this.opts.blocked) return null
    return findSlackDesktop()
  }
  private desktopRunner(): DesktopRunner {
    if (!this.desktop) {
      const host = {
        deliver: (b: BridgeBatch) => this.deliver(b),
        holdBack: () => this.holdBack(),
        unheld: () => this.unheld(),
        save: (now?: boolean) => this.save(now),
        refreshStatus: (f?: boolean) => this.refreshStatus(f),
        log: this.log,
        channelsScope: this.channelsScope,
        multiTeam: () => this.multiTeam(),
        hasTokenFor: (team: string) => !!this.tokens[team]?.user,
      }
      this.desktop = new DesktopRunner(host, this.state.desktop!, { pollMs: this.opts.desktopPollMs, minGapMs: this.opts.desktopMinGapMs })
    }
    return this.desktop
  }
  // Is the Slack app running? Its cache only changes while it is. Null: can't tell.
  private appRunning(): boolean | null {
    if (this.opts.appRunning) return this.opts.appRunning()
    if (process.platform !== 'darwin' || process.env.WAFFLES_SLACK_DESKTOP_DIR || this.opts.desktopDir) return null
    if (Date.now() - this.app.at < 15_000) return this.app.running
    let running: boolean | null = null
    try { running = Bun.spawnSync(['/usr/bin/pgrep', '-x', 'Slack'], { stdout: 'ignore', stderr: 'ignore' }).exitCode === 0 } catch {}
    this.app = { at: Date.now(), running }
    return running
  }

  // ── Status ──────────────────────────────────────────────────────────────
  current(): BridgeStatus {
    let done = 0, total = 0, any = false
    for (const t of this.teamList()) if (t.import) { any = true; done += Math.min(t.import.done, t.import.total); total += t.import.total }
    const importing: BridgeStatus['importing'] = any ? { done, total } : null
    const last = this.teamList().map((t) => t.imported).filter(Boolean).sort((a, b) => b!.at - a!.at)[0]
    const workspaces: any[] = this.teamList().map((t) => {
      const r = this.runners.get(t.id)
      return { team: t.id, name: t.name, source: 'app', url: t.url ?? null, user: t.userName ?? null, realtime: !!this.tokens[t.id]?.app, live: r?.socketUp ?? false, conversations: Object.values(t.convs).filter((c) => c.followed).length, error: r?.error ?? null }
    })
    if (this.desktopOn) {
      for (const w of this.desktopRunner().teams()) {
        if (this.tokens[w.team]) continue
        workspaces.push({ team: w.team, name: w.name, source: 'desktop', realtime: false, live: false, conversations: w.conversations, error: this.desktop?.error ?? null })
      }
    }
    const dir = this.desktopDir()
    const mode = this.teamList().length ? 'app' : this.desktopOn ? 'local' : dir ? 'local' : 'app'
    const why = this.opts.blocked && !this.teamList().length && !this.st.error ? { code: this.opts.blocked.code, message: this.opts.blocked.message } : null
    return { ...this.st, ...(why ? { error: why } : {}), mode, available: !!dir, importing, import: importing, problem: (why || this.st.error)?.code ?? null, ...(last ? { imported: { at: last.at, messages: last.messages, chats: last.chats } } : {}), ...(this.desktopOn && this.desktop?.lastChangeAt ? { lastChangeAt: this.desktop.lastChangeAt } : {}), workspaces } as BridgeStatus
  }
  async status() { return this.current() }
  setStatus(patch: Partial<BridgeStatus>, force = false) {
    const prev = this.st
    const next: BridgeStatus = { ...prev, ...patch }
    if (next.status !== 'unlinked') delete next.reason
    this.st = next
    const progressed = Date.now() - this.statusAt > 500
    const changed = force || prev.status !== next.status || prev.account !== next.account || prev.connected !== next.connected || (prev.error?.code || '') !== (next.error?.code || '') || (prev.stalled?.code || '') !== (next.stalled?.code || '') || (prev.waiting || '') !== (next.waiting || '')
    if (!changed && !progressed) return
    this.statusAt = Date.now()
    const out = this.current()
    for (const fn of this.statusFns) try { fn(out) } catch (e) { this.log('slack status listener:', e) }
  }
  // Something changed in a workspace (an error, the live connection, import progress): sum it up.
  refreshStatus(force = false) {
    const rs = [...this.runners.values()]
    const err = rs.find((r) => r.error)?.error ?? null
    const down = rs.find((r) => r.realtime && !r.socketUp && r.downSince && Date.now() - r.downSince > 60_000)
    let stalled: BridgeStatus['stalled'] = down ? { code: 'slack_reconnecting', message: `Waffles lost its live connection to Slack (${down.team.name}) and is reconnecting. New messages still come in, a little later.` } : null
    // Only the desktop cache, and the Slack app is closed: nothing new can arrive.
    const desktopOnly = this.desktopOn && this.desktopRunner().teams().some((w) => !this.tokens[w.team])
    if (!stalled && desktopOnly && this.appRunning() === false) stalled = { code: 'slack_app_closed', message: `Slack isn't open on ${THIS}, so new Slack messages aren't coming in. Open Slack and they'll catch up (it saves new messages every few minutes).` }
    const dErr = this.desktopOn ? this.desktop?.error ?? null : null
    this.setStatus({ connected: rs.some((r) => r.ok) || (!!this.desktopOn && !dErr), error: err || dErr, stalled, account: this.accountLine() }, force)
  }
  onStatus(fn: (s: BridgeStatus) => void) { this.statusFns.add(fn); return () => { this.statusFns.delete(fn) } }
  onMessage(fn: (m: BridgedMessage) => void) { this.msgFns.add(fn); return () => { this.msgFns.delete(fn) } }
  onBatch(fn: (b: BridgeBatch) => boolean | void) { this.batchFns.add(fn); return () => { this.batchFns.delete(fn) } }

  // True when whoever listens took the batch; false means "not now" and the
  // caller keeps its place and offers the same again later.
  deliver(b: BridgeBatch): boolean {
    for (const fn of this.batchFns) {
      try { if (fn(b) === false) return false } catch (e) { this.log('slack batch listener:', (e as Error).message); return false }
    }
    for (const m of b.messages) for (const fn of this.msgFns) try { fn(m) } catch (e) { this.log('slack message listener:', e) }
    return true
  }
  holdBack() {
    if (!this.st.waiting) { this.log("slack: waiting: the node isn't taking messages yet (not signed in?)"); this.setStatus({ waiting: 'The node is not taking messages yet.' }) }
  }
  unheld() { if (this.st.waiting) this.setStatus({ waiting: null }) }

  get channelsScope(): 'involved' | 'all' {
    return this.opts.channels || (process.env.WAFFLES_SLACK_CHANNELS === 'all' ? 'all' : 'involved')
  }
  bounds() {
    const env = (k: string) => { const v = process.env[k]; return v === undefined || v === '' ? undefined : /^all$/i.test(v) ? 0 : Number(v) }
    const pick = (...v: (number | undefined)[]) => { for (const x of v) if (x !== undefined && Number.isFinite(x) && x >= 0) return Math.floor(x); return undefined }
    const b = this.state.bounds
    return {
      days: pick(b?.days, this.opts.historyDays, env('WAFFLES_SLACK_HISTORY_DAYS')) ?? SLACK_HISTORY_DAYS,
      perChat: pick(b?.perChat, this.opts.historyPerChat, env('WAFFLES_SLACK_HISTORY_PER_CHAT')) ?? 1000,
    }
  }
  tokenOf(team: string) { return this.tokens[team] }
  apiFor(token: string, team?: string) {
    return new SlackApi({ token, base: this.opts.api, pace: this.opts.pace, log: this.log, team })
  }

  // ── Lifecycle ───────────────────────────────────────────────────────────
  private desktopTimer: ReturnType<typeof setInterval> | null = null
  start() {
    if (this.state.enabled === false) return
    for (const t of this.teamList()) this.run(t)
    if (this.desktopOn) this.startDesktop()
  }
  private startDesktop() {
    this.desktopRunner().start()
    // The app opening or closing changes what the status says.
    if (!this.desktopTimer) { this.desktopTimer = setInterval(() => this.refreshStatus(), 15_000); (this.desktopTimer as { unref?: () => void }).unref?.() }
  }
  private stopDesktop() {
    this.desktop?.stop()
    if (this.desktopTimer) clearInterval(this.desktopTimer)
    this.desktopTimer = null
  }
  private run(t: Team) {
    if (this.runners.has(t.id)) return
    const r = new TeamRunner(this, t, this.opts, this.log)
    this.runners.set(t.id, r)
    r.start()
  }
  async stop() {
    const rs = [...this.runners.values()]
    this.runners.clear()
    await Promise.all(rs.map((r) => r.stop()))
    this.stopDesktop()
    this.flush()
  }

  // ── Linking ─────────────────────────────────────────────────────────────
  // Without a token: what the person does to get one (the app to create and
  // the steps). With one: check it with Slack, keep it, and start reading.
  // Linking again with another workspace's token adds that workspace.
  async link(opts: { token?: string; appToken?: string; team?: string } = {}) {
    const token = String(opts.token || '').trim()
    const appToken = String(opts.appToken || '').trim()
    if (!token && !appToken) {
      // Local first: the Slack app's own cache on this computer, if it's here.
      if (!this.state.desktop?.enabled && this.desktopDir()) await this.linkDesktop()
      // Already reading: the same, so another workspace (or the app route) can be added.
      if (this.st.status === 'linked') return { status: 'linked', mode: this.current().mode, account: this.accountLine(), accountName: this.st.accountName ?? null, manifestUrl: slackCreateAppUrl(), steps: SLACK_STEPS }
      return { status: 'needs_token', manifestUrl: slackCreateAppUrl(), steps: SLACK_STEPS }
    }
    try {
      if (appToken) checkAppToken(appToken)
      // Only an app-level token: add real time to a workspace already here.
      if (!token) {
        const team = opts.team ? this.state.teams?.[opts.team] : this.teamList().length === 1 ? this.teamList()[0] : undefined
        if (!team) throw new BridgeError('slack_which_workspace', 'Paste the User OAuth Token (xoxp-…) too, so Waffles knows which workspace this is for.')
        await this.checkSocket(appToken, team.name)
        this.tokens[team.id] = { ...this.tokens[team.id], app: appToken }
        this.writeJson(this.tokenFile, this.tokens)
        await this.restart(team)
        return { status: 'linked', account: this.accountLine(), accountName: team.userName ?? null, team: team.id, realtime: true }
      }
      checkUserToken(token)
      const api = this.apiFor(token)
      const auth = await api.call('auth.test')
      const scopes = auth.response_metadata?.scopes
      if (scopes) {
        const missing = ['im:history', 'im:read', 'users:read'].filter((s) => !scopes.includes(s))
        if (missing.length) throw new BridgeError('slack_missing_scope', `That token can't read your messages (it is missing ${missing.join(', ')}). Create the app from Waffles's link, which asks for the right permissions, then paste its User OAuth Token.`)
        const extra = scopes.filter((s) => !(SLACK_USER_SCOPES as readonly string[]).includes(s) && !/:read$|:history$/.test(s) && s !== 'identify')
        if (extra.length) this.log(`slack: note: the token also has ${extra.join(', ')}; Waffles never uses them`)
      }
      if (appToken) await this.checkSocket(appToken, String(auth.team || ''))
      const id = String(auth.team_id)
      let userName: string | undefined
      try {
        const u = await api.call('users.info', { user: String(auth.user_id) })
        userName = displayName(u.user) || undefined
      } catch {}
      const prev = this.state.teams?.[id]
      const now = Date.now()
      const team: Team = prev && prev.user === auth.user_id
        ? { ...prev, name: String(auth.team || prev.name), url: auth.url, userName: userName || prev.userName }
        : { id, name: String(auth.team || 'Slack'), url: auth.url, user: String(auth.user_id), userName, linkedAt: now, liveFrom: now, convs: {}, import: null, names: {} }
      this.tokens[id] = { user: token, ...(appToken ? { app: appToken } : {}) }
      this.writeJson(this.tokenFile, this.tokens)
      this.state = { ...this.state, enabled: true, teams: { ...(this.state.teams || {}), [id]: team } }
      this.save(true)
      this.log(`slack: linked ${team.name}${appToken ? ' (live)' : ' (polling)'}`)
      this.setStatus({ status: 'linked', account: this.accountLine(), accountName: this.teamList()[0]?.userName ?? null, error: null }, true)
      await this.restart(team)
      return { status: 'linked', account: this.accountLine(), accountName: team.userName ?? null, team: id, realtime: !!this.tokens[id].app }
    } catch (e) {
      const err = e instanceof BridgeError || e instanceof SlackError ? e : new BridgeError('slack_link_failed', (e as Error).message)
      if (this.st.status !== 'linked') this.st = { ...this.st, error: { code: err.code, message: err.message } }
      throw new BridgeError(err.code, err.message)
    }
  }
  // Switch on the desktop cache: check it can be read and has a workspace in it.
  private async linkDesktop() {
    const dir = this.desktopDir()!
    let states: ReturnType<typeof readSlackDesktop>['states']
    try {
      states = readSlackDesktop(dir).states
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code
      if (code === 'EPERM' || code === 'EACCES') throw new BridgeError('slack_desktop_unreadable', `Waffles can't read the Slack app's files on ${THIS} (${dir}). ${process.platform !== 'darwin' ? 'Check that your account can open that folder' : `Open System Settings › Privacy & Security › Full Disk Access and switch Waffles on${inContainer(dir) ? ' (Slack from the App Store keeps its files in a protected folder)' : ''}`}, then try again.`)
      throw new BridgeError('slack_desktop_unreadable', `Waffles couldn't read the Slack app's saved messages (${(e as Error).message}).`)
    }
    if (!states.length) {
      this.log('slack: the Slack app is here but has no saved conversations yet; offering the app route')
      return
    }
    this.state = { ...this.state, enabled: true, desktop: { enabled: true, dir, linkedAt: Date.now(), teams: this.state.desktop?.teams || {} } }
    this.desktop = null
    this.save(true)
    this.log(`slack: reading the Slack app's cache on this computer (${states.map((s) => s.teamName).join(', ')})`)
    this.setStatus({ status: 'linked', error: null }, true)
    this.startDesktop()
    await this.desktopRunner().look(true)
    this.setStatus({ account: this.accountLine() }, true)
  }

  private async checkSocket(appToken: string, team: string) {
    try { await this.apiFor(appToken, team).call('apps.connections.open') } catch (e) {
      const err = e as SlackError
      if (err.slack === 'not_allowed_token_type' || err.code === 'slack_signed_out') throw new BridgeError('slack_bad_app_token', 'Slack didn\'t accept that app-level token. Generate one under Basic Information › App-Level Tokens with the scope connections:write, and paste it (it starts with xapp-).')
      if (err.slack === 'invalid_arguments' || /socket/i.test(err.message)) throw new BridgeError('slack_no_socket', 'Socket Mode is off for that app. Turn it on under Socket Mode in the app\'s settings, or leave the second token out.')
      throw e
    }
  }
  private async restart(team: Team) {
    const r = this.runners.get(team.id)
    if (r) { this.runners.delete(team.id); await r.stop() }
    if (this.state.enabled !== false) this.run(this.state.teams![team.id])
  }

  // Stop reading Slack (one workspace, or all). The keys are deleted from
  // this computer; what is already in Waffles stays. The app itself stays in
  // the workspace until the person removes it there.
  async unlink(opts: { team?: string } = {}): Promise<void> {
    // A workspace read only from the desktop cache: leave it out from now on.
    if (opts.team && !this.tokens[opts.team] && this.state.desktop) {
      this.state.desktop.ignored = [...new Set([...(this.state.desktop.ignored || []), opts.team])]
      this.save(true)
      this.refreshStatus(true)
      if (!this.allTeams().size) return this.unlink()
      return
    }
    if (!opts.team) { this.stopDesktop(); this.desktop = null; if (this.state.desktop) this.state.desktop = { ...this.state.desktop, enabled: false, teams: {}, ignored: [] } }
    const ids = opts.team ? [opts.team] : Object.keys(this.state.teams || {})
    for (const id of ids) {
      const r = this.runners.get(id)
      if (r) { this.runners.delete(id); await r.stop() }
      delete this.tokens[id]
      delete this.state.teams?.[id]
    }
    if (Object.keys(this.tokens).length) this.writeJson(this.tokenFile, this.tokens)
    else rmSync(this.tokenFile, { force: true })
    const left = this.teamList().length || (this.state.desktop?.enabled ? this.allTeams().size : 0)
    this.state = left ? this.state : { enabled: false, ...(this.state.desktop ? { desktop: { ...this.state.desktop, enabled: false } } : {}) }
    this.save(true)
    if (left) this.setStatus({ account: this.accountLine(), accountName: this.teamList()[0]?.userName ?? null }, true)
    else this.setStatus({ status: 'unlinked', account: null, accountName: null, connected: false, error: null, stalled: null, waiting: null, reason: 'unlinked' }, true)
    this.refreshStatus()
  }

  // Read history again, further back or with a bigger cap.
  async reimport(o: { days?: number | null; perChat?: number | null; chats?: number | null } = {}) {
    if (this.st.status !== 'linked') throw new BridgeError('not_linked', "Slack isn't connected here.")
    const cur = this.bounds()
    const num = (v: number | null | undefined, d: number) => (v === undefined ? d : v === null ? 0 : Math.max(0, Math.floor(Number(v) || 0)))
    this.state.bounds = { days: num(o.days, cur.days), perChat: num(o.perChat, cur.perChat) }
    let total = 0
    for (const t of this.teamList()) {
      t.import = null
      for (const c of Object.values(t.convs)) c.imported = false
      t.listedAt = 0
      total += Object.values(t.convs).filter((c) => c.kind === 'im' || c.kind === 'mpim' || c.followed || this.channelsScope === 'all' || !c.followedAt).length
      this.runners.get(t.id)?.wantImport('reimport')
    }
    this.save(true)
    for (const r of this.runners.values()) r.wake()
    // The app's own cache: all it holds, whatever the bounds.
    if (this.desktopOn) {
      const d = this.desktopRunner()
      await d.reread()
      for (const w of d.teams()) if (!this.state.teams?.[w.team]) total += w.conversations
    }
    return { total }
  }
}

function checkUserToken(t: string) {
  if (/^xoxb-/.test(t)) throw new BridgeError('slack_wrong_token', "That's the app's bot token (xoxb-). Waffles needs the User OAuth Token, which starts with xoxp-.")
  if (/^xox[cd]-/.test(t)) throw new BridgeError('slack_wrong_token', "That token comes from a signed-in Slack app or browser. Waffles only uses the token of the app you created: the User OAuth Token (xoxp-) on its OAuth & Permissions page.")
  if (/^xapp-/.test(t)) throw new BridgeError('slack_wrong_token', "That's the app-level token (xapp-). It goes in the second box; the first needs the User OAuth Token (xoxp-).")
  if (!/^xoxp-[A-Za-z0-9-]+$/.test(t)) throw new BridgeError('slack_wrong_token', "That doesn't look like a Slack User OAuth Token (they start with xoxp-).")
}
function checkAppToken(t: string) {
  if (!/^xapp-[A-Za-z0-9-]+$/.test(t)) throw new BridgeError('slack_bad_app_token', "That doesn't look like an app-level token (they start with xapp-). Leave the second box empty if you'd rather not make one.")
}
function displayName(u: any): string {
  return redactTokens(String(u?.profile?.display_name || u?.profile?.real_name || u?.real_name || u?.name || '').trim())
}

// One workspace's work: a loop that imports, follows new messages and keeps
// read marks in step, one Slack call at a time (paced in SlackApi).
class TeamRunner {
  api: SlackApi
  appApi: SlackApi | null
  realtime: boolean
  socketUp = false
  downSince: number | null = null
  error: { code: string; message: string } | null = null
  ok = false
  private stopped = false
  private loop: Promise<void> | null = null
  private wakeFn: (() => void) | null = null
  private inbox: any[] = []
  private socket: { close: () => void } | null = null
  private reconnectAt = 0
  private backoff = 1000
  private importKind: 'first' | 'reimport' | null = null

  constructor(private b: SlackBridge, public team: Team, private opts: SlackOptions, private log: (...a: unknown[]) => void) {
    const tok = b.tokenOf(team.id)!
    this.api = b.apiFor(tok.user, team.name)
    this.appApi = tok.app && opts.socket !== false ? b.apiFor(tok.app, team.name) : null
    this.realtime = !!this.appApi
    if (!team.imported && !team.import) this.importKind = 'first'
  }
  start() { this.loop = this.run() }
  async stop() {
    this.stopped = true
    this.socket?.close()
    this.wake()
    await this.loop?.catch(() => {})
    this.b.save(true)
  }
  wake() { const f = this.wakeFn; this.wakeFn = null; f?.() }
  wantImport(kind: 'first' | 'reimport') { this.importKind = kind }
  private nap(ms: number) { return new Promise<void>((res) => { const t = setTimeout(res, ms); this.wakeFn = () => { clearTimeout(t); res() } }) }

  private async run() {
    while (!this.stopped) {
      let busy = false
      try {
        busy = await this.step()
        if (this.error || !this.ok) { this.error = null; this.ok = true; this.b.refreshStatus() }
      } catch (e) {
        const err = e instanceof SlackError || e instanceof BridgeError ? e : new SlackError('slack_read_failed', (e as Error).message)
        if (this.error?.code !== err.code) this.log(`slack: ${this.team.name}: ${err.code}: ${err.message}`)
        this.error = { code: err.code, message: err.message }
        this.ok = false
        this.b.refreshStatus(true)
        if (err.code === 'slack_signed_out') { await this.nap(5 * 60_000); continue }
        await this.nap(Math.min(60_000, 5000))
        continue
      }
      this.b.save()
      if (this.stopped) break
      await this.nap(busy ? (this.opts.tickMs ?? 250) : Math.max(this.opts.tickMs ?? 250, 1000))
    }
  }

  // One step. True when there is more to do straight away.
  private async step(): Promise<boolean> {
    // Nobody to hand anything to yet: read nothing, move nothing.
    if (!this.b.deliver({ network: 'slack', messages: [] })) { this.b.holdBack(); return false }
    this.b.unheld()
    if (this.realtime) this.ensureSocket()
    if (this.inbox.length) { await this.drain(); return true }
    const t = this.team
    const listEvery = this.opts.listEveryMs ?? 10 * 60_000
    if (!t.listedAt || Date.now() - t.listedAt > listEvery) { await this.list(); return true }
    if (this.importKind) { this.plan(this.importKind); this.importKind = null; return true }
    if (t.import?.queue.length) {
      await this.importNext()
      // New messages keep coming in meanwhile: every few steps, a poll.
      if (t.import && t.import.done % 5 === 0) await this.pollDue()
      return true
    }
    if (t.import) this.finishImport()
    if (await this.refreshReads()) return true
    return this.pollDue()
  }

  // ── Conversations ───────────────────────────────────────────────────────
  private async list() {
    const t = this.team
    const seen = new Set<string>()
    for await (const page of this.api.pages<any>('users.conversations', 'channels', { types: 'im,mpim,private_channel,public_channel', exclude_archived: true, limit: 200 })) {
      for (const ch of page) {
        if (!ch?.id) continue
        if (ch.is_im && (ch.user === 'USLACKBOT' || ch.is_user_deleted)) continue
        seen.add(ch.id)
        const kind: Kind = ch.is_im ? 'im' : ch.is_mpim ? 'mpim' : ch.is_private || ch.is_group ? 'private' : 'public'
        const prev = t.convs[ch.id]
        const always = kind === 'im' || kind === 'mpim' || this.b.channelsScope === 'all'
        t.convs[ch.id] = { ...(prev || { followed: always, followedAt: always ? t.liveFrom : undefined }), kind, ...(ch.name && kind !== 'im' ? { name: ch.name } : {}), ...(ch.user ? { user: ch.user } : {}) }
        if (!prev && t.listedAt && always) t.convs[ch.id].followedAt = Date.now() // appeared since: anything in it is new
      }
    }
    // Left, archived, or closed: stop following (what came in stays).
    for (const id of Object.keys(t.convs)) if (!seen.has(id)) delete t.convs[id]
    t.listedAt = Date.now()
    this.b.save(true)
  }

  // A conversation an event mentions that we haven't listed yet.
  private async learn(channel: string): Promise<Conv | null> {
    try {
      const r = await this.api.call('conversations.info', { channel })
      const ch = r.channel
      const kind: Kind = ch.is_im ? 'im' : ch.is_mpim ? 'mpim' : ch.is_private || ch.is_group ? 'private' : 'public'
      const always = kind === 'im' || kind === 'mpim' || this.b.channelsScope === 'all'
      const c: Conv = { kind, followed: always, followedAt: Date.now(), ...(ch.name && kind !== 'im' ? { name: ch.name } : {}), ...(ch.user ? { user: ch.user } : {}), ...(ch.last_read ? { lastRead: ch.last_read } : {}) }
      this.team.convs[channel] = c
      return c
    } catch (e) {
      this.log(`slack: couldn't look up ${channel}: ${(e as Error).message}`)
      return null
    }
  }

  // ── Names ───────────────────────────────────────────────────────────────
  private names(): Names {
    const n = this.team.names || (this.team.names = {})
    return {
      user: (id) => n[id]?.[0] || '',
      channel: (id) => this.team.convs[id]?.name || '',
    }
  }
  // Look up everyone these messages name, before turning them into words.
  private async resolve(channel: string, msgs: any[]) {
    const n = this.team.names || (this.team.names = {})
    const want = new Set<string>()
    const c = this.team.convs[channel]
    if (c?.user) want.add(c.user)
    if (c?.kind === 'mpim' && !c.members) {
      try {
        const r = await this.api.call('conversations.members', { channel, limit: 50 })
        c.members = (r.members || []).filter((u: string) => u !== this.team.user)
      } catch {}
    }
    for (const u of c?.members || []) want.add(u)
    for (const m of msgs) {
      if (m.user) want.add(m.user)
      const raw = `${m.text || ''} ${m.blocks ? JSON.stringify(m.blocks) : ''}`
      for (const x of raw.matchAll(/<@([UW][A-Z0-9]+)|"user_id":"([UW][A-Z0-9]+)"/g)) want.add(x[1] || x[2])
    }
    let looked = 0
    for (const id of want) {
      if (n[id] || looked >= 200) continue
      looked++
      try {
        const r = await this.api.call('users.info', { user: id })
        n[id] = [displayName(r.user) || id, String(r.user?.name || '')]
      } catch (e) {
        if ((e as SlackError).code === 'slack_signed_out') throw e
        n[id] = [id, '']
      }
    }
  }

  // ── Messages ────────────────────────────────────────────────────────────
  private multi() { return this.b.multiTeam() }
  private person(user: string): BridgedPerson {
    const n = this.team.names?.[user]
    return { id: `sl:${this.team.id}:${user}`, name: n?.[0] || 'Someone', ...(n?.[1] ? { handle: `@${n[1]}` } : {}) }
  }
  private chatOf(channel: string, c: Conv): BridgedMessage['chat'] {
    const id = `sl:${this.team.id}:${channel}`
    if (c.kind === 'im') { const p = this.person(c.user || ''); return { id, kind: 'dm', title: p.name, members: [p] } }
    if (c.kind === 'mpim') {
      const people = (c.members || []).map((u) => this.person(u))
      return { id, kind: 'group', title: people.map((p) => p.name.split(/\s+/)[0]).join(', ') || 'Group DM', members: people }
    }
    return { id, kind: 'group', title: `#${c.name || channel}${this.multi() ? ` · ${this.team.name}` : ''}`, members: [] }
  }
  // A Slack message → Waffles's. Null for joins, topic changes and the like.
  private toBridged(channel: string, c: Conv, m: any, history: boolean): BridgedMessage | null {
    if (!m?.ts || (m.subtype && IGNORED.has(m.subtype))) return null
    const text = messageText(m, this.names())
    if (!text) return null
    const chat = this.chatOf(channel, c)
    const fromMe = !!m.user && m.user === this.team.user
    let sender: BridgedPerson | undefined
    if (!fromMe) {
      if (m.user) sender = this.person(m.user)
      else if (m.bot_id) sender = { id: `sl:${this.team.id}:${m.bot_id}`, name: String(m.username || m.bot_profile?.name || 'An app') }
      else return null
    }
    if (sender && chat.kind === 'group' && !chat.members.some((p) => p.id === sender!.id)) chat.members = [...chat.members, sender]
    const live = !history && tsMs(m.ts) > (c.followedAt ?? this.team.liveFrom)
    const replyTo = m.thread_ts && m.thread_ts !== m.ts ? `sl:${this.team.id}:${channel}:${m.thread_ts}` : undefined
    return {
      network: 'slack',
      chat,
      id: `sl:${this.team.id}:${channel}:${m.ts}`,
      from: sender ? sender.id : '',
      fromMe,
      ...(sender ? { sender } : {}),
      ts: tsMs(m.ts),
      text,
      ...(replyTo ? { replyTo } : {}),
      ...(live ? {} : { history: true }),
    }
  }
  private involves(m: any): boolean {
    const me = this.team.user
    return m?.user === me || String(m?.text || '').includes(`<@${me}`) || (Array.isArray(m?.blocks) && JSON.stringify(m.blocks).includes(`"${me}"`)) || (Array.isArray(m?.reply_users) && m.reply_users.includes(me))
  }
  // Remember what was handed over: newest, recent (for unread), activity.
  private noteSeen(c: Conv, msgs: any[]) {
    const r = c.recent || []
    for (const m of msgs) {
      if (!m?.ts) continue
      r.push([m.ts, m.user && m.user === this.team.user ? 1 : 0])
      c.activeAt = Math.max(c.activeAt || 0, tsMs(m.ts))
      // The owner wrote there: Slack counts that as read up to here.
      if (m.user === this.team.user) c.lastRead = maxTs(c.lastRead, m.ts)
    }
    const seen = new Set<string>()
    c.recent = r.sort((a, b) => (tsKey(a[0]) < tsKey(b[0]) ? -1 : 1)).filter(([ts]) => (seen.has(ts) ? false : (seen.add(ts), true))).slice(-100)
  }
  private unreadOf(c: Conv): number | null {
    if (c.noRead || c.lastRead === undefined) return null
    return (c.recent || []).filter(([ts, me]) => !me && after(ts, c.lastRead)).length
  }
  private chatStates(ids: string[]): BridgedChatState[] {
    const out: BridgedChatState[] = []
    for (const id of new Set(ids)) {
      const c = this.team.convs[id]
      if (!c?.followed) continue
      const u = this.unreadOf(c)
      if (u === null || u === c.sentUnread) continue
      out.push({ id: `sl:${this.team.id}:${id}`, unread: u })
    }
    return out
  }
  // Hand over messages with Slack's unread counts. Where Slack gave no read
  // mark, those messages go in a batch of their own and the node counts them.
  private hand(b: Omit<BridgeBatch, 'network'>, channels: string[]): boolean {
    const chats = this.chatStates(channels)
    const counted = (m: BridgedMessage) => !this.team.convs[m.chat.id.split(':')[2]]?.noRead
    const mine = b.messages.filter(counted)
    const theirs = b.messages.filter((m) => !counted(m))
    let ok = this.b.deliver({ network: 'slack', ...b, messages: mine, ownsUnread: true, ...(chats.length ? { chats: [...(b.chats || []), ...chats] } : {}) })
    if (ok && theirs.length) ok = this.b.deliver({ network: 'slack', messages: theirs, ...(b.history ? { history: true } : {}) })
    if (!ok) { this.b.holdBack(); return false }
    for (const s of chats) { const ch = s.id.split(':')[2]; this.team.convs[ch].sentUnread = s.unread }
    return true
  }

  // ── History import ──────────────────────────────────────────────────────
  private plan(kind: 'first' | 'reimport') {
    const t = this.team
    const b = this.b.bounds()
    const since = b.days ? `${Math.floor(Date.now() / 1000 - b.days * 86400)}.000000` : null
    const rank: Record<Kind, number> = { im: 0, mpim: 1, private: 2, public: 3 }
    const queue = Object.entries(t.convs)
      .filter(([, c]) => !c.imported && (c.followed || c.kind === 'private' || c.kind === 'public'))
      .sort((a, b2) => rank[a[1].kind] - rank[b2[1].kind])
      .map(([id]) => id)
    t.import = { kind, since, top: nowTs(), perChat: b.perChat, queue, done: 0, total: queue.length, messages: 0, startedAt: Date.now() }
    this.log(`slack: ${t.name}: ${kind === 'first' ? 'first import' : 'import'}: ${queue.length} conversations (${b.days ? `the last ${b.days} days` : 'all history'}${b.perChat ? `, ${b.perChat} a conversation at most` : ''})`)
    this.b.save(true)
    this.b.refreshStatus(true)
  }

  private async importNext() {
    const t = this.team
    const im = t.import!
    const channel = im.queue[0]
    const c = t.convs[channel]
    if (!c) { im.queue.shift(); im.done++; return }
    const msgs: any[] = []
    for await (const page of this.api.pages<any>('conversations.history', 'messages', { channel, limit: 200, ...(im.since ? { oldest: im.since } : {}), latest: im.top, inclusive: false })) {
      msgs.push(...page)
      if (im.perChat && msgs.length >= im.perChat) { msgs.length = im.perChat; break }
    }
    // A channel comes in only if they take part in it (unless asked for all).
    if (!c.followed && this.b.channelsScope === 'involved' && !msgs.some((m) => this.involves(m))) {
      c.imported = true
      c.top = maxTs(maxTs(msgs.map((m) => m.ts).sort((a, b) => (tsKey(a) < tsKey(b) ? 1 : -1))[0], im.top), c.top)
      c.checkedAt = Date.now()
      im.queue.shift(); im.done++
      return
    }
    if (!c.followed) { c.followed = true; c.followedAt = t.liveFrom }
    // Threads: the most recent ones started (or answered) in the window.
    const threadLimit = this.opts.threadsPerChat ?? 50
    const parents = msgs.filter((m) => Number(m.reply_count) > 0 && (!im.since || after(m.latest_reply, im.since))).sort((a, b) => (tsKey(a.latest_reply) < tsKey(b.latest_reply) ? 1 : -1)).slice(0, threadLimit)
    const replies: any[] = []
    for (const p of parents) {
      const got: any[] = []
      for await (const page of this.api.pages<any>('conversations.replies', 'messages', { channel, ts: p.ts, limit: 200, latest: im.top, inclusive: false })) {
        got.push(...page.filter((r) => r.ts !== p.ts))
        if (got.length >= 500) break
      }
      replies.push(...got)
      c.threads = { ...(c.threads || {}), [p.ts]: got.reduce((a: string | undefined, r) => maxTs(a, r.ts), c.threads?.[p.ts]) || p.ts }
    }
    // Slack's read mark, so the unread count matches Slack's.
    await this.readMark(channel, c)
    const all = [...msgs, ...replies].sort((a, b) => (tsKey(a.ts) < tsKey(b.ts) ? -1 : 1))
    await this.resolve(channel, all)
    const messages = all.map((m) => this.toBridged(channel, c, m, true)).filter(Boolean) as BridgedMessage[]
    this.noteSeen(c, all)
    if (!this.hand({ messages, history: true }, [channel])) return
    c.imported = true
    // Newer than the import's end: what arrived live meanwhile, if anything.
    c.top = maxTs(maxTs(msgs.map((m) => m.ts).sort((a, b) => (tsKey(a) < tsKey(b) ? 1 : -1))[0], im.top), c.top)
    im.queue.shift()
    im.done++
    im.messages += messages.length
    if (messages.length) im.chats = (im.chats || 0) + 1
    this.b.save(true)
    this.b.refreshStatus()
  }

  private finishImport() {
    const t = this.team
    const im = t.import!
    const chats = im.chats || 0
    t.imported = { at: Date.now(), messages: im.messages, chats, kind: im.kind }
    t.import = null
    this.log(`slack: ${t.name}: ${im.kind === 'first' ? 'first import' : 'import'} done: ${im.messages} messages from ${chats} conversations in ${((Date.now() - im.startedAt) / 1000).toFixed(1)}s`)
    this.b.save(true)
    this.b.refreshStatus(true)
  }

  // ── Read marks ──────────────────────────────────────────────────────────
  private async readMark(channel: string, c: Conv) {
    try {
      const r = await this.api.call('conversations.info', { channel })
      c.readAt = Date.now()
      if (r.channel?.last_read) { c.lastRead = r.channel.last_read; c.noRead = false }
      else if (c.lastRead === undefined) c.noRead = true
    } catch (e) {
      if ((e as SlackError).code === 'slack_signed_out') throw e
    }
  }
  // Read in Slack, read here: look again where Waffles still shows unread.
  private async refreshReads(): Promise<boolean> {
    const now = Date.now()
    for (const [id, c] of Object.entries(this.team.convs)) {
      if (!c.followed || !c.sentUnread || now - (c.readAt || 0) < 60_000) continue
      await this.readMark(id, c)
      this.hand({ messages: [] }, [id])
      return true
    }
    return false
  }

  // ── Following new messages ──────────────────────────────────────────────
  // How often a conversation is looked at, by how lately anything happened
  // there. With a live connection, polls are only a safety net.
  private dueIn(c: Conv): number {
    if (this.realtime && this.socketUp) return c.followed ? 30 * 60_000 : Infinity
    if (!c.followed) return 30 * 60_000
    const age = Date.now() - (c.activeAt || 0)
    return age < 3600_000 ? 20_000 : age < 86400_000 ? 120_000 : age < 7 * 86400_000 ? 600_000 : 1800_000
  }
  private async pollDue(): Promise<boolean> {
    const t = this.team
    const now = Date.now()
    let best: [string, number] | null = null
    for (const [id, c] of Object.entries(t.convs)) {
      if (t.import?.queue.includes(id)) continue
      const late = now - (c.checkedAt || 0) - this.dueIn(c)
      if (late >= 0 && (!best || late > best[1])) best = [id, late]
    }
    if (!best) return false
    await this.poll(best[0])
    return true
  }
  private async poll(channel: string) {
    const c = this.team.convs[channel]
    if (!c) return
    const r = await this.api.call('conversations.history', { channel, limit: 50 })
    let msgs: any[] = r.messages || []
    let top = c.backfill ? undefined : c.top
    // More arrived than one page: read back to where we were.
    if (top && msgs.length >= 50 && !msgs.some((m) => !after(m.ts, top))) {
      for await (const page of this.api.pages<any>('conversations.history', 'messages', { channel, limit: 200, oldest: top })) {
        msgs.push(...page)
        if (msgs.length > (this.b.bounds().perChat || 5000)) break
      }
      const once = new Set<string>()
      msgs = msgs.filter((m) => (once.has(m.ts) ? false : (once.add(m.ts), true)))
    }
    if (!c.followed) {
      if (!msgs.some((m) => this.involves(m) && tsMs(m.ts) > Date.now() - 7 * 86400_000)) {
        c.top = maxTs(msgs.map((m) => m.ts).sort((a, b) => (tsKey(a) < tsKey(b) ? 1 : -1))[0], c.top)
        c.checkedAt = Date.now()
        return
      }
      // New since we last looked is new; what led up to it comes in as history.
      c.followed = true
      c.followedAt = c.top ? tsMs(c.top) : c.checkedAt || Date.now()
      top = undefined
    }
    const fresh = msgs.filter((m) => after(m.ts, top))
    // Replies in threads seen here: whatever came after the last we have.
    const replies: any[] = []
    const threads = { ...(c.threads || {}) }
    for (const p of msgs) {
      if (!(Number(p.reply_count) > 0) || !after(p.latest_reply, threads[p.ts])) continue
      const got: any[] = []
      for await (const page of this.api.pages<any>('conversations.replies', 'messages', { channel, ts: p.ts, limit: 200, ...(threads[p.ts] ? { oldest: threads[p.ts] } : {}) })) {
        got.push(...page.filter((x) => x.ts !== p.ts && after(x.ts, threads[p.ts])))
        if (got.length >= 500) break
      }
      replies.push(...got)
      threads[p.ts] = got.reduce((a: string | undefined, x) => maxTs(a, x.ts), threads[p.ts]) || p.latest_reply
    }
    const all = [...fresh, ...replies].sort((a, b) => (tsKey(a.ts) < tsKey(b.ts) ? -1 : 1))
    if (all.length) {
      await this.resolve(channel, all)
      const messages = all.map((m) => this.toBridged(channel, c, m, false)).filter(Boolean) as BridgedMessage[]
      this.noteSeen(c, all)
      if (!this.hand({ messages }, [channel])) return
    }
    c.threads = trimThreads(threads)
    c.top = maxTs(msgs.map((m) => m.ts).sort((a, b) => (tsKey(a) < tsKey(b) ? 1 : -1))[0], c.top)
    c.backfill = false
    c.checkedAt = Date.now()
  }

  // ── Socket Mode ─────────────────────────────────────────────────────────
  private connecting = false
  private ensureSocket() {
    if (this.socket || this.connecting || this.stopped || Date.now() < this.reconnectAt) return
    this.connecting = true
    void (async () => {
      try {
        const r = await this.appApi!.call('apps.connections.open')
        if (this.stopped) return
        this.socket = openSocket({
          url: String(r.url),
          log: this.log,
          onOpen: () => {
            // Whatever happened while we weren't listening: one look at each.
            // Not after Slack's routine reconnects (a few seconds' gap, and
            // Slack holds events for a moment meanwhile).
            const gap = this.downSince ? Date.now() - this.downSince : Infinity
            this.socketUp = true
            this.downSince = null
            this.backoff = 1000
            if (gap > 30_000) for (const c of Object.values(this.team.convs)) if (c.followed) c.checkedAt = 0
            this.b.refreshStatus(true)
            this.wake()
          },
          onEnvelope: (e: SocketEnvelope) => { if (e.type === 'events_api' && e.payload?.event) { this.inbox.push(e.payload); this.wake() } },
          onClose: (why) => {
            this.socket = null
            this.socketUp = false
            this.downSince ??= Date.now()
            this.reconnectAt = Date.now() + (why === 'refresh_requested' ? 0 : this.backoff)
            this.backoff = Math.min(60_000, this.backoff * 2)
            if (!this.stopped) { this.log(`slack: ${this.team.name}: live connection closed (${why}); reconnecting`); this.b.refreshStatus(); this.wake() }
          },
        })
      } catch (e) {
        const err = e as SlackError
        if (err.code === 'slack_signed_out') {
          // The app-level token is gone: carry on by polling.
          this.log(`slack: ${this.team.name}: the app-level token no longer works; checking for messages by polling instead`)
          this.realtime = false
        }
        this.downSince ??= Date.now()
        this.reconnectAt = Date.now() + this.backoff
        this.backoff = Math.min(60_000, this.backoff * 2)
      } finally { this.connecting = false }
    })()
  }

  // Events from Socket Mode, in order. Given back if the node can't take them yet.
  private async drain() {
    const payloads = this.inbox.splice(0, 200)
    const messages: BridgedMessage[] = []
    const updates: BridgedMessage[] = []
    const removed: string[] = []
    const touched: string[] = []
    const seen: Record<string, any[]> = {}
    for (const p of payloads) {
      const ev = p.event
      if (ev?.type !== 'message' || !ev.channel) continue
      const channel = String(ev.channel)
      const c = this.team.convs[channel] || (await this.learn(channel))
      if (!c) continue
      if (ev.subtype === 'message_changed') {
        if (!c.followed || !ev.message) continue
        await this.resolve(channel, [ev.message])
        const m = this.toBridged(channel, c, ev.message, true)
        if (m) updates.push(m)
        continue
      }
      if (ev.subtype === 'message_deleted') {
        if (c.followed && ev.deleted_ts) removed.push(`sl:${this.team.id}:${channel}:${ev.deleted_ts}`)
        continue
      }
      if (ev.subtype && IGNORED.has(ev.subtype)) continue
      if (!c.followed) {
        if (!this.involves(ev)) continue
        c.followed = true
        c.followedAt = tsMs(ev.ts) - 1
        c.backfill = true
        c.checkedAt = 0 // bring in what led up to it, as history
      }
      await this.resolve(channel, [ev])
      const m = this.toBridged(channel, c, ev, false)
      if (m) messages.push(m)
      ;(seen[channel] ||= []).push(ev)
      touched.push(channel)
      if (ev.thread_ts && ev.thread_ts !== ev.ts) c.threads = trimThreads({ ...(c.threads || {}), [ev.thread_ts]: maxTs(c.threads?.[ev.thread_ts], ev.ts)! })
      else c.top = maxTs(c.top, ev.ts)
    }
    for (const [ch, evs] of Object.entries(seen)) this.noteSeen(this.team.convs[ch], evs)
    if (!messages.length && !updates.length && !removed.length) return
    if (!this.hand({ messages, ...(updates.length ? { updates } : {}), ...(removed.length ? { removed } : {}) }, touched)) {
      this.inbox.unshift(...payloads)
      return
    }
    // A new message may have been read in Slack straight away (or not): look soon.
    for (const ch of touched) { const c = this.team.convs[ch]; if (c) c.readAt = Math.min(c.readAt || 0, Date.now() - 45_000) }
  }
}

// Keep the newest 200 threads per conversation.
function trimThreads(t: Record<string, string>): Record<string, string> {
  const keys = Object.keys(t)
  if (keys.length <= 200) return t
  return Object.fromEntries(keys.sort((a, b) => (tsKey(t[a]) < tsKey(t[b]) ? 1 : -1)).slice(0, 200).map((k) => [k, t[k]]))
}

export function slackBridge(opts: SlackOptions): SlackBridge {
  return new SlackBridge(opts)
}

// For tests and `waffles slack status`: is there anything of Slack's here?
export const slackHome = (home: string) => join(home, 'bridges', 'slack')
export const slackLinked = (home: string) => existsSync(join(slackHome(home), 'tokens.json'))
