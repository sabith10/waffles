// The iMessage bridge: the Messages app on this Mac is the client.
//
// Nothing is signed in. macOS already keeps every message of the Messages app
// (iMessage, and the SMS and RCS texts an iPhone forwards) in a database on
// this Mac. We read it, and never send: people reply in Messages itself.
//
//   reading  ~/Library/Messages/chat.db, opened read-only (never written to),
//            following new rows by a cursor on message.ROWID kept in
//            bridges/imessage-local/state.json with the progress of a history
//            import. Nothing is read until someone is there to take it (the
//            node is signed in), and the cursor never passes a row that wasn't
//            taken. Recent rows are watched for edits, unsends and deletes;
//            Messages' own unread state is mirrored. macOS writes the database
//            whether or not the Messages app is open.
//
//   left out one-to-one chats whose other side is not a person's address: short
//            codes and named senders ("60123", "MyBank"), where one-time codes
//            and automated texts arrive. Reactions (tapbacks) and "X named the
//            group" lines are not messages. A photo or a file comes through as
//            a word for what it is; the file itself stays in Messages.
//
//   names    Messages stores numbers and email addresses, not names. Names come
//            from the Contacts app's database on this Mac, read-only, when it
//            can be read; otherwise people show as their number or address.
//
// Chat ids are `im:<chat identifier>` (a person's address, or a group's id),
// message ids `im:<message guid>`, people `im:<address>`.
//
// What this Mac must allow: Full Disk Access for the app (macOS protects
// ~/Library/Messages). `link` checks it and says what is missing. Off until
// someone links it; nothing switches it on by itself.

import { Database } from 'bun:sqlite'
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { writePrivate } from '../paths'
import type { Bridge, BridgeBatch, BridgedChatState, BridgedMessage, BridgedPerson, BridgeStatus } from './types'
import type { ChatInfo } from './choice'
import { accessHint, cleanName } from './whatsapp-local'

// The Messages folder. WAFFLES_IMESSAGE_DIR points somewhere else (tests point it nowhere, so they never read real chats).
export const defaultMessagesDir = (env = process.env) => env.WAFFLES_IMESSAGE_DIR || join(homedir(), 'Library', 'Messages')
const defaultContactsDir = () => join(homedir(), 'Library', 'Application Support', 'AddressBook')

// Core Data counts from 2001-01-01: in nanoseconds since macOS 10.13, in seconds before.
const APPLE_EPOCH = 978307200
const IM = 'im:'
const imId = (s: string) => `${IM}${s}`
const DM = 45
const GROUP = 43

export type IMessageLocalOptions = {
  home: string
  log?: (...a: unknown[]) => void
  dataDir?: string // the Messages folder. Tests point this at a fixture.
  // The Contacts app's folder, for names. Left alone when `dataDir` is a fixture and this is not given.
  contactsDir?: string | null
  pollMs?: number // how often to look at the database files
  // How much history an import brings in. 0 means no limit (the default:
  // everything; `waffles imessage reimport --days N | --all` changes it).
  historyDays?: number
  historyPerChat?: number
  historyChats?: number
  batch?: number // an import hands over this many messages at a time (default 1000)
  yieldMs?: number // …and waits this long between batches so the node can answer (default 5)
  refreshDays?: number // rows this recent are watched for edits, unsends and deletes (default 3)
  // This process may not read other apps' files (mac.ts: on a Mac only
  // Waffles.app's node does). The bridge then never touches them.
  blocked?: { code: string; message: string } | null
}

class BridgeError extends Error {
  constructor(public code: string, message: string) {
    super(message)
  }
}

// The words of a message kept only as an attributed string (macOS 13 and
// later leave `text` empty for most messages). The blob is an NSArchiver
// "typedstream"; the string is the first NSString in it: a length (one byte,
// or 0x81 and two bytes, or 0x82 and four) and that many bytes of UTF-8.
export function attributedText(blob: Uint8Array | null | undefined): string {
  if (!blob || blob.length < 16) return ''
  const b = Buffer.from(blob.buffer, blob.byteOffset, blob.byteLength)
  const at = b.indexOf('NSString')
  if (at < 0) return ''
  // After the class name: its version and the '+' that says "bytes follow".
  const plus = b.indexOf(0x2b, at + 8)
  if (plus < 0 || plus - at > 16) return ''
  let i = plus + 1
  if (i >= b.length) return ''
  let len = b[i++]
  if (len === 0x81) { if (i + 2 > b.length) return ''; len = b.readUInt16LE(i); i += 2 }
  else if (len === 0x82) { if (i + 4 > b.length) return ''; len = b.readUInt32LE(i); i += 4 }
  else if (len > 0x80) return ''
  if (i + len > b.length) return ''
  return b.toString('utf8', i, i + len)
}

const isEmail = (s: string) => /^[^\s@:]+@[^\s@]+\.[^\s@]+$/.test(s)
const isPhone = (s: string) => /^\+?\d{7,}$/.test(s)
// A person's address (a full phone number or an email address), not a short code or a named sender.
export const isPersonAddress = (s: string) => isEmail(s) || isPhone(s)
// One spelling per address: email addresses in lower case, numbers as Messages writes them.
const addr = (s: string) => (s.includes('@') ? s.trim().toLowerCase() : s.trim())
const digits = (s: string) => s.replace(/\D/g, '')

