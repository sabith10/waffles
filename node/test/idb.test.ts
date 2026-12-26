// The shared readers in src/lib: Snappy, LevelDB (log and table files),
// V8 values (against real bytes from V8 in fixtures/v8), and Chromium's
// IndexedDB on top. Fixtures only.

import { describe, expect, test } from 'bun:test'
import { appendFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { blobPath, decodeEnvelope, openIndexedDb, parseBlobList, readPrefix } from '../src/lib/indexeddb'
import { LevelDbFolder, LevelDbFollower, LevelDbSeeker, newest, parseLog, parseTable } from '../src/lib/leveldb'
import { snappyDecompress } from '../src/lib/snappy'
import { deserializeV8 } from '../src/lib/v8'
import { envelope, snappyLiterals, v8, writeIndexedDb, writeLog, writeTable } from './fixtures/idb-writer'

const enc = (s: string) => new TextEncoder().encode(s)
const dec = (b: Uint8Array) => new TextDecoder().decode(b)

// Decoded values in the JSON form fixtures/v8/gen.mjs writes.
function norm(v: unknown): unknown {
  if (v === undefined) return { $undefined: true }
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return v
  if (typeof v === 'number') return Number.isNaN(v) ? { $nan: true } : Object.is(v, -0) ? { $negzero: true } : v
  if (typeof v === 'bigint') return { $bigint: v.toString() }
  if (v instanceof Date) return { $date: v.getTime() }
  if (v instanceof Error) return { $error: v.message, name: v.name }
  if (v instanceof Uint8Array) return { $bytes: Buffer.from(v).toString('hex') }
  if (v instanceof Map) return { $map: [...v].map(([k, x]) => [norm(k), norm(x)]) }
  if (v instanceof Set) return { $set: [...v].map(norm) }
  if (Array.isArray(v)) {
    const items = Array.from({ length: v.length }, (_, i) => norm(v[i]))
    const extra = Object.keys(v).filter((k) => !/^\d+$/.test(k))
    return extra.length ? { $array: items, props: Object.fromEntries(extra.map((k) => [k, norm((v as any)[k])])) } : items
  }
  const o = v as Record<string, unknown>
  if (typeof o.$regexp === 'string') {
    const f = Number(o.flags)
    const flags = [[1, 'g'], [2, 'i'], [4, 'm'], [8, 'y'], [16, 'u'], [32, 's'], [64, 'd'], [128, 'v']].filter(([bit]) => f & (bit as number)).map(([, c]) => c).sort().join('')
    return { $regexp: o.$regexp, flags: flags.split('').sort((a, b) => 'dgimsuvy'.indexOf(a) - 'dgimsuvy'.indexOf(b)).join('') }
  }
  return Object.fromEntries(Object.entries(o).map(([k, x]) => [k, norm(x)]))
}

describe('snappy', () => {
  test('literals and overlapping copies', () => {
    // "abc" then copy 9 from 3 back: abcabcabcabc
    expect(dec(snappyDecompress(Uint8Array.from([12, 2 << 2, 0x61, 0x62, 0x63, ((9 - 4) << 2) | 1, 3])))).toBe('abcabcabcabc')
    // copy with a 2-byte offset
    expect(dec(snappyDecompress(Uint8Array.from([6, 1 << 2, 0x78, 0x79, ((4 - 1) << 2) | 2, 2, 0])))).toBe('xyxyxy')
    const big = enc('x'.repeat(70000))
    expect(snappyDecompress(snappyLiterals(big))).toEqual(big)
  })
  test('refuses damage', () => {
    expect(() => snappyDecompress(Uint8Array.from([5, 0x05, 9]))).toThrow()
    expect(() => snappyDecompress(Uint8Array.from([3, ((4 - 4) << 2) | 1, 9]))).toThrow()
  })
})

describe('leveldb', () => {
  test('log: batches across blocks, deletions, a torn tail and a bad checksum', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ldb-'))
    const big = enc('v'.repeat(80000)) // spans three 32 KiB blocks
    writeLog(join(dir, '000003.log'), [
      [{ key: enc('a'), value: enc('1'), seq: 10 }, { key: enc('b'), value: big, seq: 11 }],
      [{ key: enc('a'), seq: 12, del: true }, { key: enc('c'), value: enc('3'), seq: 13 }],
    ])
    const data = readFileSync(join(dir, '000003.log'))
    const { records, damage } = parseLog(data, '000003.log')
    expect(damage).toEqual([])
    const m = newest(records)
    expect([...m.values()].map((r) => [dec(r.key), r.live, r.seq])).toEqual([['a', false, 12], ['b', true, 11], ['c', true, 13]])
    expect(m.get(Buffer.from('b').toString('hex'))!.value.length).toBe(80000)
    // Cut short while being written: what came before is still read.
    const torn = parseLog(data.subarray(0, data.length - 3), 'x.log')
    expect(torn.records.map((r) => dec(r.key))).toEqual(['a', 'b'])
    expect(torn.damage[0].reason).toContain('still being written')
    const bad = Uint8Array.from(data)
    bad[8] ^= 0xff
    expect(parseLog(bad, 'x.log').damage[0].reason).toContain('checksum')
  })

  test('table: blocks, prefix-compressed keys, snappy, sequence numbers', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ldb-'))
    const entries = Array.from({ length: 20 }, (_, i) => ({ key: enc(`key-${String(i).padStart(3, '0')}`), value: enc(`value ${i}`), seq: 100 + i }))
    entries.push({ key: enc('zzz'), seq: 500, del: true } as any)
    for (const snappy of [false, true]) {
      writeTable(join(dir, '000004.ldb'), entries, { perBlock: 6, snappy })
      const { records, damage } = parseTable(readFileSync(join(dir, '000004.ldb')), '000004.ldb')
      expect(damage).toEqual([])
      expect(records).toHaveLength(21)
      expect(records[7]).toMatchObject({ seq: 107, live: true })
      expect(dec(records[7].key)).toBe('key-007')
      expect(dec(records[7].value)).toBe('value 7')
      expect(records[20]).toMatchObject({ seq: 500, live: false })
    }
    // `keep` filters while reading.
    expect(parseTable(readFileSync(join(dir, '000004.ldb')), 'x', (k) => dec(k) === 'key-003').records).toHaveLength(1)
    expect(parseTable(Uint8Array.from([1, 2, 3]), 'x').damage[0].reason).toContain('footer')
  })

  test('a folder: newest wins across tables and logs, and tables are read once', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ldb-'))
    writeTable(join(dir, '000004.ldb'), [{ key: enc('a'), value: enc('old'), seq: 1 }, { key: enc('b'), value: enc('kept'), seq: 2 }])
    writeLog(join(dir, '000006.log'), [[{ key: enc('a'), value: enc('new'), seq: 3 }]])
    writeFileSync(join(dir, 'LOG'), 'not data')
    const f = new LevelDbFolder(dir)
    const s1 = f.stamp()
    const m = newest(f.read().records)
    expect(dec(m.get(Buffer.from('a').toString('hex'))!.value)).toBe('new')
    expect(dec(m.get(Buffer.from('b').toString('hex'))!.value)).toBe('kept')
    expect(f.stamp()).toBe(s1)
    writeLog(join(dir, '000006.log'), [[{ key: enc('a'), value: enc('new'), seq: 3 }], [{ key: enc('b'), seq: 4, del: true }]])
    expect(f.stamp()).not.toBe(s1)
    expect(newest(f.read().records).get(Buffer.from('b').toString('hex'))!.live).toBe(false)
    // A table is parsed once: same name, size and time → not read again.
    const t = join(dir, '000004.ldb')
    utimesSync(t, 1_700_000_000, 1_700_000_000) // a time that survives being set again exactly
    f.read()
    writeFileSync(t, new Uint8Array(statSync(t).size)) // garbage of the same size…
    utimesSync(t, 1_700_000_000, 1_700_000_000) // …and the same time
    expect(f.read().records.filter((r) => r.file === '000004.ldb').map((r) => dec(r.value))).toEqual(['old', 'kept'])
    expect(new LevelDbFolder(dir).read().damage.length).toBeGreaterThan(0) // a fresh reader does read it
  })
})

