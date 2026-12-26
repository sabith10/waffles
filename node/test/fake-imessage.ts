// A pretend Messages app: a small chat.db with the columns the iMessage
// bridge reads, laid out like ~/Library/Messages, and a pretend Contacts
// database beside it. No real Messages, and nothing here can reach the real app.

import { Database } from 'bun:sqlite'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

const APPLE_EPOCH = 978307200
// Nanoseconds since 2001, as macOS 10.13 and later write them.
const apple = (ms: number) => BigInt(Math.round(ms - APPLE_EPOCH * 1000)) * 1000000n

// A message's words the way macOS 13 and later keep them: an NSAttributedString in an NSArchiver typedstream.
export function attributedBody(text: string): Uint8Array {
  const utf8 = Buffer.from(text, 'utf8')
  const len = utf8.length < 0x80 ? Buffer.from([utf8.length]) : Buffer.from([0x81, utf8.length & 0xff, utf8.length >> 8])
  return Buffer.concat([
    Buffer.from([0x04, 0x0b]), Buffer.from('streamtyped'), Buffer.from([0x81, 0xe8, 0x03, 0x84, 0x01, 0x40, 0x84, 0x84, 0x84, 0x12]),
    Buffer.from('NSAttributedString'), Buffer.from([0x00, 0x84, 0x84, 0x08]), Buffer.from('NSObject'), Buffer.from([0x00, 0x85, 0x92, 0x84, 0x84, 0x84, 0x08]),
    Buffer.from('NSString'), Buffer.from([0x01, 0x94, 0x84, 0x01, 0x2b]), len, utf8,
    Buffer.from([0x86, 0x84, 0x02, 0x69, 0x49, 0x01, 0x05, 0x92, 0x84, 0x84, 0x84, 0x0c]), Buffer.from('NSDictionary'), Buffer.from([0x00, 0x94, 0x84, 0x01, 0x69, 0x00, 0x86, 0x86]),
  ])
}

export type FakeMessages = ReturnType<typeof fakeMessages>

