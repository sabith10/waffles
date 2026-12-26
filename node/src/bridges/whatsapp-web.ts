// The local WhatsApp bridge for Firefox: WhatsApp Web's own IndexedDB, WITH
// message text.
//
// WhatsApp Web (web.whatsapp.com) keeps every message in Firefox's IndexedDB,
// under the profile's storage/default/https+++web.whatsapp.com/idb. Each
// message row keeps who wrote what kind of message, when and in which chat in
// plain fields; the words themselves are in `msgRowOpaqueData`, encrypted at
// rest (AES-CBC) with a key the browser derives and never writes to disk in
// usable form.
//
// A small companion Firefox add-on captures the AES key
// once from the owner's own signed-in session (it hooks Web Crypto in the page
// and exports the derived key); the owner saves a capture file, which this
// bridge imports once into bridges/whatsapp-web/key.json. From then on the
// whole local history decrypts offline — no live session, no QR, nothing sent
// anywhere. The key stays valid until the device is unlinked in WhatsApp.
//
// Reading only. SQLite files are opened read-only; a cursor on the message
// store's SQLite rowid (bridges/whatsapp-web/state.json) says what has been
// handed over. Message ids are `wa:<stanza id>` and chat ids `wa:<jid>`, as
// the other WhatsApp bridges write them.

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { decodeStructuredClone, defaultFirefoxWaStore, FirefoxWaIdb, type MsgRowOpaque, type WaStore } from '../lib/firefox-idb'
import { FirefoxWaMedia } from '../lib/firefox-cache'
import { pictureMime } from '../lib/picture'
import { decryptOpaque, looksLikeProto, messageText } from '../lib/wa-ear'
import { thumbOf } from '../lib/wa-key'
import { parseExport, type ArchiveMessage } from '../lib/wa-archive'
import { writePrivate } from '../paths'
import type { ChatInfo } from './choice'
import type { Bridge, BridgeBatch, BridgedChatState, BridgedMessage, BridgedPerson, BridgedPhoto, BridgedReactions, BridgeStatus } from './types'
import { normJid, parseMsgKey } from './whatsapp-windows'

export const WA_WEB_NOTE = 'WhatsApp Web in Firefox, with message text: decrypted locally with a key captured once from your own session. Read-only.'
export const NEEDS_KEY = 'wa_web_needs_key'

// What each message kind is called when there is no text (media/system). 'chat'
// and 'extended_text' carry words; the rest show their kind, with any caption.
const KINDS: Record<string, string> = {
  chat: '', extended_text: '', image: 'Photo', video: 'Video', ptt: 'Voice message', audio: 'Audio',
  document: 'Document', sticker: 'Sticker', vcard: 'Contact', multi_vcard: 'Contacts', location: 'Location',
  poll_creation: 'Poll', event_creation: 'Event', gif: 'GIF',
}

const str = (v: unknown) => (typeof v === 'string' ? v.replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '').trim() : '')
const jidOf = (v: unknown): string => (typeof v === 'string' ? v : v && typeof v === 'object' && typeof (v as any)._serialized === 'string' ? (v as any)._serialized : '')
const isDm = (jid: string) => /@(s\.whatsapp\.net|lid)$/.test(jid)
const isGroup = (jid: string) => /@g\.us$/.test(jid)
const phoneOfJid = (jid: string) => (/^\d+@s\.whatsapp\.net$/.test(jid) ? jid.split('@')[0] : '')

class BridgeError extends Error { constructor(public code: string, message: string) { super(message) } }

// `cursor` is the highest WhatsApp `rowId` handed over (Firefox's object_data
// has no SQLite rowid to follow); `cursorTs` the newest message time (s).
// `symbols`: messages with no letter or number in them ("😂") have been handed over; they once came as "[Message]".
type State = { symbols?: boolean; enabled?: boolean; cursor?: number; cursorTs?: number; imported?: { at: number; messages: number; chats: number }; account?: string | null }
type KeyFile = { key: string; bits: number; importedAt: number }
type Named = { name?: string; shortName?: string; pushname?: string; verifiedName?: string; displayNameLID?: string; phoneNumber?: string; subject?: string; unread?: number; archive?: boolean }

export type WhatsAppWebOptions = {
  home: string
  log?: (...a: unknown[]) => void
  dataDir?: string // the Firefox https+++web.whatsapp.com storage dir (tests: a fixture)
  pollMs?: number
  batch?: number
}

