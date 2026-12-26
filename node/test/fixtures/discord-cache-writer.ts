// Writes a pretend Discord desktop data folder: Cache/Cache_Data/ in
// Chromium's simple-cache layout (24-byte header, key, body, end record,
// response headers, end record), as ../../src/bridges/discord-cache.ts reads
// it. Every value is made up: no real Discord data is ever committed.
// blockfileCache() writes the same responses in the blockfile layout Chromium
// uses on Windows (../../src/bridges/blockfile-cache.ts).

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'

const HEAD = Buffer.from([0x30, 0x5c, 0x72, 0xa7, 0x1b, 0x6d, 0xfb, 0xfc])
const EOF = Buffer.from([0xd8, 0x41, 0x0d, 0x97, 0x45, 0x6f, 0xfa, 0xf4])

function eof(size: number) {
  const b = Buffer.alloc(24)
  EOF.copy(b, 0)
  b.writeUInt32LE(0, 8)
  b.writeUInt32LE(0, 12)
  b.writeInt32LE(size, 16)
  return b
}

export type CacheSpec = { url: string; body: unknown; date?: number; gzip?: boolean; status?: number; raw?: Buffer }

// One cache file. `name` is the file's hash-like name (any 16 hex digits).
export function cacheFile(dataDir: string, name: string, spec: CacheSpec) {
  return entryFile(join(dataDir, 'Cache', 'Cache_Data'), name, `1/0/_dk_https://discord.com https://discord.com ${spec.url}`, spec)
}
// The same file anywhere, under any key (CacheStorage uses the plain address).
export function entryFile(dir: string, name: string, cacheKey: string, spec: Omit<CacheSpec, 'url'>) {
  mkdirSync(dir, { recursive: true })
  const key = Buffer.from(cacheKey)
  const head = Buffer.alloc(24)
  HEAD.copy(head, 0)
  head.writeUInt32LE(5, 8)
  head.writeUInt32LE(key.length, 12)
  head.writeUInt32LE(0x1234, 16)
  const { body, headers } = streams(spec)
  const file = join(dir, `${name}_0`)
  writeFileSync(file, Buffer.concat([head, key, body, eof(body.length), headers, eof(headers.length)]))
  return file
}

function streams(spec: Omit<CacheSpec, 'url'>) {
  const json = spec.raw ?? Buffer.from(JSON.stringify(spec.body))
  const zip = spec.gzip !== false && !spec.raw
  const body = zip ? gzipSync(json) : json
  const headers = Buffer.from(`\x10\x00\x00\x00pickle-ish\x00HTTP/1.1 ${spec.status ?? 200}\x00content-type: application/json\x00${zip ? 'content-encoding: gzip\x00' : ''}date: ${new Date(spec.date ?? Date.now()).toUTCString()}\x00\x00`, 'latin1')
  return { body, headers }
}

// The blockfile layout (Windows): index, data_1 (256-byte blocks: entries and
// long keys), data_2 (1 KB: headers), data_3 (4 KB: bodies up to 16 KB) and an
// f_XXXXXX file for each bigger body. `collide` chains every entry into one
// bucket, as hash collisions do. `evicted` marks entries (by spec index) not in use.
export function blockfileCache(dataDir: string, specs: CacheSpec[], o: { collide?: boolean; evicted?: number[]; created?: number } = {}) {
  const dir = join(dataDir, 'Cache', 'Cache_Data')
  mkdirSync(dir, { recursive: true })
  const blocks: Record<number, Buffer[]> = { 1: [], 2: [], 3: [] }
  const sizeOf: Record<number, number> = { 1: 256, 2: 1024, 3: 4096 }
  const typeOf: Record<number, number> = { 1: 2, 2: 3, 3: 4 }
  let ext = 0
  const externals: [string, Buffer][] = []
  // Store bytes in data_N (as many blocks as needed, up to 4) or an external file; return the address.
  const put = (file: number, bytes: Buffer): number => {
    const size = sizeOf[file]
    const n = Math.max(1, Math.ceil(bytes.length / size))
    if (n > 4) {
      const num = ++ext
      externals.push([`f_${num.toString(16).padStart(6, '0')}`, bytes])
      return (0x80000000 | num) >>> 0
    }
    const start = blocks[file].length
    const run = Buffer.alloc(n * size)
    bytes.copy(run)
    for (let i = 0; i < n; i++) blocks[file].push(run.subarray(i * size, (i + 1) * size))
    return (0x80000000 | (typeOf[file] << 28) | ((n - 1) << 24) | (file << 16) | start) >>> 0
  }
  const created = BigInt(o.created ?? Date.now()) * 1000n + 11_644_473_600_000_000n
  const entryAddrs: number[] = []
  specs.forEach((spec, i) => {
    const key = Buffer.from(`1/0/${spec.url}`)
    const { body, headers } = streams(spec)
    const e = Buffer.alloc(256)
    e.writeUInt32LE(0x1000 + i, 0) // hash
    e.writeInt32LE(o.evicted?.includes(i) ? 1 : 0, 20)
    e.writeBigUInt64LE(created, 24)
    e.writeInt32LE(key.length, 32)
    if (key.length > 160) e.writeUInt32LE(put(1, key), 36)
    else key.copy(e, 96)
    e.writeInt32LE(headers.length, 40)
    e.writeInt32LE(body.length, 44)
    e.writeUInt32LE(put(2, headers), 56)
    e.writeUInt32LE(put(3, body), 60)
    entryAddrs.push(put(1, e))
  })
  // Chains: each entry's `next` is the following one when they share a bucket.
  const tableLen = 0x100
  const table = Buffer.alloc(tableLen * 4)
  const setNext = (a: number, next: number) => blocks[1][a & 0xffff].writeUInt32LE(next, 4)
  if (o.collide) {
    entryAddrs.forEach((a, i) => { if (i + 1 < entryAddrs.length) setNext(a, entryAddrs[i + 1]) })
    if (entryAddrs.length) table.writeUInt32LE(entryAddrs[0], 7 * 4)
  } else entryAddrs.forEach((a, i) => table.writeUInt32LE(a, (i % tableLen) * 4))
  const head = Buffer.alloc(368)
  head.writeUInt32LE(0xc103cac3, 0)
  head.writeUInt32LE(0x30000, 4)
  head.writeInt32LE(specs.length, 8)
  head.writeInt32LE(tableLen, 28)
  writeFileSync(join(dir, 'index'), Buffer.concat([head, table]))
  writeFileSync(join(dir, 'data_0'), blockFile(0, 36, []))
  for (const f of [1, 2, 3]) writeFileSync(join(dir, `data_${f}`), blockFile(f, sizeOf[f], blocks[f]))
  for (const [name, b] of externals) writeFileSync(join(dir, name), b)
  return dir
}
function blockFile(n: number, size: number, blocks: Buffer[]) {
  const h = Buffer.alloc(8192)
  h.writeUInt32LE(0xc104cac3, 0)
  h.writeUInt32LE(0x30000, 4)
  h.writeInt16LE(n, 8)
  h.writeInt32LE(size, 12)
  h.writeInt32LE(blocks.length, 16)
  return Buffer.concat([h, ...blocks])
}

// A snowflake-ish id from a small number (stable across tests).
export const sid = (n: number) => String(100000000000000000n + BigInt(n))