export function fakeMessages(dir: string) {
  mkdirSync(dir, { recursive: true })
  const db = new Database(join(dir, 'chat.db'))
  db.exec('PRAGMA journal_mode = WAL')
  db.exec(`
    CREATE TABLE handle (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL, service TEXT);
    CREATE TABLE chat (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT, style INTEGER, chat_identifier TEXT, service_name TEXT, display_name TEXT,
      account_login TEXT, is_archived INTEGER DEFAULT 0, last_read_message_timestamp INTEGER DEFAULT 0);
    CREATE TABLE message (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT, text TEXT, attributedBody BLOB, handle_id INTEGER DEFAULT 0, service TEXT, date INTEGER,
      is_from_me INTEGER DEFAULT 0, is_read INTEGER DEFAULT 0, item_type INTEGER DEFAULT 0, associated_message_type INTEGER DEFAULT 0, associated_message_guid TEXT,
      cache_has_attachments INTEGER DEFAULT 0, date_edited INTEGER DEFAULT 0, date_retracted INTEGER DEFAULT 0, thread_originator_guid TEXT);
    CREATE TABLE chat_message_join (chat_id INTEGER, message_id INTEGER, message_date INTEGER DEFAULT 0, PRIMARY KEY (chat_id, message_id));
    CREATE TABLE chat_handle_join (chat_id INTEGER, handle_id INTEGER);
    CREATE TABLE attachment (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT, mime_type TEXT, transfer_name TEXT);
    CREATE TABLE message_attachment_join (message_id INTEGER, attachment_id INTEGER);
  `)
  let n = 0
  const chats = new Map<string, number>()
  const handles = new Map<string, number>()

  function handle(id: string): number {
    if (!handles.has(id)) handles.set(id, (db.query('INSERT INTO handle (id, service) VALUES (?, ?) RETURNING ROWID pk').get(id, 'iMessage') as { pk: number }).pk)
    return handles.get(id)!
  }
  // A one-to-one chat (its identifier is the other side's address) or a group (`members` given).
  function chat(ident: string, o: { name?: string; members?: string[]; service?: string; account?: string; key?: string } = {}) {
    const group = !!o.members
    const service = o.service ?? 'iMessage'
    const r = db.query('INSERT INTO chat (guid, style, chat_identifier, service_name, display_name, account_login) VALUES (?, ?, ?, ?, ?, ?) RETURNING ROWID pk')
      .get(`${service};${group ? '+' : '-'};${ident}`, group ? 43 : 45, ident, service, o.name ?? null, o.account ?? 'E:me@example.com') as { pk: number }
    chats.set(o.key ?? ident, r.pk)
    for (const m of o.members ?? [ident]) db.query('INSERT INTO chat_handle_join (chat_id, handle_id) VALUES (?, ?)').run(r.pk, handle(m))
    return r.pk
  }
  // A row as macOS writes it. Returns its guid. `plain`: the words in the old `text` column instead of the attributed body.
  function message(chatKey: string, text: string | null, o: { fromMe?: boolean; from?: string; ts?: number; id?: string; plain?: boolean; read?: boolean; itemType?: number; tapback?: string; reply?: string; attachments?: { mime: string | null; name: string }[] } = {}) {
    const pk = chats.get(chatKey)
    if (!pk) throw new Error(`no chat ${chatKey}`)
    const ident = (db.query('SELECT chat_identifier i, style s FROM chat WHERE ROWID = ?').get(pk) as { i: string; s: number })
    const guid = o.id ?? `FAKE-${String(++n).padStart(6, '0')}`
    const date = apple(o.ts ?? Date.now())
    const from = o.fromMe ? 0 : handle(o.from ?? (ident.s === 45 ? ident.i : 'unknown'))
    const r = db.query(`INSERT INTO message (guid, text, attributedBody, handle_id, service, date, is_from_me, is_read, item_type, associated_message_type, associated_message_guid, cache_has_attachments, thread_originator_guid)
      VALUES (?, ?, ?, ?, 'iMessage', ?, ?, ?, ?, ?, ?, ?, ?) RETURNING ROWID pk`)
      .get(guid, o.plain ? text : null, text !== null && !o.plain ? attributedBody(text) : null, from, date, o.fromMe ? 1 : 0, o.fromMe || o.read ? 1 : 0, o.itemType ?? 0, o.tapback ? 2000 : 0, o.tapback ?? null, o.attachments?.length ? 1 : 0, o.reply ?? null) as { pk: number }
    db.query('INSERT INTO chat_message_join (chat_id, message_id, message_date) VALUES (?, ?, ?)').run(pk, r.pk, date)
    for (const a of o.attachments ?? []) {
      const at = db.query('INSERT INTO attachment (guid, mime_type, transfer_name) VALUES (?, ?, ?) RETURNING ROWID pk').get(`att-${guid}-${a.name}`, a.mime, a.name) as { pk: number }
      db.query('INSERT INTO message_attachment_join (message_id, attachment_id) VALUES (?, ?)').run(r.pk, at.pk)
    }
    return guid
  }
  // What macOS does to a row afterwards.
  const edit = (guid: string, text: string) => void db.query('UPDATE message SET attributedBody = ?, date_edited = ? WHERE guid = ?').run(attributedBody(text), apple(Date.now()), guid)
  const unsend = (guid: string) => void db.query('UPDATE message SET attributedBody = NULL, text = NULL, date_retracted = ?, date_edited = ? WHERE guid = ?').run(apple(Date.now()), apple(Date.now()), guid)
  // Deleted on this Mac: the message leaves its chat.
  const remove = (guid: string) => void db.query('DELETE FROM chat_message_join WHERE message_id = (SELECT ROWID FROM message WHERE guid = ?)').run(guid)
  // Read in Messages (here or on the phone).
  const read = (chatKey: string) => {
    const pk = chats.get(chatKey)!
    db.query('UPDATE message SET is_read = 1 WHERE ROWID IN (SELECT message_id FROM chat_message_join WHERE chat_id = ?)').run(pk)
    db.query('UPDATE chat SET last_read_message_timestamp = ? WHERE ROWID = ?').run(apple(Date.now()), pk)
  }
  const archive = (chatKey: string, on = true) => void db.query('UPDATE chat SET is_archived = ? WHERE ROWID = ?').run(on ? 1 : 0, chats.get(chatKey)!)

  return { dir, db, chat, message, edit, unsend, remove, read, archive, close: () => db.close() }
}

// A pretend Contacts folder: one AddressBook-v22.abcddb with the columns the bridge reads.
export function fakeContacts(dir: string, people: { first?: string; last?: string; org?: string; phones?: string[]; emails?: string[] }[]) {
  mkdirSync(join(dir, 'Sources', 'ABCD-1'), { recursive: true })
  const db = new Database(join(dir, 'Sources', 'ABCD-1', 'AddressBook-v22.abcddb'))
  db.exec(`
    CREATE TABLE ZABCDRECORD (Z_PK INTEGER PRIMARY KEY, ZFIRSTNAME VARCHAR, ZLASTNAME VARCHAR, ZORGANIZATION VARCHAR);
    CREATE TABLE ZABCDPHONENUMBER (Z_PK INTEGER PRIMARY KEY, ZOWNER INTEGER, ZFULLNUMBER VARCHAR);
    CREATE TABLE ZABCDEMAILADDRESS (Z_PK INTEGER PRIMARY KEY, ZOWNER INTEGER, ZADDRESS VARCHAR);
  `)
  for (const p of people) {
    const r = db.query('INSERT INTO ZABCDRECORD (ZFIRSTNAME, ZLASTNAME, ZORGANIZATION) VALUES (?, ?, ?) RETURNING Z_PK pk').get(p.first ?? null, p.last ?? null, p.org ?? null) as { pk: number }
    for (const n of p.phones ?? []) db.query('INSERT INTO ZABCDPHONENUMBER (ZOWNER, ZFULLNUMBER) VALUES (?, ?)').run(r.pk, n)
    for (const e of p.emails ?? []) db.query('INSERT INTO ZABCDEMAILADDRESS (ZOWNER, ZADDRESS) VALUES (?, ?)').run(r.pk, e)
  }
  db.close()
  return dir
}