// ── Key store ────────────────────────────────────────────────────────────────
// A capture file (from the add-on) holds candidate AES keys; the working one is
// whichever decrypts the message store. Found once, kept in key.json.
export function pickWorkingKey(capture: unknown, idb: FirefoxWaIdb): { key: Buffer; bits: number } | null {
  const cap = capture as { derivedAesCbc?: { key: string }[]; rawImport?: { key: string }[] }
  const cands: Buffer[] = []
  for (const x of [...(cap.derivedAesCbc || []), ...(cap.rawImport || [])]) {
    try { const b = Buffer.from(x.key, 'base64'); if (b.length === 16 || b.length === 32) cands.push(b) } catch {}
  }
  const samples: MsgRowOpaque[] = []
  for (const r of idb.records('message')) {
    const op = (r.value as any)?.msgRowOpaqueData as MsgRowOpaque | undefined
    if (op && Buffer.isBuffer(op._data) && Buffer.isBuffer(op.iv)) samples.push(op)
    if (samples.length >= 12) break
  }
  for (const key of cands) {
    let good = 0
    for (const op of samples) { const pt = decryptOpaque(key, op); if (pt && (looksLikeProto(pt) || messageText(pt).length > 0)) good++ }
    if (good >= 2) return { key, bits: key.length * 8 }
  }
  return null
}

export class WhatsAppWebBridge implements Bridge {
  readonly network = 'whatsapp' as const
  readonly source = 'personal' as const
  private dir: string
  private stateFile: string
  private keyFile: string
  private storeDir: string | null
  private log: (...a: unknown[]) => void
  private st: BridgeStatus
  private state: State
  private key: Buffer | null = null
  private batchFns = new Set<(b: BridgeBatch) => boolean | void>()
  private msgFns = new Set<(m: BridgedMessage) => void>()
  private statusFns = new Set<(s: BridgeStatus) => void>()
  private timer: ReturnType<typeof setInterval> | null = null
  private running: Promise<number> | null = null
  private stopped = false
  private retry = false
  private names = { contact: new Map<string, Named>(), 'group-metadata': new Map<string, Named>(), chat: new Map<string, Named>() }
  private chatsSent = false
  private reactionsSent = new Map<string, string>() // message → its reactions as last handed over

  constructor(private opts: WhatsAppWebOptions) {
    this.dir = join(opts.home, 'bridges', 'whatsapp-web')
    this.stateFile = join(this.dir, 'state.json')
    this.keyFile = join(this.dir, 'key.json')
    this.storeDir = opts.dataDir || defaultFirefoxWaStore()
    this.log = opts.log || (() => {})
    this.state = this.readState()
    this.key = this.readKey()
    this.st = {
      network: 'whatsapp', mode: 'local', readOnly: true, activityOnly: false, via: 'firefox', note: WA_WEB_NOTE,
      status: this.state.enabled ? 'linked' : 'unlinked', account: this.state.account ?? null, accountName: null, connected: false,
    }
  }

  // ── State & key files ──────────────────────────────────────────────────────
  private readState(): State { try { const s = JSON.parse(readFileSync(this.stateFile, 'utf8')); return s && typeof s === 'object' ? s : {} } catch { return {} } }
  private saveState(patch: State) {
    this.state = { ...this.state, ...patch }
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    const tmp = `${this.stateFile}.tmp`; writePrivate(tmp, JSON.stringify(this.state)); renameSync(tmp, this.stateFile)
  }
  private readKey(): Buffer | null {
    try { const k = JSON.parse(readFileSync(this.keyFile, 'utf8')) as KeyFile; const b = Buffer.from(k.key, 'base64'); return b.length === 16 || b.length === 32 ? b : null } catch { return null }
  }
  private writeKey(key: Buffer) {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    const tmp = `${this.keyFile}.tmp`
    writePrivate(tmp, JSON.stringify({ key: key.toString('base64'), bits: key.length * 8, importedAt: Date.now() } satisfies KeyFile))
    renameSync(tmp, this.keyFile)
    this.key = key
  }

