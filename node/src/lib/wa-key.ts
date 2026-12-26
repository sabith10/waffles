// The key that decrypts WhatsApp Web's stored message text (./wa-ear.ts), for
// the bridges that read a Chromium store (WhatsApp for Windows, ZapZap).
//
// WhatsApp's page derives the key each time it starts and never writes it to
// disk in a usable form, so it is captured once from the person's own running
// app (./wa-capture.ts). A capture is a list of candidates; the one that
// decrypts the store is kept in <bridge folder>/key.json, readable only by
// its owner, and removed when the bridge is unlinked.

import { mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { writePrivate } from '../paths'
import { decryptOpaque, looksLikeProto, messageText, messageThumb } from './wa-ear'

export type Opaque = { _data: Buffer; iv: Buffer }
export type Capture = { derivedAesCbc?: { key: string }[]; rawImport?: { key: string }[] }

// Bytes as Chromium's reader gives them (a Uint8Array, or a typed-array view).
const bytes = (v: unknown): Buffer | null =>
  v instanceof Uint8Array ? Buffer.from(v.buffer, v.byteOffset, v.byteLength) : v && typeof v === 'object' && (v as { bytes?: unknown }).bytes instanceof Uint8Array ? bytes((v as { bytes: Uint8Array }).bytes) : null

// A message record's encrypted body, or null when it has none.
export function opaqueOf(record: unknown): Opaque | null {
  const o = (record as { msgRowOpaqueData?: { _data?: unknown; iv?: unknown } } | null)?.msgRowOpaqueData
  const data = bytes(o?._data), iv = bytes(o?.iv)
  return data && iv && iv.length === 16 && data.length > 0 && data.length % 16 === 0 ? { _data: data, iv } : null
}

// The words of a message record, or '' (no key, no body, or nothing typed).
export function textOf(key: Buffer | null, record: unknown): string {
  if (!key) return ''
  const o = opaqueOf(record)
  const plain = o && decryptOpaque(key, o)
  return plain ? messageText(plain) : ''
}

// The preview inside a photo's record, or null.
export function thumbOf(key: Buffer | null, record: unknown): Buffer | null {
  const o = key && opaqueOf(record)
  const plain = o && decryptOpaque(key, o)
  return plain ? messageThumb(plain) : null
}

export function candidateKeys(capture: unknown): Buffer[] {
  const cap = (capture || {}) as Capture
  const out: Buffer[] = []
  for (const x of [...(cap.derivedAesCbc || []), ...(cap.rawImport || [])]) {
    if (typeof x?.key !== 'string') continue
    const b = Buffer.from(x.key, 'base64')
    if ((b.length === 16 || b.length === 32) && !out.some((k) => k.equals(b))) out.push(b)
  }
  return out
}

// The candidate that decrypts these bodies (two or more of them), or null.
export function pickKey(candidates: Buffer[], samples: Opaque[]): Buffer | null {
  for (const key of candidates) {
    let good = 0
    for (const o of samples) { const plain = decryptOpaque(key, o); if (plain && looksLikeProto(plain)) good++ }
    if (good >= Math.min(2, samples.length) && good > 0) return key
  }
  return null
}

export function readKey(dir: string): Buffer | null {
  try {
    const b = Buffer.from(String(JSON.parse(readFileSync(join(dir, 'key.json'), 'utf8')).key), 'base64')
    return b.length === 16 || b.length === 32 ? b : null
  } catch { return null }
}

export function writeKey(dir: string, key: Buffer) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const tmp = join(dir, 'key.json.tmp')
  writePrivate(tmp, JSON.stringify({ key: key.toString('base64'), bits: key.length * 8, savedAt: Date.now() }))
  renameSync(tmp, join(dir, 'key.json'))
}

export const dropKey = (dir: string) => rmSync(join(dir, 'key.json'), { force: true })
