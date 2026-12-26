// The local WhatsApp bridge: the WhatsApp Mac app is the client.
//
// Nothing is linked. WhatsApp for Mac already keeps every message in a
// database on this Mac. We read it, and never send: people reply in WhatsApp
// itself.
//
//   reading  we open its database read-only (never written to) and follow new
//            rows: ChatStorage.sqlite in WhatsApp's group container, a Core
//            Data store in WAL mode. A cursor on ZWAMESSAGE.Z_PK is kept in
//            bridges/whatsapp-local/state.json, with the progress of a
//            history import. Nothing is read until someone is there to take
//            it (the node is signed in), and the cursor never passes a row
//            that wasn't taken. Recent rows are watched for edits, deletes
//            and late captions; WhatsApp's own unread counts are mirrored.
//            The database only changes while the WhatsApp app is running:
//            when it isn't, the status says so.
//
// Chat ids are `wa:<jid>` and message ids `wa:<stanzaId>`.
//
// What this Mac must allow: reading another app's data (Full Disk Access)
// for the database. `link` checks it and says what is missing.

import { Database } from 'bun:sqlite'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { readPicture } from '../lib/picture'
import { writePrivate } from '../paths'
import type { Bridge, BridgeBatch, BridgedChatState, BridgedMessage, BridgedPerson, BridgedPhoto, BridgeStatus } from './types'
import type { ChatInfo } from './choice'

export const WHATSAPP_APP_ID = 'net.whatsapp.WhatsApp'
// WhatsApp's group container. WAFFLES_WA_DIR points somewhere else (tests point it nowhere, so they never read real chats).
export const defaultWhatsAppDataDir = (env = process.env) => env.WAFFLES_WA_DIR || join(homedir(), 'Library', 'Group Containers', 'group.net.whatsapp.WhatsApp.shared')

// Try to open WhatsApp's database, once, and say what macOS answered. Reads no
// messages. On macOS 27 this attempt is also what puts Waffles in the Files &
// Folders list, so the Mac app makes it before opening that list.
export type WhatsAppAccess = 'readable' | 'denied' | 'missing'
export function tryWhatsAppAccess(dataDir = defaultWhatsAppDataDir()): WhatsAppAccess {
  try {
    closeSync(openSync(join(dataDir, 'ChatStorage.sqlite'), 'r'))
    return 'readable'
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    return code === 'EPERM' || code === 'EACCES' ? 'denied' : 'missing'
  }
}

// Core Data counts seconds from 2001-01-01.
const APPLE_EPOCH = 978307200
const WA = 'wa:'
const waId = (s: string) => `${WA}${s}`
const DM = 0
const GROUP = 1
// Plain text, and text with a link preview.
const TEXT_TYPES = '0, 7'
const TEXT = new Set([0, 7])
// Photos, files and the like come through as a word for what they are, with
// the caption when there is one: "[Photo] look at this". The file itself
// stays in WhatsApp; a photo is read from there when someone looks at it (`photo`). Calls, "X joined" and other system lines are left out,
// and so are chats with WhatsApp's own AI (…@bot), statuses, broadcasts and
// channels.
const MEDIA: Record<number, string> = { 1: 'Photo', 2: 'Video', 3: 'Voice message', 4: 'Contact', 5: 'Location', 8: 'Document', 11: 'GIF', 15: 'Sticker' }
const PHOTO = 1
const MAX_PHOTO = 25 * 1024 * 1024
const CAPTIONED = new Set([1, 2, 8, 11])
const DELETED = 14 // "this message was deleted"
// How far back an import goes unless told otherwise (see `bounds`): 0, all
// of it. The owner's call (2026-12-17): every chat, all time, the first time.
// Big accounts (~190,000 messages) come in a batch at a time, resumable.
export const HISTORY_DAYS = 0
// What the first import read before that, when it was left at its default.
const OLD_DEFAULT_DAYS = 365
// The earliest builds (16 Dec 2026) read the last 30 days, 50 messages a chat,
// 200 chats, and wrote down only the cursor: no `imported` record at all.
const EARLY_DEFAULT = { days: 30, perChat: 50, chats: 200 }

export type WhatsAppLocalOptions = {
  home: string
  log?: (...a: unknown[]) => void
  // WhatsApp's group container. Tests point this at a fixture.
  dataDir?: string
  // Switch on by itself when WhatsApp's data is on this Mac and it was never
  // set up (default true; tests turn it off).
  autoLink?: boolean
  // The account, when it can't be read from WhatsApp's preferences (tests).
  account?: { jid: string; name?: string }
  pollMs?: number // how often to look at the database files
  // How much history an import brings in. 0 means no limit. Defaults: all
  // of it, every chat, every message (WAFFLES_WA_HISTORY_DAYS,
  // WAFFLES_WA_HISTORY_PER_CHAT and WAFFLES_WA_HISTORY_CHATS change them, and so does
  // `waffles whatsapp reimport --days N | --all`).
  historyDays?: number // only chats and messages this recent…
  historyPerChat?: number // …at most this many messages per chat…
  historyChats?: number // …from at most this many chats, the most recent first
  batch?: number // an import hands over this many messages at a time (default 1000)
  yieldMs?: number // …and waits this long between batches so the node can answer (default 5)
  refreshDays?: number // rows this recent are watched for edits and deletes (default 3)
  appRunning?: () => boolean | null // is the WhatsApp app running? (tests; default: ask the system)
  openApp?: (front: boolean) => void | Promise<unknown> // open the WhatsApp app (tests; default: ask macOS)
  quietAfterMs?: number // app open but nothing written for this long (awake): say so (default 6 hours)
  now?: () => number // the clock, for mutes that run out (tests)
  // This process may not read WhatsApp's files (mac.ts: on a Mac only
  // Waffles.app's node does). The bridge then never touches them, not even
  // to look whether they exist, and says why in its status.
  blocked?: { code: string; message: string } | null
}

// A name as people should see it: without the invisible direction marks
// WhatsApp wraps names and numbers in.
export function cleanName(v: unknown): string {
  return String(v ?? '').replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '').replace(/\u00a0/g, ' ').trim()
}
const isNumber = (s: string) => /^\+?[\d\s().-]{6,}$/.test(s)

// What to do when macOS won't let us read WhatsApp's files: which program to
// let in, by its exact path (a bare binary never shows up in the list by itself).
export function accessHint(exe = process.execPath, env = process.env): string {
  // Started by Waffles.app: the app is what System Settings lists, and it has its own walk-through.
  if (env.WAFFLES_APP) return 'Open System Settings › Privacy & Security › Full Disk Access and switch Waffles on, then try again.'
  // Inside an app bundle, the thing to let in is the app.
  const app = /^(.*?\.app)\/Contents\//.exec(exe)?.[1]
  if (app) return `Open System Settings › Privacy & Security › Full Disk Access and switch on ${app.split('/').pop()!.replace(/\.app$/, '')} (if it isn't listed: click +, press ⌘⇧G, paste ${app}), then try again.`
  return `Open System Settings › Privacy & Security › Full Disk Access, click +, press ⌘⇧G, paste ${exe} and add it (switch it on if it is already listed), then try again.`
}

class BridgeError extends Error {
  constructor(public code: string, message: string) {
    super(message)
  }
}