  // Import a capture file (the add-on's waffles-wa-capture.json): find the
  // working key against the real store and keep it. Returns the key size.
  importCapture(capturePath: string): { bits: number } {
    const idb = this.open()
    let capture: unknown
    try { capture = JSON.parse(readFileSync(capturePath, 'utf8')) } catch (e) { throw new BridgeError('wa_web_capture_unreadable', `Can't read the capture file (${(e as Error).message}).`) }
    const found = pickWorkingKey(capture, idb)
    if (!found) throw new BridgeError('wa_web_key_not_found', 'None of the captured keys decrypted your messages. Re-run the capture on a loaded WhatsApp Web session (sign in fresh if needed) and try again.')
    this.writeKey(found.key)
    return { bits: found.bits }
  }

  // ── Status ──────────────────────────────────────────────────────────────────
  current(): BridgeStatus {
    return { ...this.st, photos: true, available: !!this.storeDir && existsSync(join(this.storeDir, 'idb')), problem: this.st.error?.code ?? null, import: this.st.importing ?? null, ...(this.state.imported ? { imported: this.state.imported } : {}) }
  }
  async status() { return this.current() }
  private setStatus(patch: Partial<BridgeStatus>) {
    const prev = this.st
    this.st = { ...prev, ...patch }
    if (prev.status !== this.st.status || prev.connected !== this.st.connected || (prev.error?.code || '') !== (this.st.error?.code || '') || !!prev.importing !== !!this.st.importing || prev.account !== this.st.account) {
      const out = this.current(); for (const fn of this.statusFns) try { fn(out) } catch (e) { this.log('whatsapp-web status listener:', e) }
    }
  }
  onStatus(fn: (s: BridgeStatus) => void) { this.statusFns.add(fn); return () => { this.statusFns.delete(fn) } }
  onMessage(fn: (m: BridgedMessage) => void) { this.msgFns.add(fn); return () => { this.msgFns.delete(fn) } }
  onBatch(fn: (b: BridgeBatch) => boolean | void) { this.batchFns.add(fn); return () => { this.batchFns.delete(fn) } }

  private deliver(b: BridgeBatch): boolean {
    b.ownsUnread = true
    for (const fn of this.batchFns) { try { if (fn(b) === false) return false } catch (e) { this.log('whatsapp-web batch listener:', (e as Error).message); return false } }
    for (const m of b.messages) for (const fn of this.msgFns) try { fn(m) } catch {}
    return true
  }

  // ── Store ────────────────────────────────────────────────────────────────────
  private idb: FirefoxWaIdb | null = null
  private open(): FirefoxWaIdb {
    if (this.idb) return this.idb
    if (!this.storeDir || !existsSync(join(this.storeDir, 'idb'))) throw new BridgeError('wa_web_not_found', "No WhatsApp Web data in Firefox on this computer. Open web.whatsapp.com in Firefox, sign in, then try again.")
    let idb: FirefoxWaIdb
    try { idb = FirefoxWaIdb.open(this.storeDir) } catch (e) { throw new BridgeError('wa_web_db_unreadable', `Can't read Firefox's WhatsApp Web files (${(e as Error).message}).`) }
    if (!idb.hasModelStorage()) throw new BridgeError('wa_web_not_signed_in', "WhatsApp Web hasn't stored any chats in Firefox yet. Open it, sign in, then try again.")
    this.idb = idb
    return idb
  }

  // ── Names ────────────────────────────────────────────────────────────────────
  private loadNames(idb: FirefoxWaIdb) {
    for (const store of ['contact', 'group-metadata', 'chat'] as WaStore[]) {
      const map = this.names[store as keyof typeof this.names]; map.clear()
      try {
        for (const r of idb.records(store)) {
          const v = r.value as any; const jid = normJid(jidOf(v?.id) || keyString(r.key))
          if (!jid) continue
          map.set(jid, {
            name: pick(v, 'name'), shortName: pick(v, 'shortName'), pushname: pick(v, 'pushname'), verifiedName: pick(v, 'verifiedName'),
            displayNameLID: pick(v, 'displayNameLID'), phoneNumber: pick(v, 'phoneNumber') || jidOf(v?.phoneNumber) || undefined, subject: pick(v, 'subject'),
            unread: typeof v?.unreadCount === 'number' ? v.unreadCount : 0, archive: !!v?.archive,
          })
        }
      } catch {}
    }
  }
  private phoneOf(jid: string): string {
    const direct = phoneOfJid(jid); if (direct) return direct
    const pn = this.names.contact.get(jid)?.phoneNumber
    return pn ? (/^(\d{6,})/.exec(pn.replace(/^\+/, ''))?.[1] || '') : ''
  }
  private nameOf(jid: string): string {
    const c = this.names.contact.get(jid)
    return str(c?.name) || str(c?.shortName) || str(c?.pushname) || str(c?.verifiedName) || str(c?.displayNameLID) || ''
  }
  private person(jid: string): BridgedPerson {
    const phone = this.phoneOf(jid)
    return { id: `wa:${jid}`, name: this.nameOf(jid) || (phone ? `+${phone}` : 'Someone'), handle: phone ? `+${phone}` : undefined }
  }
  private titleOf(jid: string): string {
    if (isGroup(jid)) return str(this.names['group-metadata'].get(jid)?.subject) || str(this.names.chat.get(jid)?.name) || 'WhatsApp group'
    const p = this.person(jid); return p.name === 'Someone' ? 'WhatsApp' : p.name
  }

