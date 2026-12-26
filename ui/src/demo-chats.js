// The demo's sources to choose chats from (?chats=new|existing): WhatsApp
// with 12 one-to-one chats and 30 groups (personal: connecting shows them),
// and Slack with a few channels and DMs (professional: connected silently,
// the same choice in its settings). Fictional people only.

const PEOPLE = ['Matt', 'Sam', 'Ali', 'Tom', 'Jane', 'Ayesha']
const DAY = 86400_000
// [title, kind, members, hours since last message, wrote there (days ago) or null, muted, archived, unread]
const WA = [
  ['Matt', 'dm', 0, 0.5, 0.5, false, false, 1],
  ['Sunday football', 'group', 14, 1, 2, false, false, 4],
  ['Ayesha', 'dm', 0, 1.5, 1, false, false, 0],
  ['Family', 'group', 9, 2, 1, false, false, 2],
  ['Flat 4B', 'group', 4, 3, 3, false, false, 1],
  ['Tom', 'dm', 0, 4, 2, false, false, 2],
  ['Climbing Tuesdays', 'group', 22, 5, 9, false, false, 0],
  ['Parents of Year 3', 'group', 61, 6, null, true, false, 214],
  ['Jane', 'dm', 0, 7, 5, false, false, 0],
  ['Book club', 'group', 11, 8, 20, false, false, 0],
  ['Neighbourhood updates', 'group', 248, 9, null, true, false, 1380],
  ['Wedding planning', 'group', 7, 12, 4, false, false, 6],
  ['Sam', 'dm', 0, 15, 15, false, false, 0],
  ['Allotment plot 12', 'group', 31, 20, null, true, false, 57],
  ['Running club', 'group', 87, 26, null, true, false, 312],
  ['Ali', 'dm', 0, 28, 3, false, false, 0],
  ['Board games night', 'group', 8, 30, 15, false, false, 0],
  ['Uni friends', 'group', 19, 40, 40, false, false, 3],
  ['Plumber', 'dm', 0, 45, null, false, false, 1],
  ['Pub quiz team', 'group', 6, 50, 6, false, false, 0],
  ['Cousins', 'group', 23, 60, null, false, false, 9],
  ['Dentist reminders', 'dm', 0, 66, null, true, false, 3],
  ['Ski trip 2027', 'group', 10, 72, 25, false, false, 0],
  ['Five-a-side', 'group', 15, 90, null, true, false, 48],
  ['Design crit', 'group', 34, 100, null, false, false, 12],
  ['Delivery updates', 'dm', 0, 110, null, true, false, 7],
  ['Recipe swap', 'group', 120, 120, null, true, false, 640],
  ['Photography walks', 'group', 44, 140, null, false, false, 0],
  ['Coffee Saturdays', 'group', 5, 160, 70, false, false, 0],
  ['Landlord', 'dm', 0, 180, 60, false, false, 0],
  ['Choir', 'group', 52, 200, null, true, false, 96],
  ['Cycling to Brighton', 'group', 18, 250, null, false, false, 0],
  ['School reunion', 'group', 140, 300, null, true, false, 905],
  ['Birthday surprise for Jane', 'group', 9, 400, 120, false, false, 0],
  ['Old phone number', 'dm', 0, 600, null, false, true, 0],
  ['Hiking', 'group', 27, 500, null, false, false, 0],
  ['Dinner club', 'group', 12, 700, 200, false, false, 0],
  ['Landlord issues', 'group', 6, 900, null, false, true, 0],
  ['Gym buddies', 'group', 4, 1200, null, false, true, 0],
  ['Car insurance', 'dm', 0, 1500, null, false, true, 0],
  ['Cricket nets', 'group', 16, 2000, null, true, true, 33],
  ['Old work team', 'group', 38, 4000, null, true, true, 0],
]
const SLACK = [
  ['#general', 'group', 40, 2, 1, false, false, 3],
  ['Jane', 'dm', 0, 3, 3, false, false, 1],
  ['#design', 'group', 12, 5, 2, false, false, 0],
  ['#random', 'group', 40, 20, null, true, false, 22],
  ['Ali', 'dm', 0, 30, 10, false, false, 0],
  ['#launch', 'group', 8, 50, 6, false, false, 0],
]
const LINES = ['are we still on for tonight?', 'I can bring the snacks', 'running ten minutes late', 'photos from the weekend', 'who has the spare key?', 'see you there', 'thanks everyone', 'same time next week?']

