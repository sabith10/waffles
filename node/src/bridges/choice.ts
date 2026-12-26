// Which chats come into Waffles: the person's choice, per chat, on every
// source (one-to-one chats and groups alike).
//
// The rule:
//   - Everything is connected unless the person switched it off. Connecting a
//     source brings in every chat; installs from before this rule keep
//     everything they have.
//   - Except a source that is chosen chat by chat (`Bridge.chatsOptIn`:
//     Telegram): there nothing is connected until the person switches it on.
//   - A chat that is not connected is not imported, not in the inbox, not in
//     unread totals and invisible to the person's AI. Its messages are dropped
//     here, at the one door every bridge's messages come through (the node's
//     ingest), before anything is stored.
//   - Disconnecting a chat removes what Waffles has of it; connecting it again
//     brings its history in again (the node does both; see ../chat-choice.ts).
//   - A bridge says whether its source is personal or professional
//     (`Bridge.source`). Personal (WhatsApp, Discord, iMessage): connecting shows what is
//     coming in, with every chat switchable right there. Professional (Slack,
//     Teams, email): it connects silently; the same choice is in its settings.
//
// A bridge may list its chats (`Bridge.chats()`), with what the picker
// shows; otherwise chats are learned from what passes through.
//
// Kept in the node's store (node.db kv): `chats:<network>` the choice,
// `chats_seen:<network>` the chats seen pass by.

import type { BridgeBatch, BridgedMessage } from './types'

// One chat, as the picker shows it.
export type ChatInfo = {
  id: string
  kind: 'dm' | 'group'
  title: string
  members?: number // groups: how many people, when the network says
  lastAt?: number // its latest message (ms)
  mineAt?: number // the owner's own latest message there (ms): "recently written in"
  muted?: boolean
  archived?: boolean
}
// byHand: the person switched this one on or off itself, not with a quick choice over the whole list.
export type ChatRow = ChatInfo & { connected: boolean; here: boolean; byHand?: boolean }
export type SourceKind = 'personal' | 'professional'

// changed: when each chat was last switched by hand (ms); 0 when a quick choice switched it since.
type Saved = { v: 2; off: Record<string, true>; on?: Record<string, true>; changed?: Record<string, number>; at?: number }
export type Kv = { get(k: string): string | undefined; set(k: string, v: string): void }

// "Recently written in": the quick choice's window.
export const RECENT_DAYS = 30
export const QUICK = ['all', 'none', 'dms', 'groups', 'recent'] as const
export type Quick = (typeof QUICK)[number]

