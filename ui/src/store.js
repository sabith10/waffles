// The client-side state every adapter feeds: one normalised snapshot plus the
// same event reducer the node's events are written for, with the few extra events the node sends.
import { applyEvent, HARNESSES, BRIDGES } from '../../shared/shapes.js'

// Two streams: people see people's messages only. Agent-to-agent messages
// (author: 'agent') are for agents; a person hears about them from their own agent.
export const forPeople = (m) => !!m && m.author !== 'agent'

const toMap = (v, key = 'id') => (Array.isArray(v) ? Object.fromEntries(v.map((x) => [x[key], x])) : { ...(v || {}) })


function normChat(c, me) {
  const chat = { members: [], transport: 'waffles', kind: 'dm', ...c }
  if (typeof chat.unread === 'number') chat.unread = { [me]: chat.unread }
  chat.unread ||= {}
  if (typeof chat.sees === 'boolean') chat.sees = { [me]: chat.sees }
  chat.sees ||= {}
  return chat
}

// Accepts the sim snapshot and the looser shapes a node or server might send.
export function normalize(snap) {
  const s = JSON.parse(JSON.stringify(snap || {}))
  const me = typeof s.me === 'object' && s.me ? s.me.id : s.me
  const users = toMap(s.users)
  if (typeof s.me === 'object' && s.me && !users[me]) users[me] = s.me
  let messages = s.messages || {}
  if (Array.isArray(messages)) {
    const by = {}
    for (const m of messages) (by[m.chatId] ||= []).push(m)
    messages = by
  }
  const chats = (Array.isArray(s.chats) ? s.chats : Object.values(s.chats || {})).map((c) => normChat(c, me))
  for (const c of chats) messages[c.id] = (messages[c.id] || []).filter(forPeople)
  const bridges = {}
  for (const [k, v] of Object.entries({ ...BRIDGES, ...(s.bridges || {}) })) bridges[k] = { ...(BRIDGES[k] || {}), ...(v || {}) }
  return {
    seq: s.seq || 0,
    me,
    users,
    chats,
    messages,
    assists: toMap(s.assists),
    insights: s.insights || {},
    bridges,
    harnesses: { ...HARNESSES, ...(s.harnesses || {}) },
    typing: {},
    // Chats whose messages aren't all here yet (a `lite` snapshot from an
    // account with hundreds of chats): loaded when opened (loadChat).
    partial: { ...(s.partial || {}) },
    older: {},
  }
}
// A snapshot that replaces the state (a reload after a history import)
// shouldn't throw away the messages already fetched for chats that were open.
export function carryOver(prev, next) {
  if (!prev) return next
  for (const [id, list] of Object.entries(prev.messages || {})) {
    if (!next.partial?.[id] || prev.partial?.[id] || !next.messages[id]) continue
    const seen = new Set(next.messages[id].map((m) => m.id))
    next.messages[id] = [...list.filter((m) => !seen.has(m.id)), ...next.messages[id]].sort((a, b) => a.ts - b.ts)
    delete next.partial[id]
    if (prev.older?.[id]) next.older[id] = true
  }
  for (const [id, u] of Object.entries(prev.users || {})) if (!next.users[id]) next.users[id] = u
  return next
}

// Fetch a chat's messages when it is opened: the newest, or (older: true) the
// ones before the earliest we have. Returns true when something was added.
// Backends that send everything up front never mark a chat partial, so this
// asks nothing of them.
const loading = new Set()
export async function loadChat(store, call, id, { older = false } = {}) {
  const s = store.state
  if (!s || loading.has(id) || (older ? !s.older?.[id] : !s.partial?.[id])) return false
  loading.add(id)
  try {
    const have = s.messages[id] || []
    const r = await call('messages', { chat: id, limit: 100, ...(older && have[0] ? { before: have[0].id } : {}) })
    const st = store.state
    if (!st || !Array.isArray(r?.messages)) return false
    const seen = new Set((st.messages[id] || []).map((m) => m.id))
    st.messages[id] = [...r.messages.filter((m) => forPeople(m) && !seen.has(m.id)), ...(st.messages[id] || [])].sort((a, b) => a.ts - b.ts)
    for (const [uid, u] of Object.entries(r.users || {})) if (!st.users[uid]) st.users[uid] = u
    delete st.partial[id]
    if (r.more) st.older[id] = true
    else delete st.older[id]
    store.emit({ type: 'loaded', chatId: id })
    return true
  } catch {
    // Not something this backend can do: show what there is, and don't keep asking.
    if (store.state?.partial) delete store.state.partial[id]
    return false
  } finally {
    loading.delete(id)
  }
}

