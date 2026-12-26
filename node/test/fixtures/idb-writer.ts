// Writes Chromium-style IndexedDB folders for tests: LevelDB log and table
// files, IndexedDB keys and metadata, Blink envelopes and V8 values. Test-only
// (nothing in the app writes these). The V8 serializer covers what Teams
// stores (objects, arrays, strings, numbers, booleans, null, undefined, dates,
// maps); the decoder is also checked against real V8 bytes in fixtures/v8.

import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { crc32c, maskCrc } from '../../src/lib/leveldb'
import { makePrefix } from '../../src/lib/indexeddb'

// ── bytes ──
export const varint = (n: number): number[] => { const out: number[] = []; do { let b = n % 128; n = Math.floor(n / 128); if (n > 0) b |= 0x80; out.push(b) } while (n > 0); return out }
const u32le = (n: number) => [n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff]
const u64le = (n: number) => [...u32le(n % 2 ** 32), ...u32le(Math.floor(n / 2 ** 32))]
const f64 = (x: number) => [...new Uint8Array(new Float64Array([x]).buffer)]
const utf16be = (s: string) => { const out: number[] = []; for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); out.push(c >> 8, c & 0xff) } return out }
const strWithLength = (s: string) => [...varint(s.length), ...utf16be(s)]

// ── V8 ──
export function v8(value: unknown): Uint8Array {
  const out: number[] = [0xff, 0x0f]
  const w = (v: unknown): void => {
    if (v === undefined) out.push(0x5f)
    else if (v === null) out.push(0x30)
    else if (v === true) out.push(0x54)
    else if (v === false) out.push(0x46)
    else if (typeof v === 'number') {
      if (Number.isInteger(v) && v >= -(2 ** 31) && v < 2 ** 31 && !Object.is(v, -0)) out.push(0x49, ...varint(v >= 0 ? v * 2 : -v * 2 - 1))
      else out.push(0x4e, ...f64(v))
    } else if (typeof v === 'string') {
      if (/^[\x00-\xff]*$/.test(v)) out.push(0x22, ...varint(v.length), ...[...v].map((c) => c.charCodeAt(0)))
      else {
        const bytes = [...new Uint8Array(new Uint16Array([...v].flatMap((ch) => { const cps: number[] = []; for (let i = 0; i < ch.length; i++) cps.push(ch.charCodeAt(i)); return cps })).buffer)]
        if ((out.length + 1 + varint(bytes.length).length) % 2) out.push(0x00) // V8 aligns two-byte strings
        out.push(0x63, ...varint(bytes.length), ...bytes)
      }
    } else if (v instanceof Date) out.push(0x44, ...f64(v.getTime()))
    else if (v instanceof Uint8Array) out.push(0x42, ...varint(v.length), ...v) // the bytes of an ArrayBuffer
    else if (Array.isArray(v)) { out.push(0x41, ...varint(v.length)); for (const x of v) w(x); out.push(0x24, 0, ...varint(v.length)) }
    else if (v instanceof Map) { out.push(0x3b); for (const [k, x] of v) { w(k); w(x) } out.push(0x3a, ...varint(v.size * 2)) }
    else if (typeof v === 'object') {
      const entries = Object.entries(v as object)
      out.push(0x6f)
      for (const [k, x] of entries) { w(k); w(x) }
      out.push(0x7b, ...varint(entries.length))
    } else throw new Error(`v8 writer: ${typeof v}`)
  }
  w(value)
  return Uint8Array.from(out)
}

// Chromium's EncodeInt: little-endian, trailing zero bytes dropped (0 is one zero byte).
function encodeInt(n: number): Uint8Array {
  const out: number[] = []
  do { out.push(n % 256); n = Math.floor(n / 256) } while (n)
  return Uint8Array.from(out)
}

// ── snappy (literals only: valid Snappy, just not smaller) ──
export function snappyLiterals(data: Uint8Array): Uint8Array {
  const out: number[] = [...varint(data.length)]
  for (let i = 0; i < data.length; i += 65536) {
    const chunk = data.subarray(i, i + 65536)
    const n = chunk.length - 1
    if (n < 60) out.push(n << 2)
    else if (n < 256) out.push(60 << 2, n)
    else out.push(61 << 2, n & 0xff, n >> 8)
    out.push(...chunk)
  }
  return Uint8Array.from(out)
}

