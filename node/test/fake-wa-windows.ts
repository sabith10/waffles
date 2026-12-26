// A pretend WhatsApp for Windows: the IndexedDB folder WebView2 keeps
// (model-storage: message, chat, contact, group-metadata) and the Local
// Storage entry with the owner's number, written in Chromium's formats by
// fixtures/idb-writer.ts. Message text is never there in the clear (as in the
// real app): each message has only `msgRowOpaqueData`, encrypted the way
// WhatsApp does it with KEY, a key made up for this run. `takeKey` hands that
// key to a bridge the way the real app would be asked for it.

import { createCipheriv, randomBytes } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { entryFile } from './fixtures/discord-cache-writer'
import { idbPut, varint, writeIndexedDb, writeLog, type IdbRec } from './fixtures/idb-writer'

export const ME = '447700900000'
export const MUM = '447700900111@c.us'
export const SAM_LID = '98765432101234@lid'
export const SAM_PHONE = '447700900222'
export const FAMILY = '120363000000000001@g.us'
export const NEWS = '120363999999999999@newsletter'
export const KEY = randomBytes(16)
export const capture = (...keys: Buffer[]) => ({ derivedAesCbc: keys.map((k) => ({ key: k.toString('base64') })) })
export const takeKey = async () => capture(randomBytes(16), KEY)

// A message body as WhatsApp stores it: a protobuf whose field 1 is the
// content, in which field 1 is the words and field 3 a caption; AES-CBC.
const pb = (field: number, b: Uint8Array) => Buffer.concat([Buffer.from([(field << 3) | 2, ...varint(b.length)]), b])
export function sealed(words: string, o: { caption?: boolean; key?: Buffer; thumb?: Buffer } = {}) {
  const key = o.key || KEY, iv = randomBytes(16)
  const c = createCipheriv(key.length === 16 ? 'aes-128-cbc' : 'aes-256-cbc', key, iv)
  return { _keyId: 1, _scheme: 1, iv: new Uint8Array(iv), _data: new Uint8Array(Buffer.concat([c.update(pb(1, Buffer.concat([...(o.thumb ? [pb(1, Buffer.from(o.thumb.toString('base64')))] : []), pb(o.caption ? 3 : 1, Buffer.from(words))]))), c.final()])) }
}

const STORES = ['message', 'chat', 'contact', 'group-metadata']
const day = 86400
// A message record as WhatsApp Web stores it (no words in the clear).
// `words`: what was typed (a caption, for a photo); a plain message says 'hello' unless told otherwise.
export function msg(o: { fromMe?: boolean; chat: string; stanza: string; participant?: string; type?: string; t: number; quoted?: string; words?: string; thumb?: Buffer; filehash?: string }) {
  const id = `${o.fromMe ? 'true' : 'false'}_${o.chat}_${o.stanza}${o.participant ? `_${o.participant}` : ''}`
  const [user, server] = o.chat.split('@')
  return {
    id, rowId: 1, type: o.type || 'chat', t: o.t, from: o.fromMe ? `${ME}@c.us` : o.chat,
    to: { _serialized: o.chat, server, user }, ...(o.participant ? { author: { _serialized: o.participant, server: 'lid', user: o.participant.split('@')[0] } } : {}),
    ack: 2, viewMode: 'VISIBLE', ...(o.quoted ? { quotedStanzaID: o.quoted } : {}), ...(o.filehash ? { filehash: o.filehash } : {}),
    msgRowOpaqueData: sealed(o.words ?? ((o.type || 'chat') === 'chat' ? 'hello' : ''), { caption: (o.type || 'chat') !== 'chat', thumb: o.thumb }),
  }
}

export type FakeWaWindows = { dir: string; now: number; put: (store: string, key: string, value: unknown, opts?: { deleted?: boolean }) => void; cachePicture: (filehash: string, body: Buffer) => void }

export function fakeWhatsAppWindows(root: string, now = Math.floor(Date.now() / 1000)): FakeWaWindows {
  const dir = join(root, 'IndexedDB')
  const level = join(dir, 'https_web.whatsapp.com_0.indexeddb.leveldb')
  const m = (o: Parameters<typeof msg>[0]): IdbRec => { const v = msg(o); return { key: v.id, value: v } }
  writeIndexedDb(level, [
    { id: 1, name: 'wawc', stores: [{ name: 'user', records: [] }] },
    {
      id: 2, name: 'model-storage', stores: [
        { name: 'message', records: [
          m({ chat: MUM, stanza: 'MUM1', t: now - 3 * day, words: 'are you coming on Sunday?' }),
          m({ chat: MUM, stanza: 'MUM2', fromMe: true, t: now - 3 * day + 60, quoted: 'MUM1', words: 'yes, at two' }),
          m({ chat: MUM, stanza: 'MUM3', type: 'image', t: now - 2 * day, words: 'the garden' }),
          m({ chat: SAM_LID, stanza: 'SAM1', type: 'ptt', t: now - day }),
          m({ chat: FAMILY, stanza: 'FAM1', participant: SAM_LID, t: now - 3600, words: 'running late' }),
          m({ chat: FAMILY, stanza: 'FAM2', type: 'gp2', participant: SAM_LID, t: now - 3500 }), // "Sam joined": left out
          m({ chat: NEWS, stanza: 'NEWS1', t: now - 100 }), // a channel: left out
          m({ chat: MUM, stanza: 'OLD1', t: now - 400 * day }), // older than a year: in by default, out with --days 365
        ] },
        { name: 'chat', records: [
          { key: MUM, value: { id: MUM, t: now - 2 * day, unreadCount: 1, archive: false } },
          { key: SAM_LID, value: { id: SAM_LID, t: now - day, unreadCount: 0, archive: true } },
          { key: FAMILY, value: { id: FAMILY, t: now - 3600, unreadCount: -1, name: 'Family' } },
          { key: NEWS, value: { id: NEWS, t: now - 100, unreadCount: 3 } },
        ] },
        { name: 'contact', records: [
          { key: MUM, value: { id: MUM, name: 'Mum', shortName: 'Mum', pushname: 'Margaret', isAddressBookContact: 1 } },
          { key: SAM_LID, value: { id: SAM_LID, pushname: 'Sam', phoneNumber: `${SAM_PHONE}@c.us` } },
        ] },
        { name: 'group-metadata', records: [{ key: FAMILY, value: { id: FAMILY, subject: 'Family', creation: now - 900 * day } }] },
      ],
    },
  ], { origin: 'https_web.whatsapp.com_0@1' })
  // Local Storage: "_<origin>\0\x01last-wid-md" → "\x01<number>:<device>@c.us".
  const ls = join(root, 'Local Storage', 'leveldb')
  mkdirSync(ls, { recursive: true })
  const enc = (s: string) => Uint8Array.from([...s].map((c) => c.charCodeAt(0)))
  writeLog(join(ls, '000003.log'), [[{ key: enc('_https://web.whatsapp.com\0\x01last-wid-md'), value: enc(`\x01${ME}:7@c.us`), seq: 1 }]])
  let seq = 1000
  return {
    dir, now,
    // A picture WhatsApp has shown lately, as its cache keeps it.
    cachePicture: (filehash, body) => void entryFile(join(root, 'Service Worker', 'CacheStorage', 'aa', 'bb'), String(seq++).padStart(16, '0'),
      `https://_media_cache_v2_.whatsapp.com/lru-media-array-buffer-cache_${encodeURIComponent(filehash)}`, { body: null, raw: body }),
    put: (store, key, value, opts) => idbPut(level, 2, STORES.indexOf(store) + 1, key, value, seq++, opts),
  }
}