  // ── Record → message ──────────────────────────────────────────────────────────
  private toBridged(v: any, history: boolean): BridgedMessage | null {
    const key = parseMsgKey(String(v?.id || ''))
    if (!key || typeof v?.t !== 'number' || !(String(v.type) in KINDS)) return null
    const chat = normJid(key.chat)
    if (!isDm(chat) && !isGroup(chat)) return null
    const group = isGroup(chat)
    let sender: BridgedPerson | undefined
    if (!key.fromMe) {
      const who = normJid(group ? (key.participant || jidOf(v.author) || '') : chat)
      sender = who ? this.person(who) : { id: `wa:${chat}/unknown`, name: 'Someone' }
    }
    return {
      network: 'whatsapp',
      chat: { id: `wa:${chat}`, kind: group ? 'group' : 'dm', title: this.titleOf(chat), members: group ? (sender ? [sender] : []) : [this.person(chat)] },
      id: `wa:${key.stanza}`,
      from: sender ? sender.id : '',
      fromMe: key.fromMe,
      ...(sender ? { sender } : {}),
      ts: Math.round(v.t * 1000),
      text: this.textOf(v),
      ...(typeof v.quotedStanzaID === 'string' && v.quotedStanzaID ? { replyTo: `wa:${v.quotedStanzaID}` } : {}),
      ...(history ? { history: true } : {}),
    }
  }
  // The words: decrypt the opaque body and pull its text. Media/system rows show
  // their kind, with any caption. Without the key, every row is its kind only.
  private textOf(v: any): string {
    const label = KINDS[String(v.type)]
    let body = ''
    const op = v?.msgRowOpaqueData as MsgRowOpaque | undefined
    if (this.key && op && Buffer.isBuffer(op._data) && Buffer.isBuffer(op.iv)) {
      const pt = decryptOpaque(this.key, op); if (pt) body = messageText(pt)
    }
    if (label === '') return body || '[Message]'
    return body ? `[${label}] ${body}` : `[${label}]`
  }

  // ── Following the store ────────────────────────────────────────────────────────
  poll(force = false): Promise<number> {
    if (this.running) return this.running
    const run = this.look(force).finally(() => { this.running = null }); this.running = run; return run
  }
  private lastStamp = ''
  private async look(force: boolean): Promise<number> {
    if (this.st.status !== 'linked' || this.stopped) return 0
    if (!this.deliver({ network: 'whatsapp', messages: [] })) { this.retry = true; this.setStatus({ waiting: 'The node is not taking messages yet.' }); return 0 }
    let n = 0
    try {
      const idb = this.open()
      const needsImport = typeof this.state.cursor !== 'number'
      const stamp = idb.stamp()
      if (stamp && stamp === this.lastStamp && !force && !this.retry && !needsImport) return 0
      this.retry = false
      this.loadNames(idb)
      const changed = new Set<string>()
      n = needsImport ? await this.importHistory(idb, changed) : this.readNew(idb, changed)
      if (!this.retry && !this.state.symbols) this.sendSymbols(idb)
      if (!this.retry) this.syncReactions(idb)
      if (!this.retry) { this.syncChats(needsImport ? null : changed); this.lastStamp = stamp }
      if (!this.st.connected || this.st.error || this.st.waiting) this.setStatus({ connected: true, error: null, waiting: null })
    } catch (e) {
      const err = e instanceof BridgeError ? e : new BridgeError('wa_web_read_failed', (e as Error).message)
      if (this.st.error?.code !== err.code) this.log(`whatsapp-web: ${err.code}: ${err.message}`)
      this.idb = null
      this.setStatus({ connected: false, error: { code: err.code, message: err.message } })
    }
    return n
  }

