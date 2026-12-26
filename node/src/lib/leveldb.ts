// A read-only LevelDB reader: the table (.ldb/.sst) and log (.log) files of a
// LevelDB folder, read straight from disk with no LevelDB engine and nothing
// written. Enough for Chromium's IndexedDB (./indexeddb.ts), which is what the
// Teams client (and other Chromium/WebView2/Electron apps) keep their data in.
//
// What it does not do: replay the MANIFEST to learn which table files are
// live. LevelDB deletes obsolete files as soon as a compaction finishes, so
// every data file in the folder is read and the newest version of each key
// (highest sequence number) wins. Damaged parts (a log record whose checksum
// fails, a torn tail written while we read, a block we can't decompress) are
// skipped and reported, never fatal.
//
// Formats: https://github.com/google/leveldb/blob/main/doc/log_format.md and
// table_format.md. Written for Waffles; cross-checked against teamscache
// (MIT, Stanislav Deviatov) and ccl_chromium_reader (MIT, CCL Forensics).

import { closeSync, fstatSync, openSync, readFileSync, readSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { snappyDecompress } from './snappy'

export type LevelRecord = {
  key: Uint8Array // the user key
  value: Uint8Array // empty for a deletion
  seq: number // LevelDB's sequence number: higher is newer
  live: boolean // false: a deletion marker
  file: string
}
export type Damage = { file: string; offset?: number; reason: string }
export type Keep = (userKey: Uint8Array) => boolean
export type ReadResult = { records: LevelRecord[]; damage: Damage[] }

// ── Checksums ────────────────────────────────────────────────────────────
const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0x82f63b78 : c >>> 1
    t[i] = c >>> 0
  }
  return t
})()
export function crc32c(data: Uint8Array, start = 0, end = data.length): number {
  let c = 0xffffffff
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}
// LevelDB stores CRCs "masked" so a CRC of data that holds CRCs stays sane.
export const maskCrc = (crc: number) => ((((crc >>> 15) | (crc << 17)) >>> 0) + 0xa282ead8) >>> 0

// ── Bytes ────────────────────────────────────────────────────────────────
export function readVarint(b: Uint8Array, pos: number, maxBytes = 10): [value: number, next: number] {
  let v = 0
  for (let i = 0, shift = 0; i < maxBytes; i++, shift += 7) {
    if (pos >= b.length) return [-1, -1]
    const x = b[pos++]
    v += (x & 0x7f) * 2 ** shift
    if (!(x & 0x80)) return [v, pos]
  }
  return [-1, -1]
}
const u32 = (b: Uint8Array, p: number) => (b[p] | (b[p + 1] << 8) | (b[p + 2] << 16)) + b[p + 3] * 0x1000000
const u16 = (b: Uint8Array, p: number) => b[p] | (b[p + 1] << 8)

export const hexKey = (b: Uint8Array) => Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString('hex')

// ── Log files ────────────────────────────────────────────────────────────
const BLOCK = 32768
const FULL = 1, FIRST = 2, MIDDLE = 3, LAST = 4

// Write batches: seq (8 bytes), count (4), then put/delete entries.
function parseBatch(batch: Uint8Array, file: string, keep: Keep | undefined, out: LevelRecord[], damage: Damage[], offset: number) {
  if (batch.length < 12) { damage.push({ file, offset, reason: 'write batch shorter than its header' }); return }
  const lo = u32(batch, 0), hi = u32(batch, 4)
  let seq = hi * 2 ** 32 + lo
  const count = u32(batch, 8)
  let p = 12
  for (let i = 0; i < count; i++, seq++) {
    if (p >= batch.length) { damage.push({ file, offset, reason: 'write batch ends early' }); return }
    const tag = batch[p++]
    const [klen, kp] = readVarint(batch, p, 5)
    if (klen < 0 || kp + klen > batch.length) { damage.push({ file, offset, reason: 'bad key in write batch' }); return }
    const key = batch.subarray(kp, kp + klen)
    p = kp + klen
    if (tag === 1) {
      const [vlen, vp] = readVarint(batch, p, 5)
      if (vlen < 0 || vp + vlen > batch.length) { damage.push({ file, offset, reason: 'bad value in write batch' }); return }
      const value = batch.subarray(vp, vp + vlen)
      p = vp + vlen
      if (!keep || keep(key)) out.push({ key, value, seq, live: true, file })
    } else if (tag === 0) {
      if (!keep || keep(key)) out.push({ key, value: new Uint8Array(0), seq, live: false, file })
    } else { damage.push({ file, offset, reason: `unknown write batch entry ${tag}` }); return }
  }
}