type Bounds = { days: number; perChat: number; chats: number } // 0: no limit
// A history import under way: which chats are still to do (most recent
// first), how far into the first of them we are, and how much is in.
// `before`/`taken`: how far into the chat at the head of the queue we are
// (rows are read newest-written first, below `before`).
type ImportState = { kind: 'first' | 'reimport' | 'chats'; days?: number; top: number; since: number | null; perChat: number; queue: number[]; before: number; taken: number; done: number; total: number; chats: number; startedAt: number }
type State = {
  enabled?: boolean
  cursor?: number // the newest row handed over (or deliberately left out); anything but a positive whole number means "import first"
  account?: string | null
  accountName?: string | null
  linkedAt?: number
  import?: ImportState | null
  pending?: Bounds | null // a reimport asked for and not yet planned
  bounds?: Bounds // what the last import was asked to cover
  imported?: { at: number; messages: number; chats: number; kind: string; days?: number } // days: what it covered (0: all); absent from builds before the default became everything
  fullAt?: number // when an import with no limits last finished: all of history is here (a narrower reimport later keeps it)
}
type Row = {
  pk: number; opt: number | null; type: number; me: number; text: string | null; date: number; sid: string | null; caption: string | null
  jid: string; chat: string | null; stype: number; removed: number | null; memberJid: string | null; memberName: string | null; memberFirst: string | null
}
type Seen = { opt: number; sid: string | null; date: number }

const validCursor = (c: unknown): c is number => typeof c === 'number' && Number.isInteger(c) && c > 0

const MSG_SELECT = `
  SELECT m.Z_PK pk, m.Z_OPT opt, m.ZMESSAGETYPE type, m.ZISFROMME me, m.ZTEXT text, m.ZMESSAGEDATE date, m.ZSTANZAID sid, i.ZTITLE caption,
         s.ZCONTACTJID jid, s.ZPARTNERNAME chat, s.ZSESSIONTYPE stype, s.ZREMOVED removed,
         g.ZMEMBERJID memberJid, g.ZCONTACTNAME memberName, g.ZFIRSTNAME memberFirst
  FROM ZWAMESSAGE m
  JOIN ZWACHATSESSION s ON s.Z_PK = m.ZCHATSESSION
  LEFT JOIN ZWAGROUPMEMBER g ON g.Z_PK = m.ZGROUPMEMBER
  LEFT JOIN ZWAMEDIAITEM i ON i.Z_PK = m.ZMEDIAITEM`
const CHAT_WHERE = `s.ZSESSIONTYPE IN (${DM}, ${GROUP}) AND IFNULL(s.ZREMOVED, 0) = 0 AND s.ZCONTACTJID IS NOT NULL AND s.ZCONTACTJID NOT LIKE '%@bot'`
const MSG_WHERE = `((m.ZMESSAGETYPE IN (${TEXT_TYPES}) AND m.ZTEXT IS NOT NULL AND m.ZTEXT != '') OR m.ZMESSAGETYPE IN (${Object.keys(MEDIA).join(', ')}))
  AND m.ZSTANZAID IS NOT NULL AND ${CHAT_WHERE}`

type ChatStateRow = { jid: string; unread: number | null; archived: number | null }
// One chat's row in WhatsApp's chat list, as Waffles shows it: the same
// number, the same "marked as unread" dot (ZUNREADCOUNT below zero), nothing
// for a chat WhatsApp shows as read. Muted (`mutedUntil`, Core Data seconds,
// still ahead of `now`) and archived ride along so totals can leave them out.
export function unreadState(r: { unread: number | null; archived: number | null }, mutedUntil: number | null, now: number): Omit<BridgedChatState, 'id'> {
  const n = Number(r.unread) || 0
  return {
    unread: n > 0 ? n : 0,
    archived: !!r.archived,
    ...(n < 0 ? { marked: true } : {}),
    ...(mutedUntil && mutedUntil > now ? { muted: true } : {}),
    readThereOnly: true,
  }
}
const stateKey = (s: BridgedChatState) => `${s.unread}|${s.archived ? 1 : 0}|${s.marked ? 1 : 0}|${s.muted ? 1 : 0}`

const phoneOfJid = (jid: string) => (/^\d+@s\.whatsapp\.net$/.test(jid) ? jid.split('@')[0] : '')
// WhatsApp trims what you type; compare what was asked with what was sent that way.

export class WhatsAppLocalBridge implements Bridge {
  readonly network = 'whatsapp' as const
  readonly source = 'personal' as const
  private dir: string
  private stateFile: string
  private dataDir: string
  private dbPath: string
  private lidPath: string
  private log: (...a: unknown[]) => void
  private st: BridgeStatus
  private state: State
  private msgFns = new Set<(m: BridgedMessage) => void>()
  private batchFns = new Set<(b: BridgeBatch) => boolean | void>()
  private statusFns = new Set<(s: BridgeStatus) => void>()
  private timer: ReturnType<typeof setInterval> | null = null
  private lastStamp = ''
  private lastLook = 0
  private lastTick = 0
  private newest = 0 // the database files' latest change (ms)
  private running: Promise<number> | null = null // a look under way
  private again = false // look once more when this one ends
  private stopped = false
  private retry = false // something wasn't taken last time: offer it again
  private quietMs = 0 // how long, awake, since WhatsApp last wrote anything
  private app: { at: number; running: boolean | null } = { at: 0, running: null }
  private seen: Map<number, Seen> | null = null // recent rows as we last saw them (refresh)
  private known = new Map<string, string>() // chat id → the unread/archived state we last handed over
  private noChatState = false
  private statusAt = 0
  private lidTable: { at: number; map: Map<string, string> } | null = null // <id>@lid → phone digits
  private selfJids: Set<string> | null = null
  private names: { at: number; saved: Map<string, string>; chat: Map<string, string>; push: Map<string, string> } | null = null
  private keep: (chatId: string) => boolean = () => true // the chats the person left connected (./choice.ts)
  private chatList: { at: number; list: ChatInfo[] } | null = null

  constructor(private opts: WhatsAppLocalOptions) {
    this.dir = join(opts.home, 'bridges', 'whatsapp-local')
    this.stateFile = join(this.dir, 'state.json')
    this.dataDir = opts.dataDir || defaultWhatsAppDataDir()
    this.dbPath = join(this.dataDir, 'ChatStorage.sqlite')
    this.lidPath = join(this.dataDir, 'LID.sqlite')
    this.log = opts.log || (() => {})
    this.state = this.readState()
    const im = this.state.import
    this.st = opts.blocked
      ? { network: 'whatsapp', mode: 'local', readOnly: true, status: 'unlinked', account: null, accountName: null, connected: false, error: { code: opts.blocked.code, message: opts.blocked.message } }
      : this.state.enabled
      ? { network: 'whatsapp', mode: 'local', readOnly: true, status: 'linked', account: this.state.account ?? null, accountName: this.state.accountName ?? null, connected: false, importing: im ? { done: Math.min(im.done, im.total), total: im.total } : null }
      : { network: 'whatsapp', mode: 'local', readOnly: true, status: 'unlinked', account: null, accountName: null, connected: false }
  }

  // ── State on disk ───────────────────────────────────────────────────────
  // A state file that can't be read (hand-edited, cut short) is not "never
  // set up": WhatsApp stays on if it was, and history is imported afresh.
  private readState(): State {
    let raw = ''
    try { raw = readFileSync(this.stateFile, 'utf8') } catch { return {} }
    try {
      const st = JSON.parse(raw)
      if (st && typeof st === 'object' && !Array.isArray(st)) {
        const im = st.import
        if (im && !(Array.isArray(im.queue) && im.queue.every(Number.isInteger) && validCursor(im.top))) delete st.import
        return st
      }
    } catch {}
    this.log('whatsapp: state.json was unreadable; starting from a fresh import')
    return /"enabled"\s*:\s*false/.test(raw) ? { enabled: false } : { enabled: true }
  }
  // Written to a new file and moved into place, so a crash never leaves half a state.
  private saveState(patch: State) {
    this.state = { ...this.state, ...patch }
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    const tmp = `${this.stateFile}.tmp`
    writePrivate(tmp, JSON.stringify(this.state))
    renameSync(tmp, this.stateFile)
  }