// ── Blink envelope / record values ──
export type Wrap = 'plain' | 'trailer' | 'snappy' | 'blob' | 'corrupt'
export function envelope(value: unknown, wrap: Wrap = 'trailer'): Uint8Array {
  const body = v8(value)
  if (wrap === 'corrupt') return Uint8Array.from([0xff, 0x14, 0x22, 0x7f])
  if (wrap === 'plain') return Uint8Array.from([0xff, 0x13, ...body]) // version 19: no trailer
  const inner = Uint8Array.from([0xff, 0x15, 0xfe, ...new Array(12).fill(0), ...body]) // version 21: empty trailer
  if (wrap === 'snappy') return Uint8Array.from([0xff, 0x11, 0x02, ...snappyLiterals(inner)])
  return inner
}

// ── LevelDB files ──
type Entry = { key: Uint8Array; value?: Uint8Array; seq: number; del?: boolean }

export function writeLog(path: string, batches: Entry[][]) {
  const out: number[] = []
  const BLOCK = 32768
  for (const batch of batches) {
    const body: number[] = [...u64le(batch[0].seq), ...u32le(batch.length)]
    for (const e of batch) {
      if (e.del) body.push(0, ...varint(e.key.length), ...e.key)
      else body.push(1, ...varint(e.key.length), ...e.key, ...varint(e.value!.length), ...e.value!)
    }
    let p = 0
    let first = true
    while (p < body.length || first) {
      const left = BLOCK - (out.length % BLOCK)
      if (left < 7) { out.push(...new Array(left).fill(0)); continue }
      const n = Math.min(left - 7, body.length - p)
      const last = p + n >= body.length
      const type = first && last ? 1 : first ? 2 : last ? 4 : 3
      const frag = body.slice(p, p + n)
      const crc = maskCrc(crc32c(Uint8Array.from([type, ...frag])))
      out.push(...u32le(crc), n & 0xff, n >> 8, type, ...frag)
      p += n
      first = false
    }
  }
  writeFileSync(path, Uint8Array.from(out))
}

function block(entries: [Uint8Array, Uint8Array][], restartEvery = 4): number[] {
  const out: number[] = []
  const restarts: number[] = []
  let prev: Uint8Array = new Uint8Array(0)
  entries.forEach(([k, v], i) => {
    let shared = 0
    if (i % restartEvery === 0) restarts.push(out.length)
    else while (shared < prev.length && shared < k.length && prev[shared] === k[shared]) shared++
    out.push(...varint(shared), ...varint(k.length - shared), ...varint(v.length), ...k.subarray(shared), ...v)
    prev = k
  })
  if (!restarts.length) restarts.push(0)
  for (const r of restarts) out.push(...u32le(r))
  out.push(...u32le(restarts.length))
  return out
}

// A table: entries sorted by the caller, `perBlock` to a data block,
// optionally Snappy-"compressed".
export function writeTable(path: string, entries: Entry[], opts: { perBlock?: number; snappy?: boolean } = {}) {
  const out: number[] = []
  const index: [Uint8Array, Uint8Array][] = []
  const put = (contents: number[], compress: boolean) => {
    const offset = out.length
    const raw = compress ? [...snappyLiterals(Uint8Array.from(contents))] : contents
    const kind = compress ? 1 : 0
    const crc = maskCrc(crc32c(Uint8Array.from([...raw, kind])))
    out.push(...raw, kind, ...u32le(crc))
    return [offset, raw.length]
  }
  const per = opts.perBlock ?? 3
  for (let i = 0; i < entries.length; i += per) {
    const chunk = entries.slice(i, i + per).map((e): [Uint8Array, Uint8Array] => [Uint8Array.from([...e.key, ...u64le(e.seq * 256 + (e.del ? 0 : 1))]), e.value || new Uint8Array(0)])
    const [off, size] = put(block(chunk), !!opts.snappy)
    index.push([chunk[chunk.length - 1][0], Uint8Array.from([...varint(off), ...varint(size)])])
  }
  const [moff, msize] = put(block([]), false)
  const [ioff, isize] = put(block(index, 1), false)
  const footer = [...varint(moff), ...varint(msize), ...varint(ioff), ...varint(isize)]
  while (footer.length < 40) footer.push(0)
  footer.push(0x57, 0xfb, 0x80, 0x8b, 0x24, 0x75, 0x47, 0xdb)
  out.push(...footer)
  writeFileSync(path, Uint8Array.from(out))
}

// ── IndexedDB ──
export type IdbRec = { key: string; value?: unknown; wrap?: Wrap; deleted?: boolean }
export type IdbStoreSpec = { name: string; records: IdbRec[] }
export type IdbDbSpec = { id: number; name: string; stores: IdbStoreSpec[] }