export function parseLog(data: Uint8Array, file: string, keep?: Keep): ReadResult {
  const records: LevelRecord[] = []
  const damage: Damage[] = []
  let parts: Uint8Array[] = []
  let partsAt = 0
  for (let block = 0; block < data.length; block += BLOCK) {
    const end = Math.min(block + BLOCK, data.length)
    let p = block
    while (p + 7 <= end) {
      const len = u16(data, p + 4)
      const type = data[p + 6]
      if (type === 0 && len === 0) break // preallocated zeroes: the rest of this block is empty
      if (p + 7 + len > end) {
        // The tail that was being written while we read it, or damage.
        damage.push({ file, offset: p, reason: end === data.length ? 'log ends inside a record (still being written?)' : 'log record runs past its block' })
        parts = []
        break
      }
      const want = u32(data, p)
      if (maskCrc(crc32c(data, p + 6, p + 7 + len)) !== want) {
        damage.push({ file, offset: p, reason: 'log record checksum mismatch' })
        parts = []
        p += 7 + len
        continue
      }
      const payload = data.subarray(p + 7, p + 7 + len)
      if (type === FULL) parseBatch(payload, file, keep, records, damage, p)
      else if (type === FIRST) { parts = [payload]; partsAt = p }
      else if (type === MIDDLE) { if (parts.length) parts.push(payload) }
      else if (type === LAST) {
        if (parts.length) {
          parts.push(payload)
          parseBatch(Buffer.concat(parts), file, keep, records, damage, partsAt)
        }
        parts = []
      } else damage.push({ file, offset: p, reason: `unknown log record type ${type}` })
      p += 7 + len
    }
  }
  return { records, damage }
}

// ── Table files ──────────────────────────────────────────────────────────
const MAGIC = [0x57, 0xfb, 0x80, 0x8b, 0x24, 0x75, 0x47, 0xdb]

function blockAt(data: Uint8Array, offset: number, size: number): Uint8Array {
  if (offset < 0 || offset + size + 5 > data.length) throw new Error('block outside the file')
  const raw = data.subarray(offset, offset + size)
  const kind = data[offset + size]
  const want = u32(data, offset + size + 1)
  if (maskCrc(crc32c(data, offset, offset + size + 1)) !== want) throw new Error('block checksum mismatch')
  if (kind === 0) return raw
  if (kind === 1) return snappyDecompress(raw)
  throw new Error(`block compression ${kind} not supported`)
}

// Every entry of a block: prefix-compressed keys, restart points at the end.
function* blockEntries(b: Uint8Array): Generator<[Uint8Array, Uint8Array]> {
  if (b.length < 4) throw new Error('block too short')
  const restarts = u32(b, b.length - 4)
  const limit = b.length - 4 - 4 * restarts
  if (limit < 0) throw new Error('bad restart count')
  let p = 0
  let key = new Uint8Array(0)
  while (p < limit) {
    const [shared, a] = readVarint(b, p, 5)
    const [unshared, c] = readVarint(b, a, 5)
    const [vlen, d] = readVarint(b, c, 5)
    if (shared < 0 || unshared < 0 || vlen < 0 || shared > key.length || d + unshared + vlen > limit) throw new Error('bad block entry')
    const next = new Uint8Array(shared + unshared)
    next.set(key.subarray(0, shared))
    next.set(b.subarray(d, d + unshared), shared)
    key = next
    yield [key, b.subarray(d + unshared, d + unshared + vlen)]
    p = d + unshared + vlen
  }
}

// One entry of a table: its key ends in 8 bytes that say which version it is, and whether it is a deletion.
function tableRecord(ikey: Uint8Array, value: Uint8Array, file: string): LevelRecord {
  const lo = u32(ikey, ikey.length - 8), hi = u32(ikey, ikey.length - 4)
  const live = (lo & 0xff) === 1
  return { key: ikey.slice(0, ikey.length - 8), value: live ? value.slice() : new Uint8Array(0), seq: hi * 2 ** 24 + Math.floor(lo / 256), live, file }
}

export function parseTable(data: Uint8Array, file: string, keep?: Keep): ReadResult {
  const records: LevelRecord[] = []
  const damage: Damage[] = []
  if (data.length < 48 || MAGIC.some((m, i) => data[data.length - 8 + i] !== m)) return { records, damage: [{ file, reason: 'not a LevelDB table (no footer)' }] }
  const f = data.length - 48
  let [, p] = readVarint(data, f) // metaindex offset
  ;[, p] = readVarint(data, p) // metaindex size
  const [ioff, p2] = readVarint(data, p)
  const [isize] = readVarint(data, p2)
  let index: Uint8Array
  try { index = blockAt(data, ioff, isize) } catch (e) { return { records, damage: [{ file, reason: `index block: ${(e as Error).message}` }] } }
  let handles: [number, number][] = []
  try {
    for (const [, v] of blockEntries(index)) {
      const [off, q] = readVarint(v, 0)
      const [size] = readVarint(v, q)
      handles.push([off, size])
    }
  } catch (e) { damage.push({ file, reason: `index block: ${(e as Error).message}` }) }
  for (const [off, size] of handles) {
    try {
      for (const [ikey, value] of blockEntries(blockAt(data, off, size))) {
        if (ikey.length < 8) continue
        const key = ikey.subarray(0, ikey.length - 8)
        if (keep && !keep(key)) continue
        records.push(tableRecord(ikey, value, file))
      }
    } catch (e) { damage.push({ file, offset: off, reason: (e as Error).message }) }
  }
  handles = []
  return { records, damage }
}