describe('following a folder (LevelDbFollower)', () => {
  test('holds only the newest version per key; reports what changed; survives compaction', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ldb-'))
    const k = (s: string) => Buffer.from(s).toString('hex')
    writeTable(join(dir, '000004.ldb'), [{ key: enc('a'), value: enc('a1'), seq: 1 }, { key: enc('b'), value: enc('b1'), seq: 2 }, { key: enc('x'), value: enc('not wanted'), seq: 3 }])
    writeTable(join(dir, '000005.ldb'), [{ key: enc('a'), value: enc('a2'), seq: 4 }])
    const f = new LevelDbFollower(dir)
    const keep = (key: Uint8Array) => dec(key) !== 'x'
    const first = f.latest(keep, 'ab')
    expect([...first.map.values()].map((r) => [dec(r.key), dec(r.value)]).sort()).toEqual([['a', 'a2'], ['b', 'b1']])
    expect(first.damage).toEqual([])
    // Nothing written: nothing parsed, nothing changed.
    expect(f.latest(keep, 'ab').changed).toEqual([])
    // A new write in the log: only it comes back as changed.
    writeLog(join(dir, '000006.log'), [[{ key: enc('b'), value: enc('b2'), seq: 5 }, { key: enc('a'), seq: 6, del: true }]])
    const next = f.latest(keep, 'ab')
    expect(next.changed.map((r) => [dec(r.key), r.live, r.seq])).toEqual([['b', true, 5], ['a', false, 6]])
    expect(dec(next.map.get(k('b'))!.value)).toBe('b2')
    // Compaction: the log and old tables become one new table with the same sequence numbers. Nothing changes.
    rmSync(join(dir, '000004.ldb')); rmSync(join(dir, '000005.ldb')); rmSync(join(dir, '000006.log'))
    writeTable(join(dir, '000007.ldb'), [{ key: enc('a'), seq: 6, del: true } as any, { key: enc('b'), value: enc('b2'), seq: 5 }])
    const after = f.latest(keep, 'ab')
    expect(after.changed).toEqual([])
    expect([...after.map.values()].filter((r) => r.live).map((r) => dec(r.value))).toEqual(['b2'])
  })
})

