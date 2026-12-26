// The pictures WhatsApp Web keeps (WhatsApp for Windows, ZapZap): what it has
// shown lately, decrypted, in the browser's CacheStorage beside IndexedDB:
//
//   Service Worker/CacheStorage/<origin>/<cache>/<hash>_0
//
// One file per picture, in the same layout as Chromium's HTTP cache (../bridges/
// discord-cache.ts reads that), under the made-up address
// https://_media_cache_v2_.whatsapp.com/lru-media-array-buffer-cache_<the picture's file hash>. WhatsApp
// drops old ones by itself. Read-only.

import { readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { readKey, readResponse } from '../bridges/discord-cache'
import { pictureMime } from './picture'

const MEDIA = /^https:\/\/_media_cache_v\d+_\.whatsapp\.com\/[a-z-]+_((?:[A-Za-z0-9+/]|%2B|%2F){43}(?:=|%3D))/i

export class WaMediaCache {
  private seen = new Map<string, { stamp: string; hash: string | null }>() // cache file → whose picture it is
  constructor(readonly dir: string) {}

  // The picture with this file hash (base64, as on the message record), or null.
  find(hash: string): { data: Uint8Array; mime: string } | null {
    // Notes about a file are kept under its hash too: take the entry that is a picture.
    for (const path of this.paths()) {
      if (this.hashOf(path) !== hash) continue
      const body = readResponse(path)?.body
      const mime = body && pictureMime(body)
      if (mime) return { data: body, mime }
    }
    return null
  }
  private hashOf(path: string): string | null {
    try {
      const st = statSync(path)
      const stamp = `${st.size}:${st.mtimeMs}`
      const had = this.seen.get(path)
      if (had?.stamp === stamp) return had.hash
      const m = MEDIA.exec(readKey(path) || '')
      const hash = m && decodeURIComponent(m[1])
      this.seen.set(path, { stamp, hash })
      return hash
    } catch { return null }
  }
  private paths(): string[] {
    const under = (d: string) => { try { return readdirSync(d).map((n) => join(d, n)) } catch { return [] } }
    const all = under(this.dir).flatMap(under).flatMap(under).filter((p) => p.endsWith('_0'))
    if (this.seen.size > all.length) { const now = new Set(all); for (const p of this.seen.keys()) if (!now.has(p)) this.seen.delete(p) }
    return all
  }
}