// ── A folder ─────────────────────────────────────────────────────────────
const DATA_FILE = /^\d+\.(ldb|sst|log)$/

export function dataFiles(dir: string): string[] {
  return readdirSync(dir).filter((n) => DATA_FILE.test(n)).sort()
}

// A LevelDB folder read again and again: table files never change once
// written, so each is parsed once (per `keep`) and remembered; log files are
// read every time. `changed()` is a cheap look at whether anything moved.
export class LevelDbFolder {
  private tables = new Map<string, { stamp: string; result: ReadResult }>() // `${file}|${keepId}`
  constructor(readonly dir: string) {}

  // Names, sizes and times of the data files: different when LevelDB wrote anything.
  stamp(): string {
    const parts: string[] = []
    for (const n of dataFiles(this.dir)) {
      try { const s = statSync(join(this.dir, n)); parts.push(`${n}:${s.size}:${s.mtimeMs}`) } catch {}
    }
    return parts.join('|')
  }

  // Every version of every key (that `keep` wants) in the folder. A file
  // that vanished while we read (compacted away) makes it read once more.
  read(keep?: Keep, keepId = keep ? 'some' : 'all'): ReadResult {
    for (let attempt = 0; ; attempt++) {
      const records: LevelRecord[] = []
      const damage: Damage[] = []
      let vanished = false
      const names = dataFiles(this.dir)
      const seen = new Set<string>()
      for (const n of names) {
        const path = join(this.dir, n)
        let st: ReturnType<typeof statSync>
        try { st = statSync(path) } catch { vanished = true; continue }
        const stamp = `${st.size}:${st.mtimeMs}`
        const isLog = n.endsWith('.log')
        const memo = this.tables.get(`${n}|${keepId}`)
        if (!isLog && memo && memo.stamp === stamp) {
          seen.add(n)
          records.push(...memo.result.records)
          damage.push(...memo.result.damage)
          continue
        }
        let data: Uint8Array
        try { data = readFileSync(path) } catch { vanished = true; continue }
        const result = isLog ? parseLog(data, n, keep) : parseTable(data, n, keep)
        if (!isLog) { this.tables.set(`${n}|${keepId}`, { stamp, result }); seen.add(n) }
        records.push(...result.records)
        damage.push(...result.damage)
      }
      // Forget tables that are gone (compacted away).
      for (const k of this.tables.keys()) if (!seen.has(k.slice(0, k.indexOf('|'))) && !names.includes(k.slice(0, k.indexOf('|')))) this.tables.delete(k)
      if (!vanished || attempt >= 2) return { records, damage }
    }
  }
}

// ── Finding a few keys ───────────────────────────────────────────────────
// Every version of the keys in one range, without reading the folder: each
// table's index says which blocks can hold them, and only those are read.
// `where` places a key: before the range (-1), in it (0) or after it (1).
// Tables never change, so an index is read once; logs are read when they do.
export type Where = (userKey: Uint8Array) => -1 | 0 | 1
type TableBlocks = { last: Uint8Array; offset: number; size: number }[]

export class LevelDbSeeker {
  private tables = new Map<string, TableBlocks>()
  private logs = new Map<string, { stamp: string; records: LevelRecord[] }>()
  constructor(readonly dir: string) {}

  // `logKeep` is what a log is remembered for (all that any `where` may ask of it).
  find(where: Where, logKeep: Keep): LevelRecord[] {
    const out: LevelRecord[] = []
    const names = dataFiles(this.dir)
    for (const n of names) {
      const path = join(this.dir, n)
      try {
        if (n.endsWith('.log')) {
          const st = statSync(path)
          const stamp = `${st.size}:${st.mtimeMs}`
          let log = this.logs.get(n)
          if (log?.stamp !== stamp) this.logs.set(n, (log = { stamp, records: parseLog(readFileSync(path), n, logKeep).records }))
          out.push(...log.records.filter((r) => where(r.key) === 0))
        } else out.push(...this.inTable(path, n, where))
      } catch {} // compacted away while we looked, or damaged: the others may have it
    }
    for (const m of [this.tables, this.logs]) for (const n of m.keys()) if (!names.includes(n)) m.delete(n)
    return out
  }

