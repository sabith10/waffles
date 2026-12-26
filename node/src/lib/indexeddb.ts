// Chromium's IndexedDB, read-only, from its LevelDB folder
// (`<origin>.indexeddb.leveldb`, with large values in the sibling
// `<origin>.indexeddb.blob` folder). Chrome, Edge, WebView2 and Electron apps
// (the new Teams client among them) all keep IndexedDB this way.
//
//   const idb = openIndexedDb(dir)              // reads metadata only
//   idb.databases()                             // [{ id, origin, name }]
//   idb.stores(dbId)                            // [{ id, name }]
//   for (const r of idb.records(dbId, storeId)) // newest version of each record
//     r.key      the record's IndexedDB key (string | number | Date | array | Uint8Array)
//     r.value()  the decoded value (see ./v8.ts), or throws if it can't be decoded
//     r.seq      LevelDB sequence number: higher is newer; a cursor for "what changed"
//   idb.refresh()                               // read the folder again (cheap if nothing moved)
//
// Keys: every LevelDB key starts with a prefix of three little-endian ints
// (database id, object store id, index id) whose byte lengths are packed into
// the first byte. Database names live under the global prefix (0,0,0), store
// names under (db,0,0), records under (db,store,1), blob lists under
// (db,store,3). Values: a varint version, then Blink's envelope (0xFF and its
// version, a trailer since version 21), which is either V8 data, or "wrapped":
// Snappy-compressed, or moved out to a blob file.
//
// Written for Waffles; cross-checked against teamscache (MIT, Stanislav
// Deviatov) and ccl_chromium_reader (MIT, CCL Forensics).

import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { hexKey, LevelDbFolder, LevelDbFollower, readVarint, type Damage, type LevelRecord } from './leveldb'
import { snappyDecompress } from './snappy'
import { deserializeV8, type V8Options } from './v8'

export type IdbKey = string | number | Date | Uint8Array | null | IdbKey[]
export type IdbDatabase = { id: number; origin: string; name: string }
export type IdbStore = { id: number; name: string }
// value(opts): decoded when asked; opts (drop/redact) go to the V8 reader.
export type IdbRecord = { key: IdbKey; keyHex: string; seq: number; value: (opts?: V8Options) => unknown }

const DATABASE_NAME = 0xc9
const STORE_META = 50
const STORE_NAME = 0
const DATA_INDEX = 1
const BLOB_INDEX = 3
const MAX_BLOB = 64 * 1024 * 1024

export class IdbError extends Error {}

// ── Keys ─────────────────────────────────────────────────────────────────
export function readPrefix(b: Uint8Array): { db: number; store: number; index: number; length: number } | null {
  if (!b.length) return null
  const sizes = [((b[0] >> 5) & 7) + 1, ((b[0] >> 2) & 7) + 1, (b[0] & 3) + 1]
  const ids: number[] = []
  let p = 1
  for (const size of sizes) {
    if (p + size > b.length) return null
    let v = 0
    for (let i = 0; i < size; i++) v += b[p + i] * 2 ** (8 * i)
    ids.push(v)
    p += size
  }
  return { db: ids[0], store: ids[1], index: ids[2], length: p }
}

export function makePrefix(db: number, store: number, index: number): Uint8Array {
  const enc = (v: number) => { const out: number[] = []; do { out.push(v % 256); v = Math.floor(v / 256) } while (v > 0); return out }
  const d = enc(db), s = enc(store), i = enc(index)
  return Uint8Array.from([((d.length - 1) << 5) | ((s.length - 1) << 2) | (i.length - 1), ...d, ...s, ...i])
}

const utf16be = (b: Uint8Array) => {
  let s = ''
  for (let i = 0; i + 1 < b.length; i += 2) s += String.fromCharCode((b[i] << 8) | b[i + 1])
  return s
}

// A varint count of UTF-16 code units, then big-endian UTF-16.
function readString(b: Uint8Array, pos: number): [string, number] | null {
  const [units, p] = readVarint(b, pos)
  if (units < 0 || p + units * 2 > b.length) return null
  return [utf16be(b.subarray(p, p + units * 2)), p + units * 2]
}