export const stringKey = (s: string) => Uint8Array.from([1, ...strWithLength(s)])
export const recordValue = (v: Uint8Array) => Uint8Array.from([...varint(1), ...v])

// The folder `<dir>` (and `<dir minus .leveldb>.blob` for blob values).
// Metadata and the first version of each record go in a table; records with
// `wrap: 'blob'` get a blob file; deletions and anything in `later` go in the
// log, as newer writes.
export function writeIndexedDb(dir: string, dbs: IdbDbSpec[], opts: { origin?: string; later?: IdbDbSpec[]; snappyTables?: boolean } = {}) {
  mkdirSync(dir, { recursive: true })
  const origin = opts.origin || 'https_teams.microsoft.com_0@1'
  const blobDir = dir.replace(/\.leveldb$/, '.blob')
  let seq = 1
  let blobNumber = 1
  const table: Entry[] = []
  const log: Entry[] = []
  const sortKey = (k: Uint8Array) => Buffer.from(k).toString('hex')
  const recs = (spec: IdbDbSpec[], into: Entry[]) => {
    for (const db of spec) db.stores.forEach((st, si) => {
      // Stores are numbered by their place in the first spec (later writes name the same stores).
      const at = dbs.find((d) => d.id === db.id)?.stores.findIndex((s) => s.name === st.name) ?? -1
      const storeId = at >= 0 ? at + 1 : si + 1
      for (const r of st.records) {
        const key = Uint8Array.from([...makePrefix(db.id, storeId, 1), ...stringKey(r.key)])
        if (r.deleted) { into.push({ key, seq: seq++, del: true }); continue }
        if (r.wrap === 'blob') {
          const inner = envelope(r.value, 'trailer')
          const n = blobNumber++
          const path = join(blobDir, db.id.toString(16), ((n >> 8) & 0xff).toString(16).padStart(2, '0'))
          mkdirSync(path, { recursive: true })
          writeFileSync(join(path, n.toString(16)), inner)
          into.push({ key, value: recordValue(Uint8Array.from([0xff, 0x11, 0x01, ...varint(inner.length), ...varint(0)])), seq: seq++ })
          const listKey = Uint8Array.from([...makePrefix(db.id, storeId, 3), ...stringKey(r.key)])
          into.push({ key: listKey, value: Uint8Array.from([0, ...varint(n), ...varint(0), ...varint(inner.length)]), seq: seq++ })
          continue
        }
        into.push({ key, value: recordValue(envelope(r.value, r.wrap)), seq: seq++ })
      }
    })
  }
  for (const db of dbs) {
    // Database name: global prefix, 0xC9, origin, name → id.
    table.push({ key: Uint8Array.from([0, 0, 0, 0, 0xc9, ...strWithLength(origin), ...strWithLength(db.name)]), value: encodeInt(db.id), seq: seq++ })
    db.stores.forEach((st, si) => {
      table.push({ key: Uint8Array.from([...makePrefix(db.id, 0, 0), 50, ...varint(si + 1), 0]), value: Uint8Array.from(utf16be(st.name)), seq: seq++ })
    })
  }
  recs(dbs, table)
  if (opts.later) recs(opts.later, log)
  // Real tables are sorted by Chromium's comparator; bytewise is fine for a reader that doesn't seek.
  table.sort((a, b) => (sortKey(a.key) < sortKey(b.key) ? -1 : 1))
  writeTable(join(dir, '000005.ldb'), table, { snappy: opts.snappyTables })
  writeLog(join(dir, '000007.log'), log.length ? [log] : [])
  writeFileSync(join(dir, 'CURRENT'), 'MANIFEST-000001\n')
}

// A later write: one put (or delete) appended to the folder's log, as the app would.
export function idbPut(dir: string, db: number, store: number, key: string, value: unknown, seq: number, opts: { deleted?: boolean } = {}) {
  const k = Uint8Array.from([...makePrefix(db, store, 1), ...stringKey(key)])
  const tmp = join(dir, 'append.tmp')
  writeLog(tmp, [[opts.deleted ? { key: k, seq, del: true } : { key: k, value: recordValue(envelope(value)), seq }]])
  const add = readFileSync(tmp)
  rmSync(tmp)
  const log = join(dir, '000007.log')
  // Keep 32 KiB block alignment: start the new record in a fresh block.
  const size = existsSync(log) ? statSync(log).size : 0
  const pad = size % 32768 ? 32768 - (size % 32768) : 0
  appendFileSync(log, Buffer.concat([Buffer.alloc(pad), add]))
}
