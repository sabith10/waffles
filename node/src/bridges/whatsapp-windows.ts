// The local WhatsApp bridge on Windows and Linux: the WhatsApp app's own store, with message text.
//
// WhatsApp for Windows (since December 2025) is WhatsApp Web inside Edge
// WebView2. It keeps every message in IndexedDB, in its package folder:
//
//   %LOCALAPPDATA%\Packages\5319275A.WhatsAppDesktop_<id>\LocalCache\EBWebView\
//     Default\IndexedDB\https_web.whatsapp.com_0.indexeddb.leveldb
//
// ZapZap on Linux keeps the same store (QtWebEngine), and is read by this
// bridge too.
//
// The `model-storage` database there has a `message` store whose records
// keep, in plain fields, who wrote what kind of message, when, and in which
// chat. The words themselves (and captions) are in `msgRowOpaqueData`,
// encrypted with a key WhatsApp's page derives each time it starts and never
// writes down. Connecting takes that key once from the person's own app
// (./whatsapp-unlock.ts restarts it to do so; docs/windows.md) and keeps it in
// bridges/whatsapp-windows/key.json; with it every message is read here, on
// this computer. Without it nothing is read: this bridge is not connected
// until the key is here. A message with nothing typed in it shows its kind
// ("[Photo]", "[Voice message]"); a photo itself is read when someone looks at it (`photo`).
//
// Reading only. The LevelDB files are read with ../lib (never locked, never
// written); a cursor on LevelDB's sequence number, kept in
// bridges/whatsapp-windows/state.json, says what has been handed over.
// Messages are not kept in memory: a real store is hundreds of megabytes.
// The first import reads every file once; after that only the files that
// changed (the log, new tables) are read, for records past the cursor.
// Contacts, chats and group names (small) are kept, through ../lib's IndexedDb.
// Message ids are `wa:<stanza id>` and chat ids `wa:<jid>` with WhatsApp
// Web's @c.us written @s.whatsapp.net, as the other WhatsApp bridges do.

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { blobPath, decodeEnvelope, decodeKey, IdbError, makePrefix, parseBlobList, openIndexedDbSlowly, readPrefix, type IndexedDb } from '../lib/indexeddb'
import { dataFiles, hexKey, LevelDbFolder, LevelDbSeeker, newest, parseLog, parseTable, readVarint, type LevelRecord } from '../lib/leveldb'
import { pictureMime } from '../lib/picture'
import { candidateKeys, dropKey, opaqueOf, pickKey, readKey, textOf, thumbOf, writeKey, type Capture, type Opaque } from '../lib/wa-key'
import { WaMediaCache } from '../lib/wa-media'
import { writePrivate } from '../paths'
import type { Bridge, BridgeBatch, BridgedChatState, BridgedMessage, BridgedPerson, BridgedPhoto, BridgeStatus } from './types'

export const WHATSAPP_PACKAGE = '5319275A.WhatsAppDesktop_'
export const TEXT_NOTE = 'Read from the WhatsApp app on this computer, with a key taken once from your own WhatsApp when you connected it. Read-only.'
export const NEEDS_KEY = 'wa_needs_key'
export const HISTORY_DAYS = 0
const LEVELDB = 'https_web.whatsapp.com_0.indexeddb.leveldb'

// The IndexedDB folder of WhatsApp for Windows, or of a fixture (WAFFLES_WA_DIR,
// which tests point nowhere so they never read real chats).
export function defaultWindowsStoreDir(env = process.env): string {
  if (env.WAFFLES_WA_DIR) return env.WAFFLES_WA_DIR
  const packages = join(env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'Packages')
  let pkg = ''
  try { pkg = readdirSync(packages).find((n) => n.startsWith(WHATSAPP_PACKAGE)) || '' } catch {}
  return join(packages, pkg || `${WHATSAPP_PACKAGE}cv1g1gvanyjgm`, 'LocalCache', 'EBWebView', 'Default', 'IndexedDB')
}

// Is this folder WhatsApp for Windows' (the IndexedDB folder, or its LevelDB folder)?
export const isWindowsStore = (dir: string) => /\.leveldb[\\/]*$/i.test(dir) || /IndexedDB[\\/]*$/i.test(dir) || existsSync(join(dir, LEVELDB))

// Is WhatsApp for Windows' data really on this computer? isWindowsStore goes by the
// folder's name, and defaultWindowsStoreDir names one even when the app isn't installed.
export const hasWindowsStore = (env = process.env) => existsSync(join(defaultWindowsStoreDir(env), LEVELDB))

// What each kind of message is called. Kinds not here (group notices, call
// logs, security notices, protocol messages) are left out, as on the Mac.
const KINDS: Record<string, string> = {
  chat: 'Message', image: 'Photo', video: 'Video', ptt: 'Voice message', audio: 'Audio', document: 'Document',
  sticker: 'Sticker', vcard: 'Contact', multi_vcard: 'Contacts', location: 'Location', poll_creation: 'Poll', event_creation: 'Event',
}

// A WhatsApp Web message key: `<fromMe>_<chat jid>_<stanza id>[_<participant>]`.
export function parseMsgKey(id: string): { fromMe: boolean; chat: string; stanza: string; participant: string | null } | null {
  const m = /^(true|false)_([^_]+)_([^_]+)(?:_(.+))?$/.exec(id)
  return m ? { fromMe: m[1] === 'true', chat: m[2], stanza: m[3], participant: m[4] || null } : null
}
// @c.us is WhatsApp Web's spelling of @s.whatsapp.net; a device suffix (:12) is dropped.
export const normJid = (jid: string) => jid.replace(/:\d+(?=@)/, '').replace(/@c\.us$/, '@s.whatsapp.net')
const phoneOfJid = (jid: string) => (/^\d+@s\.whatsapp\.net$/.test(jid) ? jid.split('@')[0] : '')
const isDm = (jid: string) => /@(s\.whatsapp\.net|lid)$/.test(jid)
const isGroup = (jid: string) => /@g\.us$/.test(jid)
const str = (v: unknown) => (typeof v === 'string' ? v.replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '').trim() : '')
const jidOf = (v: unknown): string => (typeof v === 'string' ? v : v && typeof v === 'object' && typeof (v as any)._serialized === 'string' ? (v as any)._serialized : '')