// Fold one UI event into state. Returns state (mutated).
export function reduce(state, ev) {
  if (!ev || !state) return state
  if (ev.seq && ev.seq <= (state.seq || 0)) return state
  switch (ev.type) {
    case 'chat_update': {
      // A real DM replaces the draft the UI opened for that person.
      if (ev.chat?.kind === 'dm') state.chats = state.chats.filter((c) => !(c.draft && ev.chat.members?.includes(c.draftWith)))
      // An unknown chat id means a new chat.
      if (!state.chats.some((c) => c.id === ev.chatId)) {
        state.chats.push(normChat(ev.chat, state.me))
        state.messages[ev.chatId] ||= []
        state.seq = ev.seq || state.seq
        return state
      }
      ev = { ...ev, chat: normChat(ev.chat, state.me) }
      break
    }
    case 'user':
      if (ev.user?.id) state.users[ev.user.id] = { ...(state.users[ev.user.id] || {}), ...ev.user }
      state.seq = ev.seq || state.seq
      return state
    case 'bridge': {
      const { type, seq, at, network, ...rest } = ev
      state.bridges[network] = { ...(state.bridges[network] || {}), ...rest }
      state.seq = ev.seq || state.seq
      return state
    }
    case '_unused':
      state.seq = ev.seq || state.seq
      return state
    case 'message':
    case 'message_update':
      if (!forPeople(ev.message)) { state.seq = ev.seq || state.seq; return state }
      state.messages[ev.chatId] ||= []
      break
  }
  return applyEvent(state, ev)
}

export function createStore() {
  const subs = new Set()
  const store = {
    state: null,
    set(snap) {
      store.state = carryOver(store.state, normalize(snap))
      store.emit({ type: 'snapshot' })
    },
    apply(ev) {
      if (!store.state) return
      reduce(store.state, ev)
      store.emit(ev)
    },
    emit(ev) {
      for (const fn of subs) fn(store.state, ev)
    },
    subscribe(fn) {
      subs.add(fn)
      if (store.state) fn(store.state, null)
      return () => subs.delete(fn)
    },
  }
  return store
}

// Results arrive as {result} / {error} envelopes, raw values, or MCP tool
// results; turn them into a value or a thrown Error with a .code.
export function unwrap(body) {
  if (body && typeof body === 'object' && 'error' in body && body.error) {
    const e = body.error
    const err = new Error(typeof e === 'string' ? e : e.message || e.code || 'Something went wrong')
    err.code = typeof e === 'object' ? e.code : e
    // Extra fields ride along: the node puts {url, userCode} on not_signed_in,
    // in `data` locally and flat on the error inside MCP tool results.
    if (typeof e === 'object') {
      const { code, message, data, ...rest } = e
      err.data = { ...rest, ...(data && typeof data === 'object' ? data : {}) }
    }
    throw err
  }
  if (body && typeof body === 'object' && 'result' in body) return body.result
  return body
}

// What shows under one message: every suggestion still waiting (oldest
// first, so each can be sent or dismissed on its own), the "your agents
// sorted" line, and otherwise the newest bit of agent activity.
export function assistsUnder(forMsg) {
  const sorted = forMsg.filter((x) => x.sorted).sort((x, y) => y.startedAt - x.startedAt)[0] || null
  const rest = forMsg.filter((x) => !x.sorted)
  const ready = rest.filter((x) => x.state === 'ready' && x.proposal).sort((x, y) => x.startedAt - y.startedAt)
  const latest = rest.sort((x, y) => y.startedAt - x.startedAt)[0] || null
  const shown = ready.length ? ready : !sorted && latest ? [latest] : []
  return { sorted, shown }
}
