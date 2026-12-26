// The node's side of choosing chats (bridges/choice.ts has the rule): one
// choice per bridge, the filter at the ingest door, the list for the panel,
// the CLI and the AI, and what connecting and disconnecting do to the store.
//
// Reached through `settings` (waffles_settings, `waffles <source> chats`):
//   {action: "chats", network, query?, kind?, limit?, offset?}   the list ("groups" works too)
//   {action: "change", changes: {chats: {network, connect?, disconnect?, set?}}, confirm?}
// Connecting more widens what Waffles brings in and what the AI can read, so
// it needs confirm: true. Disconnecting never does. Connecting a source brings
// in everything by default: that is the person's own act, nothing to confirm.
// The panel is the person and passes confirm when they save.

import type { Bridge, BridgeBatch, Network } from './bridges'
import { chatChoice, quickPick, QUICK, resolveChats, sourceKindOf, sourceName, type ChatChoice, type ChatInfo, type ChatRow, type Quick } from './bridges/choice'

type Json = Record<string, any>
type Store = {
  get(k: string): string | undefined
  set(k: string, v: string): void
  chatRows(): { chat: Json; lastTs: number }[]
  chats(): Json[]
  tx<T>(fn: () => T): T
  forgetChat(id: string): void
  forgetUser(id: string): void
  user(id: string): Json | undefined
}

export class ChoiceError extends Error {
  constructor(public code: string, message: string, public data?: Json) { super(message) }
}