  // ── Status ──────────────────────────────────────────────────────────────
  current(): BridgeStatus {
    // `problem` and `import` say the same as `error.code` and `importing`, flat, for the Mac app's menu.
    return { ...this.st, photos: true, available: this.opts.blocked ? false : existsSync(this.dbPath), problem: this.st.error?.code ?? null, import: this.st.importing ?? null, ...(this.state.imported ? { imported: this.state.imported } : {}), ...(this.st.status === 'linked' ? { history: this.history() } : {}) }
  }
  // How much of WhatsApp's history is here: all of it, or only part (and
  // which part), so `waffles whatsapp status` can say so and how to get the rest.
  private history(): { partial: boolean; days: number; perChat: number; chats: number } | null {
    if (this.state.import || this.state.pending) return null // under way: `importing` says it
    const im = this.state.imported
    if (!im && !validCursor(this.state.cursor)) return null
    const b = this.state.bounds
    // Everything was read once (messages already here stay through a narrower reimport).
    const all = { partial: false, days: 0, perChat: 0, chats: 0 }
    if (this.state.fullAt || (im?.days === 0 && !b?.perChat && !b?.chats && !b?.days)) return all
    const read = b ?? (im ? { days: im.days ?? OLD_DEFAULT_DAYS, perChat: 0, chats: 0 } : EARLY_DEFAULT)
    return { partial: !!(read.days || read.perChat || read.chats), ...read }
  }
  async status(): Promise<BridgeStatus> {
    return this.current()
  }
  private setStatus(patch: Partial<BridgeStatus>, force = false) {
    const prev = this.st
    const next: BridgeStatus = { ...prev, ...patch }
    if (next.status !== 'unlinked') delete next.reason
    this.st = next
    // Import progress is worth a word about twice a second, not a thousand times.
    const progressed = !!next.importing && next.importing.done !== prev.importing?.done && Date.now() - this.statusAt > 500
    const changed = force || progressed || prev.status !== next.status || prev.account !== next.account || prev.accountName !== next.accountName || prev.connected !== next.connected
      || !!prev.importing !== !!next.importing || (prev.stalled?.code || '') !== (next.stalled?.code || '') || (prev.error?.code || '') !== (next.error?.code || '')
    if (!changed) return
    this.statusAt = Date.now()
    const out = this.current()
    for (const fn of this.statusFns) try { fn(out) } catch (e) { this.log('whatsapp status listener:', e) }
  }
  onStatus(fn: (s: BridgeStatus) => void) {
    this.statusFns.add(fn)
    return () => { this.statusFns.delete(fn) }
  }
  onMessage(fn: (m: BridgedMessage) => void) {
    this.msgFns.add(fn)
    return () => { this.msgFns.delete(fn) }
  }
  onBatch(fn: (b: BridgeBatch) => boolean | void) {
    this.batchFns.add(fn)
    return () => { this.batchFns.delete(fn) }
  }
  private emit(m: BridgedMessage) {
    for (const fn of this.msgFns) try { fn(m) } catch (e) { this.log('whatsapp message listener:', e) }
  }

  // ── WhatsApp's files ────────────────────────────────────────────────────
  // Always read-only. Throws a BridgeError that says what to fix.
  private open(path = this.dbPath): Database {
    if (this.opts.blocked) throw new BridgeError(this.opts.blocked.code, this.opts.blocked.message)
    if (!existsSync(this.dataDir) && !existsSync(path)) {
      throw new BridgeError('wa_not_installed', "WhatsApp for Mac isn't set up on this Mac. Install it from the App Store, sign in on it, then try again.")
    }
    try {
      const db = new Database(path, { readonly: true })
      db.exec('PRAGMA busy_timeout = 2000')
      return db
    } catch (e) {
      const msg = (e as Error).message || ''
      // A refused folder can look like a missing file, so ask what macOS said.
      if (!existsSync(path) && !/authoriz|permit|denied/i.test(msg) && tryWhatsAppAccess(dirname(path)) !== 'denied') {
        throw new BridgeError('wa_not_signed_in', "WhatsApp for Mac hasn't got any chats yet. Open it, sign in, then try again.")
      }
      throw new BridgeError('wa_db_unreadable', `Waffles can't read WhatsApp's messages on this Mac. ${accessHint()}`)
    }
  }

  private readAccount(): { jid: string; name?: string } | null {
    if (this.opts.account) return this.opts.account
    const plist = join(this.dataDir, 'Library', 'Preferences', 'group.net.whatsapp.WhatsApp.shared.plist')
    const get = (key: string) => {
      try {
        const r = Bun.spawnSync(['/usr/bin/plutil', '-extract', key, 'raw', '-o', '-', plist], { stdout: 'pipe', stderr: 'ignore' })
        return r.exitCode === 0 ? r.stdout.toString().trim() : ''
      } catch { return '' }
    }
    const jid = get('OwnJabberID')
    return jid ? { jid, name: get('FullUserName') || undefined } : null
  }

  // <id>@lid → phone digits, from WhatsApp's own table of accounts
  // (LID.sqlite). The whole table is read once and kept for ten minutes: a
  // lookup per message meant opening that database hundreds of thousands of
  // times during an import, and waiting whenever WhatsApp was writing to it.
  private loadLids(): Map<string, string> {
    if (this.lidTable && Date.now() - this.lidTable.at < 10 * 60_000) return this.lidTable.map
    const map = new Map<string, string>()
    if (existsSync(this.lidPath)) {
      try {
        const db = new Database(this.lidPath, { readonly: true })
        try {
          db.exec('PRAGMA busy_timeout = 500')
          for (const r of db.query('SELECT ZIDENTIFIER lid, ZPHONENUMBER p FROM ZWAZACCOUNT').all() as { lid?: string; p?: string }[]) {
            const phone = String(r.p || '').replace(/\D/g, '')
            if (r.lid && phone) map.set(r.lid, phone)
          }
        } finally { db.close() }
      } catch (e) {
        this.log('whatsapp: reading LID.sqlite:', (e as Error).message)
        // Keep what we had, and look again soon.
        if (this.lidTable) { this.lidTable.at = Date.now() - 9 * 60_000; return this.lidTable.map }
        this.lidTable = { at: Date.now() - 9.5 * 60_000, map }
        return map
      }
    }
    this.lidTable = { at: Date.now(), map }
    return map
  }
  private phoneOfLid(lid: string): string {
    return this.loadLids().get(lid) || ''
  }
  private phoneOf(jid: string): string {
    return phoneOfJid(jid) || (jid.endsWith('@lid') ? this.phoneOfLid(jid) : '')
  }
  // The owner's own jids (phone and lid): the "message yourself" chat.
  private ownJids(): Set<string> {
    if (this.selfJids) return this.selfJids
    const out = new Set<string>()
    const jid = this.readAccount()?.jid
    if (jid) {
      out.add(jid)
      const phone = phoneOfJid(jid)
      if (phone) for (const [lid, p] of this.loadLids()) if (p === phone) out.add(lid)
    }
    if (out.size) this.selfJids = out
    return out
  }

