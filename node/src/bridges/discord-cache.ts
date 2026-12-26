// What the Discord desktop app keeps on this computer, read without touching
// Discord. The app (Electron, so Chromium underneath) fetches a channel's
// recent messages over HTTPS when it is opened, and Chromium keeps those
// responses in its HTTP cache, a "simple cache" folder of one file per
// response:
//
//   Mac      ~/Library/Application Support/discord/Cache/Cache_Data/
//   Windows  %APPDATA%\discord\Cache\Cache_Data\
//   Linux    ~/.config/discord/Cache/Cache_Data/
//   (and discordptb / discordcanary beside them)
//
// (On Windows the folder is Chromium's older "blockfile" cache instead:
// ./blockfile-cache.ts reads that, and DiscordCache below uses whichever is there.)
//
// Each file is <hash>_0: a 24-byte header, the request's key (its URL), the
// response body (stream 1, gzip/brotli as sent), then the response headers
// (stream 0), each stream closed by a 24-byte end record.
//
// Only that folder is read, read-only, and of it only the responses Waffles
// needs: a file's key is read first, and its body only when the URL is one of
// ALLOWED below (messages, and the few that name people, servers and
// channels). Local Storage and Cookies (where the app's sign-in lives) are
// never opened, nor is any cached response whose URL is not on that list
// (some carry tokens for other services). Nothing is sent anywhere: no
// request is ever made to Discord.
//
// Messages arrive in the app live over a websocket, which Chromium does not
// cache, so what is here is each channel as it was the last time the app
// fetched it (opening it, scrolling back, searching): not an archive, and not
// live.

import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib'
import { BlockfileReader, isBlockfileCache, type BlockEntry } from './blockfile-cache'

const HEADER = 24
const EOF_MAGIC = Buffer.from([0xd8, 0x41, 0x0d, 0x97, 0x45, 0x6f, 0xfa, 0xf4]) // 0xf4fa6f45970d41d8, little-endian
const HEAD_MAGIC = Buffer.from([0x30, 0x5c, 0x72, 0xa7, 0x1b, 0x6d, 0xfb, 0xfc]) // 0xfcfb6d1ba7725c30
const FLAG_KEY_SHA256 = 2

// The responses read, by what they are. Anything else is never decoded.
export type CacheKind = 'messages' | 'search' | 'pins' | 'mentions' | 'threads' | 'me' | 'relationships' | 'user' | 'guild' | 'invite' | 'channel' | 'channels' | 'guilds'
const API = String.raw`https://(?:(?:ptb|canary)\.)?discord(?:app)?\.com/api/v\d+/`
const ALLOWED: [CacheKind, RegExp][] = [
  ['messages', new RegExp(`^${API}channels/\\d+/messages(?:\\?|$)`)],
  ['pins', new RegExp(`^${API}channels/\\d+/messages/pins(?:\\?|$)`)],
  ['threads', new RegExp(`^${API}channels/\\d+/threads/search(?:\\?|$)`)],
  ['search', new RegExp(`^${API}(?:guilds|channels)/\\d+/messages/search(?:\\?|$)`)],
  ['mentions', new RegExp(`^${API}users/(?:@|%40)me/mentions(?:\\?|$)`)],
  ['me', new RegExp(`^${API}users/(?:@|%40)me(?:\\?|$)`)],
  ['relationships', new RegExp(`^${API}users/(?:@|%40)me/relationships(?:\\?|$)`)],
  ['user', new RegExp(`^${API}users/\\d+/profile(?:\\?|$)`)],
  ['guild', new RegExp(`^${API}guilds/\\d+(?:/profile)?(?:\\?|$)`)],
  ['invite', new RegExp(`^${API}invites/[A-Za-z0-9-]+(?:\\?|$)`)],
  // What names channels and servers: a message page carries neither its channel's
  // name nor its server (Discord sends those over its websocket), so these are
  // the only places the cache has them.
  ['channel', new RegExp(`^${API}channels/\\d+(?:\\?|$)`)],
  ['channels', new RegExp(`^${API}(?:guilds/\\d+/channels|users/(?:@|%40)me/channels)(?:\\?|$)`)],
  ['guilds', new RegExp(`^${API}users/(?:@|%40)me/guilds(?:\\?|$)`)],
]

