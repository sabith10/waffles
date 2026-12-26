// A pretend WhatsApp for Mac: a small ChatStorage.sqlite and LID.sqlite with
// the columns the local bridge reads, in a folder laid out like WhatsApp's
// group container. No real WhatsApp,
// and nothing here can reach the real app.

import { Database } from 'bun:sqlite'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

const APPLE_EPOCH = 978307200
const apple = (ms: number) => ms / 1000 - APPLE_EPOCH

export type FakeWhatsApp = ReturnType<typeof fakeWhatsApp>

export function fakeWhatsApp(dir: string) {
  mkdirSync(dir, { recursive: true })
  const db = new Database(join(dir, 'ChatStorage.sqlite'))
  db.exec('PRAGMA journal_mode = WAL')
  db.exec(`
    CREATE TABLE ZWACHATSESSION (Z_PK INTEGER PRIMARY KEY, ZARCHIVED INTEGER, ZHIDDEN INTEGER, ZREMOVED INTEGER, ZSESSIONTYPE INTEGER, ZUNREADCOUNT INTEGER,
      ZLASTMESSAGEDATE TIMESTAMP, ZCONTACTJID VARCHAR, ZPARTNERNAME VARCHAR, ZSAVEDINPUT VARCHAR);
    CREATE TABLE ZWAGROUPMEMBER (Z_PK INTEGER PRIMARY KEY, ZCHATSESSION INTEGER, ZCONTACTNAME VARCHAR, ZFIRSTNAME VARCHAR, ZMEMBERJID VARCHAR);
    CREATE TABLE ZWAMESSAGE (Z_PK INTEGER PRIMARY KEY, Z_OPT INTEGER, ZISFROMME INTEGER, ZMESSAGETYPE INTEGER, ZCHATSESSION INTEGER, ZGROUPMEMBER INTEGER, ZMEDIAITEM INTEGER,
      ZPARENTMESSAGE INTEGER, ZMESSAGEDATE TIMESTAMP, ZFROMJID VARCHAR, ZPUSHNAME VARCHAR, ZSTANZAID VARCHAR, ZTEXT VARCHAR, ZTOJID VARCHAR);
    CREATE TABLE ZWAMEDIAITEM (Z_PK INTEGER PRIMARY KEY, ZMESSAGE INTEGER, ZTITLE VARCHAR, ZMEDIALOCALPATH VARCHAR, ZXMPPTHUMBPATH VARCHAR);
    CREATE TABLE ZWACHATPUSHCONFIG (Z_PK INTEGER PRIMARY KEY, ZALERTS INTEGER, ZMUTEDUNTIL TIMESTAMP, ZJID VARCHAR);
    CREATE INDEX Z_WAMessage_byMessageDateIndex ON ZWAMESSAGE (ZMESSAGEDATE);
    CREATE INDEX ZWAMESSAGE_ZCHATSESSION_INDEX ON ZWAMESSAGE (ZCHATSESSION);
  `)
  const lid = new Database(join(dir, 'LID.sqlite'))
  lid.exec('CREATE TABLE ZWAZACCOUNT (Z_PK INTEGER PRIMARY KEY, ZIDENTIFIER VARCHAR, ZPHONENUMBER VARCHAR)')

  let stanza = 0
  const sessions = new Map<string, number>()
  const members = new Map<string, number>()

  // type: 0 DM, 1 group, 3 status, 5 newsletter…
  function chat(jid: string, name: string, type = 0, extra: { removed?: boolean; draft?: string } = {}) {
    const r = db.query('INSERT INTO ZWACHATSESSION (ZSESSIONTYPE, ZCONTACTJID, ZPARTNERNAME, ZREMOVED, ZHIDDEN, ZARCHIVED, ZUNREADCOUNT, ZLASTMESSAGEDATE, ZSAVEDINPUT) VALUES (?, ?, ?, ?, 0, 0, 0, ?, ?) RETURNING Z_PK pk')
      .get(type, jid, name, extra.removed ? 1 : 0, null, extra.draft ? JSON.stringify({ lastEditEpoch: 0, text: extra.draft }) : null) as { pk: number }
    sessions.set(jid, r.pk)
    return r.pk
  }
  function member(group: string, jid: string, name: string | null, first: string | null = null) {
    const r = db.query('INSERT INTO ZWAGROUPMEMBER (ZCHATSESSION, ZMEMBERJID, ZCONTACTNAME, ZFIRSTNAME) VALUES (?, ?, ?, ?) RETURNING Z_PK pk').get(sessions.get(group)!, jid, name, first) as { pk: number }
    members.set(`${group}|${jid}`, r.pk)
    return r.pk
  }
  // A row as WhatsApp writes it. Returns its stanza id.
  // `caption`: the words under a photo or a file, which WhatsApp keeps on the media item, not in ZTEXT.
  // `unread`: WhatsApp counts it as unread (its own ZUNREADCOUNT goes up), as for a message that arrives.
  function message(jid: string, text: string | null, o: { fromMe?: boolean; from?: string; push?: string; ts?: number; type?: number; id?: string; caption?: string; unread?: boolean } = {}) {
    const session = sessions.get(jid)
    if (!session) throw new Error(`no chat ${jid}`)
    const id = o.id ?? `3EB0FAKE${String(++stanza).padStart(6, '0')}`
    const ts = o.ts ?? Date.now()
    const gm = o.from ? members.get(`${jid}|${o.from}`) ?? null : null
    const r = db.query('INSERT INTO ZWAMESSAGE (Z_OPT, ZISFROMME, ZMESSAGETYPE, ZCHATSESSION, ZGROUPMEMBER, ZMESSAGEDATE, ZFROMJID, ZTOJID, ZPUSHNAME, ZSTANZAID, ZTEXT) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING Z_PK pk')
      .get(o.fromMe ? 1 : 0, o.type ?? 0, session, gm, apple(ts), o.fromMe ? null : jid, o.fromMe ? jid : null, o.push ?? null, id, text) as { pk: number }
    if (o.caption !== undefined) caption(id, o.caption)
    db.query('UPDATE ZWACHATSESSION SET ZLASTMESSAGEDATE = ?, ZUNREADCOUNT = ZUNREADCOUNT + ? WHERE Z_PK = ?').run(apple(ts), o.unread ? 1 : 0, session)
    return id
  }
  // What WhatsApp does to a row after it was written: every change bumps Z_OPT.
  function caption(id: string, title: string) {
    const m = db.query('SELECT Z_PK pk, ZMEDIAITEM item FROM ZWAMESSAGE WHERE ZSTANZAID = ?').get(id) as { pk: number; item: number | null }
    if (m.item) db.query('UPDATE ZWAMEDIAITEM SET ZTITLE = ? WHERE Z_PK = ?').run(title, m.item)
    else {
      const it = db.query('INSERT INTO ZWAMEDIAITEM (ZMESSAGE, ZTITLE) VALUES (?, ?) RETURNING Z_PK pk').get(m.pk, title) as { pk: number }
      db.query('UPDATE ZWAMESSAGE SET ZMEDIAITEM = ?, Z_OPT = Z_OPT + 1 WHERE Z_PK = ?').run(it.pk, m.pk)
    }
    db.query('UPDATE ZWAMESSAGE SET Z_OPT = Z_OPT + 1 WHERE Z_PK = ?').run(m.pk)
  }
  // A photo's files: `file` once it is downloaded, `thumb` from the start. Paths are relative to Message/.
  function media(id: string, paths: { file?: string; thumb?: string }) {
    const m = db.query('SELECT ZMEDIAITEM item FROM ZWAMESSAGE WHERE ZSTANZAID = ?').get(id) as { item: number | null }
    if (!m.item) caption(id, '')
    db.query('UPDATE ZWAMEDIAITEM SET ZMEDIALOCALPATH = ?, ZXMPPTHUMBPATH = ? WHERE Z_PK = (SELECT ZMEDIAITEM FROM ZWAMESSAGE WHERE ZSTANZAID = ?)').run(paths.file ?? null, paths.thumb ?? null, id)
  }
  const edit = (id: string, text: string | null) => void db.query('UPDATE ZWAMESSAGE SET ZTEXT = ?, Z_OPT = Z_OPT + 1 WHERE ZSTANZAID = ?').run(text, id)
  // "Delete for everyone": the row stays, as a "this message was deleted" marker (type 14).
  const revoke = (id: string) => void db.query('UPDATE ZWAMESSAGE SET ZMESSAGETYPE = 14, ZTEXT = NULL, Z_OPT = Z_OPT + 1 WHERE ZSTANZAID = ?').run(id)
  // "Delete for me": the row goes.
  const remove = (id: string) => void db.query('DELETE FROM ZWAMESSAGE WHERE ZSTANZAID = ?').run(id)
  // WhatsApp's own unread count for a chat (reading it on the phone sets it to 0), and archiving.
  const unread = (jid: string, n: number) => void db.query('UPDATE ZWACHATSESSION SET ZUNREADCOUNT = ? WHERE Z_PK = ?').run(n, sessions.get(jid)!)
  // "Marked as unread" in WhatsApp: ZUNREADCOUNT -1, a dot with no number.
  const markUnread = (jid: string) => unread(jid, -1)
  // Muted until a time (ms), or for good ("Always": WhatsApp writes a date thousands of years ahead); null unmutes.
  const ALWAYS = (63113904000 + APPLE_EPOCH) * 1000
  function mute(jid: string, until: number | null = ALWAYS) {
    db.query('DELETE FROM ZWACHATPUSHCONFIG WHERE ZJID = ?').run(jid)
    if (until !== null) db.query('INSERT INTO ZWACHATPUSHCONFIG (ZALERTS, ZMUTEDUNTIL, ZJID) VALUES (0, ?, ?)').run(apple(until), jid)
  }
  const hide = (jid: string, on = true) => void db.query('UPDATE ZWACHATSESSION SET ZHIDDEN = ? WHERE Z_PK = ?').run(on ? 1 : 0, sessions.get(jid)!)
  const archive = (jid: string, on = true) => void db.query('UPDATE ZWACHATSESSION SET ZARCHIVED = ? WHERE Z_PK = ?').run(on ? 1 : 0, sessions.get(jid)!)
  // The name someone gave themselves in WhatsApp (ZWAPROFILEPUSHNAME), keyed by their id.
  function pushName(jid: string, name: string) {
    db.exec('CREATE TABLE IF NOT EXISTS ZWAPROFILEPUSHNAME (Z_PK INTEGER PRIMARY KEY, ZJID VARCHAR, ZPUSHNAME VARCHAR)')
    db.query('INSERT INTO ZWAPROFILEPUSHNAME (ZJID, ZPUSHNAME) VALUES (?, ?)').run(jid, name)
  }
  function lidOf(lidJid: string, phone: string) {
    lid.query('INSERT INTO ZWAZACCOUNT (ZIDENTIFIER, ZPHONENUMBER) VALUES (?, ?)').run(lidJid, phone)
  }

  return { dir, db, chat, member, message, caption, media, edit, revoke, remove, unread, markUnread, mute, hide, archive, lidOf, pushName, sessions, members, close: () => { db.close(); lid.close() } }
}