const STORES = ['message', 'chat', 'contact', 'group-metadata']
const BLOBS = 'message-blobs'
type Named = { seq: number; gone?: boolean; name?: string; shortName?: string; pushname?: string; verifiedName?: string; displayNameLID?: string; phoneNumber?: string; subject?: string; unread?: number; archive?: boolean }
type Slim = { id: string; type: string; t: number; author?: string; quotedStanzaID?: string; text?: string }

class BridgeError extends Error {
  constructor(public code: string, message: string) { super(message) }
}

type State = {
  enabled?: boolean
  cursor?: number // the newest LevelDB sequence number of a message handed over (or passed)
  cursorTs?: number // the newest message time (s) handed over: older ones turning up later are history
  pending?: { days: number; fill?: boolean } | null // a reimport asked for (`fill`: the key is new, so words go to messages already handed over)
  bounds?: { days: number }
  imported?: { at: number; messages: number; chats: number; kind: string }
  account?: string | null
  waiting?: [key: string, seq: number, since: number][] // messages passed that couldn't be read yet: tried again
  checked?: 1 // this store was read by a version that loses none of them (older ones get one more full read)
}
const WAIT_MS = 7 * 86400_000 // how long a message that can't be read is tried again
const WAIT_MAX = 2000
const BATCH = 1000 // messages handed over at a time
const TURN_MS = 15 // how long reading goes on before the rest of the node gets a turn
const STOPPED = new Error('stopped while reading')
const HOLD_MS = 60_000 // how long the cursor waits for a file that couldn't be read whole

export type WhatsAppWindowsOptions = {
  home: string
  log?: (...a: unknown[]) => void
  dataDir?: string // the IndexedDB folder (tests: a fixture)
  pollMs?: number // how often to look at the files (default 2 s)
  historyDays?: number // how far back the first import goes (default 0: everything)
  batch?: number // messages per batch handed over (default 1000)
  app?: string // what the app is called in messages to the person (default: WhatsApp for Windows)
  // How the key that reads message text is taken when the person connects WhatsApp
  // (default: from the app itself, restarting it once: ./whatsapp-unlock.ts).
  takeKey?: () => Promise<Capture>
}

export class WhatsAppWindowsBridge implements Bridge {
  readonly network = 'whatsapp' as const
  // How connecting it looks (./choice.ts).
  readonly source = 'personal' as const
  private dir: string
  private stateFile: string
  private dataDir: string
  private log: (...a: unknown[]) => void
  private st: BridgeStatus
  private state: State
  private model = 0 // model-storage's database id (0: not looked up yet)
  private key: Buffer | null // decrypts message text (../lib/wa-key.ts); without it nothing is read
  private app: string
  private storeOf = new Map<string, string>() // a record key's prefix (hex) → which of WhatsApp's stores
  private batchFns = new Set<(b: BridgeBatch) => boolean | void>()
  private msgFns = new Set<(m: BridgedMessage) => void>()
  private statusFns = new Set<(s: BridgeStatus) => void>()
  private timer: ReturnType<typeof setInterval> | null = null
  private running: Promise<number> | null = null
  private retry = false
  private stopped = false

  constructor(private opts: WhatsAppWindowsOptions) {
    this.dir = join(opts.home, 'bridges', 'whatsapp-windows')
    this.stateFile = join(this.dir, 'state.json')
    this.dataDir = opts.dataDir || defaultWindowsStoreDir()
    this.log = opts.log || (() => {})
    this.state = this.readState()
    this.key = readKey(this.dir)
    this.app = opts.app || 'WhatsApp for Windows'
    this.st = {
      network: 'whatsapp', mode: 'local', readOnly: true, activityOnly: false, note: TEXT_NOTE,
      status: this.state.enabled && this.key ? 'linked' : 'unlinked', account: this.state.account ?? null, accountName: null, connected: false,
    }
  }

  private get levelDir() {
    return this.dataDir.endsWith('.leveldb') ? this.dataDir : join(this.dataDir, LEVELDB)
  }

  // ── State ──────────────────────────────────────────────────────────────
  private readState(): State {
    try { const s = JSON.parse(readFileSync(this.stateFile, 'utf8')); return s && typeof s === 'object' ? s : {} } catch { return {} }
  }
  private saveState(patch: State) {
    this.state = { ...this.state, ...patch }
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    const tmp = `${this.stateFile}.tmp`
    writePrivate(tmp, JSON.stringify(this.state))
    renameSync(tmp, this.stateFile)
  }