  private async importHistory(idb: FirefoxWaIdb, _changed: Set<string>): Promise<number> {
    let top = 0, topTs = 0
    const messages: BridgedMessage[] = []
    for (const r of idb.records('message')) {
      const v = r.value as any; if (!v?.id) continue
      if (typeof v.rowId === 'number') top = Math.max(top, v.rowId)
      const m = this.toBridged(v, true); if (m) { messages.push(m); topTs = Math.max(topTs, v.t) }
    }
    messages.sort((a, b) => a.ts - b.ts)
    const chats = new Set(messages.map((m) => m.chat.id)).size
    this.log(`whatsapp-web: first import: ${messages.length} messages from ${chats} chats (with text)`)
    const size = Math.max(1, this.opts.batch ?? 1000)
    this.setStatus({ importing: { done: 0, total: messages.length } })
    for (let i = 0; i < messages.length; i += size) {
      if (this.stopped) return i
      if (!this.deliver({ network: 'whatsapp', messages: messages.slice(i, i + size), history: true })) { this.retry = true; this.setStatus({ importing: null }); return i }
      this.st.importing = { done: Math.min(i + size, messages.length), total: messages.length }
      await Bun.sleep(5)
    }
    this.saveState({ cursor: top, cursorTs: topTs, imported: { at: Date.now(), messages: messages.length, chats }, account: this.state.account ?? null })
    this.setStatus({ importing: null })
    return messages.length
  }

  private readNew(idb: FirefoxWaIdb, changed: Set<string>): number {
    const cursor = this.state.cursor || 0
    const fresh: any[] = []
    let top = cursor, topTs = this.state.cursorTs || 0
    // No SQL cursor on a WITHOUT ROWID table: scan and keep rows whose WhatsApp
    // rowId is past what we handed over. (The file-stamp gate keeps this rare.)
    for (const r of idb.records('message')) {
      const v = r.value as any; if (typeof v?.rowId !== 'number') continue
      top = Math.max(top, v.rowId)
      if (v.rowId > cursor && v?.id) fresh.push(v)
    }
    if (!fresh.length) { if (top !== cursor) this.saveState({ cursor: top }); return 0 }
    fresh.sort((a, b) => (a.t || 0) - (b.t || 0))
    const messages: BridgedMessage[] = []
    const removed: string[] = []
    for (const v of fresh) {
      if (v.type === 'revoked') { const k = parseMsgKey(String(v.id)); if (k) removed.push(`wa:${k.stanza}`); continue }
      const m = this.toBridged(v, (v.t || 0) < (this.state.cursorTs || 0) - 600)
      if (m) { messages.push(m); if (!m.chat.id.endsWith('/unknown')) changed.add(m.chat.id.slice(3)) }
      topTs = Math.max(topTs, v.t || 0)
    }
    if ((messages.length || removed.length) && !this.deliver({ network: 'whatsapp', messages, ...(removed.length ? { removed } : {}) })) { this.retry = true; return 0 }
    this.saveState({ cursor: top, cursorTs: topTs })
    return messages.filter((m) => !m.history).length
  }

  // Once, for a store read before these were understood: the node puts the words in where it has "[Message]".
  private sendSymbols(idb: FirefoxWaIdb) {
    const messages: BridgedMessage[] = []
    for (const r of idb.records('message')) {
      const v = r.value as any
      if (v?.type !== 'chat' && v?.type !== 'extended_text') continue
      const m = this.toBridged(v, true)
      if (m?.text && m.text !== '[Message]' && !/[\p{L}\p{N}]/u.test(m.text)) messages.push(m)
    }
    if (messages.length && !this.deliver({ network: 'whatsapp', messages, history: true })) { this.retry = true; return }
    this.saveState({ symbols: true })
  }

