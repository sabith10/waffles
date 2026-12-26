// The node's memory: one SQLite file (node.db).
//
// Rows hold the UI shapes from shared/shapes.js as JSON, so a snapshot is just
// "read them back": users, chats (with `sees` and `unread` inside), messages
// and assists. `events` is the UI event log; its rowid is `seq`, which is
// what `sync {since}` pages through. `devices` caches who can receive our
// envelopes; `outbox` holds frames written while the socket was down.

import { Database } from 'bun:sqlite'
import { chmodSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { ensureHome } from './paths'

// A place in a chat: a message's time and row. Row 0 comes before every message of that time.
export type Place = { ts: number; row: number }
const asPlace = (at: number | Place): Place => (typeof at === 'number' ? { ts: at, row: 0 } : at)

export type Json = Record<string, any>

const SCHEMA = `
create table if not exists kv (key text primary key, value text);
create table if not exists users (id text primary key, json text not null);
create table if not exists chats (id text primary key, json text not null, last_ts integer not null default 0);
create table if not exists messages (id text primary key, chat_id text not null, ts integer not null, json text not null);
create index if not exists messages_chat on messages (chat_id, ts);
create table if not exists assists (id text primary key, chat_id text not null, msg_id text, json text not null);
create index if not exists assists_msg on assists (msg_id);
create table if not exists events (seq integer primary key autoincrement, json text not null);
create table if not exists devices (device_id text primary key, user_id text not null, box_pub text not null, sign_pub text not null, name text, fetched_at integer not null);
create index if not exists devices_user on devices (user_id);
create table if not exists outbox (id integer primary key autoincrement, frame text not null);
create table if not exists owed (user_id text not null, ev_id text not null, ev text not null, at integer not null, primary key (user_id, ev_id));
`

// How many UI events to keep for `sync`. Older clients just reload `state`.
const KEEP_EVENTS = 5000

export type Device = { deviceId: string; userId: string; boxPub: string; signPub: string; name?: string }

export function openStore(home: string) {
  ensureHome(home)
  const db = new Database(join(home, 'node.db'), { create: true })
  // WAL with synchronous=normal: a commit doesn't wait for the disk, and the
  // file still can't be corrupted by a crash (at worst the last moments are lost,
  // and bridges read those again from their cursor).
  db.exec('pragma journal_mode = wal; pragma synchronous = normal; pragma busy_timeout = 3000;')
  db.exec(SCHEMA)
  // Messages are private: only the owner may read the database files.
  for (const f of ['node.db', 'node.db-wal', 'node.db-shm']) {
    const p = join(home, f)
    if (existsSync(p)) try { chmodSync(p, 0o600) } catch {}
  }

  const parse = (r: { json: string } | null | undefined) => (r ? JSON.parse(r.json) : undefined)
  const q = {
    kvGet: db.query<{ value: string }, [string]>('select value from kv where key = ?'),
    kvSet: db.query('insert into kv (key, value) values (?, ?) on conflict(key) do update set value = excluded.value'),
    user: db.query<{ json: string }, [string]>('select json from users where id = ?'),
    users: db.query<{ json: string }, []>('select json from users'),
    putUser: db.query('insert into users (id, json) values (?, ?) on conflict(id) do update set json = excluded.json'),
    chat: db.query<{ json: string }, [string]>('select json from chats where id = ?'),
    chats: db.query<{ json: string }, []>('select json from chats order by last_ts desc'),
    chatRows: db.query<{ json: string; last_ts: number }, []>('select json, last_ts from chats order by last_ts desc, id asc'),
    hasMsg: db.query<{ x: number }, [string]>('select 1 as x from messages where id = ?'),
    msgChat: db.query<{ chat_id: string }, [string]>('select chat_id from messages where id = ?'),
    // A place in a chat is (ts, rowid): many messages can share one second, and a page may end among them.
    before: db.query<{ json: string }, [string, number, number, number]>('select json from (select json, ts, rowid as r from messages where chat_id = ? and (ts, rowid) < (?, ?) order by ts desc, rowid desc limit ?) order by ts asc, r asc'),
    after: db.query<{ json: string }, [string, number, number, number]>('select json from messages where chat_id = ? and (ts, rowid) > (?, ?) order by ts asc, rowid asc limit ?'),
    place: db.query<{ ts: number; row: number }, [string]>('select ts, rowid as row from messages where id = ?'),
    span: db.query<{ n: number; first: number | null; last: number | null }, [string, number]>('select count(*) as n, min(ts) as first, max(ts) as last from messages where chat_id = ? and ts >= ?'),
    countIn: db.query<{ n: number }, [string]>('select count(*) as n from messages where chat_id = ?'),
    countChats: db.query<{ n: number }, [string]>('select count(*) as n from chats where id like ?'),
    countMsgs: db.query<{ n: number }, [string]>('select count(*) as n from messages where chat_id like ?'),
    forgetMsgs: db.query('delete from messages where chat_id like ?'),
    forgetChats: db.query('delete from chats where id like ?'),
    forgetUsers: db.query('delete from users where id like ?'),
    forgetAssists: db.query('delete from assists where chat_id like ?'),
    forgetEvents: db.query('delete from events where json like ?'),
    forgetChatMsgs: db.query('delete from messages where chat_id = ?'),
    forgetChat: db.query('delete from chats where id = ?'),
    forgetChatAssists: db.query('delete from assists where chat_id = ?'),
    forgetUser: db.query('delete from users where id = ?'),
    forgetChatEvents: db.query("delete from events where json like ? escape '!'"),
    putChat: db.query('insert into chats (id, json, last_ts) values (?, ?, ?) on conflict(id) do update set json = excluded.json, last_ts = max(chats.last_ts, excluded.last_ts)'),
    msg: db.query<{ json: string }, [string]>('select json from messages where id = ?'),
    putMsg: db.query('insert into messages (id, chat_id, ts, json) values (?, ?, ?, ?) on conflict(id) do update set json = excluded.json'),
    recent: db.query<{ json: string }, [string, number]>('select json from (select json, ts, rowid as r from messages where chat_id = ? order by ts desc, rowid desc limit ?) order by ts asc, r asc'),
    assist: db.query<{ json: string }, [string]>('select json from assists where id = ?'),
    assists: db.query<{ json: string }, []>('select json from assists'),
    assistsFor: db.query<{ json: string }, [string]>('select json from assists where msg_id = ?'),
    putAssist: db.query('insert into assists (id, chat_id, msg_id, json) values (?, ?, ?, ?) on conflict(id) do update set json = excluded.json'),
    addEvent: db.query('insert into events (json) values (?)'),
    events: db.query<{ seq: number; json: string }, [number]>('select seq, json from events where seq > ? order by seq'),
    lastSeq: db.query<{ s: number | null }, []>('select max(seq) as s from events'),
    firstSeq: db.query<{ s: number | null }, []>('select min(seq) as s from events'),
    trim: db.query('delete from events where seq <= ?'),
    devicesOf: db.query<{ device_id: string; user_id: string; box_pub: string; sign_pub: string; name: string; fetched_at: number }, [string]>('select * from devices where user_id = ?'),
    device: db.query<{ device_id: string; user_id: string; box_pub: string; sign_pub: string; name: string }, [string]>('select * from devices where device_id = ?'),
    dropDevices: db.query('delete from devices where user_id = ?'),
    putDevice: db.query('insert into devices (device_id, user_id, box_pub, sign_pub, name, fetched_at) values (?, ?, ?, ?, ?, ?) on conflict(device_id) do update set user_id = excluded.user_id, box_pub = excluded.box_pub, sign_pub = excluded.sign_pub, name = excluded.name, fetched_at = excluded.fetched_at'),
    pushOut: db.query('insert into outbox (frame) values (?)'),
    outbox: db.query<{ id: number; frame: string }, []>('select id, frame from outbox order by id'),
    dropOut: db.query('delete from outbox where id = ?'),
    owe: db.query('insert or ignore into owed (user_id, ev_id, ev, at) values (?, ?, ?, ?)'),
    owedTo: db.query<{ ev_id: string; ev: string }, [string]>('select ev_id, ev from owed where user_id = ? order by at'),
    owedUsers: db.query<{ user_id: string }, []>('select distinct user_id from owed'),
    dropOwed: db.query('delete from owed where user_id = ? and ev_id = ?'),
    expireOwed: db.query('delete from owed where at < ?'),
  }

  const toDevice = (r: { device_id: string; user_id: string; box_pub: string; sign_pub: string; name: string }): Device => ({ deviceId: r.device_id, userId: r.user_id, boxPub: r.box_pub, signPub: r.sign_pub, name: r.name })

  return {
    db,
    get: (key: string) => q.kvGet.get(key)?.value,
    set: (key: string, value: string) => void q.kvSet.run(key, value),

    user: (id: string): Json | undefined => parse(q.user.get(id)),
    users: (): Json[] => q.users.all().map(parse),
    putUser: (u: Json) => void q.putUser.run(u.id, JSON.stringify(u)),

    chat: (id: string): Json | undefined => parse(q.chat.get(id)),
    chats: (): Json[] => q.chats.all().map(parse),
    // Chats, most recent first, with when each last had a message.
    chatRows: (): { chat: Json; lastTs: number }[] => q.chatRows.all().map((r) => ({ chat: JSON.parse(r.json), lastTs: r.last_ts })),
    putChat: (c: Json, lastTs = 0) => void q.putChat.run(c.id, JSON.stringify(c), lastTs),

    message: (id: string): Json | undefined => parse(q.msg.get(id)),
    messages: (chatId: string, limit = 200): Json[] => q.recent.all(chatId, limit).map(parse),
    putMessage: (m: Json) => void q.putMsg.run(m.id, m.chatId, m.ts, JSON.stringify(m)),
    hasMessage: (id: string): boolean => !!q.hasMsg.get(id),
    // Which chat a message is in, without reading the message.
    chatOfMessage: (id: string): string | undefined => q.msgChat.get(id)?.chat_id,
    // The `limit` messages just older than a place (a time, or `placeOf` a message), oldest first.
    messagesBefore: (chatId: string, at: number | Place, limit = 100): Json[] => { const p = asPlace(at); return q.before.all(chatId, p.ts, p.row, limit).map(parse) },
    // The `limit` messages from a time on, or just newer than a message, oldest first.
    messagesAfter: (chatId: string, at: number | Place, limit = 100): Json[] => { const p = asPlace(at); return q.after.all(chatId, p.ts, p.row, limit).map(parse) },
    placeOf: (id: string): Place | undefined => q.place.get(id) ?? undefined,
    // How many messages a chat has since `from`, and when the first and last were.
    span: (chatId: string, from = 0) => { const s = q.span.get(chatId, from); return { messages: s?.n ?? 0, first: s?.first ?? 0, last: s?.last ?? 0 } },
    countMessages: (chatId: string): number => q.countIn.get(chatId)?.n ?? 0,
    // How much a bridge has brought in: chats and messages whose ids start with `prefix` (e.g. "wa:").
    countsFor: (prefix: string) => ({ chats: q.countChats.get(`${prefix}%`)?.n ?? 0, messages: q.countMsgs.get(`${prefix}%`)?.n ?? 0 }),
    // Everything a bridge brought in, gone: its chats, messages, people, and
    // the events that carried them (email, when the person switches it off).
    forgetPrefix: (prefix: string) => db.transaction(() => {
      q.forgetMsgs.run(`${prefix}%`); q.forgetChats.run(`${prefix}%`); q.forgetUsers.run(`${prefix}%`); q.forgetAssists.run(`${prefix}%`)
      q.forgetEvents.run(`%"chatId":"${prefix}%`)
    })(),
    // One chat and everything of it (a group the person disconnected), by its exact id.
    forgetChat: (id: string) => db.transaction(() => {
      q.forgetChatMsgs.run(id); q.forgetChat.run(id); q.forgetChatAssists.run(id)
      q.forgetChatEvents.run(`%"chatId":${JSON.stringify(id).replace(/[!%_]/g, (c) => `!${c}`)}%`)
    })(),
    forgetUser: (id: string) => void q.forgetUser.run(id),
    // Many writes as one: all of them land, or none. Far faster than one commit each.
    tx: <T>(fn: () => T): T => db.transaction(fn)(),

    assist: (id: string): Json | undefined => parse(q.assist.get(id)),
    assists: (): Json[] => q.assists.all().map(parse),
    assistsFor: (msgId: string): Json[] => q.assistsFor.all(msgId).map(parse),
    putAssist: (a: Json) => void q.putAssist.run(a.id, a.chatId, a.msgId ?? null, JSON.stringify(a)),

    // Append a UI event; returns it stamped with seq.
    addEvent(ev: Json): Json {
      const res = q.addEvent.run(JSON.stringify(ev))
      const seq = Number(res.lastInsertRowid)
      if (seq % 500 === 0) q.trim.run(seq - KEEP_EVENTS)
      return { ...ev, seq }
    },
    events: (since: number): Json[] => q.events.all(since).map((r) => ({ ...JSON.parse(r.json), seq: r.seq })),
    seq: () => q.lastSeq.get()?.s ?? 0,
    firstSeq: () => q.firstSeq.get()?.s ?? 0,

    devicesOf: (userId: string) => q.devicesOf.all(userId).map(toDevice),
    devicesFetchedAt: (userId: string) => q.devicesOf.all(userId)[0]?.fetched_at ?? 0,
    device: (id: string) => {
      const r = q.device.get(id)
      return r ? toDevice(r) : undefined
    },
    // Replace a user's device list with what the server says now.
    setDevices(userId: string, list: Device[]) {
      db.transaction(() => {
        q.dropDevices.run(userId)
        const at = Date.now()
        for (const d of list) q.putDevice.run(d.deviceId, userId, d.boxPub, d.signPub, d.name ?? '', at)
      })()
    },

    queueFrame: (frame: Json) => void q.pushOut.run(JSON.stringify(frame)),
    outbox: () => q.outbox.all().map((r) => ({ id: r.id, frame: JSON.parse(r.frame) })),
    dropFrame: (id: number) => void q.dropOut.run(id),

    // Events for someone with no device yet (they haven't opened Waffles
    // anywhere): kept until one of their devices shows up, then sealed to it.
    owe: (userId: string, ev: Json) => void q.owe.run(userId, String(ev.id), JSON.stringify(ev), Date.now()),
    owedTo: (userId: string) => q.owedTo.all(userId).map((r) => ({ evId: r.ev_id, ev: JSON.parse(r.ev) })),
    owedUsers: () => q.owedUsers.all().map((r) => r.user_id),
    dropOwed: (userId: string, evId: string) => void q.dropOwed.run(userId, evId),
    expireOwed: (before: number) => void q.expireOwed.run(before),

    close: () => db.close(),
  }
}

export type Store = ReturnType<typeof openStore>
