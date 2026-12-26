// Decrypting WhatsApp Web's at-rest message bodies ("EAR"), and pulling the
// readable text out of the decrypted record. Used by ./bridges/whatsapp-web.ts.
//
// Each message row keeps its words in `msgRowOpaqueData` = { _data, iv, ... }:
// AES-CBC (128- or 256-bit), 16-byte IV, PKCS#7 padding. The key is WhatsApp's
// own, derived in the browser from material that never lands on disk in usable
// form; the companion extension captures it once from the owner's own live
// session (see tools/ and the bridge). With the key, the whole local store
// decrypts offline. The decrypted record is a protobuf; the message text sits
// in its string fields (conversation / extended-text / captions), which
// `extractText` walks out, skipping media blobs and binary.

import { createDecipheriv } from 'node:crypto'
import type { MsgRowOpaque } from './firefox-idb'

// Decrypt one opaque body. Returns the unpadded plaintext, or null if the key
// or padding doesn't fit (so callers can try other candidate keys).
export function decryptOpaque(key: Buffer, opaque: MsgRowOpaque): Buffer | null {
  const data = opaque._data, iv = opaque.iv
  if (!Buffer.isBuffer(data) || !Buffer.isBuffer(iv) || iv.length !== 16 || data.length === 0 || data.length % 16 !== 0) return null
  if (key.length !== 16 && key.length !== 32) return null
  try {
    const d = createDecipheriv(key.length === 16 ? 'aes-128-cbc' : 'aes-256-cbc', key, iv)
    d.setAutoPadding(false)
    const out = Buffer.concat([d.update(data), d.final()])
    const n = out[out.length - 1]
    if (n < 1 || n > 16 || n > out.length) return null
    for (let i = 0; i < n; i++) if (out[out.length - 1 - i] !== n) return null
    return out.subarray(0, out.length - n)
  } catch { return null }
}

// A decrypted record looks like a protobuf and consumes its whole buffer.
export function looksLikeProto(b: Buffer): boolean {
  let p = 0, fields = 0
  while (p < b.length) {
    let shift = 0, tag = 0
    while (p < b.length) { const c = b[p++]; tag |= (c & 0x7f) << shift; if (!(c & 0x80)) break; shift += 7; if (shift > 35) return false }
    const wire = tag & 7
    if ((tag >>> 3) === 0) return false
    if (wire === 0) { while (p < b.length && (b[p++] & 0x80)) {} }
    else if (wire === 2) { let sh = 0, len = 0; while (p < b.length) { const c = b[p++]; len |= (c & 0x7f) << sh; if (!(c & 0x80)) break; sh += 7 } p += len; if (p > b.length) return false }
    else if (wire === 5) p += 4
    else if (wire === 1) p += 8
    else return false
    fields++
  }
  return p === b.length && fields > 0
}

const isMediaBlob = (s: string) => /^\/9j\/|^iVBOR|^data:/.test(s) || (s.length > 100 && /^[A-Za-z0-9+/=_-]+$/.test(s))

// The decrypted body is a wrapper whose field #1 is the content sub-message.
// Inside that sub-message, WhatsApp keeps the words the person wrote in known
// fields: #1 is the conversation text (and the full text of a link message),
// #3 is a media caption. Other fields are the media thumbnail (#1 of a media
// message), link-preview title/description (#11–#13), quoted context and binary
// metadata — none of which is the message itself. So we read only #1 and #3 of
// the content sub-message, which gives clean text with no stray bytes.

// The wire-type-2 fields of a protobuf, by field number (first wins).
function wire2Fields(b: Buffer): Map<number, Buffer> {
  const out = new Map<number, Buffer>()
  let p = 0
  while (p < b.length) {
    let shift = 0, tag = 0
    while (p < b.length) { const c = b[p++]; tag |= (c & 0x7f) << shift; if (!(c & 0x80)) break; shift += 7; if (shift > 35) return out }
    const wire = tag & 7, field = tag >>> 3
    if (field === 0) break
    if (wire === 0) { while (p < b.length && (b[p++] & 0x80)) {} }
    else if (wire === 5) p += 4
    else if (wire === 1) p += 8
    else if (wire === 2) { let sh = 0, len = 0; while (p < b.length) { const c = b[p++]; len |= (c & 0x7f) << sh; if (!(c & 0x80)) break; sh += 7 } if (!out.has(field)) out.set(field, b.subarray(p, p + len)); p += len; if (p > b.length) break }
    else break
  }
  return out
}

// A field's bytes as message text, or null when it is binary, a media blob, or
// carries control characters (i.e. not something the person typed).
// `anyWords`: from the field that is only ever the message's own text, so "😂" and "??" count too.
function asText(buf: Buffer | undefined, anyWords = false): string | null {
  if (!buf || buf.length === 0) return null
  let s: string
  try { s = new TextDecoder('utf-8', { fatal: true }).decode(buf) } catch { return null }
  const t = s.trim()
  if (!t || !(anyWords || /[\p{L}\p{N}\p{Extended_Pictographic}\p{Regional_Indicator}]/u.test(t)) || isMediaBlob(t)) return null
  for (const ch of t) { const c = ch.codePointAt(0)!; if (c < 32 && c !== 9 && c !== 10 && c !== 13) return null }
  return t
}

// The message's own text lines: the conversation/link text (content #1) and any
// media caption (content #3). Empty for media/system records with neither.
export function extractText(pt: Buffer): string[] {
  const top = wire2Fields(pt)
  const w1 = top.get(1)
  const content = w1 && looksLikeProto(w1) ? wire2Fields(w1) : top
  const parts: string[] = []
  const body = asText(content.get(1), content !== top); if (body) parts.push(body)
  const caption = asText(content.get(3)); if (caption && caption !== body) parts.push(caption)
  return parts
}

// The small preview WhatsApp puts inside a photo's own message (content #1, base64), or null.
export function messageThumb(pt: Buffer): Buffer | null {
  const w1 = wire2Fields(pt).get(1)
  const pic = w1 && looksLikeProto(w1) ? wire2Fields(w1).get(1) : undefined
  return pic && pic.subarray(0, 4).toString('latin1') === '/9j/' ? Buffer.from(pic.toString('latin1'), 'base64') : null
}

// The message text as one block (body, then caption), or '' when there is none
// (media/system records: the bridge labels those by kind instead).
export function messageText(pt: Buffer): string {
  return extractText(pt).join('\n')
}