// An encoded IndexedDB key, and where it ends.
export function decodeKey(b: Uint8Array, pos = 0, depth = 0): [IdbKey, number] {
  if (depth > 64 || pos >= b.length) throw new IdbError('idb: bad key')
  const type = b[pos]
  const double = (p: number) => new DataView(b.buffer, b.byteOffset + p, 8).getFloat64(0, true)
  switch (type) {
    case 0: return [null, pos + 1]
    case 1: { const s = readString(b, pos + 1); if (!s) throw new IdbError('idb: bad string key'); return s }
    case 2: if (pos + 9 > b.length) throw new IdbError('idb: short date key'); return [new Date(double(pos + 1)), pos + 9]
    case 3: if (pos + 9 > b.length) throw new IdbError('idb: short number key'); return [double(pos + 1), pos + 9]
    case 4: {
      let [n, p] = readVarint(b, pos + 1)
      if (n < 0) throw new IdbError('idb: bad array key')
      const out: IdbKey[] = []
      for (let i = 0; i < n; i++) { const [k, q] = decodeKey(b, p, depth + 1); out.push(k); p = q }
      return [out, p]
    }
    case 6: {
      const [n, p] = readVarint(b, pos + 1)
      if (n < 0 || p + n > b.length) throw new IdbError('idb: bad binary key')
      return [b.slice(p, p + n), p + n]
    }
    default: throw new IdbError(`idb: key type ${type}`)
  }
}

const littleInt = (b: Uint8Array) => { let v = 0; for (let i = 0; i < b.length && i < 7; i++) v += b[i] * 2 ** (8 * i); return v }

// ── Values ───────────────────────────────────────────────────────────────
// Blink's envelope around a V8 value. `blob(index, size)` reads an external
// value when the record was too big to keep inline.
// `opts` go to the V8 reader (what to drop or redact while decoding).
export function decodeEnvelope(buf: Uint8Array, blob?: (index: number, size: number) => Uint8Array, depth = 0, opts?: V8Options): unknown {
  if (depth > 4) throw new IdbError('idb: envelopes nested too deep')
  if (buf[0] !== 0xff) throw new IdbError('idb: no Blink version tag')
  const [version, p0] = readVarint(buf, 1)
  if (version < 0) throw new IdbError('idb: no Blink version')
  let pos = p0
  if (version === 0x11) {
    // "Requires processing": the real value is compressed or elsewhere.
    const kind = buf[pos]
    if (kind === 2) return decodeEnvelope(snappyDecompress(buf.subarray(pos + 1)), blob, depth + 1, opts)
    if (kind === 1) {
      const [size, a] = readVarint(buf, pos + 1)
      const [index] = readVarint(buf, a)
      if (size < 0 || index < 0 || size > MAX_BLOB) throw new IdbError('idb: bad blob reference')
      if (!blob) throw new IdbError('idb: value is in a blob file and no blob folder was given')
      return decodeEnvelope(blob(index, size), blob, depth + 1, opts)
    }
    throw new IdbError(`idb: unknown wrapping ${kind}`)
  }
  // Plain V8 with no Blink header of its own (V8's header is the first thing).
  if (version >= 13 && version <= 15 && buf[pos] !== 0xff) return deserializeV8(buf, opts)
  let end = buf.length
  if (version >= 21) {
    if (buf[pos] !== 0xfe || buf.length - pos < 13) throw new IdbError('idb: missing Blink trailer')
    const dv = new DataView(buf.buffer, buf.byteOffset + pos + 1, 12)
    const offset = dv.getUint32(0) * 2 ** 32 + dv.getUint32(4)
    const length = dv.getUint32(8)
    pos += 13
    if (offset || length) {
      if (offset < pos || offset + length > buf.length) throw new IdbError('idb: Blink trailer out of bounds')
      end = offset
    }
  }
  return deserializeV8(buf.subarray(pos, end), opts)
}