  // ── Status ─────────────────────────────────────────────────────────────
  current(): BridgeStatus {
    return { ...this.st, photos: true, available: existsSync(this.levelDir), ...(this.st.status !== 'linked' ? { needsConnect: true } : {}), problem: this.st.error?.code ?? null, import: this.st.importing ?? null, ...(this.state.imported ? { imported: this.state.imported } : {}) }
  }
  async status() { return this.current() }
  private setStatus(patch: Partial<BridgeStatus>) {
    const prev = this.st
    this.st = { ...prev, ...patch }
    if (prev.status !== this.st.status || (prev.stalled?.code || '') !== (this.st.stalled?.code || '') || prev.connected !== this.st.connected || (prev.error?.code || '') !== (this.st.error?.code || '') || !!prev.importing !== !!this.st.importing || prev.account !== this.st.account) {
      const out = this.current()
      for (const fn of this.statusFns) try { fn(out) } catch (e) { this.log('whatsapp status listener:', e) }
    }
  }
  onStatus(fn: (s: BridgeStatus) => void) { this.statusFns.add(fn); return () => { this.statusFns.delete(fn) } }
  onMessage(fn: (m: BridgedMessage) => void) { this.msgFns.add(fn); return () => { this.msgFns.delete(fn) } }
  onBatch(fn: (b: BridgeBatch) => boolean | void) { this.batchFns.add(fn); return () => { this.batchFns.delete(fn) } }

  private deliver(b: BridgeBatch): boolean {
    b.ownsUnread = true
    for (const fn of this.batchFns) {
      try { if (fn(b) === false) return false } catch (e) { this.log('whatsapp batch listener:', (e as Error).message); return false }
    }
    for (const m of b.messages) for (const fn of this.msgFns) try { fn(m) } catch {}
    return true
  }

  // ── WhatsApp's files ───────────────────────────────────────────────────
  // Which database and stores are WhatsApp's (ids that never change once made).
  private async open() {
    if (this.model) return
    if (!existsSync(this.levelDir)) {
      throw new BridgeError('wa_not_installed', this.app === 'WhatsApp for Windows' ? "WhatsApp for Windows isn't set up on this computer. Install it from the Microsoft Store, sign in on it, then try again." : `${this.app} isn't set up on this computer. Open it, sign in to WhatsApp, then try again.`)
    }
    let idb: IndexedDb
    try { idb = await openIndexedDbSlowly(this.levelDir, () => this.rest()) } catch (e) {
      if (e === STOPPED) throw e
      throw new BridgeError('wa_db_unreadable', `Waffles can't read WhatsApp's files on this computer (${(e as Error).message}).`)
    }
    const model = idb.databases().find((d) => d.name === 'model-storage')
    if (!model) throw new BridgeError('wa_not_signed_in', `${this.app} hasn't got any chats yet. Open it, sign in, then try again.`)
    const ids = new Map(idb.stores(model.id).map((s) => [s.name, s.id]))
    if (!ids.get('message')) throw new BridgeError('wa_not_signed_in', `${this.app} hasn't got any chats yet. Open it, sign in, then try again.`)
    this.storeOf = new Map()
    for (const name of STORES) { const id = ids.get(name); if (id) this.storeOf.set(hexKey(makePrefix(model.id, id, 1)), name) }
    // A large value lives in a blob file; its list of blob numbers is an index-3 entry with the same key.
    this.storeOf.set(hexKey(makePrefix(model.id, ids.get('message')!, 3)), BLOBS)
    this.model = model.id
  }

  // Reading a big account takes many seconds, and this process also answers the window
  // and the AI apps: work in short turns, and let everything else go in between.
  private turn = 0
  private due() { return performance.now() - this.turn > TURN_MS }
  private async rest() {
    await Bun.sleep(1)
    this.turn = performance.now()
    if (this.stopped) throw STOPPED
  }

  // Each record of WhatsApp's four stores in the files (or only in the files
  // that changed since the last look), one file at a time: nothing is kept
  // but what `each` keeps.
  private files = new Map<string, string>() // data file → its size and time when last read
  private filesStamp() {
    const parts: string[] = []
    for (const name of dataFiles(this.levelDir)) { try { const st = statSync(join(this.levelDir, name)); parts.push(`${name}:${st.size}:${st.mtimeMs}`) } catch {} }
    return parts.join('|')
  }
  // Answers whether all of it could be read. Not when WhatsApp replaced a file while
  // we looked (what was in it is in a newer file, seen on the next look), or was
  // still writing one: that file is read again.
  private broken = new Set<string>() // damage that stayed: not waited for again
  private async scan(each: (store: string, r: LevelRecord) => void, onlyChanged: boolean): Promise<string[]> {
    const missed: string[] = []
    const storeOf = this.storeOf
    const keep = (k: Uint8Array) => { const p = readPrefix(k); return !!p && storeOf.has(hexKey(k.subarray(0, p.length))) }
    const seen = new Map<string, string>()
    for (const name of dataFiles(this.levelDir)) {
      const path = join(this.levelDir, name)
      let stamp = ''
      try { const st = statSync(path); stamp = `${st.size}:${st.mtimeMs}` } catch { missed.push(name); continue }
      seen.set(name, stamp)
      if (onlyChanged && this.files.get(name) === stamp) continue
      if (this.due()) await this.rest()
      let data: Uint8Array
      try { data = readFileSync(path) } catch { missed.push(name); seen.delete(name); continue } // compacted away while we looked
      const { records, damage } = name.endsWith('.log') ? parseLog(data, name, keep) : parseTable(data, name, keep)
      for (const r of records) {
        if (this.due()) await this.rest()
        const store = storeOf.get(hexKey(r.key.subarray(0, readPrefix(r.key)!.length)))!
        if (store === BLOBS) { this.noteBlobs(r); continue }
        each(store, r)
      }
      const torn = damage.map((d) => `${name}@${d.offset ?? ''}`).filter((d) => !this.broken.has(d))
      if (torn.length) { missed.push(...torn); seen.delete(name) }
    }
    this.files = seen
    return missed
  }
  private blobLists = new Map<string, { seq: number; numbers: number[] }>() // message key (hex) → its blob files
  private noteBlobs(r: LevelRecord) {
    const k = hexKey(r.key.subarray(readPrefix(r.key)!.length))
    if ((this.blobLists.get(k)?.seq ?? -1) >= r.seq) return
    if (!r.live) { this.blobLists.delete(k); return }
    try { this.blobLists.set(k, { seq: r.seq, numbers: parseBlobList(r.value) }) } catch {}
  }
  private decode(r: LevelRecord): any {
    const [, p] = readVarint(r.value, 0)
    const blobDir = this.levelDir.replace(/\.leveldb$/, '.blob')
    return decodeEnvelope(r.value.subarray(p), (index) => {
      const n = this.blobLists.get(hexKey(r.key.subarray(readPrefix(r.key)!.length)))?.numbers[index]
      if (n === undefined || n < 0) throw new Error('no blob list for this value (yet)')
      return readFileSync(blobPath(blobDir, this.model, n))
    })
  }
  private keyOf(r: LevelRecord): string {
    try { return String(decodeKey(r.key.subarray(readPrefix(r.key)!.length))[0]) } catch { return '' }
  }