  // Each reaction is a record of its own: who, to which message, and the emoji ('' once taken back).
  private syncReactions(idb: FirefoxWaIdb) {
    const now = new Map<string, BridgedReactions>()
    const rows = [...idb.records('reactions')].map((r) => r.value as any).sort((a, b) => (a?.timestamp || 0) - (b?.timestamp || 0))
    for (const v of rows) {
      const to = parseMsgKey(jidOf(v?.parentMsgKey)), own = parseMsgKey(jidOf(v?.msgKey))
      const who = normJid(jidOf(v?.senderUserJid))
      if (!to || !who || typeof v.reactionText !== 'string') continue
      const jid = normJid(to.chat)
      if (!isDm(jid) && !isGroup(jid)) continue
      const chat = `wa:${jid}`, id = `wa:${to.stanza}`, at = `${chat} ${id}`
      let r = now.get(at)
      if (!r) now.set(at, (r = { chat, id, by: {}, people: [] }))
      const person = own?.fromMe ? null : this.person(who)
      const from = person?.id ?? ''
      // One reaction each: a later one replaces it.
      for (const e of Object.keys(r.by)) { r.by[e] = r.by[e].filter((x) => x !== from); if (!r.by[e].length) delete r.by[e] }
      if (!v.reactionText) continue
      ;(r.by[v.reactionText] ??= []).push(from)
      if (person && !r.people.some((p) => p.id === person.id)) r.people.push(person)
    }
    // Gone from the store altogether: nobody's any more.
    for (const [at, was] of this.reactionsSent) if (was !== '{}' && !now.has(at)) { const [chat, id] = at.split(' '); now.set(at, { chat, id, by: {}, people: [] }) }
    const changed = [...now].filter(([at, r]) => this.reactionsSent.get(at) !== JSON.stringify(r.by))
    for (let i = 0; i < changed.length; i += 1000) {
      const part = changed.slice(i, i + 1000)
      if (!this.deliver({ network: 'whatsapp', messages: [], reactions: part.map(([, r]) => r) })) { this.retry = true; return }
      for (const [at, r] of part) this.reactionsSent.set(at, JSON.stringify(r.by))
    }
  }

  // A photo or sticker in a message: the one Firefox still has from showing it, else the small preview in the message itself.
  async photo(m: { id: string; chatId: string }): Promise<BridgedPhoto | null> {
    if (this.st.status !== 'linked' || !this.storeDir) return null
    let v: any
    try {
      const idb = this.open(), jid = m.chatId.slice(3)
      // WhatsApp Web's own spelling of the chat, either way round (see normJid).
      const chats = [jid, jid.replace(/@s\.whatsapp\.net$/, '@c.us')].filter((x, i, a) => a.indexOf(x) === i)
      v = chats.flatMap((c) => ['false', 'true'].flatMap((mine) => idb.startingWith('message', `${mine}_${c}_${m.id.slice(3)}`))).find((x: any) => {
        const k = parseMsgKey(String(x?.id || ''))
        return k && `wa:${k.stanza}` === m.id && `wa:${normJid(k.chat)}` === m.chatId
      })
    } catch (e) { this.log('whatsapp-web: reading a photo:', (e as Error).message); return null }
    if ((v?.type !== 'image' && v?.type !== 'sticker') || v.isViewOnce) return null
    const full = typeof v.filehash === 'string' && v.filehash ? new FirefoxWaMedia(this.storeDir).find(v.filehash) : null
    if (full) return full
    const thumb = thumbOf(this.key, v)
    const mime = thumb && pictureMime(thumb)
    return mime ? { data: thumb, mime, preview: true } : null
  }

  private syncChats(changed: Set<string> | null) {
    const all = !changed || !this.chatsSent
    const chats: BridgedChatState[] = []
    for (const [jid, c] of this.names.chat) {
      if (!(isDm(jid) || isGroup(jid)) || (!all && !changed!.has(jid))) continue
      const n = c.unread || 0; chats.push({ id: `wa:${jid}`, unread: n < 0 ? 1 : n, archived: !!c.archive })
    }
    if (chats.length && !this.deliver({ network: 'whatsapp', messages: [], chats })) { this.retry = true; return }
    this.chatsSent = true
  }