describe('v8 values', () => {
  const dir = join(import.meta.dir, 'fixtures', 'v8')
  const names = readdirSync(dir).filter((n) => n.endsWith('.bin')).map((n) => n.slice(0, -4))
  test('decodes what V8 itself wrote (node:v8 serialize)', () => {
    expect(names.length).toBeGreaterThan(10)
    for (const n of names) {
      const got = norm(deserializeV8(readFileSync(join(dir, `${n}.bin`))))
      expect({ n, got }).toEqual({ n, got: JSON.parse(readFileSync(join(dir, `${n}.json`), 'utf8')) })
    }
  })
  test('shared references come back as the same object', () => {
    const v = deserializeV8(readFileSync(join(dir, 'shared.bin'))) as any
    expect(v.a).toBe(v.b)
    expect(v.list[0]).toBe(v.a)
  })
  test('the test writer agrees with the decoder', () => {
    const value = { s: 'plain', u: 'ünï 😀', n: [1, -7, 2 ** 40, 0.5], d: new Date(5), m: new Map([['k', null]]), b: [true, false, undefined] }
    expect(norm(deserializeV8(v8(value)))).toEqual(norm(value))
  })
  test('errors come back as Error, of the right kind', () => {
    const [a, b] = deserializeV8(readFileSync(join(dir, 'error.bin'))) as Error[]
    expect(a).toBeInstanceOf(Error)
    expect([a.name, a.message, b.name, b.message]).toEqual(['Error', 'boom', 'TypeError', 'bad type'])
  })
  test('an envelope that is bare V8 (no Blink header of its own) decodes too', () => {
    const bytes = readFileSync(join(dir, 'map.bin'))
    expect(norm(decodeEnvelope(bytes))).toEqual(norm(deserializeV8(bytes)))
  })
  test('drop and redact while decoding: a dropped subtree\'s strings are never decoded; every string can be rewritten', () => {
    const bytes = readFileSync(join(dir, 'replychain.bin'))
    const seen: string[] = []
    const v = deserializeV8(bytes, {
      drop: (p) => p[0] === 'messageMap' && p.length === 2 && p[1] !== '1768557031836',
      redact: (s) => { seen.push(s); return s.replace(/welcome/g, '[x]') },
    }) as any
    expect(Object.keys(v.messageMap)).toEqual(['1768557031836'])
    expect(v.messageMap['1768557031836'].content).toBe('<div>Hello &amp; [x]</div>')
    expect(seen.some((s) => s.includes('日本語'))).toBe(false) // the dropped message's words were never decoded
    expect(v.conversationId).toBe('19:abc@thread.v2')
    // The same through an envelope.
    expect((decodeEnvelope(Uint8Array.from([0xff, 0x10, ...bytes]), undefined, 0, { drop: (p) => p[0] === 'messageMap' }) as any).messageMap).toBeUndefined()
  })
  test('refuses nonsense', () => {
    expect(() => deserializeV8(Uint8Array.from([0xff, 0x0f, 0x6f]))).toThrow()
    expect(() => deserializeV8(Uint8Array.from([0x01]))).toThrow()
    expect(() => deserializeV8(Uint8Array.from([0xff, 0x0f, 0x41, 0xff, 0xff, 0xff, 0x7f]))).toThrow()
  })
})