  // One message's record, found by its id without reading the store. Its key
  // is `<fromMe>_<chat>_<stanza>[_<who>]`, so the ways it can start are known.
  private seeker: LevelDbSeeker | null = null
  private async record(chat: string, stanza: string): Promise<any> {
    await this.open()
    if (this.seeker?.dir !== this.levelDir) this.seeker = new LevelDbSeeker(this.levelDir)
    const store = (name: string) => readPrefix(Buffer.from([...this.storeOf].find(([, n]) => n === name)![0], 'hex'))!
    const at = store('message')
    const logKeep = (k: Uint8Array) => { const p = readPrefix(k); return p?.db === at.db && p.store === at.store && (p.index === 1 || p.index === 3) }
    const find = (index: number, start: string) => this.seeker!.find((k) => {
      const p = readPrefix(k)
      if (!p) return -1
      const d = p.db - at.db || p.store - at.store || p.index - index
      if (d) return d < 0 ? -1 : 1
      const id = this.keyOf({ key: k } as LevelRecord)
      return id === start || id.startsWith(`${start}_`) ? 0 : id < start ? -1 : 1
    }, logKeep)
    let best: LevelRecord | undefined
    let start = ''
    for (const jid of new Set([chat.replace(/@s\.whatsapp\.net$/, '@c.us'), chat])) for (const me of ['false', 'true']) {
      for (const r of find(1, `${me}_${jid}_${stanza}`)) if (!best || r.seq > best.seq) { best = r; start = `${me}_${jid}_${stanza}` }
    }
    if (!best?.live) return null
    try { return this.decode(best) } catch {
      for (const r of find(3, start)) this.noteBlobs(r)
      return this.decode(best)
    }
  }

  // The photo or sticker in a message: whole while WhatsApp still has it in its cache of
  // recent pictures, else the small preview inside the message.
  private media: WaMediaCache | null = null
  async photo(m: { id: string; chatId: string }): Promise<BridgedPhoto | null> {
    if (this.st.status !== 'linked') return null
    let v: any
    try { v = await this.record(m.chatId.slice(3), m.id.slice(3)) } catch (e) { this.log('whatsapp: reading a photo:', (e as Error).message); return null }
    if ((v?.type !== 'image' && v?.type !== 'sticker') || v.isViewOnce) return null
    this.media ??= new WaMediaCache(join(this.dataDir.replace(/[\\/][^\\/]*\.leveldb$/, ''), '..', 'Service Worker', 'CacheStorage'))
    const full = typeof v.filehash === 'string' ? this.media.find(v.filehash) : null
    if (full) return full
    const thumb = thumbOf(this.key, v)
    const mime = thumb && pictureMime(thumb)
    return mime ? { data: thumb, mime, preview: true } : null
  }

  // The owner's own number, from WhatsApp Web's Local Storage (`last-wid-md`: "<digits>:<device>@c.us").
  private readAccount(): string | null {
    const dir = join(this.dataDir.replace(/[\\/][^\\/]*\.leveldb$/, ''), '..', 'Local Storage', 'leveldb')
    if (!existsSync(dir)) return null
    try {
      for (const r of newest(new LevelDbFolder(dir).read().records).values()) {
        if (!r.live || !Buffer.from(r.key).toString('latin1').endsWith('last-wid-md')) continue
        const m = /(\d{6,})(?::\d+)?@c\.us/.exec(Buffer.from(r.value).toString('latin1').replace(/\0/g, ''))
        if (m) return `+${m[1]}`
      }
    } catch {}
    return null
  }