// External object list (index 3): which blob file each reference in a value means.
// For readers that walk LevelDB themselves: the value of an index-3 entry
// (same db, store and key as the record) is this list; a record wrapped as
// "in a blob file" names its place in it, and blobPath() finds the file.
export function parseBlobList(b: Uint8Array): number[] {
  const out: number[] = []
  let p = 0
  const v = () => { const [x, q] = readVarint(b, p); if (x < 0) throw new IdbError('idb: bad blob list'); p = q; return x }
  const str = () => { const n = v(); p += n * 2 }
  while (p < b.length) {
    const kind = b[p++]
    if (kind === 0 || kind === 1) {
      const number = v(); str(); v()
      if (kind === 1) { str(); v() }
      out.push(number)
    } else if (kind === 2) { p += v(); out.push(-1) }
    else throw new IdbError(`idb: unknown external object ${kind}`)
  }
  return out
}

// ── A database folder ────────────────────────────────────────────────────
export type OpenOptions = { blobDir?: string; folder?: LevelDbFolder; follower?: LevelDbFollower }

const isMetadata = (k: Uint8Array) => { const p = readPrefix(k); return !!p && p.store === 0 && p.index === 0 }

export class IndexedDb {
  private folder: LevelDbFolder // for stamp(): has anything been written?
  private follower: LevelDbFollower // the newest version of each key, kept up to date
  private dataId = ''
  private blobDir: string | null
  private dbs: IdbDatabase[] = []
  private storeNames = new Map<number, Map<number, string>>()
  private data = new Map<string, LevelRecord>() // newest version per key, for the stores asked for
  private blobs = new Map<string, number[]>()
  private wanted: ((db: number, store: number) => boolean) | null = null
  damage: Damage[] = []
  stamp = ''

  constructor(readonly dir: string, opts: OpenOptions = {}) {
    if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new IdbError(`idb: no LevelDB folder at ${dir}`)
    this.folder = opts.folder || new LevelDbFolder(dir)
    this.follower = opts.follower || new LevelDbFollower(dir)
    const sibling = dir.replace(/\.leveldb$/, '.blob')
    this.blobDir = opts.blobDir ?? (sibling !== dir && existsSync(sibling) ? sibling : null)
    this.readMetadata()
  }

  private readMetadata() {
    this.stamp = this.folder.stamp()
    const { map, damage } = this.follower.latest(isMetadata, 'meta')
    this.damage = damage
    this.dbs = []
    this.storeNames = new Map()
    for (const r of map.values()) {
      if (!r.live) continue
      const p = readPrefix(r.key)!
      const rest = r.key.subarray(p.length)
      if (p.db === 0 && rest[0] === DATABASE_NAME) {
        const origin = readString(rest, 1)
        const name = origin && readString(rest, origin[1])
        if (origin && name) this.dbs.push({ id: littleInt(r.value), origin: origin[0], name: name[0] })
      } else if (p.db !== 0 && rest[0] === STORE_META) {
        const [store, q] = readVarint(rest, 1)
        if (store > 0 && rest[q] === STORE_NAME && q + 1 === rest.length) {
          let names = this.storeNames.get(p.db)
          if (!names) this.storeNames.set(p.db, (names = new Map()))
          names.set(store, utf16be(r.value))
        }
      }
    }
    this.dbs.sort((a, b) => a.id - b.id)
  }

  databases(): IdbDatabase[] { return this.dbs.slice() }
  stores(db: number): IdbStore[] {
    return [...(this.storeNames.get(db) || new Map()).entries()].map(([id, name]) => ({ id, name })).sort((a, b) => a.id - b.id)
  }