type Bounds = { days: number; perChat: number; chats: number } // 0: no limit
type ImportState = { kind: 'first' | 'reimport' | 'chats'; days: number; top: number; perChat: number; queue: number[]; before: number; taken: number; done: number; total: number; chats: number; startedAt: number }
type State = {
  enabled?: boolean
  cursor?: number // the newest row handed over (or deliberately left out)
  account?: string | null
  linkedAt?: number
  import?: ImportState | null
  pending?: Bounds | null // a reimport asked for and not yet planned
  bounds?: Bounds // what the last import was asked to cover
  imported?: { at: number; messages: number; chats: number; kind: string; days: number }
  fullAt?: number // when an import with no limits last finished
}
type Row = {
  pk: number; guid: string | null; text: string | null; body: Uint8Array | null; date: number; me: number; att: number | null
  edited: number | null; retracted: number | null; reply: string | null; handle: string | null
  chatPk: number; ident: string | null; style: number; name: string | null
}
type Seen = { v: string; guid: string | null; date: number }

const validCursor = (c: unknown): c is number => typeof c === 'number' && Number.isInteger(c) && c > 0
const MSG_WHERE = `IFNULL(m.item_type, 0) = 0 AND IFNULL(m.associated_message_type, 0) = 0 AND m.guid IS NOT NULL AND c.chat_identifier IS NOT NULL AND c.style IN (${DM}, ${GROUP})`
const stateKey = (s: BridgedChatState) => `${s.unread}|${s.archived ? 1 : 0}`

export class IMessageLocalBridge implements Bridge {
  readonly network = 'imessage' as const
  readonly source = 'personal' as const
  private dir: string
  private stateFile: string
  private dataDir: string
  private dbPath: string
  private contactsDir: string | null
  private log: (...a: unknown[]) => void
  private st: BridgeStatus
  private state: State
  private msgFns = new Set<(m: BridgedMessage) => void>()
  private batchFns = new Set<(b: BridgeBatch) => boolean | void>()
  private statusFns = new Set<(s: BridgeStatus) => void>()
  private timer: ReturnType<typeof setInterval> | null = null
  private lastStamp = ''
  private lastLook = 0
  private newest = 0
  private running: Promise<number> | null = null
  private again = false
  private stopped = false
  private retry = false
  private statusAt = 0
  private seen: Map<number, Seen> | null = null
  private known = new Map<string, string>()
  private keep: (chatId: string) => boolean = () => true
  private chatList: { at: number; list: ChatInfo[] } | null = null
  private schema: { select: string; ns: boolean; lastRead: boolean; archived: boolean } | null = null
  private contacts: { at: number; map: Map<string, string> } | null = null
  private members = new Map<number, { at: number; list: string[] }>()

  constructor(private opts: IMessageLocalOptions) {
    this.dir = join(opts.home, 'bridges', 'imessage-local')
    this.stateFile = join(this.dir, 'state.json')
    this.dataDir = opts.dataDir || defaultMessagesDir()
    this.dbPath = join(this.dataDir, 'chat.db')
    // Never the real address book beside a fixture.
    this.contactsDir = opts.contactsDir !== undefined ? opts.contactsDir : opts.dataDir || process.env.WAFFLES_IMESSAGE_DIR ? null : defaultContactsDir()
    this.log = opts.log || (() => {})
    this.state = this.readState()
    const im = this.state.import
    const base = { network: 'imessage' as const, mode: 'local' as const, readOnly: true, accountName: null, connected: false }
    this.st = opts.blocked
      ? { ...base, status: 'unlinked', account: null, error: { code: opts.blocked.code, message: opts.blocked.message } }
      : this.state.enabled
      ? { ...base, status: 'linked', account: this.state.account ?? null, importing: im ? { done: Math.min(im.done, im.total), total: im.total } : null }
      : { ...base, status: 'unlinked', account: null }
  }

