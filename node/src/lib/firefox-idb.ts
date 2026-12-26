// Reading Firefox's IndexedDB, for the WhatsApp Web bridge (./bridges/whatsapp-web.ts).
//
// Firefox keeps each IndexedDB database in SQLite, under the profile:
//
//   <profile>/storage/default/https+++web.whatsapp.com/idb/
//     <hash>.sqlite        one per database; the `database` table names it
//     <hash>.files/        values too large to inline (referenced by file_ids)
//
// A database's `object_store` table lists its stores; `object_data` holds the
// records: `data` is the value, Snappy-compressed (raw block), encoding a
// SpiderMonkey *structured clone*. WhatsApp's `model-storage` database has the
// stores this bridge reads: `message`, `chat`, `contact`, `group-metadata`.
//
// This file does two things: open those SQLite files read-only and iterate a
// store's records, and decode the structured clone into a plain object. The
// structured-clone reader is empirical but complete for WhatsApp's records
// (strings, ints, doubles, booleans, null, nested objects/arrays, ArrayBuffers
// and typed arrays — the last two carry `msgRowOpaqueData` {_data, iv}).
//
// Reading only: files are opened read-only and never written.

import { Database } from 'bun:sqlite'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { snappyDecompress } from './snappy'

// ── SpiderMonkey structured clone ────────────────────────────────────────────
// Each 8-byte little-endian word is (data = low 32 bits, tag = high 32 bits).
// Words whose tag is at or below FLOAT_MAX are IEEE-754 doubles.
// The tags are SCTAG_* in Firefox's js/src/vm/StructuredClone.cpp.
const FLOAT_MAX = 0xfff00000
const TAG = {
  STRING: 0xffff0004,
  INT32: 0xffff0003,
  OBJECT: 0xffff0008,
  ARRAY: 0xffff0007,
  END: 0xffff0013, // end of an object's or array's entries
  NULL: 0xffff0000,
  UNDEFINED: 0xffff0001,
  BOOL: 0xffff0002,
  ARRAY_BUFFER: 0xffff001f,
  TYPED_ARRAY: 0xffff0020,
  SCALAR_0D: 0xffff000d, // a one-word scalar WhatsApp uses (kept as its data)
} as const

export class StructuredCloneError extends Error {}

// Decode one structured-clone value (the whole record is a single value).
export function decodeStructuredClone(buf: Buffer): unknown {
  let p = 0
  const u32 = (o: number) => buf.readUInt32LE(o)
  const word = () => { const data = u32(p), tag = u32(p + 4); p += 8; return { data, tag } }
  const align = (n: number) => { p += Math.ceil(n / 8) * 8 }
  const readString = (data: number): string => {
    const latin1 = !!(data & 0x80000000)
    const chars = data & 0x7fffffff
    const bytes = latin1 ? chars : chars * 2
    const s = latin1 ? buf.toString('latin1', p, p + chars) : buf.toString('utf16le', p, p + bytes)
    align(bytes)
    return s
  }
  const value = (w: { data: number; tag: number }): unknown => {
    if (w.tag <= FLOAT_MAX) return buf.readDoubleLE(p - 8) // the word itself is a double
    switch (w.tag) {
      case TAG.STRING: return readString(w.data)
      case TAG.INT32: return w.data | 0
      case TAG.OBJECT: return readObject()
      case TAG.ARRAY: return readArray()
      case TAG.BOOL: return !!w.data
      case TAG.NULL: return null
      case TAG.UNDEFINED: return undefined
      case TAG.SCALAR_0D: return w.data
      case TAG.ARRAY_BUFFER: {
        const n = Number(buf.readBigUInt64LE(p)); p += 8
        const b = Buffer.from(buf.subarray(p, p + n)); align(n)
        return b
      }
      case TAG.TYPED_ARRAY: {
        const len = Number(buf.readBigUInt64LE(p)); p += 8
        const inner = value(word()) // its backing ArrayBuffer
        const off = Number(buf.readBigUInt64LE(p)); p += 8
        return Buffer.isBuffer(inner) ? inner.subarray(off, off + len) : inner
      }
      default:
        // Unknown one-word scalar: skip it rather than desync. (WhatsApp's
        // records only reach here for tags with no payload.)
        return undefined
    }
  }
  const readObject = (): Record<string, unknown> => {
    const o: Record<string, unknown> = {}
    for (;;) {
      const k = word()
      if (k.tag === TAG.END) break
      if (k.tag !== TAG.STRING) break // desync guard; stop this object cleanly
      o[readString(k.data)] = value(word())
    }
    return o
  }
  const readArray = (): unknown[] => {
    const a: unknown[] = []
    for (;;) {
      const k = word()
      if (k.tag === TAG.END) break
      if (k.tag === TAG.INT32) a[k.data] = value(word())
      else if (k.tag === TAG.STRING) { const kk = readString(k.data); ;(a as any)[kk] = value(word()) }
      else break
    }
    return a
  }
  word() // skip the clone header
  return value(word())
}