describe('indexeddb', () => {
  const tdir = () => join(mkdtempSync(join(tmpdir(), 'idb-')), 'https_example.com_0.indexeddb.leveldb')

  test('databases, stores, records and every kind of value wrapping', () => {
    const dir = tdir()
    writeIndexedDb(dir, [
      { id: 1, name: 'alpha', stores: [
        { name: 'plain', records: [{ key: 'a', value: { text: 'hello', n: 1 } }, { key: 'b', value: ['x', null], wrap: 'plain' }, { key: 'bad', value: 1, wrap: 'corrupt' }] },
        { name: 'wrapped', records: [{ key: 's', value: { compressed: 'ünïcödé ✓ 😀' }, wrap: 'snappy' }, { key: 'f', value: { in: 'a blob file' }, wrap: 'blob' }] },
      ] },
      { id: 2, name: 'beta', stores: [{ name: 'other', records: [{ key: 'z', value: 'zed' }] }] },
    ], {
      later: [{ id: 1, name: 'alpha', stores: [{ name: 'plain', records: [{ key: 'a', value: { text: 'hello again' } }, { key: 'b', deleted: true }] }] }],
      snappyTables: true,
    })
    const idb = openIndexedDb(dir)
    expect(idb.databases().map((d) => [d.id, d.name])).toEqual([[1, 'alpha'], [2, 'beta']])
    expect(idb.databases()[0].origin).toBe('https_teams.microsoft.com_0@1')
    expect(idb.stores(1)).toEqual([{ id: 1, name: 'plain' }, { id: 2, name: 'wrapped' }])
    idb.load((db) => db === 1)
    const plain = [...idb.records(1, 1)]
    expect(plain.map((r) => r.key)).toEqual(['a', 'bad'])
    expect(plain[0].value()).toEqual(Object.assign(Object.create(null), { text: 'hello again' }))
    expect(() => plain[1].value()).toThrow()
    expect([...idb.deleted(1, 1)].map((r) => r.key)).toEqual(['b'])
    const wrapped = Object.fromEntries([...idb.records(1, 2)].map((r) => [r.key as string, r.value() as any]))
    expect(wrapped.s.compressed).toBe('ünïcödé ✓ 😀')
    expect(wrapped.f.in).toBe('a blob file')
    // Options reach the V8 reader, through Snappy and blob files too.
    const opts = { drop: (p: readonly string[]) => p[0] === 'in', redact: (x: string) => x.replace('ünïcödé', '[hidden]') }
    const again = Object.fromEntries([...idb.records(1, 2)].map((r) => [r.key as string, r.value(opts) as any]))
    expect(again.s.compressed).toBe('[hidden] ✓ 😀')
    expect(Object.keys(again.f)).toEqual([])
    expect([...idb.records(2, 1)]).toHaveLength(0) // not loaded
    expect(idb.damage).toEqual([])
  })

  test('big database ids: the id is EncodeInt (not a varint), and its blob folder is named in hex', () => {
    const dir = tdir()
    writeIndexedDb(dir, [{ id: 300, name: 'far', stores: [{ name: 's', records: [{ key: 'k', value: { in: 'blob' }, wrap: 'blob' }, { key: 'j', value: 5 }] }] }])
    expect(readdirSync(dir.replace(/\.leveldb$/, '.blob'))).toEqual(['12c']) // 300 in hex
    const idb = openIndexedDb(dir)
    expect(idb.databases().map((d) => [d.id, d.name])).toEqual([[300, 'far']])
    idb.load(() => true)
    const v = Object.fromEntries([...idb.records(300, 1)].map((r) => [r.key as string, r.value()]))
    expect(v).toEqual({ k: Object.assign(Object.create(null), { in: 'blob' }), j: 5 })
    expect(idb.damage).toEqual([])
  })

  test('blob values for readers that walk LevelDB themselves: parseBlobList + blobPath + decodeEnvelope', () => {
    const dir = tdir()
    writeIndexedDb(dir, [{ id: 300, name: 'far', stores: [{ name: 's', records: [{ key: 'k', value: { in: 'blob' }, wrap: 'blob' }] }] }])
    const recs = newest(new LevelDbFolder(dir).read().records)
    const list = [...recs.values()].find((r) => readPrefix(r.key)?.index === 3)!
    const data = [...recs.values()].find((r) => readPrefix(r.key)?.index === 1)!
    const numbers = parseBlobList(list.value)
    expect(numbers.length).toBe(1)
    const blobDir = dir.replace(/\.leveldb$/, '.blob')
    const v = decodeEnvelope(data.value.subarray(1), // after the value's one-byte version varint
      (index) => readFileSync(blobPath(blobDir, 300, numbers[index])))
    expect({ ...(v as object) }).toEqual({ in: 'blob' })
  })

  test('refresh: nothing moved, then a new write', () => {
    const dir = tdir()
    writeIndexedDb(dir, [{ id: 1, name: 'db', stores: [{ name: 's', records: [{ key: 'k', value: 1 }] }] }])
    const idb = openIndexedDb(dir)
    idb.load(() => true)
    const seq = [...idb.records(1, 1)][0].seq
    expect(idb.refresh()).toBe(false)
    // A later write appended to the log.
    const before = readFileSync(join(dir, '000007.log'))
    writeLog(join(dir, 'tmp.log'), [[{ key: Uint8Array.from([0x00, 1, 1, 1, 1, 1, 0, 0x6b]), value: Uint8Array.from([1, ...envelope(2)]), seq: 99 }]])
    appendFileSync(join(dir, '000007.log'), readFileSync(join(dir, 'tmp.log')))
    expect(before.length).toBe(0)
    expect(idb.refresh()).toBe(true)
    const r = [...idb.records(1, 1)][0]
    expect(r.seq).toBeGreaterThan(seq)
    expect(r.value()).toBe(2)
  })
})

