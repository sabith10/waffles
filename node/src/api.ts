// The local API on 127.0.0.1:7790, for things on this Mac: the sidebar
// page, `waffles mcp`, the Codex hooks.
//
//   POST /rpc     {method, params} → {result} | {error:{message, code}}
//   GET  /events  SSE stream of UI events (each `data:` is one event, with seq)
//   GET  /        the sidebar (ui/dist/sidebar.html) with the token and the
//                 panel key injected, for a caller that proves it may have
//                 them: the x-waffles-token header (the Mac app's window), or a
//                 one-time ?code= from POST /open (`waffles open`). Anyone
//                 else gets a page saying where to open Waffles.
//   GET  /panel   {panel}: the panel key, for in-terminal panels (token needed)
//   POST /open    {url}: a one-time link to the sidebar, for `waffles open`
//   GET  /health  {ok, version}; no token needed
//
// Everything except /health and / needs the secret from ~/.waffles/local-token,
// in the `x-waffles-token` header (or `?token=` for EventSource, which can't set
// headers). Requests must name 127.0.0.1 or localhost as Host, which stops a
// web page from reaching us by DNS rebinding.
//
// The token is what local programs (`waffles mcp`, the CLI, hooks) use. What
// only the person may do (panel.ts personOnly: approve, tiers, widening what
// is shared) also needs the panel key in `x-waffles-panel`. It is never written
// down; it is derived from the token (so a restart doesn't strand an open
// window) and handed only to panels: the window's page, GET /panel for the
// in-terminal panes. `waffles mcp`'s model-visible tools never send it. Any
// program that can read the token can still get it: on this computer the
// boundary is the person's own account.

import { existsSync, readFileSync } from 'node:fs'
import { timingSafeEqual } from 'node:crypto'
import { dirname, join, resolve } from 'node:path'
import { RpcError, VERSION, type WafflesNode } from './node'
import { freshSecret, localPanelSecret, sameSecret } from './panel'
import { THIS, apiInfo, homeId, localPort, saveApiPort } from './paths'
import { embeddedSidebar } from './sidebar.macro' with { type: 'macro' }

const hdr = (req: Request, name: 'token' | 'turn' | 'panel') => req.headers.get(`x-waffles-${name}`)

// The sidebar as it was when this `waffles` was built (null if the UI wasn't built then).
const EMBEDDED: string | null = embeddedSidebar()
const compiled = () => !/(^|[\\/])bun(\.exe)?$/.test(process.execPath)

// `node` may be a getter, so the port can be claimed before the node starts
// (the port is the lock that keeps two nodes off one WAFFLES_HOME).
export type ApiOpts = { node: WafflesNode | (() => WafflesNode | null); token: string; port: number; home: string; log?: (...a: unknown[]) => void }

// Where the built sidebar might be: $WAFFLES_UI, WAFFLES_HOME/ui, beside the binary
// (…/server/waffles → …/ui/sidebar.html, as in the .mcpb), or in the repo.
export function sidebarPath(home: string): string | undefined {
  const candidates = [
    process.env.WAFFLES_UI,
    join(dirname(process.execPath), '..', 'ui', 'sidebar.html'),
    join(home, 'ui', 'sidebar.html'),
    resolve(import.meta.dir, '..', '..', 'ui', 'dist', 'sidebar.html'),
  ]
  return candidates.find((p) => p && existsSync(p)) as string | undefined
}

// The sidebar's HTML. A compiled `waffles` carries its own copy, which always
// matches it (a file left in WAFFLES_HOME/ui by an older install doesn't win);
// from source, the freshly built file on disk comes first, so a rebuild shows
// without a restart. $WAFFLES_UI overrides both.
export function sidebarHtml(home: string): string | undefined {
  if (process.env.WAFFLES_UI && existsSync(process.env.WAFFLES_UI)) return readFileSync(process.env.WAFFLES_UI, 'utf8')
  if (EMBEDDED && compiled()) return EMBEDDED
  const p = sidebarPath(home)
  return p ? readFileSync(p, 'utf8') : EMBEDDED ?? undefined
}

const PLACEHOLDER = `<!doctype html><meta charset="utf-8"><title>Waffles</title>
<body style="font:15px/1.5 system-ui;margin:3rem;color:#333">
<h1 style="font-weight:600">Waffles is running</h1>
<p>The sidebar isn't built on ${THIS} yet. Your node is up and holding your messages.</p></body>`