// ── The store on disk ────────────────────────────────────────────────────────
// Where Firefox keeps WhatsApp Web's IndexedDB. WAFFLES_WA_WEB_DIR overrides
// (tests point it at a fixture; nowhere real). WAFFLES_FIREFOX_DIR is the folder
// of Firefox profiles to look in instead of the usual ones.
export function defaultFirefoxWaStore(env = process.env): string | null {
  if (env.WAFFLES_WA_WEB_DIR) return env.WAFFLES_WA_WEB_DIR
  const home = env.HOME || homedir()
  const roots = env.WAFFLES_FIREFOX_DIR ? [env.WAFFLES_FIREFOX_DIR] : [
    join(env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'Mozilla', 'Firefox', 'Profiles'), // Windows
    join(home, 'Library', 'Application Support', 'Firefox', 'Profiles'), // macOS
    join(home, '.mozilla', 'firefox'), // Linux
    join(home, 'snap', 'firefox', 'common', '.mozilla', 'firefox'), // Linux snap
  ]
  for (const root of roots) {
    let names: string[]
    try { names = readdirSync(root) } catch { continue }
    for (const p of names) {
      const dir = join(root, p, 'storage', 'default', 'https+++web.whatsapp.com')
      if (existsSync(join(dir, 'idb'))) return dir
    }
  }
  return null
}

export const WA_STORES = ['message', 'chat', 'contact', 'group-metadata', 'reactions'] as const
export type WaStore = (typeof WA_STORES)[number]

// Firefox's object_data is a WITHOUT ROWID table, so there is no SQLite rowid
// to follow. Each record carries its IDB primary key and decoded value; the
// WhatsApp bridge follows WhatsApp's own `rowId` field for new messages.
export type IdbRecord = { key: Buffer; value: unknown }

export class FirefoxWaIdb {
  readonly idbDir: string
  private dbFileByName = new Map<string, string>()
  constructor(storeDir: string) { this.idbDir = join(storeDir, 'idb') }

  static open(storeDir?: string): FirefoxWaIdb {
    const dir = storeDir || defaultFirefoxWaStore()
    if (!dir || !existsSync(join(dir, 'idb'))) throw new StructuredCloneError('no Firefox WhatsApp Web storage found')
    return new FirefoxWaIdb(dir)
  }

  // The .sqlite file whose IndexedDB database name matches (cached).
  private sqliteFor(dbName: string): string {
    const hit = this.dbFileByName.get(dbName)
    if (hit) return hit
    for (const f of readdirSync(this.idbDir).filter((n) => n.endsWith('.sqlite'))) {
      let name = ''
      try {
        const db = new Database(join(this.idbDir, f), { readonly: true })
        try { name = (db.query('SELECT name FROM database').get() as { name?: string } | null)?.name || '' } finally { db.close() }
      } catch { continue }
      if (name) this.dbFileByName.set(name, f)
      if (name === dbName) return f
    }
    throw new StructuredCloneError(`IndexedDB database not found: ${dbName}`)
  }

  private openDb(dbName: string): Database {
    return new Database(join(this.idbDir, this.sqliteFor(dbName)), { readonly: true })
  }

  // model-storage is where WhatsApp keeps messages, chats, contacts and groups.
  hasModelStorage(): boolean {
    try { this.sqliteFor('model-storage'); return true } catch { return false }
  }

  // Each record of a store, decoded. Rows whose value is externalized to a
  // .files blob (empty `data`, non-empty `file_ids`) are skipped: WhatsApp's
  // message/chat/contact rows are inline.
  *records(store: WaStore, opts: { dbName?: string } = {}): Generator<IdbRecord> {
    const db = this.openDb(opts.dbName || 'model-storage')
    try {
      const sid = (db.query('SELECT id FROM object_store WHERE name = ?').get(store) as { id?: number } | null)?.id
      if (!sid) return
      const q = db.query('SELECT key, data, file_ids FROM object_data WHERE object_store_id = ?')
      for (const r of q.all(sid) as { key: Uint8Array; data: Uint8Array; file_ids: string | null }[]) {
        if (!r.data || r.data.length === 0) continue // externalized blob; skip
        let value: unknown
        try { value = decodeStructuredClone(Buffer.from(snappyDecompress(r.data))) } catch { continue }
        yield { key: Buffer.from(r.key), value }
      }
    } finally { db.close() }
  }

  // The records whose string key (plain ASCII) starts with `prefix`, by the
  // database's own index. Firefox writes a string key as 0x30, then each ASCII
  // character one higher.
  startingWith(store: WaStore, prefix: string): unknown[] {
    const db = this.openDb('model-storage')
    try {
      const from = Buffer.concat([Buffer.from([0x30]), Buffer.from(prefix, 'latin1').map((c) => c + 1)])
      const rows = db.query('SELECT data FROM object_data WHERE object_store_id = (SELECT id FROM object_store WHERE name = ?) AND key >= ? AND key < ?').all(store, from, Buffer.concat([from, Buffer.from([0xff])])) as { data: Uint8Array | null }[]
      return rows.flatMap((r) => { try { return r.data?.length ? [decodeStructuredClone(Buffer.from(snappyDecompress(r.data)))] : [] } catch { return [] } })
    } finally { db.close() }
  }

  // A cheap fingerprint of model-storage's files (size+mtime): the bridge skips
  // a scan when it hasn't changed since the last look.
  stamp(dbName = 'model-storage'): string {
    try {
      const file = join(this.idbDir, this.sqliteFor(dbName))
      const st = statSync(file)
      // New rows land in the write-ahead log first; the main file may not move for a while.
      let wal = ''
      try { const w = statSync(`${file}-wal`); wal = `:${w.size}:${w.mtimeMs}` } catch {}
      return `${st.size}:${st.mtimeMs}${wal}`
    } catch { return '' }
  }
}

// The at-rest shape of a WhatsApp message row's encrypted body.
export type MsgRowOpaque = { _data?: Buffer; iv?: Buffer; _keyId?: number; _scheme?: number }