  // ── Names ──────────────────────────────────────────────────────────────
  // Contacts, group names and chats, kept small (only what is used) and up
  // to date from the records that pass by: newest version wins.
  private names = { contact: new Map<string, Named>(), 'group-metadata': new Map<string, Named>(), chat: new Map<string, Named>() }
  private noteName(store: string, r: LevelRecord): boolean {
    const map = this.names[store as keyof typeof this.names]
    if (!map) return false
    const key = normJid(this.keyOf(r))
    if (!key || (map.get(key)?.seq ?? -1) >= r.seq) return false
    if (!r.live) { map.set(key, { seq: r.seq, gone: true }); return true }
    let v: any
    try { v = this.decode(r) } catch { return false }
    const pick = (k: string) => (typeof v?.[k] === 'string' ? v[k] : undefined)
    map.set(key, {
      seq: r.seq,
      name: pick('name'), shortName: pick('shortName'), pushname: pick('pushname'), verifiedName: pick('verifiedName'), displayNameLID: pick('displayNameLID'),
      phoneNumber: pick('phoneNumber') || jidOf(v?.phoneNumber) || undefined, subject: pick('subject'),
      unread: typeof v?.unreadCount === 'number' ? v.unreadCount : 0, archive: !!v?.archive,
    })
    return true
  }
  private named(store: keyof typeof this.names, jid: string): Named | undefined {
    const n = this.names[store].get(jid)
    return n && !n.gone ? n : undefined
  }
  private phoneOf(jid: string): string {
    const direct = phoneOfJid(jid)
    if (direct) return direct
    const pn = this.named('contact', jid)?.phoneNumber
    return pn ? (/^(\d{6,})/.exec(pn.replace(/^\+/, ''))?.[1] || '') : ''
  }
  // The name WhatsApp shows: saved in the address book, else their own (push) name, else their number.
  private nameOf(jid: string): string {
    const c = this.named('contact', jid)
    return str(c?.name) || str(c?.shortName) || str(c?.pushname) || str(c?.verifiedName) || str(c?.displayNameLID) || ''
  }
  private person(jid: string): BridgedPerson {
    const phone = this.phoneOf(jid)
    return { id: `wa:${jid}`, name: this.nameOf(jid) || (phone ? `+${phone}` : 'Someone'), handle: phone ? `+${phone}` : undefined }
  }
  private titleOf(jid: string): string {
    if (isGroup(jid)) return str(this.named('group-metadata', jid)?.subject) || str(this.named('chat', jid)?.name) || 'WhatsApp group'
    const p = this.person(jid)
    return p.name === 'Someone' ? 'WhatsApp' : p.name
  }

  // ── Records → messages ─────────────────────────────────────────────────
  toBridged(v: any, history: boolean): BridgedMessage | null {
    const key = parseMsgKey(String(v?.id || ''))
    const kind = KINDS[String(v?.type)]
    if (!key || !kind || typeof v.t !== 'number') return null
    const chat = normJid(key.chat)
    if (!isDm(chat) && !isGroup(chat)) return null // channels, broadcasts, status, bots
    const group = isGroup(chat)
    const title = this.titleOf(chat)
    let sender: BridgedPerson | undefined
    if (!key.fromMe) {
      const who = normJid(group ? (key.participant || jidOf(v.author) || '') : chat)
      sender = who ? this.person(who) : { id: `wa:${chat}/unknown`, name: 'Someone' }
    }
    return {
      network: 'whatsapp',
      chat: { id: `wa:${chat}`, kind: group ? 'group' : 'dm', title, members: group ? (sender ? [sender] : []) : [this.person(chat)] },
      id: `wa:${key.stanza}`,
      from: sender ? sender.id : '',
      fromMe: key.fromMe,
      ...(sender ? { sender } : {}),
      ts: Math.round(v.t * 1000),
      text: kind === 'Message' ? v.text || '[Message]' : v.text ? `[${kind}] ${v.text}` : `[${kind}]`,
      ...(typeof v.quotedStanzaID === 'string' && v.quotedStanzaID ? { replyTo: `wa:${v.quotedStanzaID}` } : {}),
      ...(history ? { history: true } : {}),
    }
  }
  // What toBridged needs of a message record, and no more.
  private slim(v: any): Slim | null {
    if (!v || typeof v.id !== 'string' || typeof v.t !== 'number') return null
    const text = textOf(this.key, v)
    return { id: v.id, type: String(v.type), t: v.t, ...(v.author ? { author: jidOf(v.author) } : {}), ...(typeof v.quotedStanzaID === 'string' ? { quotedStanzaID: v.quotedStanzaID } : {}), ...(text ? { text } : {}) }
  }

  // ── Following the files ────────────────────────────────────────────────
  poll(force = false): Promise<number> {
    if (this.running) return this.running
    const run = this.look(force).finally(() => { this.running = null })
    this.running = run
    return run
  }
  // Anything else that reads WhatsApp's files: never while a look is going on, nor the other way round.
  private async alone<T>(work: () => Promise<T>): Promise<T> {
    while (this.running) await this.running.catch(() => {})
    const run = work()
    this.running = run.then(() => 0, () => 0).finally(() => { this.running = null })
    const done = this.running
    try { return await run } finally { await done }
  }

  private lastStamp = ''
  private nextLook = 0 // after a look that took long (much is being written), as long a break
  private async look(force: boolean): Promise<number> {
    if (this.st.status !== 'linked' || this.stopped) return 0
    if (!force && Date.now() < this.nextLook) return 0
    if (!this.deliver({ network: 'whatsapp', messages: [] })) { this.retry = true; this.setStatus({ waiting: 'The node is not taking messages yet.' }); return 0 }
    let n = 0
    const began = performance.now()
    try {
      await this.open()
      const stamp = this.filesStamp()
      const needsImport = !!this.state.pending || typeof this.state.cursor !== 'number'
      if (stamp === this.lastStamp && !force && !this.retry && !needsImport && !this.waiting.size && !this.held) return 0
      this.retry = false
      const changedChats = new Set<string>()
      if (needsImport) n = await this.importHistory(changedChats)
      else n = await this.readNew(changedChats)
      if (!this.retry) this.syncChats(needsImport ? null : changedChats)
      if (!this.retry) this.lastStamp = stamp
      if (!this.st.connected || this.st.error || this.st.waiting) this.setStatus({ connected: true, error: null, waiting: null })
      this.nextLook = Date.now() + Math.min(30_000, performance.now() - began)
    } catch (e) {
      if (e === STOPPED) { this.files.clear(); this.lastStamp = ''; return n } // the cursor is where it was: read again after a start
      const err = e instanceof BridgeError ? e : new BridgeError(e instanceof IdbError ? 'wa_db_unreadable' : 'wa_read_failed', (e as Error).message)
      if (this.st.error?.code !== err.code) this.log(`whatsapp: ${err.code}: ${err.message}`)
      this.model = 0
      this.files.clear()
      this.setStatus({ connected: false, error: { code: err.code, message: err.message } })
    }
    return n
  }