  // ── History backfill from an exported chat ─────────────────────────────────
  // WhatsApp Web only syncs a recent window to the browser, so older history
  // comes from WhatsApp's own "Export chat" (.txt). Each file is one chat. We
  // map it to a live chat (explicit `chatId`, else a DM matched by the other
  // person's name), keep only messages OLDER than anything already in the live
  // store for that chat (so the live window and the archive never overlap), and
  // emit them as history with synthetic ids (the export has no stanza ids).
  async importArchive(
    entries: { path: string; chatId?: string; me?: string; dayFirst?: boolean }[],
    opts: { me?: string } = {},
  ): Promise<{ imported: number; chats: number; skipped: { path: string; reason: string }[] }> {
    const idb = this.open()
    this.loadNames(idb)
    const earliest = this.earliestLiveTs(idb) // jid → oldest live message time (s)
    const byName = this.jidsByName() // lowercased display name → jid (DMs/contacts)
    const skipped: { path: string; reason: string }[] = []
    const out: BridgedMessage[] = []
    const chatsHit = new Set<string>()
    for (const e of entries) {
      let text: string
      try { text = readFileSync(e.path, 'utf8') } catch (err) { skipped.push({ path: e.path, reason: `unreadable (${(err as Error).message})` }); continue }
      const me = e.me ?? opts.me
      const { messages, senders } = parseExport(text, { me, dayFirst: e.dayFirst })
      if (!messages.length) { skipped.push({ path: e.path, reason: 'no messages parsed' }); continue }
      // Resolve which live chat this file is.
      let chat = e.chatId ? normJid(e.chatId.replace(/^wa:/, '')) : ''
      if (!chat) {
        const others = senders.filter((s) => !me || s.toLowerCase() !== me.toLowerCase())
        if (others.length === 1 && byName.has(others[0].toLowerCase())) chat = byName.get(others[0].toLowerCase())!
      }
      if (!chat || !(isDm(chat) || isGroup(chat))) {
        skipped.push({ path: e.path, reason: 'could not match a chat — pass chatId (wa:<jid>)' }); continue
      }
      const bound = (earliest.get(chat) ?? Infinity) * 1000 // ms; keep strictly older
      let idx = 0, lastTs = -1
      for (const am of messages.sort((a, b) => a.ts - b.ts)) {
        if (am.ts >= bound) continue
        idx = am.ts === lastTs ? idx + 1 : 0; lastTs = am.ts
        out.push(this.archiveMessage(chat, am, idx))
        chatsHit.add(chat)
      }
    }
    if (!out.length) { this.log('whatsapp-web: archive import: nothing to add (all newer than the live store, or no chat matched)'); return { imported: 0, chats: 0, skipped } }
    out.sort((a, b) => a.ts - b.ts)
    const size = Math.max(1, this.opts.batch ?? 1000)
    this.log(`whatsapp-web: archive import: ${out.length} messages across ${chatsHit.size} chats (history)`)
    for (let i = 0; i < out.length; i += size) {
      if (!this.deliver({ network: 'whatsapp', messages: out.slice(i, i + size), history: true })) { this.retry = true; break }
    }
    return { imported: out.length, chats: chatsHit.size, skipped }
  }

  // Oldest live message time (seconds) per chat jid, for the overlap bound.
  private earliestLiveTs(idb: FirefoxWaIdb): Map<string, number> {
    const min = new Map<string, number>()
    for (const r of idb.records('message')) {
      const v = r.value as any; if (typeof v?.t !== 'number' || !v?.id) continue
      const k = parseMsgKey(String(v.id)); if (!k) continue
      const jid = normJid(k.chat); const cur = min.get(jid)
      if (cur === undefined || v.t < cur) min.set(jid, v.t)
    }
    return min
  }
  // Display name (lowercased) → jid, from contacts and DM chats, for matching an
  // export file to a live chat by the other person's name.
  private jidsByName(): Map<string, string> {
    const m = new Map<string, string>()
    for (const jid of this.names.contact.keys()) { if (!isDm(jid)) continue; const n = this.nameOf(jid).toLowerCase(); if (n && !m.has(n)) m.set(n, jid) }
    for (const [jid, c] of this.names.chat) { if (!isDm(jid)) continue; const n = (str(c.name) || this.titleOf(jid)).toLowerCase(); if (n && !m.has(n)) m.set(n, jid) }
    return m
  }
  private jidByName(name: string): string {
    const n = name.trim().toLowerCase(); if (!n) return ''
    for (const jid of this.names.contact.keys()) if (this.nameOf(jid).toLowerCase() === n) return jid
    return ''
  }
  private archiveMessage(chat: string, am: ArchiveMessage, idx: number): BridgedMessage {
    const group = isGroup(chat)
    let sender: BridgedPerson | undefined
    if (!am.fromMe) {
      if (!group) sender = this.person(chat)
      else { const jid = this.jidByName(am.sender); sender = jid ? this.person(jid) : { id: `wa:arch:${am.sender.replace(/[^0-9A-Za-z]+/g, '-').toLowerCase()}`, name: am.sender } }
    }
    return {
      network: 'whatsapp',
      chat: { id: `wa:${chat}`, kind: group ? 'group' : 'dm', title: this.titleOf(chat), members: group ? (sender ? [sender] : []) : [this.person(chat)] },
      id: `wa:arch:${chat}:${am.ts}${idx ? `:${idx}` : ''}`,
      from: sender ? sender.id : '',
      fromMe: am.fromMe,
      ...(sender ? { sender } : {}),
      ts: am.ts,
      text: am.media ? '[Media]' : am.text,
      history: true,
    }
  }