export function chatChoice(o: { network: string; kv: Kv; optIn?: boolean; now?: () => number }) {
  const now = o.now || Date.now
  const KEY = `chats:${o.network}`
  const SEEN = `chats_seen:${o.network}`
  const parse = <T>(s: string | undefined): T | null => { try { return s ? JSON.parse(s) : null } catch { return null } }
  let saved = parse<Saved>(o.kv.get(KEY))
  if (!saved || saved.v !== 2 || typeof saved.off !== 'object') saved = { v: 2, off: {} }
  if (o.optIn && (!saved.on || typeof saved.on !== 'object')) saved.on = {}
  const seen = new Map<string, ChatInfo>(Object.entries(parse<Record<string, ChatInfo>>(o.kv.get(SEEN)) || {}))
  let seenDirty = false
  const save = () => o.kv.set(KEY, JSON.stringify(saved))
  const saveSeen = () => { if (seenDirty) { o.kv.set(SEEN, JSON.stringify(Object.fromEntries(seen))); seenDirty = false } }

  const isConnected = (id: string) => (o.optIn ? !!saved!.on![id] : !saved!.off[id])
  // When it was switched by hand, or 0. Off with nothing kept is still the
  // person's doing: after the dated ones, before the untouched. Where chats start
  // off (optIn) it is the other way round: on with nothing kept.
  const switchedAt = (id: string) => saved!.changed?.[id] ?? (isConnected(id) === !!o.optIn ? 1 : 0)

  function note(m: BridgedMessage) {
    const prev = seen.get(m.chat.id)
    const next: ChatInfo = {
      ...(prev || {}),
      id: m.chat.id,
      kind: m.chat.kind === 'group' ? 'group' : 'dm',
      title: m.chat.title || prev?.title || 'Chat',
      lastAt: Math.max(prev?.lastAt || 0, m.ts || 0) || undefined,
      ...(m.fromMe ? { mineAt: Math.max(prev?.mineAt || 0, m.ts || 0) } : {}),
    }
    if (!prev || prev.title !== next.title || prev.lastAt !== next.lastAt || prev.mineAt !== next.mineAt || prev.kind !== next.kind) { seen.set(m.chat.id, next); seenDirty = true }
  }

  return {
    network: o.network,
    isConnected,
    // For a bridge's own reading (setChatFilter).
    keep: (id: string) => isConnected(id),
    optIn: !!o.optIn,
    get anyOff() { return !!o.optIn || Object.keys(saved!.off).length > 0 },

    // The batch without the chats that aren't connected.
    filter(b: BridgeBatch): BridgeBatch {
      const drop = (m: BridgedMessage) => { if (!m.chat?.id) return false; note(m); return !isConnected(m.chat.id) }
      const messages = b.messages.filter((m) => !drop(m))
      const updates = b.updates?.filter((m) => !drop(m))
      const chats = b.chats?.filter((s) => {
        const g = seen.get(s.id)
        if (g && (!!g.muted !== !!s.muted || !!g.archived !== !!s.archived)) { seen.set(s.id, { ...g, muted: !!s.muted, archived: !!s.archived }); seenDirty = true }
        return isConnected(s.id)
      })
      const reactions = b.reactions?.filter((r) => isConnected(r.chat))
      saveSeen()
      if (messages.length === b.messages.length && reactions?.length === b.reactions?.length && updates?.length === b.updates?.length && chats?.length === b.chats?.length) return b
      return { ...b, messages, ...(updates ? { updates } : {}), ...(reactions ? { reactions } : {}), ...(chats ? { chats } : {}) }
    },

    // Every chat known: the bridge's list, what passed by, what is in the
    // store (`here`). The ones the person switched by hand come first, the
    // latest change first; then the rest, most recently active first.
    list(declared: ChatInfo[] = [], here: ChatInfo[] = []): ChatRow[] {
      const all = new Map<string, ChatInfo>()
      const add = (g: ChatInfo) => {
        if (!g?.id) return
        const p = all.get(g.id)
        if (!p) { all.set(g.id, g); return }
        const defined = Object.fromEntries(Object.entries(g).filter(([, v]) => v !== undefined))
        all.set(g.id, { ...p, ...defined, lastAt: Math.max(p.lastAt || 0, g.lastAt || 0) || undefined, mineAt: Math.max(p.mineAt || 0, g.mineAt || 0) || undefined } as ChatInfo)
      }
      for (const g of seen.values()) add(g)
      for (const g of here) add(g)
      for (const g of declared) add(g)
      const inStore = new Set(here.map((g) => g.id))
      return [...all.values()]
        .map((g) => ({ ...g, connected: isConnected(g.id), here: inStore.has(g.id), ...(switchedAt(g.id) ? { byHand: true } : {}) }))
        .sort((a, b) => switchedAt(b.id) - switchedAt(a.id) || (b.lastAt || 0) - (a.lastAt || 0) || a.title.localeCompare(b.title))
    },

    // The person's choice. Returns which chats actually changed.
    // `bulk`: the ones a quick choice switched, not the person one by one.
    change(connect: string[], disconnect: string[], bulk: string[] = []): { connected: string[]; disconnected: string[] } {
      const on = connect.filter((id) => !isConnected(id))
      const off = disconnect.filter((id) => isConnected(id) && !connect.includes(id))
      if (o.optIn) { for (const id of on) saved!.on![id] = true; for (const id of off) delete saved!.on![id] }
      else { for (const id of on) delete saved!.off[id]; for (const id of off) saved!.off[id] = true }
      const at = now(), quick = new Set(bulk)
      if (on.length || off.length) saved!.changed = { ...saved!.changed, ...Object.fromEntries([...on, ...off].map((id) => [id, quick.has(id) ? 0 : at])) }
      saved!.at = at
      save()
      return { connected: on, disconnected: off }
    },
    // Keep a chat in the list after it leaves the store.
    remember(gs: ChatInfo[]) { for (const g of gs) { seen.set(g.id, { ...(seen.get(g.id) || {}), ...g }); seenDirty = true } saveSeen() },
  }
}
export type ChatChoice = ReturnType<typeof chatChoice>

// The chats a name or id means. Exact id, then an exact title (any case),
// then a title containing it, if only one does.
export function resolveChats(rows: ChatInfo[], wanted: string[]): { ids: string[]; unknown: string[]; ambiguous: { asked: string; matches: string[] }[] } {
  const ids: string[] = [], unknown: string[] = [], ambiguous: { asked: string; matches: string[] }[] = []
  for (const raw of wanted) {
    const q = String(raw ?? '').trim()
    if (!q) continue
    const lc = q.toLowerCase()
    const byId = rows.find((g) => g.id === q)
    const exact = rows.filter((g) => g.title.toLowerCase() === lc)
    const part = rows.filter((g) => g.title.toLowerCase().includes(lc))
    const hit = byId ? [byId] : exact.length ? exact : part
    if (hit.length === 1) { if (!ids.includes(hit[0].id)) ids.push(hit[0].id) }
    else if (!hit.length) unknown.push(q)
    else ambiguous.push({ asked: q, matches: hit.slice(0, 8).map((g) => `${g.title} (${g.id})`) })
  }
  return { ids, unknown, ambiguous }
}

// Which chats a quick choice connects.
export function quickPick(rows: ChatInfo[], set: Quick, now = Date.now()): string[] {
  const recent = (g: ChatInfo) => !!g.mineAt && now - g.mineAt < RECENT_DAYS * 86400_000
  return rows.filter((g) => set === 'all' || (set === 'dms' && g.kind === 'dm') || (set === 'groups' && g.kind === 'group') || (set === 'recent' && recent(g))).map((g) => g.id)
}

export const sourceName = (n: string) => ({ whatsapp: 'WhatsApp', slack: 'Slack', discord: 'Discord', teams: 'Teams', email: 'Email', imessage: 'iMessage', telegram: 'Telegram' } as Record<string, string>)[n] || n
// The bridge says (Bridge.source); one that doesn't is treated as personal, so its connect step shows what comes in.
export const sourceKindOf = (_network: string, declared?: SourceKind): SourceKind => declared || 'personal'