  private bounds() {
    const env = process.env.WAFFLES_WA_HISTORY_DAYS
    const days = this.state.pending?.days ?? this.state.bounds?.days ?? this.opts.historyDays ?? (env === undefined || env === '' ? undefined : /^all$/i.test(env) ? 0 : Number(env))
    return { days: Number.isFinite(days) && (days as number) >= 0 ? Math.floor(days as number) : HISTORY_DAYS }
  }

  // Every file once: names first-hand, and the newest version of each
  // message, made small at once. Then everything in the bounds, oldest
  // first, as history (messages already in the node are left as they are).
  private async importHistory(changedChats: Set<string>): Promise<number> {
    const b = this.bounds()
    const since = b.days ? Date.now() / 1000 - b.days * 86400 : 0
    let top = 0
    let topTs = 0
    const latest = new Map<string, { seq: number; v: Slim | null }>()
    const later: LevelRecord[] = []
    const each = (store: string, r: LevelRecord) => {
      if (store !== 'message') { if (this.noteName(store, r) && store === 'chat') changedChats.add(normJid(this.keyOf(r))); return }
      top = Math.max(top, r.seq)
      const k = hexKey(r.key)
      if ((latest.get(k)?.seq ?? -1) >= r.seq) return
      let v: Slim | null = null
      if (r.live) try { v = this.slim(this.decode(r)) } catch { later.push(r) }
      latest.set(k, { seq: r.seq, v })
    }
    // Files that were being replaced or written: look again at what changed.
    let missed = await this.scan(each, false)
    for (let i = 0; missed.length && i < 5 && !this.stopped; i++) { await Bun.sleep(200); missed = await this.scan(each, true) }
    this.waiting.clear()
    // Values in blob files whose list came later in the scan.
    for (const r of later) { if (this.due()) await this.rest(); const k = hexKey(r.key); if (latest.get(k)?.seq === r.seq) try { latest.set(k, { seq: r.seq, v: this.slim(this.decode(r)) }) } catch { this.wait(k, r) } }
    const messages: BridgedMessage[] = []
    for (const x of latest.values()) {
      if (this.due()) await this.rest()
      if (!x.v) continue
      topTs = Math.max(topTs, x.v.t)
      if (x.v.t < since) continue
      const m = this.toBridged(x.v, true)
      if (m) messages.push(m)
    }
    latest.clear()
    messages.sort((a, b) => a.ts - b.ts)
    const kind = this.state.pending ? 'reimport' : 'first'
    const fill = !!this.state.pending?.fill
    const chats = new Set(messages.map((m) => m.chat.id)).size
    this.log(`whatsapp: ${kind === 'first' ? 'first import' : 'import'}: ${messages.length} messages from ${chats} chats (${b.days ? `the last ${b.days} days` : 'all history'})`)
    const size = Math.max(1, this.opts.batch ?? BATCH)
    this.setStatus({ importing: { done: 0, total: messages.length } })
    for (let i = 0; i < messages.length; i += size) {
      if (this.stopped) return i
      const part = messages.slice(i, i + size)
      if (!this.deliver({ network: 'whatsapp', ...(fill ? { messages: [], updates: part, filled: true } : { messages: part }), history: true })) { this.retry = true; this.files.clear(); this.setStatus({ importing: null }); return i }
      this.st.importing = { done: Math.min(i + size, messages.length), total: messages.length }
      await Bun.sleep(5)
    }
    for (const m of missed) this.broken.add(m)
    this.saveState({ cursor: top, cursorTs: topTs, pending: null, checked: 1, waiting: this.waitingState(), ...(this.state.pending ? { bounds: b } : {}), imported: { at: Date.now(), messages: messages.length, chats, kind }, account: this.state.account ?? null })
    this.setStatus({ importing: null })
    return messages.length
  }

