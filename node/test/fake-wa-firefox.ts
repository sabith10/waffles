// A made-up WhatsApp Web in Firefox: IndexedDB in SQLite (structured clones,
// Snappy, bodies encrypted as WhatsApp does) and its picture cache.
import { Database } from 'bun:sqlite'
import { createCipheriv, randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const word = (data: number, tag: number) => { const b = Buffer.alloc(8); b.writeUInt32LE(data >>> 0, 0); b.writeUInt32LE(tag >>> 0, 4); return b }
const pad = (b: Buffer) => Buffer.concat([b, Buffer.alloc((8 - (b.length % 8)) % 8)])
function clone(v: unknown): Buffer {
  // Tags as in Firefox's js/src/vm/StructuredClone.cpp, not as our reader has them.
  if (v === null) return word(0, 0xffff0000)
  if (v === undefined) return word(0, 0xffff0001)
  if (typeof v === 'boolean') return word(v ? 1 : 0, 0xffff0002)
  if (typeof v === 'number') { if (Number.isInteger(v) && Math.abs(v) < 2 ** 31) return word(v, 0xffff0003); const b = Buffer.alloc(8); b.writeDoubleLE(v); return b }
  if (typeof v === 'string') return Buffer.concat([word(v.length, 0xffff0004), pad(Buffer.from(v, 'utf16le'))])
  if (Buffer.isBuffer(v)) { const n = Buffer.alloc(8); n.writeBigUInt64LE(BigInt(v.length)); return Buffer.concat([word(0, 0xffff001f), n, pad(v)]) }
  return Buffer.concat([word(0, 0xffff0008), ...Object.entries(v as object).flatMap(([k, x]) => [clone(k), clone(x)]), word(0, 0xffff0013)])
}
const varint = (n: number) => { const out: number[] = []; do { out.push((n & 0x7f) | (n > 0x7f ? 0x80 : 0)); n >>>= 7 } while (n); return Buffer.from(out) }
// Snappy that never finds anything to compress: valid all the same.
export const snappy = (b: Buffer) => { const n = b.length - 1; return Buffer.concat([varint(b.length), Buffer.from([61 << 2, n & 0xff, n >> 8]), b]) }
export const frame = (type: number, body: Buffer) => { const h = Buffer.alloc(4); h.writeUInt32LE(body.length, 0); return Buffer.concat([Buffer.from([type]), h.subarray(0, 3), body]) }
const field = (n: number, b: Buffer) => Buffer.concat([Buffer.from([(n << 3) | 2]), varint(b.length), b])

export type Row = { id: string; t: number; type?: string; text?: string; caption?: string; thumb?: Buffer; filehash?: string; isViewOnce?: boolean }
export function fakeFirefox(dir: string) {
  const key = randomBytes(16)
  let rowId = 0
  for (const d of ['idb', 'cache/morgue']) mkdirSync(join(dir, d), { recursive: true })
  const db = new Database(join(dir, 'idb', '1.sqlite'))
  db.exec('CREATE TABLE database (name TEXT); CREATE TABLE object_store (id INTEGER PRIMARY KEY, name TEXT); CREATE TABLE object_data (object_store_id INTEGER, key BLOB, data BLOB, file_ids TEXT, PRIMARY KEY (object_store_id, key)) WITHOUT ROWID')
  db.query('INSERT INTO database VALUES (?)').run('model-storage')
  const stores = ['message', 'chat', 'contact', 'group-metadata', 'reactions']
  stores.forEach((s, i) => db.query('INSERT INTO object_store VALUES (?, ?)').run(i + 1, s))
  const put = (store: string, id: string, v: object) => {
    const k = Buffer.concat([Buffer.from([0x30]), Buffer.from(id, 'latin1').map((c) => c + 1)])
    db.query('INSERT OR REPLACE INTO object_data VALUES (?, ?, ?, NULL)').run(stores.indexOf(store) + 1, k, snappy(Buffer.concat([word(3, 0xfff10000), clone(v)])))
  }
  const cache = new Database(join(dir, 'cache', 'caches.sqlite'))
  cache.exec('CREATE TABLE entries (id INTEGER PRIMARY KEY, request_url_no_query TEXT, response_body_id TEXT)')
  return {
    key,
    put,
    message(r: Row) {
      const words = r.thumb ? Buffer.concat([field(1, Buffer.from(r.thumb.toString('base64'))), ...(r.caption ? [field(3, Buffer.from(r.caption))] : [])]) : field(1, Buffer.from(r.text || ''))
      const iv = randomBytes(16), c = createCipheriv('aes-128-cbc', key, iv)
      const { text, caption, thumb, ...rest } = r
      put('message', r.id, { type: 'chat', ...rest, rowId: ++rowId, msgRowOpaqueData: { _data: Buffer.concat([c.update(field(1, words)), c.final()]), iv } })
    },
    react(to: string, who: string, emoji: string, timestamp: number, mine = false) {
      put('reactions', `${to}${who}`, { parentMsgKey: to, senderUserJid: who, msgKey: `${mine}_1@lid_R${timestamp}`, reactionText: emoji, timestamp })
    },
    unreact(to: string, who: string) { db.query('DELETE FROM object_data WHERE object_store_id = 5 AND instr(key, ?) > 0').run(Buffer.from(`${to}${who}`, 'latin1').map((c) => c + 1)) },
    picture(hash: string, body: Buffer) {
      const id = `{${randomUUID()}}`, d = join(dir, 'cache', 'morgue', String(parseInt(id.slice(-3, -1), 16)))
      mkdirSync(d, { recursive: true }); writeFileSync(join(d, `${id}.final`), body)
      cache.query('INSERT INTO entries (request_url_no_query, response_body_id) VALUES (?, ?)').run(`https://_media_cache_v2_.whatsapp.com/lru-media-array-buffer-cache_${encodeURIComponent(hash)}`, id)
    },
    close() { db.close(); cache.close() },
  }
}