// The URL inside a cache key ("1/0/_dk_<site> <site> <url>" or just "<url>").
export function urlOfKey(key: string): string {
  const i = key.lastIndexOf(' ')
  return i >= 0 ? key.slice(i + 1) : key.replace(/^1\/0\//, '')
}
export function kindOf(url: string): CacheKind | null {
  if (/token|oauth|auth\//i.test(url)) return null
  for (const [k, re] of ALLOWED) if (re.test(url)) return k
  return null
}

// Where the Discord apps keep their data, stable first. WAFFLES_DISCORD_DIR overrides
// (tests point it at a fixture, or nowhere; a list split by , or ;).
export function discordDirs(env = process.env, platform: string = process.platform): string[] {
  if (env.WAFFLES_DISCORD_DIR) return env.WAFFLES_DISCORD_DIR.split(/[,;]/).filter(Boolean)
  const h = homedir()
  const base = platform === 'darwin' ? join(h, 'Library', 'Application Support')
    : platform === 'win32' ? env.APPDATA || join(h, 'AppData', 'Roaming')
    : env.XDG_CONFIG_HOME || join(h, '.config')
  const dirs = ['discord', 'discordptb', 'discordcanary'].map((n) => join(base, n))
  // Linux: also the Snap and Flatpak installs, which keep their data in their own folders.
  if (platform === 'linux') dirs.push(join(h, 'snap', 'discord', 'current', '.config', 'discord'), join(h, '.var', 'app', 'com.discordapp.Discord', 'config', 'discord'))
  // Vesktop (discord.com in its own window, common on Linux) keeps the same cache one folder down.
  dirs.push(join(base, 'vesktop', 'sessionData'))
  if (platform === 'linux') dirs.push(join(h, '.var', 'app', 'dev.vencord.Vesktop', 'config', 'vesktop', 'sessionData'))
  return dirs
}
export const cacheDirOf = (dir: string) => join(dir, 'Cache', 'Cache_Data')

// The data folders that have a Discord HTTP cache in them.
export function findDiscordCaches(env = process.env, platform: string = process.platform): string[] {
  return discordDirs(env, platform).filter((d) => { try { return existsSync(cacheDirOf(d)) } catch { return false } })
}

// Is the Discord app installed here? Looks only at the app and its folder (no prompt).
export function discordInstalled(env = process.env, platform: string = process.platform): boolean {
  if (env.WAFFLES_DISCORD_DIR !== undefined) return findDiscordCaches(env, platform).length > 0
  if (platform === 'darwin' && (existsSync('/Applications/Discord.app') || existsSync(join(homedir(), 'Applications', 'Discord.app')))) return true
  return findDiscordCaches(env, platform).length > 0
}

export type CacheEntry = { file: string; size: number; mtimeMs: number; url: string | null; kind: CacheKind | null }

// The key of one cache file, reading only its header and key (never the body).
export function readKey(path: string): string | null {
  let fd = -1
  try {
    fd = openSync(path, 'r')
    const head = Buffer.alloc(HEADER)
    if (readSync(fd, head, 0, HEADER, 0) < HEADER || !head.subarray(0, 8).equals(HEAD_MAGIC)) return null
    const len = head.readUInt32LE(12)
    if (!len || len > 8192) return null
    const key = Buffer.alloc(len)
    if (readSync(fd, key, 0, len, HEADER) < len) return null
    return key.toString('utf8')
  } catch {
    return null
  } finally {
    if (fd >= 0) try { closeSync(fd) } catch {}
  }
}

// One cache file's response: its body (decoded) and the time the server sent it.
export function readResponse(path: string): { body: Buffer; date: number | null; status: number | null } | null {
  let fd = -1
  try {
    fd = openSync(path, 'r')
    const size = statSync(path).size
    if (size < HEADER * 2 || size > 64 * 1024 * 1024) return null
    const b = Buffer.alloc(size)
    readSync(fd, b, 0, size, 0)
    if (!b.subarray(0, 8).equals(HEAD_MAGIC)) return null
    const keyLen = b.readUInt32LE(12)
    const start = HEADER + keyLen
    // Stream 0 (the headers) ends the file: its end record says how long it is.
    let headers = Buffer.alloc(0)
    let end1 = -1
    const eof0 = size - HEADER
    if (b.subarray(eof0, eof0 + 8).equals(EOF_MAGIC)) {
      const flags = b.readUInt32LE(eof0 + 8)
      const len0 = b.readInt32LE(eof0 + 16)
      const s0 = eof0 - len0 - (flags & FLAG_KEY_SHA256 ? 32 : 0)
      if (len0 >= 0 && s0 - HEADER >= start && b.subarray(s0 - HEADER, s0 - HEADER + 8).equals(EOF_MAGIC)) {
        headers = b.subarray(s0, s0 + len0)
        end1 = s0 - HEADER
      }
    }
    if (end1 < 0) {
      // Not the layout expected: the first end record after the key closes the body.
      end1 = b.indexOf(EOF_MAGIC, start)
      if (end1 < 0) return null
      headers = b.subarray(end1)
    }
    return decodeResponse(b.subarray(start, end1), headers.toString('latin1'))
  } catch {
    return null
  } finally {
    if (fd >= 0) try { closeSync(fd) } catch {}
  }
}

// A response body as sent (gzip, brotli, deflate or plain) and its raw headers
// (Chromium's NUL-separated lines): the body decoded, the status and the date.
export function decodeResponse(raw: Buffer, h: string): { body: Buffer; date: number | null; status: number | null } | null {
  const enc = /\x00content-encoding:\s*([a-z-]+)/i.exec(h)?.[1]?.toLowerCase()
  const status = Number(/HTTP\/[\d.]+ (\d{3})/.exec(h)?.[1] || 0) || null
  const date = Date.parse(/\x00date:\s*([^\x00]+)/i.exec(h)?.[1] || '')
  let body: Buffer
  try { body = enc === 'gzip' ? gunzipSync(raw) : enc === 'br' ? brotliDecompressSync(raw) : enc === 'deflate' ? inflateSync(raw) : raw } catch { return null }
  return { body, date: Number.isFinite(date) ? date : null, status }
}

// Follows one cache folder: which files are which, re-reading a key only when
// its file changed. Cheap enough to call every few seconds.
export class DiscordCache {
  readonly dir: string
  private index = new Map<string, CacheEntry>()
  // Blockfile caches (Windows): the last pass's reader, and its entries by id.
  private block: { reader: BlockfileReader; byId: Map<string, BlockEntry> } | null = null
  constructor(dataDir: string) {
    this.dir = cacheDirOf(dataDir)
  }
  // Every file of a kind we read, and the ones that changed since last time.
  scan(): { entries: CacheEntry[]; changed: CacheEntry[]; gone: number } {
    if (isBlockfileCache(this.dir)) return this.scanBlockfile()
    this.block = null
    const names = readdirSync(this.dir).filter((n) => n.endsWith('_0'))
    const seen = new Set<string>()
    const changed: CacheEntry[] = []
    for (const n of names) {
      seen.add(n)
      const path = join(this.dir, n)
      let st: { size: number; mtimeMs: number }
      try { st = statSync(path) } catch { continue }
      const had = this.index.get(n)
      if (had && had.size === st.size && had.mtimeMs === st.mtimeMs) continue
      const key = readKey(path)
      const url = key ? urlOfKey(key) : null
      const e: CacheEntry = { file: path, size: st.size, mtimeMs: st.mtimeMs, url: url && kindOf(url) ? url : null, kind: url ? kindOf(url) : null }
      this.index.set(n, e)
      if (e.kind) changed.push(e)
    }
    let gone = 0
    for (const n of [...this.index.keys()]) if (!seen.has(n)) { this.index.delete(n); gone++ }
    return { entries: [...this.index.values()].filter((e) => e.kind), changed, gone }
  }
  // A blockfile cache: each entry is known by its address (`<folder>#<addr>`);
  // its body's size and its creation time stand in for a file's size and time.
  private scanBlockfile(): { entries: CacheEntry[]; changed: CacheEntry[]; gone: number } {
    const reader = new BlockfileReader(this.dir)
    const byId = new Map<string, BlockEntry>()
    const changed: CacheEntry[] = []
    for (const be of reader.entries()) {
      const url = urlOfKey(be.key)
      const kind = kindOf(url)
      if (!kind) continue
      const id = `${this.dir}#${be.addr.toString(16)}`
      byId.set(id, be)
      const size = be.sizes[1] + be.sizes[0] * 1e9
      const had = this.index.get(id)
      if (had && had.size === size && had.mtimeMs === be.created) continue
      const e: CacheEntry = { file: id, size, mtimeMs: be.created, url, kind }
      this.index.set(id, e)
      changed.push(e)
    }
    let gone = 0
    for (const id of [...this.index.keys()]) if (!byId.has(id)) { this.index.delete(id); gone++ }
    this.block = { reader, byId }
    return { entries: [...this.index.values()], changed, gone }
  }
  private readBlock(id: string) {
    const be = this.block?.byId.get(id)
    if (!be || !this.block) return null
    const body = this.block.reader.stream(be, 1)
    const headers = this.block.reader.stream(be, 0)
    if (!body || !headers) return null
    return decodeResponse(body, headers.toString('latin1'))
  }
  // The JSON of one entry we read, or null.
  json(e: CacheEntry): { value: unknown; date: number | null } | null {
    if (!e.kind) return null
    const r = this.block && e.file.includes('#') ? this.readBlock(e.file) : readResponse(e.file)
    if (!r || (r.status && r.status !== 200)) return null
    try { return { value: JSON.parse(r.body.toString('utf8')), date: r.date } } catch { return null }
  }
}