describe('indexeddb written by someone else', () => {
  // test/fixtures/teamscache-idb: written by teamscache's Go writer, decoded independently by ccl_chromium_reader (golden.json).
  test('matches the independent decode', () => {
    const dir = join(import.meta.dir, 'fixtures', 'teamscache-idb', 'https_example.test_0.indexeddb.leveldb')
    const idb = openIndexedDb(dir)
    expect(idb.databases().map((d) => [d.id, d.name, d.origin])).toEqual([[1, 'alpha', 'https_example.test_0@1'], [2, 'beta', 'https_example.test_0@1']])
    idb.load(() => true)
    const store = (db: number, name: string) => idb.stores(db).find((s) => s.name === name)!.id
    const vals = (db: number, name: string) => Object.fromEntries([...idb.records(db, store(db, name))].map((r) => { let v: unknown; try { v = norm(r.value()) } catch { v = 'ERR' } return [r.key as string, v] }))
    expect(vals(2, 'plain')).toEqual({ only: 7 })
    const alpha = vals(1, 'plain')
    expect(alpha.a).toEqual({ text: 'hello again' })
    expect(alpha.b).toEqual(['x', null, { $undefined: true }, true])
    expect(alpha.gone).toBeUndefined()
    expect(alpha.bad).toBe('ERR')
    const wrapped = vals(1, 'wrapped')
    expect(wrapped.s).toEqual({ compressed: 'ünïcödé ✓ 😀' })
  })
})

test('finding a few keys reads the same records as reading the folder', () => {
  const dir = mkdtempSync(join(tmpdir(), 'waffles-seek-'))
  const enc = (s: string) => new TextEncoder().encode(s), dec = (b: Uint8Array) => new TextDecoder().decode(b)
  const names = Array.from({ length: 40 }, (_, i) => `k${String(i).padStart(2, '0')}`)
  const table = (file: string, keys: string[], seq: number) => writeTable(join(dir, file), keys.flatMap((k, i) => [{ key: enc(`${k}_b`), value: enc(`${file} ${k}`), seq: seq + i }, { key: enc(`${k}_c`), seq: seq + i, del: true }]), { perBlock: 3, snappy: seq > 100 })
  table('000001.ldb', names, 1)
  table('000002.ldb', names.filter((_, i) => i % 3 === 0), 200)
  writeLog(join(dir, '000003.log'), [[{ key: enc('k07_b'), value: enc('newer'), seq: 500 }]])
  const seeker = new LevelDbSeeker(dir)
  const all = new LevelDbFolder(dir).read().records
  const show = (rs: typeof all) => rs.map((r) => `${dec(r.key)} ${r.seq} ${r.live} ${dec(r.value)} ${r.file}`).sort()
  for (const start of [...names, 'a', 'k', 'k071', 'z']) {
    const inIt = (k: Uint8Array) => { const s = dec(k); return s.startsWith(`${start}_`) ? 0 : s < start ? -1 : 1 }
    expect(show(seeker.find(inIt, () => true))).toEqual(show(all.filter((r) => inIt(r.key) === 0)))
  }
  // A new log entry is seen; a table compacted away is forgotten.
  writeLog(join(dir, '000003.log'), [[{ key: enc('k07_b'), value: enc('newest'), seq: 501 }]])
  rmSync(join(dir, '000001.ldb'))
  const k07 = seeker.find((k) => (dec(k) === 'k07_b' ? 0 : dec(k) < 'k07_b' ? -1 : 1), () => true)
  expect(k07.map((r) => dec(r.value))).toEqual(['newest'])
})