function source(network, list, user, now) {
  const chats = list.map(([title, kind, members, hours, wrote, muted, archived, unread], i) => ({
    id: `${network}-c${i + 1}`, title, kind, ...(members ? { members } : {}), lastAt: now - hours * 3600_000, ...(wrote !== null ? { mineAt: now - wrote * DAY } : {}), muted, archived, unread,
  }))
  const pid = (p) => `${network}-${p.toLowerCase()}`
  const other = (c, i) => (c.kind === 'dm' ? (PEOPLE.includes(c.title) ? pid(c.title) : `${c.id}-p`) : pid(PEOPLE[i % PEOPLE.length]))
  const chat = (c, i) => ({ id: c.id, kind: c.kind, title: c.title, transport: network, members: c.kind === 'dm' ? [user, other(c, i)] : [user, ...PEOPLE.map(pid)], sees: { [user]: true }, unread: { [user]: c.unread }, ...(network === 'whatsapp' ? { readThereOnly: true } : {}), ...(c.muted ? { muted: true } : {}), ...(c.archived ? { archived: true } : {}) })
  const messages = (c, i) => [3, 2, 1, 0].map((k) => ({ id: `${c.id}-m${k}`, chatId: c.id, from: c.mineAt && k === 1 ? user : c.kind === 'dm' ? other(c, i) : pid(PEOPLE[(i + k) % PEOPLE.length]), kind: 'text', text: LINES[(i * 3 + k) % LINES.length], ts: c.lastAt - k * 600_000, via: network, reactions: {} }))
  const users = Object.fromEntries([
    ...PEOPLE.map((p, i) => [pid(p), { id: pid(p), name: p, bridge: network, status: 'bridged', color: ['#2B8A3E', '#1971C2', '#C2255C', '#731615', '#7048E8', '#0B7285'][i] }]),
    ...chats.filter((c) => c.kind === 'dm' && !PEOPLE.includes(c.title)).map((c) => [`${c.id}-p`, { id: `${c.id}-p`, name: c.title, bridge: network, status: 'bridged', color: '#5F6B7A' }]),
  ])
  return { chats, chat, messages, users }
}

// The node's `settings` answers for chats, over the demo's own lists.
export function demoChatsBackend({ user, linked }) {
  const now = Date.now()
  const nets = { whatsapp: { ...source('whatsapp', WA, user, now), kind: 'personal' }, slack: { ...source('slack', SLACK, user, now), kind: 'professional' } }
  const off = { whatsapp: new Set(), slack: new Set() }
  const changed = {} // id → when it was last switched by hand
  const isLinked = { whatsapp: linked, slack: true }
  const recent = (c) => !!c.mineAt && Date.now() - c.mineAt < 30 * DAY
  const summary = (n) => { const s = nets[n]; return { source: s.kind, connected: s.chats.length - off[n].size, total: s.chats.length, dms: s.chats.filter((c) => c.kind === 'dm').length, groups: s.chats.filter((c) => c.kind === 'group').length } }
  return {
    summary,
    link(n) { isLinked[n] = true },
    // Chats, messages and people of what is connected, for the snapshot.
    addTo(snap) {
      snap.chats = snap.chats.filter((c) => !['whatsapp', 'slack'].includes(c.transport))
      snap.messages = { ...snap.messages }
      snap.users = { ...snap.users }
      for (const [n, s] of Object.entries(nets)) {
        if (!isLinked[n]) continue
        s.chats.forEach((c, i) => {
          if (off[n].has(c.id)) return
          snap.chats.push(s.chat(c, i))
          snap.messages[c.id] = s.messages(c, i)
        })
        Object.assign(snap.users, s.users)
      }
      return snap
    },
    list(p = {}) {
      const n = p.network || 'whatsapp'
      const s = nets[n]
      if (!s) throw Object.assign(new Error('Not in this demo.'), { code: 'not_set_up' })
      const q = String(p.query || '').toLowerCase()
      const rows = s.chats.filter((c) => (!q || c.title.toLowerCase().includes(q)) && (!p.kind || c.kind === p.kind))
        .sort((a, b) => (changed[b.id] || 0) - (changed[a.id] || 0) || b.lastAt - a.lastAt)
      return { network: n, ...summary(n), chats: rows.map((c) => ({ id: c.id, title: c.title, kind: c.kind, connected: !off[n].has(c.id), ...(changed[c.id] ? { byHand: true } : {}), ...(c.members ? { members: c.members } : {}), lastAt: c.lastAt, ...(recent(c) ? { wroteRecently: true } : {}), ...(c.muted ? { muted: true } : {}), ...(c.archived ? { archived: true } : {}) })) }
    },
    change(spec = {}, confirm) {
      const n = spec.network || 'whatsapp'
      const connect = (spec.connect || []).filter((id) => off[n].has(id))
      if (connect.length && !confirm) return { changed: false, needsConfirm: [{ key: 'chats', connect }] }
      const gone = (spec.disconnect || []).filter((id) => !off[n].has(id))
      connect.forEach((id) => off[n].delete(id)); gone.forEach((id) => off[n].add(id))
      const at = Date.now()
      for (const id of [...connect, ...gone]) changed[id] = (spec.bulk || []).includes(id) ? 0 : at
      return { changed: !!(connect.length || gone.length), network: n, now: summary(n) }
    },
  }
}