  // ── Names ───────────────────────────────────────────────────────────────
  // What to call someone, the way WhatsApp does: the name saved in the
  // address book, else the name on their direct chat, else the name they
  // gave themselves (their push name), else their number. The per-message
  // ZPUSHNAME column is an encoded blob in current versions, never a name.
  private loadNames(db: Database) {
    if (this.names && Date.now() - this.names.at < 10 * 60_000) return this.names
    const saved = new Map<string, string>(), chat = new Map<string, string>(), push = new Map<string, string>()
    const contacts = join(this.dataDir, 'ContactsV2.sqlite')
    if (existsSync(contacts)) {
      try {
        const c = new Database(contacts, { readonly: true })
        try {
          for (const r of c.query('SELECT ZWHATSAPPID jid, ZLID lid, ZFULLNAME name FROM ZWAADDRESSBOOKCONTACT').all() as { jid?: string; lid?: string; name?: string }[]) {
            const name = cleanName(r.name)
            if (!name) continue
            if (r.jid) saved.set(r.jid, name)
            if (r.lid) saved.set(r.lid, name)
          }
        } finally { c.close() }
      } catch (e) { this.log('whatsapp: reading ContactsV2.sqlite:', (e as Error).message) }
    }
    try {
      for (const r of db.query(`SELECT ZCONTACTJID jid, ZPARTNERNAME name FROM ZWACHATSESSION WHERE ZSESSIONTYPE = ${DM}`).all() as { jid?: string; name?: string }[]) {
        const name = cleanName(r.name)
        if (r.jid && name && !isNumber(name)) chat.set(r.jid, name)
      }
    } catch {}
    try {
      for (const r of db.query('SELECT ZJID jid, ZPUSHNAME name FROM ZWAPROFILEPUSHNAME').all() as { jid?: string; name?: string }[]) {
        const name = cleanName(r.name)
        if (r.jid && name) push.set(r.jid, name)
      }
    } catch {}
    return (this.names = { at: Date.now(), saved, chat, push })
  }
  private nameOf(db: Database, jid: string): string {
    // The same person under their other id (lid ↔ phone).
    const phone = jid.endsWith('@lid') ? this.phoneOfLid(jid) : ''
    const ids = phone ? [jid, `${phone}@s.whatsapp.net`] : [jid]
    const find = (n: NonNullable<typeof this.names>) => { for (const m of [n.saved, n.chat, n.push]) for (const id of ids) { const v = m.get(id); if (v) return v } return '' }
    const found = find(this.loadNames(db))
    if (found) return found
    // Someone new in a group: WhatsApp writes their push name with their first
    // message, after the names were last read. Read them again (at most every
    // 30 seconds), or they would keep showing as a number.
    if (this.names && Date.now() - this.names.at > 30_000) { this.names = null; return find(this.loadNames(db)) }
    return ''
  }

  // ── Rows → messages ─────────────────────────────────────────────────────
  private person(jid: string, name: string): BridgedPerson {
    const phone = this.phoneOf(jid)
    return { id: waId(jid), name: name || (phone ? `+${phone}` : 'Someone'), handle: phone ? `+${phone}` : undefined }
  }

  // The words of a row: its text, or for a photo, a file and the like, what
  // it is and the caption under it (WhatsApp keeps captions on the media item).
  private textOf(r: Row): string {
    if (TEXT.has(r.type)) return r.text || ''
    const what = MEDIA[r.type]
    if (!what) return ''
    const caption = CAPTIONED.has(r.type) ? cleanName(r.caption) : ''
    return caption ? `[${what}] ${caption}` : `[${what}]`
  }
  // Is this row a message we carry? The same rule as MSG_WHERE, for rows read without it.
  private wanted(r: Row): boolean {
    return !!r.sid && !!r.jid && (r.stype === DM || r.stype === GROUP) && !r.removed && !r.jid.endsWith('@bot') && !!this.textOf(r)
  }

  private toBridged(db: Database, r: Row, history: boolean): BridgedMessage | null {
    const text = this.textOf(r)
    if (!r.jid || !r.sid || !text) return null
    const isGroup = r.stype === GROUP
    const phone = this.phoneOf(r.jid)
    const shown = cleanName(r.chat)
    const title = (!isGroup && (!shown || isNumber(shown)) && this.nameOf(db, r.jid)) || shown || (phone ? `+${phone}` : isGroup ? 'WhatsApp group' : 'WhatsApp')
    let sender: BridgedPerson | undefined
    if (!r.me) {
      if (isGroup) {
        const j = r.memberJid || ''
        const name = (j && this.nameOf(db, j)) || cleanName(r.memberName) || cleanName(r.memberFirst)
        sender = j ? this.person(j, name) : { id: waId(`${r.jid}/unknown`), name: name || 'Someone' }
      } else sender = this.person(r.jid, title)
    }
    return {
      network: 'whatsapp',
      chat: { id: waId(r.jid), kind: isGroup ? 'group' : 'dm', title, members: isGroup ? (sender ? [sender] : []) : [this.person(r.jid, title)] },
      id: waId(r.sid),
      from: sender ? sender.id : '',
      fromMe: !!r.me,
      ...(sender ? { sender } : {}),
      ts: Math.round((r.date + APPLE_EPOCH) * 1000),
      text,
      ...(history ? { history: true } : {}),
    }
  }

  // The photo in a message. WhatsApp keeps it under Message/ in its folder, at
  // the path on the media item (Media/<chat>/…/<uuid>.jpg), once it has been
  // downloaded to this Mac; before that there is only a small blurry .thumb.
  // The date finds the row through WhatsApp's own index on it.
  async photo(m: { id: string; chatId: string; ts: number }): Promise<BridgedPhoto | null> {
    if (this.st.status !== 'linked') return null
    const at = m.ts / 1000 - APPLE_EPOCH
    let r: { file: string | null; thumb: string | null } | null
    const db = this.open()
    try {
      r = db.query(`SELECT i.ZMEDIALOCALPATH file, i.ZXMPPTHUMBPATH thumb
        FROM ZWAMESSAGE m JOIN ZWACHATSESSION s ON s.Z_PK = m.ZCHATSESSION JOIN ZWAMEDIAITEM i ON i.Z_PK = m.ZMEDIAITEM
        WHERE m.ZMESSAGEDATE BETWEEN ? AND ? AND m.ZSTANZAID = ? AND s.ZCONTACTJID = ? AND m.ZMESSAGETYPE = ${PHOTO}`)
        .get(at - 2, at + 2, m.id.slice(WA.length), m.chatId.slice(WA.length)) as typeof r
    } finally { db.close() }
    const root = join(this.dataDir, 'Message')
    const read = (p: string | null | undefined) => (p ? readPicture(root, p.replace(/^\/?(Message\/)?/, ''), MAX_PHOTO) : null)
    const full = read(r?.file)
    if (full) return full
    const thumb = read(r?.thumb)
    return thumb && { ...thumb, preview: true }
  }

  // ── Handing things over ─────────────────────────────────────────────────
  // True when whoever listens took the batch. False ("not now": the node
  // isn't signed in, or it failed) means we keep our place and offer the same
  // things again later.
  private deliver(b: BridgeBatch): boolean {
    b.ownsUnread = !this.noChatState
    for (const fn of this.batchFns) {
      try { if (fn(b) === false) return false } catch (e) { this.log('whatsapp batch listener:', (e as Error).message); return false }
    }
    for (const m of b.messages) this.emit(m)
    return true
  }
  private holdBack() {
    this.retry = true
    if (!this.st.waiting) { this.log("whatsapp: waiting: the node isn't taking messages yet (not signed in?)"); this.setStatus({ waiting: 'The node is not taking messages yet.' }) }
  }

  // ── Following the database ──────────────────────────────────────────────
  private stamp() {
    const parts: string[] = []
    let newest = 0
    for (const p of [this.dbPath, `${this.dbPath}-wal`]) {
      try { const s = statSync(p); parts.push(`${s.mtimeMs}:${s.size}`); newest = Math.max(newest, s.mtimeMs) } catch { parts.push('-') }
    }
    this.newest = newest
    return parts.join('|')
  }