  // Read the records of the stores `wanted` picks (only those are kept).
  // Call again after refresh() to see what changed.
  load(wanted: (db: number, store: number) => boolean) {
    this.wanted = wanted
    const keep = (k: Uint8Array) => { const p = readPrefix(k); return !!p && p.db !== 0 && p.store !== 0 && (p.index === DATA_INDEX || p.index === BLOB_INDEX) && wanted(p.db, p.store) }
    const sig = [...this.dbs.flatMap((d) => this.stores(d.id).filter((s) => wanted(d.id, s.id)).map((s) => `${d.id}.${s.id}`))].join(',')
    // Only the newest version of each record is held (LevelDbFollower), and
    // after the first load only files that changed are parsed again.
    const id = `data:${sig}`
    if (this.dataId && this.dataId !== id) this.follower.forget(this.dataId)
    this.dataId = id
    const { map, damage } = this.follower.latest(keep, id)
    this.damage = [...this.damage, ...damage]
    this.data = new Map()
    this.blobs = new Map()
    for (const [k, r] of map) {
      const p = readPrefix(r.key)!
      if (p.index === DATA_INDEX) this.data.set(k, r)
      else if (r.live) {
        try { this.blobs.set(`${p.db}.${p.store}.${hexKey(r.key.subarray(p.length))}`, parseBlobList(r.value)) } catch {}
      }
    }
  }

  // Look at the folder again: false when nothing changed.
  refresh(): boolean {
    const stamp = this.folder.stamp()
    if (stamp === this.stamp) return false
    this.readMetadata()
    if (this.wanted) this.load(this.wanted)
    return true
  }

  // The newest live version of each record in one store, oldest key first.
  *records(db: number, store: number): Generator<IdbRecord> {
    for (const [hex, r] of this.data) {
      if (!r.live) continue
      const p = readPrefix(r.key)!
      if (p.db !== db || p.store !== store) continue
      const keyBytes = r.key.subarray(p.length)
      let key: IdbKey
      try { key = decodeKey(keyBytes)[0] } catch { continue }
      yield { key, keyHex: hex, seq: r.seq, value: (opts?: V8Options) => this.value(db, store, keyBytes, r.value, opts) }
    }
  }

  // Keys deleted from a store (the newest version is a deletion marker).
  *deleted(db: number, store: number): Generator<{ key: IdbKey; seq: number }> {
    for (const r of this.data.values()) {
      if (r.live) continue
      const p = readPrefix(r.key)!
      if (p.db !== db || p.store !== store) continue
      try { yield { key: decodeKey(r.key.subarray(p.length))[0], seq: r.seq } } catch {}
    }
  }

  private value(db: number, store: number, keyBytes: Uint8Array, raw: Uint8Array, opts?: V8Options): unknown {
    const [, p] = readVarint(raw, 0)
    if (p < 0) throw new IdbError('idb: value without a version')
    return decodeEnvelope(raw.subarray(p), (index, size) => this.blob(db, store, keyBytes, index, size), 0, opts)
  }

  private blob(db: number, store: number, keyBytes: Uint8Array, index: number, size: number): Uint8Array {
    if (!this.blobDir) throw new IdbError('idb: no blob folder')
    const list = this.blobs.get(`${db}.${store}.${hexKey(keyBytes)}`)
    const number = list?.[index]
    if (number === undefined || number < 0) throw new IdbError('idb: no blob entry for this value')
    // <blob dir>/<db hex>/<(number >> 8) & 0xff as 2 hex>/<number hex>
    const path = blobPath(this.blobDir, db, number)
    const st = statSync(path)
    if (st.size !== size) throw new IdbError(`idb: blob file has ${st.size} bytes, expected ${size}`)
    return readFileSync(path)
  }
}

// <blob dir>/<db in hex>/<(number >> 8) & 0xff, 2 hex digits>/<number in hex>
export function blobPath(blobDir: string, db: number, number: number): string {
  return join(blobDir, db.toString(16), ((Math.floor(number / 256)) & 0xff).toString(16).padStart(2, '0'), number.toString(16))
}

export function openIndexedDb(dir: string, opts: OpenOptions = {}): IndexedDb {
  return new IndexedDb(dir, opts)
}
// The same, pausing after each file: finding the databases reads every one of them.
export async function openIndexedDbSlowly(dir: string, pause: () => Promise<void>): Promise<IndexedDb> {
  if (!existsSync(dir)) return new IndexedDb(dir) // says what is wrong
  const follower = new LevelDbFollower(dir)
  await follower.latestSlowly(isMetadata, 'meta', pause)
  return new IndexedDb(dir, { follower })
}
