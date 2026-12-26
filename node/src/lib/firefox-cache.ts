// The pictures WhatsApp Web keeps in Firefox: what it has shown lately,
// decrypted, in the browser's Cache API storage beside IndexedDB:
//
//   <profile>/storage/default/https+++web.whatsapp.com/cache/
//     caches.sqlite             `entries`: each address, and the id of its body
//     morgue/<n>/{<id>}.final   the body, in Snappy's framing format; <n> is the id's last byte
//
// The addresses are the ones Chromium's copy uses (./wa-media.ts). WhatsApp
// drops old pictures by itself. Read-only.

import { Database } from 'bun:sqlite'
import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { pictureMime } from './picture'
import { SnappyError, snappyDecompress } from './snappy'

const ADDRESS = 'https://_media_cache_v%.whatsapp.com/%'
const LIMIT = 64 * 1024 * 1024 // a picture larger than this is not read

// Snappy's framing format: chunks of (type, 3-byte length), each a raw block
// or plain bytes after a 4-byte checksum.
// https://github.com/google/snappy/blob/main/framing_format.txt
export function snappyUnframe(b: Buffer): Buffer {
  const out: Uint8Array[] = []
  let total = 0
  for (let p = 0; p < b.length;) {
    if (p + 4 > b.length) throw new SnappyError('snappy: chunk header cut short')
    const type = b[p], end = p + 4 + b.readUIntLE(p + 1, 3)
    if (end > b.length) throw new SnappyError('snappy: chunk cut short')
    if (type === 0 || type === 1) {
      const body = b.subarray(p + 8, end)
      const part = type === 0 ? snappyDecompress(body) : body
      if ((total += part.length) > LIMIT) throw new SnappyError('snappy: too large')
      out.push(part)
    } else if (type < 0x80) throw new SnappyError(`snappy: unknown chunk ${type}`)
    p = end
  }
  return Buffer.concat(out)
}

export class FirefoxWaMedia {
  readonly dir: string
  constructor(storeDir: string) { this.dir = join(storeDir, 'cache') }

  // The picture with this file hash (base64, as on the message record), or null.
  find(hash: string): { data: Uint8Array; mime: string } | null {
    let ids: string[]
    try {
      const db = new Database(join(this.dir, 'caches.sqlite'), { readonly: true })
      try {
        ids = (db.query('SELECT request_url_no_query u, response_body_id id FROM entries WHERE request_url_no_query LIKE ? AND response_body_id IS NOT NULL').all(ADDRESS) as { u: string; id: string }[])
          .filter((r) => { try { return decodeURIComponent(r.u.slice(r.u.lastIndexOf('cache_') + 6)).startsWith(hash) } catch { return false } })
          .map((r) => r.id)
      } finally { db.close() }
    } catch { return null }
    // Notes about a file are kept under its hash too: take the entry that is a picture.
    for (const id of ids) {
      if (!/^\{[0-9a-f-]{36}\}$/i.test(id)) continue // it names a file
      try {
        const path = join(this.dir, 'morgue', String(parseInt(id.slice(-3, -1), 16)), `${id}.final`)
        if (statSync(path).size > LIMIT) continue
        const data = snappyUnframe(readFileSync(path))
        const mime = pictureMime(data)
        if (mime) return { data, mime }
      } catch {}
    }
    return null
  }
}