  // Is the WhatsApp app running? Its database only changes while it is.
  // Null when we can't tell (a fixture, or not a Mac). Asked every 15 seconds.
  private appRunning(): boolean | null {
    if (this.opts.appRunning) return this.opts.appRunning()
    if (process.platform !== 'darwin' || this.opts.dataDir || process.env.WAFFLES_WA_DIR) return null
    if (Date.now() - this.app.at < 15_000) return this.app.running
    let running: boolean | null = null
    try { running = Bun.spawnSync(['/usr/bin/pgrep', '-x', 'WhatsApp'], { stdout: 'ignore', stderr: 'ignore' }).exitCode === 0 } catch {}
    this.app = { at: Date.now(), running }
    return running
  }

  // Messages only arrive while WhatsApp is open, so connecting opens it if it isn't: behind
  // what the person is doing, or in front when they have to sign in on it.
  private async openIfClosed(front = false) {
    this.app.at = 0
    if (this.appRunning() !== false) return
    try {
      if (this.opts.openApp) await this.opts.openApp(front)
      else await Bun.spawn(['/usr/bin/open', ...(front ? [] : ['-g']), '-b', WHATSAPP_APP_ID], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' }).exited
    } catch (e) { this.log("whatsapp: couldn't open the app:", (e as Error).message) }
    this.app.at = 0
  }

  // Linked and reading fine, but is anything going to arrive? Not while the
  // app is closed; and a long silence with the app open is worth a mention.
  private watch(changed: boolean, dt: number) {
    if (changed) this.quietMs = 0
    else this.quietMs += Math.min(dt, 5 * (this.opts.pollMs ?? 1000)) // time asleep doesn't count
    const running = this.appRunning()
    const quietAfter = this.opts.quietAfterMs ?? 6 * 3600_000
    let stalled: BridgeStatus['stalled'] = null
    if (running === false) stalled = { code: 'wa_app_closed', message: "WhatsApp isn't open on this Mac, so messages aren't updating. Open WhatsApp and they'll catch up." }
    else if (running === true && this.quietMs >= quietAfter) {
      const h = Math.max(1, Math.round(this.quietMs / 3600_000))
      stalled = { code: 'wa_quiet', message: `WhatsApp is open, but nothing has changed in it for ${h} hour${h === 1 ? '' : 's'}. If you're expecting messages, check that WhatsApp on this Mac is connected.` }
    }
    if ((stalled?.code || '') !== (this.st.stalled?.code || '')) {
      this.log(stalled ? `whatsapp: ${stalled.message}` : 'whatsapp: messages are updating again')
      this.setStatus({ stalled }, true)
    }
  }

  // One look at WhatsApp's database. Cheap when nothing changed: WhatsApp
  // touches the -wal file on every write, so we only query when it moved
  // (and every 30 seconds regardless). Order: rows past the cursor first
  // (what just arrived matters most), then changes to recent rows, then
  // WhatsApp's own unread counts, then the next stretch of a history import.
  // Returns how many new messages were handed over.
  poll(force = false): Promise<number> {
    if (this.running) { if (force) this.again = true; return this.running }
    const run = this.look(force).finally(() => {
      this.running = null
      if (this.again && !this.stopped) { this.again = false; void this.poll(true) }
    })
    this.running = run
    return run
  }

  private get needsImport(): boolean {
    return !!this.state.pending || !validCursor(this.state.cursor)
  }

  private async look(force: boolean): Promise<number> {
    if (this.opts.blocked) return 0
    if (this.st.status !== 'linked' || this.stopped) return 0
    const now = Date.now()
    const stamp = this.stamp()
    const changed = stamp !== this.lastStamp
    this.watch(changed && !!this.lastStamp, this.lastTick ? now - this.lastTick : 0)
    this.lastTick = now
    if (!force && !changed && !this.retry && !this.state.import && !this.needsImport && now - this.lastLook < 30_000) return 0
    // Nobody to hand anything to yet: read nothing, move nothing.
    if (!this.deliver({ network: 'whatsapp', messages: [] })) { this.holdBack(); return 0 }
    this.retry = false
    let n = 0
    try {
      const db = this.open()
      try {
        if (this.needsImport) this.planImport(db)
        n = this.readNew(db)
        if (!this.retry) this.refresh(db)
        if (!this.retry) this.syncChats(db)
      } finally { db.close() }
      if (!this.retry) {
        this.lastStamp = stamp
        this.lastLook = Date.now()
      }
      if (changed || !this.st.lastChangeAt) this.st.lastChangeAt = Math.round(this.newest) || null
      if (!this.st.connected || this.st.error || this.st.waiting) this.setStatus({ connected: true, error: null, waiting: null })
      if (this.state.import && !this.retry) await this.runImport()
    } catch (e) {
      const err = e instanceof BridgeError ? e : new BridgeError('wa_read_failed', (e as Error).message)
      if (this.st.error?.code !== err.code) this.log(`whatsapp: ${err.code}: ${err.message}`)
      this.st = { ...this.st, error: { code: err.code, message: err.message } }
      this.setStatus({ connected: false }, true)
    }
    return n
  }

  // ── History ─────────────────────────────────────────────────────────────
  // How much history an import reads. From what was asked for last
  // (`reimport`, kept in state.json), else this bridge's options, else the
  // environment, else: everything, every chat, every message.
  // 0 (or "all") means no limit.
  private bounds(): Bounds {
    const env = (k: string) => { const v = process.env[k]; return v === undefined || v === '' ? undefined : /^all$/i.test(v) ? 0 : Number(v) }
    const pick = (...v: (number | null | undefined)[]) => { for (const x of v) if (x !== undefined && x !== null && Number.isFinite(x) && x >= 0) return Math.floor(x); return undefined }
    const p: Partial<Bounds> = this.state.pending || this.state.bounds || {}
    return {
      days: pick(p.days, this.opts.historyDays, env('WAFFLES_WA_HISTORY_DAYS')) ?? HISTORY_DAYS,
      perChat: pick(p.perChat, this.opts.historyPerChat, env('WAFFLES_WA_HISTORY_PER_CHAT')) ?? 0,
      chats: pick(p.chats, this.opts.historyChats, env('WAFFLES_WA_HISTORY_CHATS')) ?? 0,
    }
  }

  // Decide what an import covers and write it down, so a restart carries on
  // from the same list. Runs when there is no usable cursor (the first time,
  // or state.json was reset or damaged) and when `reimport` asked. The cursor
  // for new rows is set here, before any history is read: it never points
  // past a row that was neither handed over nor deliberately left out.
  private planImport(db: Database) {
    const b = this.bounds()
    const top = (db.query('SELECT MAX(Z_PK) top FROM ZWAMESSAGE').get() as { top: number | null }).top || 0
    const kind = this.state.pending ? 'reimport' : 'first'
    if (!top) {
      // No messages at all yet: nothing to import, and nothing to remember.
      if (this.state.pending) this.saveState({ pending: null, bounds: b })
      this.setStatus({ importing: null })
      return
    }
    const since = b.days ? Date.now() / 1000 - APPLE_EPOCH - b.days * 86400 : null
    // Chats the person switched off are left out (./choice.ts).
    const sessions = (db.query(
      `SELECT s.Z_PK pk, s.ZCONTACTJID jid, s.ZSESSIONTYPE stype FROM ZWACHATSESSION s WHERE ${CHAT_WHERE} AND (?1 IS NULL OR s.ZLASTMESSAGEDATE >= ?1) ORDER BY s.ZLASTMESSAGEDATE DESC LIMIT ?2`,
    ).all(since, b.chats || -1) as { pk: number; jid: string; stype: number }[]).filter((x) => this.keep(waId(x.jid)))
    const want = new Set(sessions.map((s) => s.pk))
    const counts = db.query(
      `SELECT m.ZCHATSESSION s, COUNT(*) n FROM ZWAMESSAGE m JOIN ZWACHATSESSION s ON s.Z_PK = m.ZCHATSESSION
       WHERE m.Z_PK <= ?1 AND (?2 IS NULL OR m.ZMESSAGEDATE >= ?2) AND ${MSG_WHERE} GROUP BY 1`,
    ).all(top, since) as { s: number; n: number }[]
    let total = 0
    const has = new Set<number>()
    for (const c of counts) if (want.has(c.s) && c.n > 0) { has.add(c.s); total += b.perChat ? Math.min(c.n, b.perChat) : c.n }
    // Most recent chat first: what the person looks for first is there first.
    const queue = sessions.map((s) => s.pk).filter((pk) => has.has(pk))
    this.saveState({
      cursor: validCursor(this.state.cursor) ? this.state.cursor : top,
      import: { kind, days: b.days, top, since, perChat: b.perChat, queue, before: 0, taken: 0, done: 0, total, chats: queue.length, startedAt: Date.now() },
      pending: null,
      // Bounds someone asked for are kept for the next time; defaults are not.
      ...(this.state.pending ? { bounds: b } : {}),
    })
    this.log(`whatsapp: ${kind === 'first' ? 'first import' : 'import'}: ${total} messages from ${queue.length} chats (${b.days ? `the last ${b.days} days` : 'all history'}${b.perChat ? `, ${b.perChat} a chat at most` : ''}${b.chats ? `, the ${b.chats} most recent chats` : ''})`)
    this.setStatus({ importing: { done: 0, total } }, true)
  }

  // The next stretch of the import: up to `size` messages, from the chats at
  // the head of the queue, and where the import stands once they are in.
  private nextBatch(db: Database, im: ImportState, size: number): { batch: BridgeBatch; next: ImportState } {
    // By row id within the chat (the chat index gives that order for free; a
    // sort by date, or an OFFSET, reads the whole chat again for every batch,
    // and on a big database can pick a plan that walks every message).
    const q = db.query(
      `${MSG_SELECT} WHERE m.ZCHATSESSION = ?1 AND m.Z_PK < ?2 AND (?3 IS NULL OR +m.ZMESSAGEDATE >= ?3) AND ${MSG_WHERE} ORDER BY m.Z_PK DESC LIMIT ?4`,
    )
    const queue = im.queue.slice()
    let before = im.before || im.top + 1
    let taken = im.taken
    const messages: BridgedMessage[] = []
    let rowsRead = 0
    while (rowsRead < size && queue.length) {
      const room = im.perChat ? Math.min(size - rowsRead, im.perChat - taken) : size - rowsRead
      if (room <= 0) { queue.shift(); before = im.top + 1; taken = 0; continue }
      const rows = q.all(queue[0], before, im.since, room) as Row[]
      rowsRead += rows.length
      taken += rows.length
      if (rows.length) before = rows[rows.length - 1].pk
      for (let i = rows.length - 1; i >= 0; i--) { const m = this.toBridged(db, rows[i], true); if (m) messages.push(m) }
      if (rows.length < room || (im.perChat && taken >= im.perChat)) { queue.shift(); before = im.top + 1; taken = 0 }
    }
    const ids = new Set(messages.map((m) => m.chat.id))
    const chats = [...this.chatStates(db).values()].filter((s) => ids.has(s.id))
    return { batch: { network: 'whatsapp', messages, history: true, chats }, next: { ...im, queue, before, taken, done: im.done + rowsRead } }
  }

  // Work through the import a batch at a time, giving the rest of the node a
  // turn between batches, and writing down where we are after each one that
  // was taken: a crash or a restart carries on from there. New rows are still
  // followed meanwhile.
  private async runImport() {
    const size = Math.max(1, this.opts.batch ?? 1000)
    let logged = Date.now()
    let live = Date.now()
    while (this.state.import && !this.stopped && this.st.status === 'linked') {
      const im = this.state.import
      if (!im.queue.length) break
      const db = this.open()
      let step: ReturnType<WhatsAppLocalBridge['nextBatch']>
      try {
        step = this.nextBatch(db, im, size)
        if (Date.now() - live > 1000) { live = Date.now(); this.readNew(db) }
      } finally { db.close() }
      if (this.retry || !this.deliver(step.batch)) { this.holdBack(); return }
      // A reimport asked for meanwhile replaces this one.
      if (this.state.import !== im) continue
      this.saveState({ import: step.next })
      this.setStatus({ importing: { done: Math.min(step.next.done, im.total), total: im.total } })
      if (Date.now() - logged > 3000 && step.next.queue.length) { logged = Date.now(); this.log(`whatsapp: importing ${step.next.done}/${im.total}`) }
      await Bun.sleep(this.opts.yieldMs ?? 5)
    }
    const im = this.state.import
    if (!im || im.queue.length) return // stopped part-way: it carries on next time
    const secs = ((Date.now() - im.startedAt) / 1000).toFixed(1)
    const used = this.bounds()
    const full = !used.days && !used.perChat && !used.chats && !im.days && !im.perChat
    // A few chats just connected don't stand for the whole import.
    const keepOld = im.kind === 'chats' && this.state.imported
    this.saveState({ import: null, imported: keepOld ? this.state.imported : { at: Date.now(), messages: im.done, chats: im.chats, kind: im.kind, days: im.days ?? OLD_DEFAULT_DAYS }, ...(full && !keepOld ? { fullAt: Date.now() } : {}) })
    this.log(`whatsapp: ${im.kind === 'first' ? 'first import' : 'import'} done: ${im.done} messages from ${im.chats} chats in ${secs}s`)
    this.setStatus({ importing: null }, true)
    // The chats are all there now: bring every unread count in line.
    this.known.clear()
    this.retry = true
  }

  // Rows written since the cursor. The cursor only moves past rows that were
  // taken (or that aren't messages at all).
  private readNew(db: Database): number {
    if (!validCursor(this.state.cursor)) return 0
    const q = db.query(`${MSG_SELECT} WHERE m.Z_PK > ? AND ${MSG_WHERE} ORDER BY m.Z_PK LIMIT 500`)
    let cursor = this.state.cursor!
    let n = 0
    for (;;) {
      const top = (db.query('SELECT MAX(Z_PK) top FROM ZWAMESSAGE').get() as { top: number | null }).top || 0
      if (top <= cursor) break
      const rows = q.all(cursor) as Row[]
      const messages: BridgedMessage[] = []
      for (const r of rows) {
        const m = this.toBridged(db, r, false)
        if (m) messages.push(m)
      }
      // WhatsApp's unread count for these chats rides along, so the two never disagree.
      for (const m of messages) this.known.delete(m.chat.id)
      if (messages.length && !this.deliver({ network: 'whatsapp', messages })) { this.holdBack(); break }
      n += messages.length
      for (const r of rows) this.seen?.set(r.pk, { opt: r.opt ?? 0, sid: r.sid, date: r.date })
      // Rows that aren't messages never match the query: step over them.
      cursor = rows.length < 500 ? Math.max(cursor, top, ...rows.map((r) => r.pk)) : rows[rows.length - 1].pk
      this.saveState({ cursor })
      if (rows.length < 500) break
    }
    return n
  }

  // Rows we have already passed can still change: a message is edited, or
  // deleted for everyone, or a photo's caption lands after the photo. Core
  // Data bumps a row's Z_OPT on every change, so we remember it for the last
  // few days' rows and look again at any row where it moved. The first look
  // after a start checks them all, which also catches what changed while the
  // node was off.
  private refresh(db: Database) {
    if (!validCursor(this.state.cursor)) return
    const days = this.opts.refreshDays ?? 3
    const since = Date.now() / 1000 - APPLE_EPOCH - days * 86400
    const rows = db.query('SELECT Z_PK pk, Z_OPT opt, ZSTANZAID sid, ZMESSAGEDATE date FROM ZWAMESSAGE WHERE ZMESSAGEDATE >= ? AND Z_PK <= ?').all(since, this.state.cursor!) as { pk: number; opt: number | null; sid: string | null; date: number }[]
    const next = new Map<number, Seen>()
    const changed: number[] = []
    for (const r of rows) {
      next.set(r.pk, { opt: r.opt ?? 0, sid: r.sid, date: r.date })
      const prev = this.seen?.get(r.pk)
      if (!prev || prev.opt !== (r.opt ?? 0)) changed.push(r.pk)
    }
    const removed: string[] = []
    // A row that is gone (deleted "for me"), not one that just grew too old to watch.
    if (this.seen) for (const [pk, v] of this.seen) if (!next.has(pk) && v.sid && v.date >= since + 60) removed.push(waId(v.sid))
    const updates: BridgedMessage[] = []
    for (let i = 0; i < changed.length; i += 400) {
      const part = changed.slice(i, i + 400)
      const full = db.query(`${MSG_SELECT} WHERE m.Z_PK IN (${part.map(() => '?').join(',')})`).all(...part) as Row[]
      for (const r of full) {
        const m = this.wanted(r) ? this.toBridged(db, r, true) : null
        if (m) updates.push(m)
        else if (r.sid && (r.stype === DM || r.stype === GROUP) && (r.type === DELETED || TEXT.has(r.type) || MEDIA[r.type])) removed.push(waId(r.sid))
      }
    }
    if ((updates.length || removed.length) && !this.deliver({ network: 'whatsapp', messages: [], history: true, updates, removed })) return this.holdBack()
    this.seen = next
  }

  // WhatsApp's own word on each chat, as its chat list shows it: how many
  // unread (ZUNREADCOUNT; below zero is "marked as unread", a dot with no
  // number), archived or not, muted or not (ZWACHATPUSHCONFIG.ZMUTEDUNTIL in
  // the future; "Always" is a date far ahead). See unreadState().
  private chatStates(db: Database): Map<string, BridgedChatState> {
    const out = new Map<string, BridgedChatState>()
    if (this.noChatState) return out
    let rows: ChatStateRow[]
    try {
      rows = db.query(`SELECT s.ZCONTACTJID jid, s.ZUNREADCOUNT unread, s.ZARCHIVED archived FROM ZWACHATSESSION s WHERE ${CHAT_WHERE}`).all() as ChatStateRow[]
    } catch (e) {
      this.noChatState = true
      this.log('whatsapp: unread counts are not readable here:', (e as Error).message)
      return out
    }
    // Mutes live in their own table, which older stores may not have: without it, nothing is muted.
    const muted = new Map<string, number>()
    try {
      for (const r of db.query('SELECT ZJID jid, MAX(ZMUTEDUNTIL) until FROM ZWACHATPUSHCONFIG WHERE ZJID IS NOT NULL GROUP BY ZJID').all() as { jid: string; until: number | null }[]) if (r.until) muted.set(r.jid, r.until)
    } catch {}
    const now = (this.opts.now?.() ?? Date.now()) / 1000 - APPLE_EPOCH
    for (const r of rows) out.set(waId(r.jid), { id: waId(r.jid), ...unreadState(r, muted.get(r.jid) ?? null, now) })
    return out
  }

  // Hand over the chats whose state changed since we last said (all of them
  // the first time): read on the phone, read here.
  private syncChats(db: Database) {
    const now = this.chatStates(db)
    const chats: BridgedChatState[] = []
    for (const [id, s] of now) if (this.known.get(id) !== stateKey(s)) chats.push(s)
    if (!chats.length) return
    if (!this.deliver({ network: 'whatsapp', messages: [], chats })) return this.holdBack()
    for (const c of chats) this.known.set(c.id, stateKey(c))
  }

  // Read history again, on purpose: `waffles whatsapp reimport`. Without bounds,
  // the same ones as last time. Messages already here are left as they are.
  async reimport(o: { days?: number | null; perChat?: number | null; chats?: number | null } = {}) {
    if (this.opts.blocked) throw new BridgeError(this.opts.blocked.code, this.opts.blocked.message)
    if (this.st.status !== 'linked') throw new BridgeError('not_linked', "WhatsApp isn't connected on this Mac.")
    const cur = this.bounds()
    const num = (v: number | null | undefined, d: number) => (v === undefined ? d : v === null ? 0 : Math.max(0, Math.floor(Number(v) || 0)))
    this.saveState({ pending: { days: num(o.days, cur.days), perChat: num(o.perChat, cur.perChat), chats: num(o.chats, cur.chats) }, import: null })
    // An import under way sees that it has been replaced and winds up; then
    // plan the new one here, so the answer can say how much is coming.
    await this.running?.catch(() => {})
    if (this.state.pending) {
      const db = this.open()
      try { this.planImport(db) } finally { db.close() }
    }
    void this.poll(true)
    return { total: this.state.import?.total ?? 0 }
  }

  // ── Lifecycle ───────────────────────────────────────────────────────────
  start() {
    this.stopped = false
    if (this.opts.blocked) return
    if (this.state.enabled) { this.widenOldDefault(); return this.run() }
    // Never set up here, and WhatsApp's messages are on this Mac: switch on
    // by itself (reading only). Unlinking remembers "off".
    if (this.state.enabled === undefined && this.opts.autoLink !== false && existsSync(this.dbPath)) {
      this.link().catch((e) => this.log('whatsapp: not switched on:', (e as Error).message))
    }
  }
  // An install whose first import read the old default (the last year) and
  // was never told otherwise: bring in the rest once, as the default is now
  // everything. What is already here stays; only older messages are new.
  // Someone who asked for less (`reimport --days N`) has bounds and is left be.
  // The earliest builds (16 Dec) left no `imported` at all, only a cursor,
  // after reading 30 days, 50 messages a chat: those widen the same way.
  // Messages already here stay as they are (the node keeps one copy of each),
  // and it runs in the background a batch at a time, like any import.
  private widenOldDefault() {
    const im = this.state.imported
    if (this.state.bounds || this.state.pending || this.state.import) return
    if (!im && validCursor(this.state.cursor)) {
      const b = this.bounds()
      if (b.days !== 0 || b.perChat !== 0 || b.chats !== 0) return
      this.log('whatsapp: the first import was from an early build (the last 30 days, 50 messages a chat); now reading the rest of the history')
      this.saveState({ pending: { days: 0, perChat: 0, chats: 0 } })
      return
    }
    if (!im || im.days !== undefined) return
    const b = this.bounds()
    if (b.days !== 0) return
    this.log('whatsapp: the first import read the last year (the old default); now reading the rest of the history')
    this.saveState({ pending: { days: 0, perChat: b.perChat, chats: b.chats }, imported: { ...im, days: OLD_DEFAULT_DAYS } })
  }
  private run() {
    if (this.timer) return
    const ms = this.opts.pollMs ?? 1000
    this.timer = setInterval(() => void this.poll(), ms)
    ;(this.timer as { unref?: () => void }).unref?.()
    queueMicrotask(() => void this.poll(true))
  }
  async stop() {
    this.stopped = true
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    await this.running?.catch(() => {})
  }

  // Nothing to scan: check that we can read, then switch on.
  async link() {
    if (this.st.status === 'linked') {
      await this.openIfClosed()
      this.run()
      return { status: 'linked', account: this.st.account ?? null, accountName: this.st.accountName ?? null }
    }
    try {
      // 1. The database (WhatsApp installed and signed in; Full Disk Access).
      const db = this.open()
      try { db.query('SELECT MAX(Z_PK) top FROM ZWAMESSAGE').get() } catch (e) {
        throw new BridgeError('wa_db_unreadable', `Waffles can't read WhatsApp's messages on this Mac (${this.dbPath}: ${(e as Error).message}). ${accessHint()}`)
      } finally { db.close() }
    } catch (e) {
      const err = e instanceof BridgeError ? e : new BridgeError('wa_link_failed', (e as Error).message)
      this.st = { ...this.st, error: { code: err.code, message: err.message } }
      if (err.code === 'wa_not_signed_in') await this.openIfClosed(true)
      throw err
    }
    await this.openIfClosed()
    const acct = this.readAccount()
    const phone = acct ? phoneOfJid(acct.jid) : ''
    const account = phone ? `+${phone}` : null
    this.saveState({ enabled: true, account, accountName: acct?.name ?? null, linkedAt: Date.now() })
    this.setStatus({ status: 'linked', account, accountName: acct?.name ?? null, connected: true, error: null }, true)
    this.run()
    return { status: 'linked', account, accountName: acct?.name ?? null }
  }

  // Stop following WhatsApp. Its own data is not ours to touch.
  async unlink() {
    // Never written down from a process that may not read: "off" here would also switch WhatsApp off in the app's node.
    if (this.opts.blocked) throw new BridgeError(this.opts.blocked.code, this.opts.blocked.message)
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    await this.running?.catch(() => {})
    // Forget the cursor and the account; remember only that it was switched
    // off, so it doesn't switch itself back on at the next start.
    rmSync(this.stateFile, { force: true })
    this.state = {}
    this.saveState({ enabled: false })
    this.lastStamp = ''
    this.seen = null
    this.known.clear()
    this.setStatus({ status: 'unlinked', account: null, accountName: null, connected: false, error: null, importing: null, stalled: null, waiting: null, reason: 'unlinked' }, this.st.status !== 'unlinked')
  }

  // ── Choosing chats (./choice.ts) ────────────────────────────────────────
  setChatFilter(keep: (chatId: string) => boolean) { this.keep = keep }

  // Every chat in WhatsApp's chat list (one-to-one and groups): how many
  // people, its latest message, the owner's own latest message there, muted,
  // archived. Read-only, and kept for 10 seconds (the picker asks as the person types).
  chats(): ChatInfo[] {
    if (this.opts.blocked || this.st.status !== 'linked') return []
    if (this.chatList && Date.now() - this.chatList.at < 10_000) return this.chatList.list
    const db = this.open()
    try {
      const rows = db.query(`SELECT s.Z_PK pk, s.ZCONTACTJID jid, s.ZPARTNERNAME name, s.ZSESSIONTYPE stype, s.ZLASTMESSAGEDATE last, s.ZARCHIVED archived FROM ZWACHATSESSION s WHERE ${CHAT_WHERE} AND s.ZLASTMESSAGEDATE IS NOT NULL`).all() as { pk: number; jid: string; name: string | null; stype: number; last: number | null; archived: number | null }[]
      const count = (sql: string) => { const m = new Map<number, number>(); try { for (const r of db.query(sql).all() as { s: number; n: number }[]) m.set(r.s, r.n) } catch {} return m }
      const members = count('SELECT ZCHATSESSION s, COUNT(*) n FROM ZWAGROUPMEMBER GROUP BY 1')
      const mine = count('SELECT ZCHATSESSION s, MAX(ZMESSAGEDATE) n FROM ZWAMESSAGE WHERE ZISFROMME = 1 GROUP BY 1')
      const states = this.chatStates(db)
      const ms = (t: number | null | undefined) => (t ? Math.round((t + APPLE_EPOCH) * 1000) : undefined)
      const list = rows.map((r): ChatInfo => {
        const st = states.get(waId(r.jid))
        const group = r.stype === GROUP
        const shown = cleanName(r.name)
        const phone = this.phoneOf(r.jid)
        const title = group ? shown || 'WhatsApp group' : ((!shown || isNumber(shown)) && this.nameOf(db, r.jid)) || shown || (phone ? `+${phone}` : 'WhatsApp')
        return {
          id: waId(r.jid), kind: group ? 'group' : 'dm', title,
          ...(group && members.has(r.pk) ? { members: members.get(r.pk)! + 1 } : {}),
          ...(ms(r.last) ? { lastAt: ms(r.last) } : {}),
          ...(ms(mine.get(r.pk)) ? { mineAt: ms(mine.get(r.pk)) } : {}),
          ...(st?.muted ? { muted: true } : {}),
          ...(r.archived ? { archived: true } : {}),
        }
      })
      this.chatList = { at: Date.now(), list }
      return list
    } finally { db.close() }
  }

  // Bring in the history of chats just connected, within the same bounds as
  // the rest (all of it, by default). Added to an import under way, or an
  // import of their own. New rows come in through readNew as always.
  async importChats(ids: string[]): Promise<{ total: number }> {
    if (this.opts.blocked) throw new BridgeError(this.opts.blocked.code, this.opts.blocked.message)
    if (this.st.status !== 'linked') throw new BridgeError('not_linked', "WhatsApp isn't connected on this Mac.")
    this.chatList = null
    const jids = ids.filter((id) => id.startsWith(WA)).map((id) => id.slice(WA.length))
    if (!jids.length) return { total: 0 }
    await this.running?.catch(() => {})
    const db = this.open()
    let total = 0
    try {
      const top = validCursor(this.state.cursor) ? this.state.cursor! : ((db.query('SELECT MAX(Z_PK) top FROM ZWAMESSAGE').get() as { top: number | null }).top || 0)
      if (!top) return { total: 0 }
      const b = this.bounds()
      const since = b.days ? Date.now() / 1000 - APPLE_EPOCH - b.days * 86400 : null
      const marks = jids.map(() => '?').join(',')
      const sessions = db.query(`SELECT s.Z_PK pk FROM ZWACHATSESSION s WHERE ${CHAT_WHERE} AND s.ZCONTACTJID IN (${marks}) ORDER BY s.ZLASTMESSAGEDATE DESC`).all(...jids) as { pk: number }[]
      const im = this.state.import
      const queue = sessions.map((x) => x.pk).filter((pk) => !im?.queue.includes(pk))
      if (!queue.length) return { total: 0 }
      const counts = db.query(
        `SELECT m.ZCHATSESSION s, COUNT(*) n FROM ZWAMESSAGE m JOIN ZWACHATSESSION s ON s.Z_PK = m.ZCHATSESSION
         WHERE m.ZCHATSESSION IN (${queue.map(() => '?').join(',')}) AND m.Z_PK <= ? AND (? IS NULL OR m.ZMESSAGEDATE >= ?) AND ${MSG_WHERE} GROUP BY 1`,
      ).all(...queue, im ? im.top : top, im ? im.since : since, im ? im.since : since) as { s: number; n: number }[]
      const per = im ? im.perChat : b.perChat
      for (const c of counts) total += per ? Math.min(c.n, per) : c.n
      const has = new Set(counts.filter((c) => c.n > 0).map((c) => c.s))
      const add = queue.filter((pk) => has.has(pk))
      if (!add.length) return { total: 0 }
      if (im) this.saveState({ import: { ...im, queue: [...im.queue, ...add], total: im.total + total, chats: im.chats + add.length } })
      else this.saveState({ import: { kind: 'chats', days: b.days, top, since, perChat: b.perChat, queue: add, before: 0, taken: 0, done: 0, total, chats: add.length, startedAt: Date.now() } })
      const now = this.state.import!
      this.log(`whatsapp: bringing in ${total} messages from ${add.length} chat${add.length === 1 ? '' : 's'} just connected`)
      this.setStatus({ importing: { done: Math.min(now.done, now.total), total: now.total } }, true)
    } finally { db.close() }
    void this.poll(true)
    return { total }
  }
}

export function whatsappLocalBridge(opts: WhatsAppLocalOptions): WhatsAppLocalBridge {
  return new WhatsAppLocalBridge(opts)
}