  // ── State on disk ───────────────────────────────────────────────────────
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
    this.log('imessage: state.json was unreadable; starting from a fresh import')
    return /"enabled"\s*:\s*true/.test(raw) ? { enabled: true } : { enabled: false }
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
    // Messages is on every Mac, and macOS hides its folder until access is given: it can always be tried.
    const available = !this.opts.blocked && (process.platform === 'darwin' || existsSync(this.dbPath))
    return { ...this.st, available, problem: this.st.error?.code ?? null, import: this.st.importing ?? null, ...(this.state.imported ? { imported: this.state.imported } : {}), ...(this.st.status === 'linked' ? { history: this.history() } : {}) }
  }
  private history(): { partial: boolean; days: number; perChat: number; chats: number } | null {
    if (this.state.import || this.state.pending) return null
    if (!this.state.imported) return null
    if (this.state.fullAt) return { partial: false, days: 0, perChat: 0, chats: 0 }
    const b = this.state.bounds ?? { days: this.state.imported.days, perChat: 0, chats: 0 }
    return { partial: !!(b.days || b.perChat || b.chats), ...b }
  }
  async status(): Promise<BridgeStatus> {
    return this.current()
  }
  private setStatus(patch: Partial<BridgeStatus>, force = false) {
    const prev = this.st
    const next: BridgeStatus = { ...prev, ...patch }
    if (next.status !== 'unlinked') delete next.reason
    this.st = next
    const progressed = !!next.importing && next.importing.done !== prev.importing?.done && Date.now() - this.statusAt > 500
    const changed = force || progressed || prev.status !== next.status || prev.account !== next.account || prev.connected !== next.connected
      || !!prev.importing !== !!next.importing || (prev.error?.code || '') !== (next.error?.code || '')
    if (!changed) return
    this.statusAt = Date.now()
    const out = this.current()
    for (const fn of this.statusFns) try { fn(out) } catch (e) { this.log('imessage status listener:', e) }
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

  // ── The Messages database ───────────────────────────────────────────────
  // Always read-only. Throws a BridgeError that says what to fix.
  private open(): Database {
    if (this.opts.blocked) throw new BridgeError(this.opts.blocked.code, this.opts.blocked.message)
    const unreadable = () => new BridgeError('imessage_db_unreadable', `Waffles can't read the Messages app's chats on this Mac. ${accessHint()}`)
    try { closeSync(openSync(this.dbPath, 'r')) } catch (e) {
      const code = (e as NodeJS.ErrnoException).code
      if (code === 'EPERM' || code === 'EACCES') throw unreadable()
      throw new BridgeError('imessage_not_set_up', "The Messages app hasn't got any chats on this Mac. Open Messages, sign in to iMessage, then try again.")
    }
    try {
      const db = new Database(this.dbPath, { readonly: true })
      db.exec('PRAGMA busy_timeout = 2000')
      return db
    } catch { throw unreadable() }
  }

  // What this macOS's database has: which columns, and how it counts time.
  private shape(db: Database) {
    if (this.schema) return this.schema
    const cols = (t: string) => new Set((db.query(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name))
    const m = cols('message'), c = cols('chat')
    const top = (db.query('SELECT MAX(date) d FROM message').get() as { d: number | null }).d || 0
    const select = `
      SELECT m.ROWID pk, m.guid guid, m.text text, m.attributedBody body, m.date date, m.is_from_me me, m.cache_has_attachments att,
             ${m.has('date_edited') ? 'm.date_edited' : '0'} edited, ${m.has('date_retracted') ? 'm.date_retracted' : '0'} retracted,
             ${m.has('thread_originator_guid') ? 'm.thread_originator_guid' : 'NULL'} reply,
             h.id handle, c.ROWID chatPk, c.chat_identifier ident, c.style style, c.display_name name
      FROM message m
      JOIN chat_message_join j ON j.message_id = m.ROWID
      JOIN chat c ON c.ROWID = j.chat_id
      LEFT JOIN handle h ON h.ROWID = m.handle_id`
    // An empty database says nothing about its clock yet: ask again next time.
    const shape = { select, ns: top > 1e11, lastRead: c.has('last_read_message_timestamp'), archived: c.has('is_archived') }
    if (top) this.schema = shape
    return shape
  }
  private ms(db: Database, date: number): number {
    return Math.round(((this.shape(db).ns ? date / 1e9 : date) + APPLE_EPOCH) * 1000)
  }
  // A moment `days` ago in the database's own clock, as a whole number to write into a query
  // (nanoseconds don't fit a JavaScript number exactly). Null: no limit.
  private since(db: Database, days: number): string | null {
    if (!days) return null
    const secs = BigInt(Math.floor(Date.now() / 1000 - APPLE_EPOCH - days * 86400))
    return String(this.shape(db).ns ? secs * 1000000000n : secs)
  }

  // ── Names ───────────────────────────────────────────────────────────────
  // Address → the name saved for it in Contacts. Phone numbers match by their
  // digits, or by their last nine (Contacts keeps them as typed: "07700 900123").
  private loadContacts(): Map<string, string> {
    if (this.contacts && Date.now() - this.contacts.at < 10 * 60_000) return this.contacts.map
    const map = new Map<string, string>()
    const files: string[] = []
    if (this.contactsDir) {
      const one = join(this.contactsDir, 'AddressBook-v22.abcddb')
      if (existsSync(one)) files.push(one)
      try { for (const s of readdirSync(join(this.contactsDir, 'Sources'))) { const f = join(this.contactsDir, 'Sources', s, 'AddressBook-v22.abcddb'); if (existsSync(f)) files.push(f) } } catch {}
    }
    for (const f of files) {
      try {
        const db = new Database(f, { readonly: true })
        try {
          db.exec('PRAGMA busy_timeout = 500')
          const nameOf = (r: { f?: string; l?: string; o?: string }) => cleanName([r.f, r.l].filter(Boolean).join(' ')) || cleanName(r.o)
          for (const r of db.query('SELECT r.ZFIRSTNAME f, r.ZLASTNAME l, r.ZORGANIZATION o, p.ZFULLNUMBER v FROM ZABCDPHONENUMBER p JOIN ZABCDRECORD r ON r.Z_PK = p.ZOWNER').all() as { f?: string; l?: string; o?: string; v?: string }[]) {
            const name = nameOf(r), d = digits(String(r.v || ''))
            if (!name || d.length < 7) continue
            if (!map.has(d)) map.set(d, name)
            if (d.length >= 9 && !map.has(`~${d.slice(-9)}`)) map.set(`~${d.slice(-9)}`, name)
          }
          for (const r of db.query('SELECT r.ZFIRSTNAME f, r.ZLASTNAME l, r.ZORGANIZATION o, e.ZADDRESS v FROM ZABCDEMAILADDRESS e JOIN ZABCDRECORD r ON r.Z_PK = e.ZOWNER').all() as { f?: string; l?: string; o?: string; v?: string }[]) {
            const name = nameOf(r), a = String(r.v || '').trim().toLowerCase()
            if (name && a && !map.has(a)) map.set(a, name)
          }
        } finally { db.close() }
      } catch (e) {
        if (!this.contacts) this.log('imessage: Contacts could not be read, so people show as their number or address:', (e as Error).message)
      }
    }
    this.contacts = { at: Date.now(), map }
    return map
  }
  private nameOf(address: string): string {
    const map = this.loadContacts()
    if (address.includes('@')) return map.get(address.toLowerCase()) || ''
    const d = digits(address)
    return map.get(d) || (d.length >= 9 ? map.get(`~${d.slice(-9)}`) : '') || ''
  }
  private person(address: string): BridgedPerson {
    const a = addr(address)
    return { id: imId(a), name: this.nameOf(a) || a, handle: a }
  }
  // Who is in a group, by address (kept for a minute).
  private membersOf(db: Database, chatPk: number): string[] {
    const hit = this.members.get(chatPk)
    if (hit && Date.now() - hit.at < 60_000) return hit.list
    let list: string[] = []
    try { list = (db.query('SELECT h.id id FROM chat_handle_join j JOIN handle h ON h.ROWID = j.handle_id WHERE j.chat_id = ?').all(chatPk) as { id: string | null }[]).map((r) => addr(r.id || '')).filter(Boolean) } catch {}
    this.members.set(chatPk, { at: Date.now(), list })
    return list
  }
  private groupTitle(name: string | null, members: BridgedPerson[]): string {
    const shown = cleanName(name)
    if (shown) return shown
    const names = members.map((p) => p.name.split(' ')[0])
    return names.length > 4 ? `${names.slice(0, 3).join(', ')} +${names.length - 3}` : names.join(', ') || 'Group'
  }

  // ── Rows → messages ─────────────────────────────────────────────────────
  // Is this a chat we carry? Groups, and one-to-one chats with a person.
  private carried(ident: string | null, style: number): boolean {
    if (!ident) return false
    return style === GROUP || (style === DM && isPersonAddress(ident))
  }
  // A photo, a file and the like: a word for what it is. Link previews keep their pictures as attachments too; those are not files.
  private attachmentWord(db: Database, pk: number): string {
    let rows: { mime: string | null; name: string | null }[] = []
    try { rows = db.query('SELECT a.mime_type mime, a.transfer_name name FROM message_attachment_join j JOIN attachment a ON a.ROWID = j.attachment_id WHERE j.message_id = ?').all(pk) as typeof rows } catch {}
    rows = rows.filter((r) => !/\.pluginPayloadAttachment$/i.test(r.name || ''))
    if (!rows.length) return ''
    const kind = (m: string | null) => (/^image\//.test(m || '') ? 'Photo' : /^video\//.test(m || '') ? 'Video' : /^audio\//.test(m || '') ? 'Audio' : 'File')
    const kinds = new Set(rows.map((r) => kind(r.mime)))
    return kinds.size === 1 ? [...kinds][0] : 'Attachment'
  }
  // The words of a row. '' for one that was unsent, or has none.
  private textOf(db: Database, r: Row): string {
    if (r.retracted) return ''
    // U+FFFC stands where an attachment sits in the text.
    const text = cleanName((r.text || attributedText(r.body)).replace(/\ufffc/g, ''))
    const what = r.att ? this.attachmentWord(db, r.pk) : ''
    return what ? (text ? `[${what}] ${text}` : `[${what}]`) : text
  }

  private toBridged(db: Database, r: Row, history: boolean): BridgedMessage | null {
    if (!r.guid || !r.ident || !this.carried(r.ident, r.style)) return null
    const text = this.textOf(db, r)
    if (!text) return null
    const group = r.style === GROUP
    const ident = group ? r.ident : addr(r.ident)
    const members = group ? this.membersOf(db, r.chatPk).map((a) => this.person(a)) : [this.person(ident)]
    const title = group ? this.groupTitle(r.name, members) : members[0].name
    let sender: BridgedPerson | undefined
    if (!r.me) sender = r.handle ? this.person(r.handle) : group ? { id: imId(`${ident}/unknown`), name: 'Someone' } : members[0]
    return {
      network: 'imessage',
      chat: { id: imId(ident), kind: group ? 'group' : 'dm', title, members },
      id: imId(r.guid),
      from: sender ? sender.id : '',
      fromMe: !!r.me,
      ...(sender ? { sender } : {}),
      ts: this.ms(db, r.date),
      text,
      ...(r.reply ? { replyTo: imId(r.reply) } : {}),
      ...(history ? { history: true } : {}),
    }
  }

  // ── Handing things over ─────────────────────────────────────────────────
  // True when whoever listens took the batch. False ("not now") means we keep
  // our place and offer the same things again later.
  private deliver(b: BridgeBatch): boolean {
    b.ownsUnread = true
    for (const fn of this.batchFns) {
      try { if (fn(b) === false) return false } catch (e) { this.log('imessage batch listener:', (e as Error).message); return false }
    }
    for (const m of b.messages) for (const fn of this.msgFns) try { fn(m) } catch (e) { this.log('imessage message listener:', e) }
    return true
  }
  private holdBack() {
    this.retry = true
    if (!this.st.waiting) { this.log("imessage: waiting: the node isn't taking messages yet (not signed in?)"); this.setStatus({ waiting: 'The node is not taking messages yet.' }) }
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

  // One look at the database. Cheap when nothing changed: macOS touches the
  // -wal file on every write, so we only query when it moved (and every 30
  // seconds regardless). Returns how many new messages were handed over.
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
    if (this.opts.blocked || this.st.status !== 'linked' || this.stopped) return 0
    const stamp = this.stamp()
    const changed = stamp !== this.lastStamp
    if (!force && !changed && !this.retry && !this.state.import && !this.needsImport && Date.now() - this.lastLook < 30_000) return 0
    // Nobody to hand anything to yet: read nothing, move nothing.
    if (!this.deliver({ network: 'imessage', messages: [] })) { this.holdBack(); return 0 }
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
      if (!this.retry) { this.lastStamp = stamp; this.lastLook = Date.now() }
      if (changed || !this.st.lastChangeAt) this.st.lastChangeAt = Math.round(this.newest) || null
      if (!this.st.connected || this.st.error || this.st.waiting) this.setStatus({ connected: true, error: null, waiting: null })
      if (this.state.import && !this.retry) await this.runImport()
    } catch (e) {
      const err = e instanceof BridgeError ? e : new BridgeError('imessage_read_failed', (e as Error).message)
      if (this.st.error?.code !== err.code) this.log(`imessage: ${err.code}: ${err.message}`)
      this.st = { ...this.st, error: { code: err.code, message: err.message } }
      this.setStatus({ connected: false }, true)
    }
    return n
  }

  // ── History ─────────────────────────────────────────────────────────────
  private bounds(): Bounds {
    const pick = (...v: (number | null | undefined)[]) => { for (const x of v) if (x !== undefined && x !== null && Number.isFinite(x) && x >= 0) return Math.floor(x); return 0 }
    const p: Partial<Bounds> = this.state.pending || this.state.bounds || {}
    return { days: pick(p.days, this.opts.historyDays), perChat: pick(p.perChat, this.opts.historyPerChat), chats: pick(p.chats, this.opts.historyChats) }
  }
  // The chats an import can cover (most recent first), with how many messages each has up to `top`.
  private chatCounts(db: Database, top: number, since: string | null, only?: number[]): { pk: number; ident: string; style: number; n: number }[] {
    const rows = db.query(
      `SELECT c.ROWID pk, c.chat_identifier ident, c.style style, COUNT(*) n, MAX(m.date) last
       FROM message m JOIN chat_message_join j ON j.message_id = m.ROWID JOIN chat c ON c.ROWID = j.chat_id
       WHERE m.ROWID <= ?1 ${since ? `AND m.date >= ${since}` : ''} ${only ? `AND c.ROWID IN (${only.map(Number).join(',') || 'NULL'})` : ''} AND ${MSG_WHERE}
       GROUP BY c.ROWID ORDER BY last DESC`,
    ).all(top) as { pk: number; ident: string; style: number; n: number }[]
    return rows.filter((r) => this.carried(r.ident, r.style) && this.keep(imId(r.style === GROUP ? r.ident : addr(r.ident))))
  }

  // Decide what an import covers and write it down, so a restart carries on
  // from the same list. The cursor for new rows is set here, before any
  // history is read.
  private planImport(db: Database) {
    const b = this.bounds()
    const top = (db.query('SELECT MAX(ROWID) top FROM message').get() as { top: number | null }).top || 0
    const kind = this.state.pending ? 'reimport' : 'first'
    if (!top) {
      if (this.state.pending) this.saveState({ pending: null, bounds: b })
      this.setStatus({ importing: null })
      return
    }
    let chats = this.chatCounts(db, top, this.since(db, b.days))
    if (b.chats) chats = chats.slice(0, b.chats)
    const total = chats.reduce((n, c) => n + (b.perChat ? Math.min(c.n, b.perChat) : c.n), 0)
    const queue = chats.map((c) => c.pk)
    this.saveState({
      cursor: validCursor(this.state.cursor) ? this.state.cursor : top,
      import: { kind, days: b.days, top, perChat: b.perChat, queue, before: 0, taken: 0, done: 0, total, chats: queue.length, startedAt: Date.now() },
      pending: null,
      ...(this.state.pending ? { bounds: b } : {}),
    })
    this.log(`imessage: ${kind === 'first' ? 'first import' : 'import'}: ${total} messages from ${queue.length} chats (${b.days ? `the last ${b.days} days` : 'all history'})`)
    this.setStatus({ importing: { done: 0, total } }, true)
  }

  // The next stretch of the import: up to `size` rows from the chats at the
  // head of the queue, newest first within a chat, and where the import stands after.
  private nextBatch(db: Database, im: ImportState, size: number): { batch: BridgeBatch; next: ImportState } {
    const since = this.since(db, im.days)
    const q = db.query(`${this.shape(db).select} WHERE j.chat_id = ?1 AND m.ROWID < ?2 ${since ? `AND m.date >= ${since}` : ''} AND ${MSG_WHERE} ORDER BY m.ROWID DESC LIMIT ?3`)
    const queue = im.queue.slice()
    let before = im.before || im.top + 1
    let taken = im.taken
    const messages: BridgedMessage[] = []
    let rowsRead = 0
    while (rowsRead < size && queue.length) {
      const room = im.perChat ? Math.min(size - rowsRead, im.perChat - taken) : size - rowsRead
      if (room <= 0) { queue.shift(); before = im.top + 1; taken = 0; continue }
      const rows = q.all(queue[0], before, room) as Row[]
      rowsRead += rows.length
      taken += rows.length
      if (rows.length) before = rows[rows.length - 1].pk
      for (let i = rows.length - 1; i >= 0; i--) { const m = this.toBridged(db, rows[i], true); if (m) messages.push(m) }
      if (rows.length < room || (im.perChat && taken >= im.perChat)) { queue.shift(); before = im.top + 1; taken = 0 }
    }
    const ids = new Set(messages.map((m) => m.chat.id))
    const chats = [...this.chatStates(db).values()].filter((s) => ids.has(s.id))
    return { batch: { network: 'imessage', messages, history: true, chats }, next: { ...im, queue, before, taken, done: im.done + rowsRead } }
  }

  // Work through the import a batch at a time, writing down where we are
  // after each one that was taken: a crash or a restart carries on from there.
  private async runImport() {
    const size = Math.max(1, this.opts.batch ?? 1000)
    let live = Date.now()
    while (this.state.import && !this.stopped && this.st.status === 'linked') {
      const im = this.state.import
      if (!im.queue.length) break
      const db = this.open()
      let step: ReturnType<IMessageLocalBridge['nextBatch']>
      try {
        step = this.nextBatch(db, im, size)
        if (Date.now() - live > 1000) { live = Date.now(); this.readNew(db) }
      } finally { db.close() }
      if (this.retry || !this.deliver(step.batch)) { this.holdBack(); return }
      if (this.state.import !== im) continue // a reimport asked for meanwhile replaces this one
      this.saveState({ import: step.next })
      this.setStatus({ importing: { done: Math.min(step.next.done, im.total), total: im.total } })
      await Bun.sleep(this.opts.yieldMs ?? 5)
    }
    const im = this.state.import
    if (!im || im.queue.length) return // stopped part-way: it carries on next time
    const used = this.bounds()
    const full = !used.days && !used.perChat && !used.chats && !im.days && !im.perChat
    const keepOld = im.kind === 'chats' && this.state.imported
    this.saveState({ import: null, imported: keepOld ? this.state.imported : { at: Date.now(), messages: im.done, chats: im.chats, kind: im.kind, days: im.days }, ...(full && !keepOld ? { fullAt: Date.now() } : {}) })
    this.log(`imessage: ${im.kind === 'first' ? 'first import' : 'import'} done: ${im.done} messages from ${im.chats} chats in ${((Date.now() - im.startedAt) / 1000).toFixed(1)}s`)
    this.setStatus({ importing: null }, true)
    this.known.clear()
    this.retry = true
  }

  // Rows written since the cursor. The cursor only moves past rows that were
  // taken (or that aren't messages we carry).
  private readNew(db: Database): number {
    if (!validCursor(this.state.cursor)) return 0
    const q = db.query(`${this.shape(db).select} WHERE m.ROWID > ? AND ${MSG_WHERE} ORDER BY m.ROWID LIMIT 500`)
    let cursor = this.state.cursor!
    let n = 0
    for (;;) {
      const top = (db.query('SELECT MAX(ROWID) top FROM message').get() as { top: number | null }).top || 0
      if (top <= cursor) break
      const rows = q.all(cursor) as Row[]
      const messages: BridgedMessage[] = []
      for (const r of rows) { const m = this.toBridged(db, r, false); if (m) messages.push(m) }
      for (const m of messages) this.known.delete(m.chat.id)
      if (messages.length && !this.deliver({ network: 'imessage', messages })) { this.holdBack(); break }
      n += messages.length
      for (const r of rows) this.seen?.set(r.pk, { v: `${r.edited || 0}|${r.retracted || 0}`, guid: r.guid, date: r.date })
      cursor = rows.length < 500 ? Math.max(cursor, top, ...rows.map((r) => r.pk)) : rows[rows.length - 1].pk
      this.saveState({ cursor })
      if (rows.length < 500) break
    }
    return n
  }

  // Rows we have already passed can still change: a message is edited or
  // unsent (its date_edited or date_retracted is set), or deleted on this Mac
  // (it leaves its chat). The last few days' rows are remembered and looked at
  // again where those moved. The first look after a start only remembers.
  private refresh(db: Database) {
    if (!validCursor(this.state.cursor)) return
    const shape = this.shape(db)
    const since = this.since(db, this.opts.refreshDays ?? 3)!
    // A row a minute inside the window that is gone was deleted, not just grown too old to watch.
    const inside = Number(since) + (shape.ns ? 60e9 : 60)
    const rows = db.query(
      `SELECT m.ROWID pk, m.guid guid, ${shape.select.includes('m.date_edited') ? 'm.date_edited' : '0'} edited, ${shape.select.includes('m.date_retracted') ? 'm.date_retracted' : '0'} retracted, m.date date
       FROM message m JOIN chat_message_join j ON j.message_id = m.ROWID WHERE m.date >= ${since} AND m.ROWID <= ?`,
    ).all(this.state.cursor!) as { pk: number; guid: string | null; edited: number | null; retracted: number | null; date: number }[]
    const next = new Map<number, Seen>()
    const changed: number[] = []
    for (const r of rows) {
      const v = `${r.edited || 0}|${r.retracted || 0}`
      next.set(r.pk, { v, guid: r.guid, date: r.date })
      const prev = this.seen?.get(r.pk)
      if (this.seen && prev && prev.v !== v) changed.push(r.pk)
    }
    const removed: string[] = []
    if (this.seen) for (const [pk, s] of this.seen) if (!next.has(pk) && s.guid && s.date >= inside) removed.push(imId(s.guid))
    const updates: BridgedMessage[] = []
    for (let i = 0; i < changed.length; i += 400) {
      const part = changed.slice(i, i + 400)
      for (const r of db.query(`${shape.select} WHERE m.ROWID IN (${part.map(() => '?').join(',')}) AND ${MSG_WHERE}`).all(...part) as Row[]) {
        const m = this.toBridged(db, r, true)
        if (m) updates.push(m)
        else if (r.guid && this.carried(r.ident, r.style)) removed.push(imId(r.guid))
      }
    }
    if ((updates.length || removed.length) && !this.deliver({ network: 'imessage', messages: [], history: true, updates, removed })) return this.holdBack()
    this.seen = next
  }

  // Messages' own word on each chat: how many unread (messages from others
  // not marked read, newer than where the chat was last read), archived or not.
  // Counts clear when the chat is read in Messages, on any device.
  private chatStates(db: Database): Map<string, BridgedChatState> {
    const out = new Map<string, BridgedChatState>()
    const shape = this.shape(db)
    const idOf = (ident: string, style: number) => imId(style === GROUP ? ident : addr(ident))
    for (const r of db.query(`SELECT c.chat_identifier ident, c.style style, ${shape.archived ? 'c.is_archived' : '0'} archived FROM chat c WHERE c.chat_identifier IS NOT NULL`).all() as { ident: string; style: number; archived: number | null }[]) {
      if (!this.carried(r.ident, r.style)) continue
      const id = idOf(r.ident, r.style)
      // The same person can have a chat per service (iMessage, SMS): one chat here.
      const prev = out.get(id)
      out.set(id, { id, unread: 0, archived: prev ? !!prev.archived && !!r.archived : !!r.archived, readThereOnly: true })
    }
    const unread = db.query(
      `SELECT c.chat_identifier ident, c.style style, COUNT(*) n FROM message m JOIN chat_message_join j ON j.message_id = m.ROWID JOIN chat c ON c.ROWID = j.chat_id
       WHERE m.is_read = 0 AND m.is_from_me = 0 ${shape.lastRead ? 'AND m.date > IFNULL(c.last_read_message_timestamp, 0)' : ''} AND ${MSG_WHERE} GROUP BY c.ROWID`,
    ).all() as { ident: string; style: number; n: number }[]
    for (const r of unread) { const s = out.get(idOf(r.ident, r.style)); if (s) s.unread += r.n }
    return out
  }
  private syncChats(db: Database) {
    const now = this.chatStates(db)
    const chats: BridgedChatState[] = []
    for (const [id, s] of now) if (this.known.get(id) !== stateKey(s)) chats.push(s)
    if (!chats.length) return
    if (!this.deliver({ network: 'imessage', messages: [], chats })) return this.holdBack()
    for (const c of chats) this.known.set(c.id, stateKey(c))
  }

  // Read history again, on purpose: `waffles imessage reimport`. Messages already here are left as they are.
  async reimport(o: { days?: number | null; perChat?: number | null; chats?: number | null } = {}) {
    if (this.opts.blocked) throw new BridgeError(this.opts.blocked.code, this.opts.blocked.message)
    if (this.st.status !== 'linked') throw new BridgeError('not_linked', "iMessage isn't connected on this Mac.")
    const cur = this.bounds()
    const num = (v: number | null | undefined, d: number) => (v === undefined ? d : v === null ? 0 : Math.max(0, Math.floor(Number(v) || 0)))
    this.saveState({ pending: { days: num(o.days, cur.days), perChat: num(o.perChat, cur.perChat), chats: num(o.chats, cur.chats) }, import: null })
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
    if (this.opts.blocked || !this.state.enabled) return
    this.run()
  }
  private run() {
    if (this.timer) return
    this.timer = setInterval(() => void this.poll(), this.opts.pollMs ?? 1000)
    ;(this.timer as { unref?: () => void }).unref?.()
    queueMicrotask(() => void this.poll(true))
  }
  async stop() {
    this.stopped = true
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    await this.running?.catch(() => {})
  }

  // The owner's own address, as Messages has it on most of their chats.
  private readAccount(db: Database): string | null {
    try {
      const r = db.query("SELECT account_login a, COUNT(*) n FROM chat WHERE account_login LIKE 'E:%' OR account_login LIKE 'P:%' GROUP BY 1 ORDER BY n DESC LIMIT 1").get() as { a?: string } | null
      return r?.a ? r.a.slice(2) : null
    } catch { return null }
  }

  // Nothing to sign in to: check that we can read, then switch on.
  async link() {
    if (this.st.status === 'linked') {
      this.run()
      return { status: 'linked', account: this.st.account ?? null, accountName: null }
    }
    let account: string | null = null
    try {
      const db = this.open()
      try {
        db.query('SELECT MAX(ROWID) top FROM message').get()
        account = this.readAccount(db)
      } catch (e) {
        throw new BridgeError('imessage_db_unreadable', `Waffles can't read the Messages app's chats on this Mac (${this.dbPath}: ${(e as Error).message}). ${accessHint()}`)
      } finally { db.close() }
    } catch (e) {
      const err = e instanceof BridgeError ? e : new BridgeError('imessage_link_failed', (e as Error).message)
      this.st = { ...this.st, error: { code: err.code, message: err.message } }
      throw err
    }
    this.stopped = false
    this.saveState({ enabled: true, account, linkedAt: Date.now() })
    this.setStatus({ status: 'linked', account, connected: true, error: null }, true)
    this.run()
    return { status: 'linked', account, accountName: null }
  }

  // Stop following Messages. Its own data is not ours to touch.
  async unlink() {
    if (this.opts.blocked) throw new BridgeError(this.opts.blocked.code, this.opts.blocked.message)
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    await this.running?.catch(() => {})
    rmSync(this.stateFile, { force: true })
    this.state = {}
    this.saveState({ enabled: false })
    this.lastStamp = ''
    this.seen = null
    this.known.clear()
    this.chatList = null
    this.setStatus({ status: 'unlinked', account: null, connected: false, error: null, importing: null, waiting: null, reason: 'unlinked' }, this.st.status !== 'unlinked')
  }

  // ── Choosing chats (./choice.ts) ────────────────────────────────────────
  setChatFilter(keep: (chatId: string) => boolean) { this.keep = keep }

  // Every chat we carry: how many people, its latest message, the owner's own
  // latest message there, archived. Kept for 10 seconds (the picker asks as the person types).
  chats(): ChatInfo[] {
    if (this.opts.blocked || this.st.status !== 'linked') return []
    if (this.chatList && Date.now() - this.chatList.at < 10_000) return this.chatList.list
    const db = this.open()
    try {
      const rows = db.query(
        `SELECT c.ROWID pk, c.chat_identifier ident, c.style style, c.display_name name, MAX(m.date) last, MAX(CASE WHEN m.is_from_me = 1 THEN m.date END) mine
         FROM message m JOIN chat_message_join j ON j.message_id = m.ROWID JOIN chat c ON c.ROWID = j.chat_id WHERE ${MSG_WHERE} GROUP BY c.ROWID`,
      ).all() as { pk: number; ident: string; style: number; name: string | null; last: number | null; mine: number | null }[]
      const states = this.chatStates(db)
      const byId = new Map<string, ChatInfo>()
      for (const r of rows) {
        if (!this.carried(r.ident, r.style)) continue
        const group = r.style === GROUP
        const id = imId(group ? r.ident : addr(r.ident))
        const members = group ? this.membersOf(db, r.pk).map((a) => this.person(a)) : [this.person(r.ident)]
        const lastAt = r.last ? this.ms(db, r.last) : undefined
        const mineAt = r.mine ? this.ms(db, r.mine) : undefined
        const prev = byId.get(id)
        byId.set(id, {
          id, kind: group ? 'group' : 'dm', title: group ? this.groupTitle(r.name, members) : members[0].name,
          ...(group ? { members: members.length + 1 } : {}),
          ...(Math.max(lastAt || 0, prev?.lastAt || 0) ? { lastAt: Math.max(lastAt || 0, prev?.lastAt || 0) } : {}),
          ...(Math.max(mineAt || 0, prev?.mineAt || 0) ? { mineAt: Math.max(mineAt || 0, prev?.mineAt || 0) } : {}),
          ...(states.get(id)?.archived ? { archived: true } : {}),
        })
      }
      const list = [...byId.values()]
      this.chatList = { at: Date.now(), list }
      return list
    } finally { db.close() }
  }

  // Bring in the history of chats just connected, within the same bounds as the rest.
  async importChats(ids: string[]): Promise<{ total: number }> {
    if (this.opts.blocked) throw new BridgeError(this.opts.blocked.code, this.opts.blocked.message)
    if (this.st.status !== 'linked') throw new BridgeError('not_linked', "iMessage isn't connected on this Mac.")
    this.chatList = null
    const want = new Set(ids.filter((id) => id.startsWith(IM)))
    if (!want.size) return { total: 0 }
    await this.running?.catch(() => {})
    const db = this.open()
    let total = 0
    try {
      const im = this.state.import
      const top = im ? im.top : validCursor(this.state.cursor) ? this.state.cursor! : ((db.query('SELECT MAX(ROWID) top FROM message').get() as { top: number | null }).top || 0)
      if (!top) return { total: 0 }
      const b = this.bounds()
      const per = im ? im.perChat : b.perChat
      const add = this.chatCounts(db, top, this.since(db, im ? im.days : b.days))
        .filter((c) => want.has(imId(c.style === GROUP ? c.ident : addr(c.ident))) && !im?.queue.includes(c.pk))
      if (!add.length) return { total: 0 }
      total = add.reduce((n, c) => n + (per ? Math.min(c.n, per) : c.n), 0)
      const pks = add.map((c) => c.pk)
      if (im) this.saveState({ import: { ...im, queue: [...im.queue, ...pks], total: im.total + total, chats: im.chats + pks.length } })
      else this.saveState({ import: { kind: 'chats', days: b.days, top, perChat: b.perChat, queue: pks, before: 0, taken: 0, done: 0, total, chats: pks.length, startedAt: Date.now() } })
      const now = this.state.import!
      this.log(`imessage: bringing in ${total} messages from ${pks.length} chat${pks.length === 1 ? '' : 's'} just connected`)
      this.setStatus({ importing: { done: Math.min(now.done, now.total), total: now.total } }, true)
    } finally { db.close() }
    void this.poll(true)
    return { total }
  }
}

export function imessageLocalBridge(opts: IMessageLocalOptions): IMessageLocalBridge {
  return new IMessageLocalBridge(opts)
}

// What Messages keeps on this Mac, as counts only (no names, no text): `waffles imessage inspect`.
export function inspectMessages(dataDir = defaultMessagesDir()): Record<string, unknown> {
  const path = join(dataDir, 'chat.db')
  try { closeSync(openSync(path, 'r')) } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    return { path, readable: false, why: code === 'EPERM' || code === 'EACCES' ? 'macOS refused (Full Disk Access)' : 'no database there' }
  }
  const db = new Database(path, { readonly: true })
  try {
    const n = (sql: string) => { try { return (db.query(sql).get() as { n: number }).n } catch { return null } }
    const cols = (t: string) => (db.query(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name)
    const m = cols('message')
    return {
      path, readable: true,
      messages: n('SELECT COUNT(*) n FROM message'),
      withTextColumn: n("SELECT COUNT(*) n FROM message WHERE text IS NOT NULL AND text != ''"),
      withAttributedBodyOnly: n("SELECT COUNT(*) n FROM message WHERE (text IS NULL OR text = '') AND attributedBody IS NOT NULL"),
      chats: n('SELECT COUNT(*) n FROM chat'), groups: n(`SELECT COUNT(*) n FROM chat WHERE style = ${GROUP}`),
      people: n('SELECT COUNT(*) n FROM handle'),
      services: (() => { try { return Object.fromEntries((db.query('SELECT service s, COUNT(*) n FROM message GROUP BY 1').all() as { s: string; n: number }[]).map((r) => [r.s || '-', r.n])) } catch { return null } })(),
      columns: { date_edited: m.includes('date_edited'), date_retracted: m.includes('date_retracted'), thread_originator_guid: m.includes('thread_originator_guid'), last_read_message_timestamp: cols('chat').includes('last_read_message_timestamp') },
    }
  } finally { db.close() }
}