  // Records written since the cursor, from the files that changed: new
  // messages, and messages deleted (for everyone: rewritten as `revoked`;
  // for me: the record goes). A message re-written for another reason (a
  // tick, a reaction) is already in the node, which knows it by id; one older
  // than what we had seen (history arriving from the phone) comes in as
  // history, never as a new arrival. After a start every file is read once.
  //
  // What can't be read yet is not passed for good. A record whose value isn't
  // there yet waits by itself (`waiting`) while the rest goes on. A file that
  // couldn't be read whole holds the cursor back for a while: what it had comes
  // in from a newer file, or from the same one when it is finished; records
  // handed over twice meanwhile are known to the node by their ids.
  private waiting = new Map<string, { r?: LevelRecord; seq: number; since: number }>()
  private held: { since: number; top: number } | null = null
  private wait(k: string, r: LevelRecord) {
    const had = this.waiting.get(k)
    // Copied: a record is a view into its whole file.
    const own = { ...r, key: r.key.slice(), value: r.value.slice() }
    this.waiting.set(k, { r: had?.r?.seq === r.seq ? had.r : own, seq: r.seq, since: had?.since ?? Date.now() })
    if (this.waiting.size > WAIT_MAX) this.waiting.delete(this.waiting.keys().next().value!)
  }
  private waitingState(): State['waiting'] { return [...this.waiting].map(([k, w]) => [k, w.seq, w.since]) }
  private async readNew(changedChats: Set<string>): Promise<number> {
    const cursor = this.state.cursor || 0
    const after = new Map<string, LevelRecord>()
    const before = JSON.stringify(this.waitingState())
    for (const [k, w] of this.waiting) if (Date.now() - w.since > WAIT_MS) this.waiting.delete(k)
    const missed = await this.scan((store, r) => {
      if (store !== 'message') { if (this.noteName(store, r) && store === 'chat') changedChats.add(normJid(this.keyOf(r))); return }
      if (r.seq <= cursor && !this.waiting.size) return
      const k = hexKey(r.key)
      if (r.seq <= cursor && !(this.waiting.has(k) && r.seq >= this.waiting.get(k)!.seq)) return
      const had = after.get(k)
      if (!had || r.seq > had.seq) after.set(k, r)
    }, true)
    for (const [k, w] of this.waiting) if (w.r && !((after.get(k)?.seq ?? -1) >= w.seq)) after.set(k, w.r)
    if (missed.length) {
      this.held ??= { since: Date.now(), top: cursor }
      if (Date.now() - this.held.since > HOLD_MS) { for (const m of missed) this.broken.add(m); missed.length = 0 }
    }
    const ending = !!this.held && !missed.length
    if (!after.size && !ending) return 0
    let top = cursor
    let topTs = this.state.cursorTs || 0
    const fresh: Slim[] = []
    const removed: string[] = []
    const waited = new Map(this.waiting)
    for (const [k, r] of after) {
      if (this.due()) await this.rest()
      top = Math.max(top, r.seq)
      if (!r.live) this.waiting.delete(k)
      if (!r.live) { const k = parseMsgKey(this.keyOf(r)); if (k) removed.push(`wa:${k.stanza}`); continue }
      let v: Slim | null = null
      try { v = this.slim(this.decode(r)); this.waiting.delete(k) } catch { this.wait(k, r) }
      if (!v) continue
      if (v.type === 'revoked') { const k = parseMsgKey(v.id); if (k) removed.push(`wa:${k.stanza}`); continue }
      fresh.push(v)
    }
    fresh.sort((a, b) => a.t - b.t)
    const messages: BridgedMessage[] = []
    for (const v of fresh) {
      if (this.due()) await this.rest()
      const m = this.toBridged(v, v.t < (this.state.cursorTs || 0) - 600)
      if (m) messages.push(m)
      topTs = Math.max(topTs, v.t)
    }
    // In parts, like an import: what is handed over is written in one go.
    const size = Math.max(1, this.opts.batch ?? BATCH)
    for (let i = 0; i < messages.length || (i === 0 && removed.length); i += size) {
      if (i) await this.rest()
      const last = i + size >= messages.length
      if (!this.deliver({ network: 'whatsapp', messages: messages.slice(i, i + size), ...(last && removed.length ? { removed } : {}) })) { this.waiting = waited; this.retry = true; this.files.clear(); return 0 }
    }
    const waiting = this.waitingState()
    if (this.held) { this.held.top = Math.max(this.held.top, top); top = missed.length ? cursor : this.held.top }
    if (!missed.length) this.held = null
    if (top !== cursor || topTs !== this.state.cursorTs || JSON.stringify(waiting) !== before) this.saveState({ cursor: top, cursorTs: topTs, waiting })
    return messages.filter((m) => !m.history).length
  }

  // WhatsApp's own unread counts and archive flags: all of them after an
  // import or a start, then those of chats whose record changed.
  private chatsSent = false
  private syncChats(changed: Set<string> | null) {
    const all = !changed || !this.chatsSent
    const chats: BridgedChatState[] = []
    for (const [jid, c] of this.names.chat) {
      if (c.gone || !(isDm(jid) || isGroup(jid)) || (!all && !changed!.has(jid))) continue
      const n = c.unread || 0
      chats.push({ id: `wa:${jid}`, unread: n < 0 ? 1 : n, archived: !!c.archive })
    }
    if (chats.length && !this.deliver({ network: 'whatsapp', messages: [], chats })) { this.retry = true; return }
    this.chatsSent = true
  }

  // ── Lifecycle and the Bridge contract ──────────────────────────────────
  // Running only once the person has connected it: connecting takes the key,
  // which restarts their WhatsApp, so it never happens by itself.
  start() {
    this.stopped = false
    if (this.state.enabled && this.key) this.run()
  }
  private run() {
    if (this.timer) return
    this.waiting = new Map((this.state.waiting || []).map(([k, seq, since]) => [k, { seq, since }]))
    this.held = null
    // Read by an older version, which could pass a message it couldn't read: everything once
    // more. The node knows what it has by id, so only what is missing comes in, as history.
    if (typeof this.state.cursor === 'number' && !this.state.checked && !this.state.pending) this.saveState({ pending: { days: this.bounds().days } })
    this.timer = setInterval(() => void this.poll(), this.opts.pollMs ?? 2000)
    ;(this.timer as { unref?: () => void }).unref?.()
    queueMicrotask(() => void this.poll(true))
  }
  async stop() {
    this.stopped = true
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    await this.running?.catch(() => {})
  }