export function nodeChats(d: {
  bridges: Map<Network, Bridge>
  store: Store
  emit: (ev: Json, durable?: boolean) => void
  log: (...a: unknown[]) => void
  prefix: Record<string, string>
  now?: () => number
}) {
  const now = d.now || Date.now
  const choices = new Map<string, ChatChoice>()
  const counts = new Map<string, Json>()
  const lastRefresh = new Map<string, number>()
  const said = new Map<string, string>()
  const chatsOf = (network: string) => d.store.chatRows().filter((r) => r.chat.transport === network || (d.prefix[network] && String(r.chat.id).startsWith(d.prefix[network])))
  for (const [network, b] of d.bridges) {
    const c = chatChoice({ network, kv: d.store, now, optIn: !!b.chatsOptIn })
    choices.set(network, c)
    b.setChatFilter?.(c.keep)
  }

  const need = (network: unknown) => {
    const n = String(network || 'whatsapp')
    const c = choices.get(n)
    if (!c) throw new ChoiceError('not_set_up', `${sourceName(n)} isn't set up here.`)
    return { n, c, b: d.bridges.get(n as Network)! }
  }
  const here = (network: string): ChatInfo[] => chatsOf(network).map((r) => ({
    id: r.chat.id, kind: r.chat.kind === 'group' ? 'group' : 'dm', title: r.chat.title || 'Chat', lastAt: r.lastTs || undefined,
    ...(r.chat.kind === 'group' && Array.isArray(r.chat.members) ? { members: Math.max(0, r.chat.members.length) } : {}),
    ...(r.chat.muted ? { muted: true } : {}), ...(r.chat.archived ? { archived: true } : {}),
  }))
  async function rows(n: string): Promise<ChatRow[]> {
    const { c, b } = need(n)
    let declared: ChatInfo[] = []
    try { declared = (await b.chats?.()) || [] } catch (e) { d.log(`${n}: listing chats:`, (e as Error).message) }
    const list = c.list(declared, here(n))
    const on = list.filter((g) => g.connected)
    counts.set(n, { connected: on.length, total: list.length, dms: list.filter((g) => g.kind === 'dm').length, groups: list.filter((g) => g.kind === 'group').length })
    return list
  }
  const recent = (g: ChatInfo) => !!g.mineAt && now() - g.mineAt < 30 * 86400_000
  const brief = (g: ChatRow) => ({ id: g.id, title: g.title, kind: g.kind, connected: g.connected, ...(g.byHand ? { byHand: true } : {}), ...(g.members !== undefined ? { members: g.members } : {}), ...(g.lastAt ? { lastAt: g.lastAt } : {}), ...(recent(g) ? { wroteRecently: true } : {}), ...(g.muted ? { muted: true } : {}), ...(g.archived ? { archived: true } : {}) })

  const kindOf = (n: string) => sourceKindOf(n, d.bridges.get(n as Network)?.source)
  function summary(n: string) {
    if (!choices.has(n)) return undefined
    const k = counts.get(n)
    return { source: kindOf(n), ...(choices.get(n)!.optIn ? { optIn: true } : {}), connected: k?.connected ?? null, total: k?.total ?? null, dms: k?.dms ?? null, groups: k?.groups ?? null }
  }
  // Counts moving by themselves are passing news (not kept for sync); the person's own change is kept.
  const announce = (n: string, durable = false) => {
    const g = summary(n)
    const k = JSON.stringify(g)
    if (said.get(n) === k) return
    said.set(n, k)
    d.emit({ type: 'bridge', network: n, chats: g }, durable)
  }

  // Take chats out of the store: their messages, the chat, and the people only they brought.
  function forget(ids: string[]) {
    const all = d.store.chats()
    const gone = new Set(ids)
    const elsewhere = new Set<string>()
    for (const c of all) if (!gone.has(c.id)) for (const m of c.members || []) elsewhere.add(m)
    d.store.tx(() => {
      for (const c of all) {
        if (!gone.has(c.id)) continue
        for (const m of c.members || []) if (!elsewhere.has(m) && d.store.user(m)?.bridge) d.store.forgetUser(m)
        d.store.forgetChat(c.id)
      }
    })
  }

  return {
    choices,
    summary,
    // The ingest door: what isn't connected doesn't come in.
    filter(b: BridgeBatch): BridgeBatch { const c = choices.get(b.network); return c ? c.filter(b) : b },
    // The counts the menu shows: at most every 30 seconds unless asked.
    async refresh(n: string, force = false) {
      if (!choices.has(n) || (!force && now() - (lastRefresh.get(n) || 0) < 30_000)) return
      lastRefresh.set(n, now())
      await rows(n)
      announce(n)
    },

    async list(p: Json = {}) {
      const { n } = need(p.network)
      const all = await rows(n)
      const q = String(p.query || '').trim().toLowerCase()
      const kind = p.kind === 'dm' || p.kind === 'group' ? p.kind : null
      const hit = all.filter((g) => (!q || g.title.toLowerCase().includes(q)) && (!kind || g.kind === kind))
      const limit = Math.max(1, Math.min(2000, Number(p.limit) || 200))
      const offset = Math.max(0, Number(p.offset) || 0)
      const k = counts.get(n)!
      return {
        network: n,
        source: kindOf(n),
        connected: k.connected,
        total: k.total,
        dms: k.dms,
        groups: k.groups,
        showing: Math.min(limit, Math.max(0, hit.length - offset)),
        ...(hit.length > offset + limit ? { more: true, next: offset + limit } : {}),
        chats: hit.slice(offset, offset + limit).map(brief),
        rule: `${need(n).c.optIn ? 'No chat is connected until the user switches it on' : 'Every chat is connected unless switched off'}. A chat that isn't connected is not imported, not in the inbox or unread, and you can't read it. Connecting needs confirm: true (the user's yes); disconnecting removes that chat's messages from Waffles.`,
      }
    },

    // `set`: a quick choice over the whole list: all, none, dms (only one-to-one), groups (only groups), recent (written in, last 30 days).
    async change(spec: unknown, confirm: boolean) {
      if (!spec || typeof spec !== 'object' || Array.isArray(spec)) throw new ChoiceError('bad_request', 'chats: {"network": "whatsapp", "connect": ["<name or id>"], "disconnect": ["<name or id>"]}, or {"set": "all" | "none" | "dms" | "groups" | "recent"}.')
      const s = spec as Json
      const { n, c, b } = need(s.network)
      const all = await rows(n)
      const list = (v: unknown) => (v === undefined ? [] : Array.isArray(v) ? v.map(String) : [String(v)])
      let connect: string[] = [], disconnect: string[] = [], bulk = list(s.bulk) // bulk: ids the panel's quick choices switched
      if (s.set !== undefined) {
        if (!(QUICK as readonly string[]).includes(s.set)) throw new ChoiceError('bad_request', 'set: "all", "none", "dms" (only one-to-one chats), "groups" (only groups) or "recent" (chats you wrote in, the last 30 days).')
        connect = quickPick(all, s.set as Quick, now())
        disconnect = all.map((g) => g.id).filter((id) => !connect.includes(id))
        bulk = [...connect, ...disconnect]
      } else {
        const on = resolveChats(all, list(s.connect))
        const off = resolveChats(all, list(s.disconnect))
        const unknown = [...on.unknown, ...off.unknown]
        const ambiguous = [...on.ambiguous, ...off.ambiguous]
        if (unknown.length || ambiguous.length) {
          throw new ChoiceError('no_chat', [
            unknown.length ? `No ${sourceName(n)} chat matches ${unknown.map((x) => `"${x}"`).join(', ')}.` : '',
            ...ambiguous.map((a) => `"${a.asked}" matches several: ${a.matches.join('; ')}. Use the id.`),
          ].filter(Boolean).join(' '), { unknown, ambiguous })
        }
        if (!on.ids.length && !off.ids.length) throw new ChoiceError('bad_request', 'Which chats? Pass connect and/or disconnect with names or ids (from action "chats").')
        connect = on.ids
        disconnect = off.ids.filter((id) => !on.ids.includes(id))
      }
      const title = new Map(all.map((g) => [g.id, g.title]))
      const widening = connect.filter((id) => !c.isConnected(id))
      if (widening.length && confirm !== true) {
        return {
          changed: false,
          needsConfirm: [{ key: 'chats', connect: widening.map((id) => title.get(id) || id), why: `Waffles would bring in ${widening.length === 1 ? 'this chat' : `these ${widening.length} chats`} from ${sourceName(n)}, with history, and your AI could read ${widening.length === 1 ? 'it' : 'them'}.` }],
          message: 'Nothing was changed. Connecting chats widens what Waffles brings in and what the AI can read. Tell the user which chats, and if they say yes, call again with the same change and confirm: true.',
        }
      }
      const leaving = disconnect.filter((id) => c.isConnected(id))
      const r = c.change(connect, disconnect, bulk)
      if (r.disconnected.length) {
        c.remember(all.filter((g) => leaving.includes(g.id)).map(({ connected: _c, here: _h, byHand: _by, ...g }) => g))
        forget(leaving)
        d.emit({ type: 'resync', reason: 'chats', network: n })
      }
      let history: string | undefined
      if (r.connected.length) {
        try {
          if (b.importChats) { const im = await b.importChats(r.connected); history = im.total ? `bringing in ${im.total} messages` : 'nothing older to bring in' }
          else if (b.reimport) { await b.reimport({}); history = 'reading history again' }
          else history = 'new messages only: older ones can\'t be read again from here'
        } catch (e) { history = `new messages only (${(e as Error).message})` }
      }
      await rows(n)
      announce(n, true)
      const names = (ids: string[]) => ids.map((id) => title.get(id) || id)
      return {
        changed: !!(r.connected.length || r.disconnected.length),
        network: n,
        ...(r.connected.length ? { connected: names(r.connected) } : {}),
        ...(r.disconnected.length ? { disconnected: names(r.disconnected), removed: 'Their messages were removed from Waffles. Connecting a chat again brings them back.' } : {}),
        ...(history ? { history } : {}),
        now: summary(n),
      }
    },
  }
}
export type NodeChats = ReturnType<typeof nodeChats>