  // Every chat the picker can show (from the chat/contact/group stores).
  async chats(): Promise<ChatInfo[]> {
    try { const idb = this.open(); this.loadNames(idb) } catch { return [] }
    const out: ChatInfo[] = []
    for (const [jid, c] of this.names.chat) {
      if (!(isDm(jid) || isGroup(jid))) continue
      out.push({ id: `wa:${jid}`, kind: isGroup(jid) ? 'group' : 'dm', title: this.titleOf(jid), muted: false, archived: !!c.archive })
    }
    return out
  }

  // ── Lifecycle & contract ──────────────────────────────────────────────────────
  start() {
    this.stopped = false
    if (this.state.enabled) return this.run()
    if (this.state.enabled === undefined && this.key && this.storeDir && existsSync(join(this.storeDir, 'idb'))) this.link().catch((e) => this.log('whatsapp-web: not switched on:', (e as Error).message))
  }
  private run() {
    if (this.timer) return
    this.timer = setInterval(() => void this.poll(), this.opts.pollMs ?? 3000)
    ;(this.timer as { unref?: () => void }).unref?.()
    queueMicrotask(() => void this.poll(true))
  }
  async stop() { this.stopped = true; if (this.timer) clearInterval(this.timer); this.timer = null; await this.running?.catch(() => {}) }

  async link(opts?: { capture?: string }) {
    if (this.st.status === 'linked') { this.run(); return { status: 'linked', account: this.st.account ?? null } }
    this.open() // throws if the store isn't there
    if (opts?.capture) this.importCapture(opts.capture)
    if (!this.key) {
      // Allow a capture file dropped into the bridge dir.
      const drop = join(this.dir, 'capture.json')
      if (existsSync(drop)) this.importCapture(drop)
    }
    if (!this.key) {
      const err = new BridgeError(NEEDS_KEY, `WhatsApp Web in Firefox was found, but its messages need a one-time key. With the Waffles add-on in Firefox, open web.whatsapp.com, copy the capture, save it as ${join(this.dir, 'capture.json')}, then try again.`)
      this.st = { ...this.st, error: { code: err.code, message: err.message }, waiting: 'not captured yet' }
      throw err
    }
    this.saveState({ enabled: true })
    this.setStatus({ status: 'linked', connected: true, error: null, waiting: null })
    this.run()
    return { status: 'linked', account: this.st.account ?? null, warning: WA_WEB_NOTE }
  }

  async unlink() {
    await this.stop(); this.stopped = false
    rmSync(this.stateFile, { force: true })
    rmSync(this.keyFile, { force: true }); this.key = null // the key goes with the link
    this.state = {}; this.saveState({ enabled: false })
    this.idb = null; this.chatsSent = false; this.reactionsSent.clear()
    this.setStatus({ status: 'unlinked', account: null, connected: false, error: null, importing: null, reason: 'unlinked' })
  }
}

function pick(v: any, k: string): string | undefined { return typeof v?.[k] === 'string' ? v[k] : undefined }
// The primary key of an object_data row, decoded (WhatsApp uses string keys).
function keyString(key: Buffer): string {
  // Firefox IDB keys: 0x30 + the string bytes for a string key; fall back to raw.
  try { const asc = key.toString('latin1'); const m = /[0-9A-Za-z._@:+-]{4,}/.exec(asc); return m ? m[0] : '' } catch { return '' }
}

export function whatsappWebBridge(opts: WhatsAppWebOptions): WhatsAppWebBridge { return new WhatsAppWebBridge(opts) }

// Is this folder a Firefox WhatsApp Web store (has an idb/ with a model-storage db)?
export function isFirefoxWaStore(dir: string): boolean {
  try { if (!existsSync(join(dir, 'idb'))) return false; return FirefoxWaIdb.open(dir).hasModelStorage() } catch { return false }
}

// re-export so the registry can decode without importing the lib directly
export { decodeStructuredClone }