  // Connect: take the key (from `capture`, a file `waffles whatsapp unlock`
  // wrote, or from the app itself), keep the one that decrypts this store, and
  // read. Asked again while connected, it takes the key afresh (after WhatsApp
  // was linked again on this computer, the old one no longer fits).
  async link(opts?: { capture?: string }) {
    const linked = this.st.status === 'linked'
    if (linked && !opts?.capture) { this.run(); return { status: 'linked', account: this.st.account ?? null } }
    try {
      await this.alone(() => this.open())
      let capture: unknown
      if (opts?.capture) {
        try { capture = JSON.parse(readFileSync(opts.capture, 'utf8')) } catch (e) { throw new BridgeError('wa_capture_unreadable', `Can't read the key capture (${(e as Error).message}).`) } finally { rmSync(opts.capture, { force: true }) }
      } else capture = await (this.opts.takeKey || this.takeFromApp)()
      await this.running?.catch(() => {})
      const key = pickKey(candidateKeys(capture), await this.alone(() => this.samples()))
      if (!key) throw new BridgeError('wa_key_not_found', `The key taken from ${this.app} doesn't decrypt its messages. Try connecting again.`)
      writeKey(this.dir, key)
      this.key = key
    } catch (e) {
      // Nothing to read until the person signs in on it: open it for them.
      if (/^wa_not_(signed_in|installed)$/.test((e as { code?: string }).code || '')) await this.openApp()
      const err = e instanceof BridgeError ? e : new BridgeError((e as { code?: string }).code || 'wa_link_failed', (e as Error).message)
      if (!linked) this.st = { ...this.st, error: { code: err.code, message: err.message } }
      throw err
    }
    const account = this.readAccount()
    // Everything again with the new key; `fill` puts the words on messages handed over under an older one.
    this.saveState({ enabled: true, account, ...(typeof this.state.cursor === 'number' ? { pending: { days: this.bounds().days, fill: true } } : {}) })
    this.files.clear()
    this.setStatus({ status: 'linked', account, connected: true, error: null })
    this.run()
    void this.poll(true)
    return { status: 'linked', account, warning: this.st.stalled?.message || TEXT_NOTE }
  }

  private async openApp() {
    if (process.env.WAFFLES_WA_TAKE_KEY === 'off' || this.opts.takeKey) return
    const { openWhatsApp } = await import('./whatsapp-unlock')
    await openWhatsApp()
  }
  // WhatsApp couldn't be restarted the ordinary way: said in the window until it has been.
  private portLeft(port: number) {
    this.setStatus({ stalled: { code: 'wa_port_open', message: 'Quit WhatsApp and open it again: until then, other programs on this computer could control it.' } })
    const timer = setInterval(async () => {
      if (await (await import('./whatsapp-unlock')).portAnswers(port)) return
      clearInterval(timer)
      this.setStatus({ stalled: null })
    }, this.opts.pollMs ?? 5_000)
    ;(timer as { unref?: () => void }).unref?.()
  }
  private takeFromApp = async (): Promise<Capture> => {
    // Tests never touch a real WhatsApp (test/setup.ts).
    if (process.env.WAFFLES_WA_TAKE_KEY === 'off') throw new BridgeError(NEEDS_KEY, `${this.app} needs to be restarted once to read its messages, and that is switched off here.`)
    const { unlock } = await import('./whatsapp-unlock')
    return unlock({ log: this.log, left: (port) => this.portLeft(port) })
  }

  // A few encrypted message bodies to check a key against. The app may just
  // have been restarted (that is how the key is taken) with its files in flux
  // for a moment, so look again for a little while.
  private async samples(): Promise<Opaque[]> {
    const out: Opaque[] = []
    for (let tries = 0; ; tries++) {
      const had = this.files
      try {
        this.model = 0
        await this.open()
        await this.scan((store, r) => {
          if (store !== 'message' || !r.live || out.length >= 24) return
          try { const o = opaqueOf(this.decode(r)); if (o) out.push(o) } catch {}
        }, false)
      } catch (e) { if (tries >= 40) throw e } finally { this.files = had }
      if (out.length) return out
      if (tries >= 40) throw new BridgeError('wa_no_messages', `${this.app} has no messages stored yet, so there is nothing to check its key against. Open it, let it load your chats, then connect again.`)
      await Bun.sleep(this.opts.pollMs ?? 500)
    }
  }

  async unlink() {
    await this.stop()
    this.stopped = false
    rmSync(this.stateFile, { force: true })
    dropKey(this.dir)
    this.key = null
    this.state = {}
    this.saveState({ enabled: false })
    this.model = 0
    this.files.clear()
    this.lastStamp = ''
    this.chatsSent = false
    this.setStatus({ status: 'unlinked', account: null, connected: false, error: null, importing: null, reason: 'unlinked' })
  }

  async reimport(o: { days?: number | null } = {}) {
    if (this.st.status !== 'linked') throw new BridgeError('not_linked', "WhatsApp isn't connected on this computer.")
    const days = o.days === undefined ? this.bounds().days : o.days === null ? 0 : Math.max(0, Math.floor(Number(o.days) || 0))
    while (this.running) await this.running.catch(() => {})
    this.saveState({ pending: { days } })
    // How many: what the import will hand over, counted the same way (it reads every file).
    let total = 0
    const count = async () => {
      await this.open()
      const since = days ? Date.now() / 1000 - days * 86400 : 0
      const latest = new Map<string, { seq: number; v: Slim | null }>()
      await this.scan((store, r) => {
        if (store !== 'message') return void this.noteName(store, r)
        const k = hexKey(r.key)
        if ((latest.get(k)?.seq ?? -1) >= r.seq) return
        let v: Slim | null = null
        if (r.live) try { v = this.slim(this.decode(r)) } catch {}
        latest.set(k, { seq: r.seq, v })
      }, false)
      for (const x of latest.values()) if (x.v && x.v.t >= since && this.toBridged(x.v, true)) total++
    }
    await this.alone(count).catch(() => {})
    void this.poll(true)
    return { total }
  }
}

export function whatsappWindowsBridge(opts: WhatsAppWindowsOptions): WhatsAppWindowsBridge {
  return new WhatsAppWindowsBridge(opts)
}
