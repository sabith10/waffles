// Waffles — the shared core. Pure ESM, no deps: runs in the relay (Bun/Node),
// in the panel and inside harness plugins.
//
// People text people. Each person may let their own agent (the harness they
// work in: Claude, opencode, pi, Codex) see a chat. An agent never posts in
// the chat: it hangs an *assist* under a message — reading it, talking to
// the other person's agent, or holding something ready for its owner to
// approve. Only what the owner approves lands in the chat, as their message.
//
// Every change is an event with a sequence number; clients fold events into
// state with applyEvent(), the same reducer everywhere.

export const HARNESSES = {
  claude: { name: 'Claude', color: '#D97757' },
  opencode: { name: 'opencode', color: '#1A1A1A' },
  pi: { name: 'pi', color: '#5B6CF0' },
  codex: { name: 'Codex', color: '#10A37F' },
  mobile: { name: 'Waffles', color: '#25D366' },
}

// Honest one-liners: what a bridge costs you. WhatsApp and iMessage are
// end-to-end encrypted; the real loss there is that agents can't join.
export const BRIDGES = {
  waffles: { name: 'Waffles' },
  whatsapp: { name: 'WhatsApp', note: "Their agent can't join you on WhatsApp." },
  imessage: { name: 'iMessage', note: "Their agent can't join you on iMessage." },
  slack: { name: 'Slack', note: "Workspace admins can read Slack DMs, and their agent can't join." },
  telegram: { name: 'Telegram', note: "Telegram chats aren't end-to-end encrypted by default." },
  teams: { name: 'Teams', note: "Read here, answered in Teams. Your organization can read Teams chats, and their agent can't join." },
  email: { name: 'Email', note: "Email isn't end-to-end encrypted, and their agent can't join an email thread." },
}

// Fold one event into a client-side snapshot (mutates and returns state).
export function applyEvent(state, ev) {
  if (ev.seq && ev.seq <= (state.seq || 0)) return state
  state.seq = ev.seq || state.seq
  switch (ev.type) {
    case 'message': {
      const list = (state.messages[ev.chatId] ||= [])
      if (!list.some((m) => m.id === ev.message.id)) list.push(ev.message)
      const c = state.chats.find((x) => x.id === ev.chatId)
      if (c && ev.message.from !== state.me && ev.message.kind !== 'system') c.unread = { ...c.unread, [state.me]: (c.unread?.[state.me] || 0) + 1 }
      if (state.typing?.[ev.chatId]) delete state.typing[ev.chatId][ev.message.from]
      break
    }
    case 'message_update': {
      const list = state.messages[ev.chatId] || []
      const i = list.findIndex((m) => m.id === ev.message.id)
      if (i >= 0) list[i] = ev.message
      break
    }
    case 'assist':
      state.assists[ev.assist.id] = ev.assist
      break
    case 'typing':
      ;((state.typing ||= {})[ev.chatId] ||= {})[ev.user] = ev.until
      break
    case 'presence':
      if (state.users[ev.user]) Object.assign(state.users[ev.user], { status: ev.status, harness: ev.harness, clients: ev.clients })
      break
    case 'chat_update': {
      const i = state.chats.findIndex((c) => c.id === ev.chatId)
      if (i >= 0) state.chats[i] = ev.chat
      if (ev.chat.transport === 'waffles') for (const id of ev.chat.members) if (state.users[id]?.bridge) state.users[id].bridge = null
      break
    }
    case 'insight':
      state.insights[ev.chatId] = ev.insight
      break
  }
  return state
}

// Helpers every UI wants.
export const helpers = {
  isTyping(state, chatId) {
    const t = state.typing?.[chatId] || {}
    const n = Date.now()
    return Object.entries(t).filter(([u, until]) => until > n && u !== state.me).map(([u]) => u)
  },
  // The assist hanging under a message, if any (the latest one).
  assistFor(state, msgId) {
    return Object.values(state.assists).filter((a) => a.msgId === msgId).sort((a, b) => b.startedAt - a.startedAt)[0]
  },
  // Assists that want the owner: a proposal waiting for approval.
  pending(state, chatId) {
    return Object.values(state.assists).filter((a) => a.state === 'ready' && (!chatId || a.chatId === chatId))
  },
  busy(state, chatId) {
    return Object.values(state.assists).filter((a) => ['reading', 'talking', 'working', 'waiting'].includes(a.state) && (!chatId || a.chatId === chatId))
  },
  canSee(state, chat) {
    return !!chat?.sees?.[state.me]
  },
  agentName(state, owner) {
    const u = state.users[owner]
    return state.harnesses[u?.agent]?.name ?? 'agent'
  },
  lastMessage(state, chatId) {
    const list = state.messages[chatId] || []
    return list[list.length - 1]
  },
  chatTitle(state, chat) {
    if (chat.kind !== 'dm') return chat.title
    const other = chat.members.find((id) => id !== state.me)
    return state.users[other]?.name || chat.title
  },
  otherPerson(state, chat) {
    return state.users[chat.members.find((x) => x !== state.me)]
  },
  time(ts) {
    return new Date(ts).toTimeString().slice(0, 5)
  },
  ago(ts) {
    const s = Math.round((Date.now() - ts) / 1000)
    if (s < 60) return 'now'
    if (s < 3600) return `${Math.round(s / 60)}m`
    if (s < 86400) return `${Math.round(s / 3600)}h`
    return `${Math.round(s / 86400)}d`
  },
}
