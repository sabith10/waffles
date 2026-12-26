// A tiny stand-in for the Waffles server, following docs/protocol.md, so the
// node can be tested without the real one. Everyone it knows is everyone
// else's contact. It records every frame it relays, so tests can check it
// never saw a word of plaintext.

import type { ServerWebSocket } from 'bun'

type User = { id: string; name: string; email: string; avatar: null }
type Device = { deviceId: string; userId: string; boxPub: string; signPub: string; name: string; token: string; lastSeen: number | null }
type Item = { t: 'env'; id: string; from: string; env: Record<string, unknown> }

export function fakeServer() {
  const users = new Map<string, User>()
  const devices = new Map<string, Device>()
  const pending = new Map<string, { user: User; name: string; boxPub: string; signPub: string; polls: number; manual: boolean; approved: boolean }>()
  const mailbox = new Map<string, Item[]>()
  const rpcResults: unknown[] = []
  const sockets = new Map<string, ServerWebSocket<{ deviceId: string }>>()
  const frames: string[] = [] // everything nodes sent us over the socket
  const logins: { user: User; manual: boolean }[] = [] // who the next `waffles login`s sign in as
  const tiers = new Map<string, string>() // `${owner}>${contact}` → tier (policy.ts); unset: the server's default
  const groups: { chat: string; title: string; members: string[] }[] = []
  const identities = new Map<string, unknown[]>() // userId → verified identities (the server's shape)
  const feedback: { userId: string; body: any }[] = []
  let n = 0

  const byToken = (req: Request) => {
    const h = req.headers.get('authorization') || ''
    const tok = h.startsWith('Bearer ') ? h.slice(7) : new URL(req.url).searchParams.get('token')
    return [...devices.values()].find((d) => d.token === tok)
  }
  const pub = ({ deviceId, boxPub, signPub, name, lastSeen }: Device) => ({ deviceId, boxPub, signPub, name, lastSeen })
  const online = (userId: string) => [...sockets.keys()].some((id) => devices.get(id)?.userId === userId)
  const json = (d: unknown, status = 200) => Response.json(d, { status })
  const blobs = new Map<string, Uint8Array>()

  function presence(userId: string) {
    for (const [id, ws] of sockets) if (devices.get(id)!.userId !== userId) ws.send(JSON.stringify({ t: 'presence', userId, online: online(userId) }))
  }

  const server: ReturnType<typeof Bun.serve> = Bun.serve<{ deviceId: string }>({
    port: 0,
    async fetch(req, srv): Promise<Response | undefined> {
      const url = new URL(req.url)
      const p = url.pathname
      if (p === '/ws/node') {
        const d = byToken(req)
        if (!d) return new Response('unauthorized', { status: 401 })
        return srv.upgrade(req, { data: { deviceId: d.deviceId } }) ? undefined : new Response('upgrade failed', { status: 400 })
      }
      if (req.method === 'POST' && p === '/api/device/start') {
        const b = await req.json()
        const next = logins.shift()
        if (!next) return json({ error: 'no login expected' }, 500)
        const { user, manual } = next
        const deviceCode = `dc${++n}`
        pending.set(deviceCode, { user, name: b.name, boxPub: b.boxPub, signPub: b.signPub, polls: 0, manual, approved: false })
        return json({ deviceCode, userCode: 'ABCD-1234', verifyUrl: `${server.url}verify/${deviceCode}`, interval: 1 })
      }
      if (req.method === 'POST' && p === '/api/device/poll') {
        const { deviceCode } = await req.json()
        const pe = pending.get(deviceCode)
        if (!pe) return json({ error: 'invalid_grant' }, 400)
        // The first poll is "still waiting", like a person reading the page.
        // (A `manual` login waits until the test clicks "Link this Mac".)
        if (pe.polls++ === 0 || (pe.manual && !pe.approved)) return json({ error: 'authorization_pending' }, 428)
        pending.delete(deviceCode)
        users.set(pe.user.id, pe.user)
        const d: Device = { deviceId: `dev${++n}`, userId: pe.user.id, boxPub: pe.boxPub, signPub: pe.signPub, name: pe.name, token: `tok${n}${Math.random().toString(36).slice(2)}`, lastSeen: null }
        devices.set(d.deviceId, d)
        return json({ deviceToken: d.token, deviceId: d.deviceId, user: pe.user })
      }
      const d = byToken(req)
      if (!d) return json({ error: 'unauthorized' }, 401)
      if (p === '/api/me') return json({ user: users.get(d.userId), devices: [...devices.values()].filter((x) => x.userId === d.userId).map(pub) })
      if (p === '/api/contacts') return json([...users.values()].filter((u) => u.id !== d.userId).map((user) => ({ user, relationship: { tier: tiers.get(`${d.userId}>${user.id}`) ?? "team" } /* the real server always sends one (users.ts tierOf) */, ...(identities.has(user.id) ? { identities: identities.get(user.id) } : {}) })))
      if (req.method === 'POST' && p === '/api/feedback') { const body = await req.json(); feedback.push({ userId: d.userId, body }); return json({ ok: true, id: `fb${feedback.length}`, to: 'Luqmaan (who makes Waffles)', note: 'Sent.' }) }
      const rel = p.match(/^\/api\/relationships\/([^/]+)$/)
      if (req.method === 'PUT' && rel) {
        const { tier } = await req.json()
        tiers.set(`${d.userId}>${decodeURIComponent(rel[1])}`, tier)
        return json({ tier })
      }
      if (p === '/api/groups') return json(groups.filter((g) => g.members.includes(d.userId)).map((g) => ({ id: g.chat.slice(4), url: '', ...g })))
      const m = p.match(/^\/api\/users\/([^/]+)\/devices$/)
      if (m) return json([...devices.values()].filter((x) => x.userId === decodeURIComponent(m[1])).map(pub))
      if (req.method === 'POST' && p === '/api/invites') { const b = await req.json().catch(() => ({})); return json({ code: 'inv1', url: `${server.url}i/inv1`, tier: b.tier ?? (b.kind === 'group' ? 'group' : 'team') }) }
      // Encrypted file contents (the real server's blob store, in memory).
      if (req.method === 'POST' && p === '/api/blobs') { const b = new Uint8Array(await req.arrayBuffer()); const id = `b${++n}`; blobs.set(id, b); return json({ id, size: b.length }) }
      const bl = p.match(/^\/api\/blobs\/([^/]+)$/)
      if (req.method === 'GET' && bl) { const b = blobs.get(decodeURIComponent(bl[1])); return b ? new Response(b as unknown as BodyInit) : json({ error: 'not found' }, 404) }
      return json({ error: 'not found' }, 404)
    },
    websocket: {
      open(ws) {
        const id = ws.data.deviceId
        sockets.set(id, ws)
        devices.get(id)!.lastSeen = Date.now()
        for (const u of users.values()) if (u.id !== devices.get(id)!.userId) ws.send(JSON.stringify({ t: 'presence', userId: u.id, online: online(u.id) }))
        presence(devices.get(id)!.userId)
        // Drain the mailbox: everything still unacked.
        for (const item of mailbox.get(id) || []) ws.send(JSON.stringify(item))
      },
      message(ws, raw) {
        const text = String(raw)
        frames.push(text)
        const f = JSON.parse(text)
        const me = ws.data.deviceId
        if (f.t === 'ping') return void ws.send('{"t":"pong"}')
        if (f.t === 'ack') {
          mailbox.set(me, (mailbox.get(me) || []).filter((x) => x.id !== f.id))
          return
        }
        if (f.t === 'env') {
          for (const to of f.to) {
            if (!devices.has(to)) continue
            const item: Item = { t: 'env', id: `mb${++n}`, from: me, env: { ...f.env, from: me } }
            mailbox.set(to, [...(mailbox.get(to) || []), item])
            sockets.get(to)?.send(JSON.stringify(item))
          }
          return
        }
        if (f.t === 'rpc_result') rpcResults.push(f)
      },
      close(ws) {
        sockets.delete(ws.data.deviceId)
        presence(devices.get(ws.data.deviceId)!.userId)
      },
    },
  })

  return {
    url: server.url.origin,
    frames,
    identities,
    feedback,
    mailbox,
    devices,
    // The next `waffles login` signs in as this person.
    // `manual`: wait for approve() instead of approving on the second poll.
    expectLogin(u: { id: string; name: string; email?: string }, opts: { manual?: boolean } = {}) {
      logins.push({ user: { id: u.id, name: u.name, email: u.email || `${u.id}@example.com`, avatar: null }, manual: !!opts.manual })
    },
    // The person clicks "Link this Mac" on every sign-in page that's open.
    approveAll() {
      for (const pe of pending.values()) pe.approved = true
    },
    get pendingLogins() {
      return pending.size
    },
    isOnline: (deviceId: string) => sockets.has(deviceId), rpcResults,
    push(userId: string, frame: unknown) {
      for (const [id, ws] of sockets) if (devices.get(id)?.userId === userId) ws.send(JSON.stringify(frame))
    },
    // The owner's tier for a contact, as PUT /api/relationships would set it (and tell their nodes).
    setTier(owner: string, contact: string, tier: string) {
      tiers.set(`${owner}>${contact}`, tier)
      this.push(owner, { t: 'relationship', userId: contact, tier })
    },
    // Someone new joins (an invite accepted): everyone's contact here, at `tier`
    // for `owner`, announced to the owner's nodes as hub.contactAdded does.
    // `frameTier: false` sends the frame without a tier, as servers before fix5 did.
    addContact(owner: string, u: { id: string; name: string }, tier: string, opts: { frameTier?: boolean } = {}) {
      const user = { id: u.id, name: u.name, email: `${u.id}@example.com`, avatar: null }
      users.set(u.id, user)
      tiers.set(`${owner}>${u.id}`, tier)
      this.push(owner, { t: 'contact_added', user, ...(opts.frameTier === false ? {} : { tier }) })
    },
    // A server group: create or update, and tell every member.
    setGroup(g: { chat: string; title: string; members: string[] }, also: string[] = []) {
      const i = groups.findIndex((x) => x.chat === g.chat)
      if (i >= 0) groups[i] = g; else groups.push(g)
      for (const u of new Set([...g.members, ...also])) this.push(u, { t: 'group', group: { id: g.chat, title: g.title, members: g.members } })
    },
    stop: () => server.stop(true),
  }
}

export type FakeServer = ReturnType<typeof fakeServer>
