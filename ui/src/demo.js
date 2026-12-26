// The demo backend: shared/sim.js (a made-up world) running in the page.
// Only dev.js imports this, so it is in dist/dev.html and never in
// dist/sidebar.html, the page people get (build.ts checks).
import { createSim } from '../../shared/sim.js'
import { agentFrom, base, firstLoad } from './adapters.js'
import { demoChatsBackend } from './demo-chats.js'
import { createStore, unwrap } from './store.js'

const params = new URLSearchParams(location.search)

export async function connectDemo({ onWaiting } = {}) {
  const store = createStore()
  const agent = agentFrom(params.get('agent')) || 'claude'
  const user = params.get('user') || 'luqmaan'
  const sim = createSim({ speed: Number(params.get('speed')) || 1, busy: params.get('busy') === '1' })
  sim.connect(user, agent === 'chatgpt' ? 'codex' : agent)

  // ?signedout=1 / ?offline=1: the waiting screens (signs in after ?in= seconds).
  const waitFor = params.get('signedout') ? 'not_signed_in' : params.get('offline') ? 'offline' : null
  if (waitFor) {
    const until = Date.now() + (Number(params.get('in')) || 3600) * 1000
    await firstLoad(async () => {
      if (Date.now() < until) {
        unwrap({ error: waitFor === 'offline'
          ? { code: 'offline', message: "Can't reach Waffles on this Mac." }
          : { code: 'not_signed_in', message: 'Not signed in yet — open https://waffles.to/link?code=WXYZ-1234 to link this Mac to Waffles.', data: { url: 'https://waffles.to/link?code=WXYZ-1234', userCode: 'WXYZ-1234' } } })
      }
    }, onWaiting)
  }

  // ?fresh=1: a new account. Contacts exist, no chats yet; a DM appears once
  // you start one (create_chat), like on a real node.
  const fresh = params.get('fresh') === '1'
  const shown = new Set()
  // ?chats=new|existing: WhatsApp (personal) and Slack (professional) with made-up chats to choose from (demo-chats.js).
  const gmode = ['new', 'existing'].includes(params.get('chats')) ? params.get('chats') : null
  const gb = gmode ? demoChatsBackend({ user, linked: gmode === 'existing' }) : null
  const bridges = { whatsapp: gmode ? { status: gmode === 'existing' ? 'linked' : 'unlinked', mode: 'local', available: true, readOnly: true, chats: gb.summary('whatsapp'), ...(gmode === 'existing' ? { account: '+44 7700 900456' } : {}) } : { status: 'unlinked', mode: 'local', available: true, readOnly: true }, slack: gmode ? { status: 'linked', mode: 'local', account: 'Northwind', chats: gb.summary('slack') } : { status: 'unlinked' } }
  const snap = () => {
    const s0 = sim.snapshot(user)
    const s = gb ? gb.addTo({ ...s0, bridges: { ...(s0.bridges || {}), whatsapp: { ...bridges.whatsapp }, slack: { ...bridges.slack } } }) : s0
    if (!fresh) return s
    const chats = s.chats.filter((c) => shown.has(c.id))
    const ids = new Set(chats.map((c) => c.id))
    const keep = (o) => Object.fromEntries(Object.entries(o).filter(([k, v]) => ids.has(v?.chatId ?? k)))
    return { ...s, chats, messages: keep(s.messages), assists: keep(s.assists) }
  }
  store.set(snap())
  sim.on((ev) => {
    if (!sim.since(user, ev.seq - 1).some((x) => x.seq === ev.seq)) return
    if (fresh && ev.chatId && !shown.has(ev.chatId)) return
    store.apply(JSON.parse(JSON.stringify(ev)))
  })
  // DMs with people the sim has no chat with yet: kept here.
  const extra = {}
  function dmWith(other) {
    const s = sim.snapshot(user)
    let c = extra[other] || (fresh ? null : s.chats.find((x) => x.kind === 'dm' && x.transport === 'waffles' && x.members.includes(other)))
    if (!c) {
      const u = s.users[other]
      if (!u || u.bridge) unwrap({ error: { code: 'bad_request', message: 'No such person.' } })
      c = extra[other] = { id: `new-dm-${other}`, kind: 'dm', title: u.name, transport: 'waffles', members: [user, other], sees: { [user]: false }, unread: {} }
    }
    if (!shown.has(c.id)) {
      shown.add(c.id)
      store.apply({ type: 'chat_update', chatId: c.id, chat: JSON.parse(JSON.stringify(c)) })
      for (const m of s.messages[c.id] || []) store.apply({ type: 'message', chatId: c.id, message: { ...m } })
    }
    return c
  }
  const sendExtra = (c, p) => {
    const message = { id: `m-${Math.random().toString(36).slice(2)}`, chatId: c.id, from: user, kind: 'text', text: p.text, ts: Date.now(), reactions: {}, ...(p.replyTo ? { replyTo: p.replyTo } : {}) }
    store.apply({ type: 'message', chatId: c.id, message })
    return { ok: true, message }
  }
  if (params.get('ambient') !== '0' && !params.get('demo')) setInterval(() => sim.ambient(), 45000)

  // A pretend WhatsApp bridge: hands out a QR, then links a while later.
  const bridgeEv = (network, patch) => {
    Object.assign(bridges[network], patch)
    store.apply({ type: 'bridge', network, ...bridges[network] })
  }
  const chatOf = (id) => sim.snapshot(user).assists[id]?.chatId
  const ok = (r) => unwrap(r && r.error ? { error: r.error } : { result: r })

  async function call(method, p = {}) {
    await new Promise((r) => setTimeout(r, 0))
    switch (method) {
      case 'state': return snap()
      case 'sync': return { seq: sim.seq, events: sim.since(user, p.since || 0).filter((e) => !fresh || !e.chatId || shown.has(e.chatId)) }
      case 'create_chat': {
        const others = (p.members || []).filter((x) => x !== user)
        if (others.length !== 1) unwrap({ error: { code: 'not_supported', message: 'The demo only does one-to-one chats.' } })
        return { chat: JSON.parse(JSON.stringify(dmWith(others[0]))) }
      }
      case 'contacts': return Object.values(sim.snapshot(user).users).filter((u) => u.id !== user)
      case 'settings': {
        if (!gb) unwrap({ error: { code: 'not_supported', message: 'Not in this demo.' } })
        if (p.action === 'chats' || p.action === 'groups') { await new Promise((r) => setTimeout(r, 200)); return gb.list(p) }
        const cc = p.changes?.chats ?? p.changes?.groups
        if (p.action === 'change' && cc) {
          await new Promise((r) => setTimeout(r, 400))
          const r = gb.change(cc, p.confirm === true)
          const n = cc.network || 'whatsapp'
          bridges[n].chats = gb.summary(n)
          store.set(snap())
          return r
        }
        unwrap({ error: { code: 'not_supported', message: 'Not in this demo.' } })
      }
      case 'invite': return { code: 'demo', url: 'https://waffles.to/i/demo' }
      case 'send': {
        // A chat id, or a person's id (the node starts the DM then).
        const ex = Object.values(extra).find((x) => x.id === p.chat)
        if (ex) return sendExtra(ex, p)
        if (sim.snapshot(user).users[p.chat]) {
          const c = dmWith(p.chat)
          if (extra[p.chat]) return sendExtra(c, p)
          p = { ...p, chat: c.id }
        }
        return ok(sim.handle(user, { t: 'send', chatId: p.chat, text: p.text, replyTo: p.replyTo, client: agent }))
      }
      case 'react': return ok(sim.handle(user, { t: 'react', chatId: p.chat, msgId: p.msgId, emoji: p.emoji }))
      case 'mark_read': return ok(sim.handle(user, { t: 'read', chatId: p.chat }))
      case 'typing': return ok(sim.handle(user, { t: 'typing', chatId: p.chat }))
      case 'set_sees': return ok(sim.handle(user, { t: 'set_sees', chatId: p.chat, on: p.on }))
      case 'approve': return ok(sim.handle(user, { t: 'approve', chatId: chatOf(p.id), assistId: p.id }))
      case 'dismiss': return ok(sim.handle(user, { t: 'dismiss', chatId: chatOf(p.id), assistId: p.id }))
      case 'bridge': {
        // ?bridge=listed: the directory build, where waffles_bridge isn't a tool.
        if (params.get('bridge') === 'listed') unwrap({ error: { code: -32602, message: 'MCP error -32602: Unknown tool: waffles_bridge' } })
        const net = p.network || 'whatsapp'
        if (p.op === 'status') return { network: net, ...bridges[net] }
        if (p.op === 'unlink') { bridgeEv(net, { status: 'unlinked', account: undefined }); return { ok: true } }
        if (p.op === 'link') {
          if (gb && net === 'whatsapp') {
            // Connected: everything comes in, and the history import runs for a few seconds.
            await new Promise((r) => setTimeout(r, 1200))
            gb.link(net)
            Object.assign(bridges.whatsapp, { status: 'linked', account: '+44 7700 900456', chats: gb.summary(net), importing: { done: 0, total: 18240 } })
            store.set(snap())
            const t = setInterval(() => {
              const im = bridges.whatsapp.importing
              if (!im) return clearInterval(t)
              const done = Math.min(im.total, im.done + 1520)
              bridgeEv(net, { importing: done >= im.total ? null : { done, total: im.total } })
            }, 600)
            return { status: 'linked', account: '+44 7700 900456' }
          }
          if (net !== 'whatsapp' || params.get('bridge') === 'none') unwrap({ error: { code: 'not_set_up', message: `${net === 'slack' ? 'Slack' : 'WhatsApp'} linking isn't set up on this Mac yet.` } })
          // Like the local bridge: nothing to scan, it reads WhatsApp on this Mac.
          await new Promise((r) => setTimeout(r, 1200))
          bridgeEv(net, { status: 'linked', account: '+44 7700 900456' })
          return { status: 'linked', account: '+44 7700 900456' }
        }
        return bridges
      }
      default: unwrap({ error: { code: 'unknown_method', message: `Unknown method ${method}` } })
    }
  }
  const api = base('demo', store, { call, sim, supports: (f) => f === 'typing' })
  api.host.agent = agent
  return api
}