  private inTable(path: string, n: string, where: Where): LevelRecord[] {
    const fd = openSync(path, 'r')
    try {
      const at = (offset: number, size: number) => {
        const b = new Uint8Array(size)
        if (readSync(fd, b, 0, size, offset) < size) throw new Error('short read')
        return b
      }
      const block = (offset: number, size: number) => blockAt(at(offset, size + 5), 0, size)
      let blocks = this.tables.get(n)
      if (!blocks) {
        const f = at(fstatSync(fd).size - 48, 48)
        if (MAGIC.some((m, i) => f[40 + i] !== m)) return []
        let p = 0
        ;[, p] = readVarint(f, p) // metaindex offset
        ;[, p] = readVarint(f, p) // metaindex size
        const [offset, q] = readVarint(f, p)
        blocks = []
        for (const [k, v] of blockEntries(block(offset, readVarint(f, q)[0]))) {
          const [o, r] = readVarint(v, 0)
          blocks.push({ last: k.slice(0, k.length - 8), offset: o, size: readVarint(v, r)[0] })
        }
        this.tables.set(n, blocks)
      }
      const out: LevelRecord[] = []
      for (let i = 0; i < blocks.length; i++) {
        // A block's keys come after the last key of the one before it.
        if (where(blocks[i].last) < 0) continue
        if (i && where(blocks[i - 1].last) > 0) break
        for (const [ikey, value] of blockEntries(block(blocks[i].offset, blocks[i].size))) if (where(ikey.subarray(0, ikey.length - 8)) === 0) out.push(tableRecord(ikey, value, n))
      }
      return out
    } finally { closeSync(fd) }
  }
}

// ── Following a folder, cheaply ──────────────────────────────────────────
// The newest version of every key `keep` wants, brought up to date on each
// call. Only that one version per key is held: older versions are dropped as
// they are parsed, so memory follows the number of keys, not the size of the
// folder. A table file is parsed once (tables never change); a log file is
// parsed again when its size or time changes. Records from files compacted
// away stay: compaction rewrites them into a new table under the same
// sequence numbers, so nothing older can win back.
export type Latest = { map: Map<string, LevelRecord>; changed: LevelRecord[]; damage: Damage[] }
type Follow = { map: Map<string, LevelRecord>; done: Map<string, string> } // file → the stamp it was parsed at

export class LevelDbFollower {
  private by = new Map<string, Follow>() // keepId → what is known
  constructor(readonly dir: string) {}

  latest(keep: Keep | undefined, keepId = keep ? 'some' : 'all'): Latest {
    const files = this.each(keep, keepId)
    for (;;) { const x = files.next(); if (x.done) return x.value }
  }
  // The same with a pause after each file, for a big folder read by something that must keep answering.
  async latestSlowly(keep: Keep | undefined, keepId: string, pause: () => Promise<void>): Promise<Latest> {
    const files = this.each(keep, keepId)
    for (;;) { const x = files.next(); if (x.done) return x.value; await pause() }
  }
  private *each(keep: Keep | undefined, keepId: string): Generator<void, Latest> {
    let f = this.by.get(keepId)
    if (!f) this.by.set(keepId, (f = { map: new Map(), done: new Map() }))
    const changed: LevelRecord[] = []
    const damage: Damage[] = []
    for (const n of dataFiles(this.dir)) {
      const path = join(this.dir, n)
      let stamp: string
      try { const st = statSync(path); stamp = `${st.size}:${st.mtimeMs}` } catch { continue } // gone meanwhile
      if (f.done.get(n) === stamp) continue
      let data: Uint8Array
      try { data = readFileSync(path) } catch { continue }
      const isLog = n.endsWith('.log')
      const result = isLog ? parseLog(data, n, keep) : parseTable(data, n, keep)
      damage.push(...result.damage)
      for (const r of result.records) {
        const k = hexKey(r.key)
        const had = f.map.get(k)
        if (had && had.seq >= r.seq) continue
        // A log's records point into the whole file: keep copies, not the file.
        const rec = isLog ? { ...r, key: r.key.slice(), value: r.value.slice() } : r
        f.map.set(k, rec)
        changed.push(rec)
      }
      f.done.set(n, stamp)
      yield
    }
    // Forget stamps of files that are gone (their records stay, see above).
    const now = new Set(dataFiles(this.dir))
    for (const n of f.done.keys()) if (!now.has(n)) f.done.delete(n)
    return { map: f.map, changed, damage }
  }

  // Forget one kind of read (when what it kept no longer matters).
  forget(keepId: string) { this.by.delete(keepId) }
}

// The newest version of each key, deletions included (check `live`).
export function newest(records: LevelRecord[]): Map<string, LevelRecord> {
  const out = new Map<string, LevelRecord>()
  for (const r of records) {
    const k = hexKey(r.key)
    const had = out.get(k)
    if (!had || r.seq >= had.seq) out.set(k, r)
  }
  return out
}