// GET / without the token or a code: no secrets, just where to go.
const CLOSED = `<!doctype html><meta charset="utf-8"><title>Waffles</title>
<body style="font:15px/1.5 system-ui;margin:3rem;color:#333">
<h1 style="font-weight:600">Open Waffles from its app</h1>
<p>Click the Waffles icon in the menu bar (Mac) or the system tray (Windows and Linux), or run <code>waffles open</code> in Terminal.</p></body>`

export function startApi(o: ApiOpts) {
  const { token } = o
  const getNode = typeof o.node === 'function' ? o.node : () => o.node as WafflesNode
  const log = o.log || (() => {})
  const enc = new TextEncoder()
  const tokenBytes = enc.encode(token)

  const okToken = (t: string | null | undefined) => {
    if (!t) return false
    const b = enc.encode(t)
    return b.length === tokenBytes.length && timingSafeEqual(b, tokenBytes)
  }
  // The panel key (see the top) and one-time codes that open the sidebar in a browser.
  const panelKey = localPanelSecret(token, 'node')
  const codes = new Map<string, number>()
  const newCode = () => {
    const now = Date.now()
    for (const [c, t] of codes) if (t < now) codes.delete(c)
    const c = freshSecret()
    codes.set(c, now + 2 * 60_000)
    return c
  }
  const takeCode = (c: string) => {
    for (const [k, t] of codes) {
      if (sameSecret(c, k)) { codes.delete(k); return t >= Date.now() }
    }
    return false
  }
  const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } })

  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: o.port,
    idleTimeout: 0, // SSE streams stay open
    async fetch(req) {
      const url = new URL(req.url)
      const host = (req.headers.get('host') || '').replace(/:\d+$/, '')
      if (!['127.0.0.1', 'localhost', '[::1]'].includes(host)) return new Response('wrong host', { status: 421 })

      const node = getNode()
      if (!node) return json({ app: 'waffles', home: homeId(o.home), ok: false, error: { code: 'starting', message: 'Waffles is starting.' } }, 503)
      if (url.pathname === '/health') return json({ app: 'waffles', home: homeId(o.home), ok: true, version: VERSION, pid: process.pid, connected: node.connected, signedIn: !!node.config.user, busy: node.busyWith(), underWay: node.underWay() })

      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/sidebar')) {
        const code = url.searchParams.get('code')
        const byCode = !!code && takeCode(code)
        if (!byCode && !okToken(hdr(req, 'token'))) return new Response(CLOSED, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } })
        let html = sidebarHtml(o.home) ?? PLACEHOLDER
        // The page talks back to us with this token (same origin, so base is ''), and the panel key for the person's own actions.
        const boot = `<script>window.__WAFFLES__=${JSON.stringify({ token, panel: panelKey, agent: node.config.agent || process.env.WAFFLES_AGENT || 'claude', base: '' }).replace(/</g, '\\u003c')}</script>`
        html = html.includes('</head>') ? html.replace('</head>', `${boot}</head>`) : boot + html
        return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' } })
      }

      // An always-on agent's turn (`waffles agent-mcp`) holds a turn token, not
      // the owner's: it reaches one method, agent_tool, and the runtime checks
      // the token and every call against the turn (agent/runtime.ts).
      const turn = hdr(req, 'turn')
      if (turn && !hdr(req, 'token')) {
        if (req.method !== 'POST' || url.pathname !== '/rpc') return json({ error: { code: 'unauthorized', message: 'A turn token only calls agent_tool.' } }, 401)
        let body: any
        try { body = await req.json() } catch { return json({ error: { code: 'bad_request', message: 'Body must be JSON {method, params}.' } }, 400) }
        if (String(body?.method || '') !== 'agent_tool') return json({ error: { code: 'unauthorized', message: 'A turn token only calls agent_tool.' } }, 401)
        try {
          return json({ result: await node.call('agent_tool', { tool: body?.params?.tool, args: body?.params?.args, turn }) })
        } catch (e) {
          const err = e as RpcError
          return json({ error: { code: err.code || 'internal', message: err.message } }, e instanceof RpcError ? 400 : 500)
        }
      }

      const given = hdr(req, 'token') || url.searchParams.get('token')
      if (!okToken(given)) return json({ error: { code: 'unauthorized', message: 'Missing or wrong x-waffles-token.' } }, 401)

      if (req.method === 'POST' && url.pathname === '/rpc') {
        let body: any
        try { body = await req.json() } catch { return json({ error: { code: 'bad_request', message: 'Body must be JSON {method, params}.' } }, 400) }
        // The person, only with the panel key; the token alone is any program on this computer.
        const person = sameSecret(hdr(req, 'panel'), panelKey)
        try {
          return json({ result: await node.call(body?.method, body?.params || {}, { person, panel: person }) })
        } catch (e) {
          const err = e as RpcError
          if (!(e instanceof RpcError)) log('rpc', body?.method, 'failed:', e)
          return json({ error: { code: err.code || 'internal', message: err.message, ...(err.data ? { data: err.data } : {}) } }, e instanceof RpcError ? 400 : 500)
        }
      }

      if (req.method === 'GET' && url.pathname === '/events') return sse(node, url, req.signal)
      // `waffles mcp`'s sidebar.
      if (req.method === 'GET' && url.pathname === '/panel') return json({ panel: panelKey })
      if (req.method === 'POST' && url.pathname === '/open') return json({ url: `http://${req.headers.get('host')}/?code=${newCode()}` })

      return json({ error: { code: 'not_found', message: 'Not here.' } }, 404)
    },
  })

  // Server-sent events: optional replay from ?since=, then live events.
  function sse(node: WafflesNode, url: URL, signal: AbortSignal) {
    const since = Number(url.searchParams.get('since') || 0)
    let unsub = () => {}
    let ping: ReturnType<typeof setInterval>
    const body = new ReadableStream({
      start(ctrl) {
        const send = (ev: unknown) => { try { ctrl.enqueue(enc.encode(`data: ${JSON.stringify(ev)}\n\n`)) } catch {} }
        ctrl.enqueue(enc.encode(': Waffles\n\n'))
        if (since > 0) (node.call('sync', { since }) as Promise<any>).then((x) => x.events.forEach(send)).catch(() => {})
        unsub = node.subscribe(send)
        ping = setInterval(() => { try { ctrl.enqueue(enc.encode(': ping\n\n')) } catch {} }, 15000)
        signal.addEventListener('abort', () => { unsub(); clearInterval(ping); try { ctrl.close() } catch {} })
      },
      cancel() { unsub(); clearInterval(ping) },
    })
    return new Response(body, { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' } })
  }

  return { server, port: server.port, stop: () => server.stop(true) }
}

// Take the local API's port: 7790 (or WAFFLES_PORT), else the next free one of
// ten. If a Waffles node already answers on one of them, don't start a
// second: say where it is instead. The port we got goes in api.json.
export async function claimApi(o: Omit<ApiOpts, 'port'>): Promise<{ api: ReturnType<typeof startApi> } | { running: string; busy?: boolean }> {
  const first = localPort()
  let last: unknown
  for (let port = first; port < first + 10; port++) {
    try {
      const api = startApi({ ...o, port })
      saveApiPort(o.home, api.port!)
      return { api }
    } catch (e) {
      last = e
      // Someone has it. Another Waffles node (maybe still starting)?
      for (let i = 0; i < 20; i++) {
        const body: any = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1000) }).then((r) => r.json()).catch(() => null)
        if (body?.app !== 'waffles' || body.home !== homeId(o.home)) {
          // No answer is not "nobody": this home's node may be too busy to
          // answer (a big import, or macOS holding its first read of WhatsApp
          // while it asks the person). If the node this home wrote down is
          // alive and holds this port, it is running: never start a second.
          if (!body && heldByOurNode(o.home, port)) return { running: `http://127.0.0.1:${port}`, busy: true }
          break
        }
        if (body.ok) return { running: `http://127.0.0.1:${port}` }
        await Bun.sleep(250)
      }
    }
  }
  throw last
}

// Does this home's node (by api.json) still run, on this port? Its pid is
// alive and isn't us. (Holding the port is what made us ask.)
export function heldByOurNode(home: string, port: number): boolean {
  const info = apiInfo(home)
  if (!info?.pid || info.port !== port || info.pid === process.pid) return false
  try { process.kill(info.pid, 0); return true } catch { return false }
}
