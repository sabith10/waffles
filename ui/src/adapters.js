import { machineWord } from './sources.js'
// One adapter interface, two backends in what people install (a third, the
// demo, is in demo.js and only in the dev page).
//
//   const conn = await connect()
//   conn.kind                       'mcp-app' | 'local' ('demo' in the dev page)
//   conn.state                      normalised snapshot (see store.js)
//   conn.subscribe((state, ev) => …) → unsubscribe
//   conn.call(method, params)       node RPC: send, react, mark_read, set_sees,
//                                  approve, dismiss, bridge, typing, …
//   conn.host                       { agent, theme, displayMode, availableDisplayModes,
//                                    containerDimensions, styles, platform }
//   conn.onHost(fn)                 host context changed
//   conn.requestDisplayMode(mode)   → the mode the host actually set, or null
//   conn.supports(feature)          'typing' | 'fullscreen' | 'tiers'
//
// Pick: window.__WAFFLES__ → local; inside a frame → mcp-app; neither → an
// error. There is no made-up data to fall back to: a person must never be
// shown example chats as theirs.
//
// connect({ onWaiting }) keeps retrying the first load while Waffles is
// signed out or unreachable, calling onWaiting(err, { openLink }) each time,
// so a sign-in finishing elsewhere just makes the sidebar appear.
import { createStore, unwrap } from './store.js'

const params = new URLSearchParams(location.search)

// The host names the agent: Claude, ChatGPT, Codex.
export function agentFrom(name = '') {
  const n = String(name).toLowerCase()
  if (/codex/.test(n)) return 'codex'
  if (/chatgpt|openai/.test(n)) return 'chatgpt'
  if (/claude|anthropic/.test(n)) return 'claude'
  if (/opencode/.test(n)) return 'opencode'
  if (/\bpi\b/.test(n)) return 'pi'
  return null
}

// Signed out, or the node can't be reached right now: worth waiting for.
export function waitable(e) {
  return ['not_signed_in', 'offline', 'starting', 'node_down'].includes(e?.code) || /not signed in|offline|asleep|didn.t answer|isn.t answering|can.t reach/i.test(String(e?.message || ''))
}
export async function firstLoad(load, onWaiting, extra = {}) {
  for (;;) {
    try {
      return await load()
    } catch (e) {
      if (!onWaiting || !waitable(e)) throw e
      onWaiting(e, extra)
      await new Promise((r) => setTimeout(r, e.code === 'not_signed_in' ? 2500 : 4000))
    }
  }
}

// Approving sends exactly what the person was shown: the proposal as this
// panel has it goes along, and the node refuses if it changed since.
export function withShown(state, method, p = {}) {
  if (method !== 'approve' || p.shown !== undefined) return p
  const a = state?.assists?.[p.id ?? p.assistId]
  return a?.proposal ? { ...p, shown: a.proposal } : p
}

// The panel key (node/src/panel.ts): handed to this page in the UI resource
// (window.__WAFFLES_PANEL__) and renewed in app-only tools' result _meta.
// It goes with every tool call the panel makes; the model never sees it.
export const PANEL_META = 'waffles/panel'
export function panelKeeper(first = typeof window !== 'undefined' ? window.__WAFFLES_PANEL__ : undefined) {
  let key = typeof first === 'string' ? first : undefined
  return {
    get key() { return key },
    args(a = {}) { return key ? { ...a, panel: key } : a },
    take(r) { const k = r?._meta?.[PANEL_META]; if (typeof k === 'string' && k) key = k },
  }
}

export function base(kind, store, extra = {}) {
  const hostSubs = new Set()
  const api = {
    kind,
    store,
    get state() { return store.state },
    subscribe: store.subscribe,
    host: { agent: 'claude', theme: undefined, displayMode: undefined, availableDisplayModes: [] },
    onHost(fn) { hostSubs.add(fn); return () => hostSubs.delete(fn) },
    setHost(patch) { Object.assign(api.host, patch); for (const fn of hostSubs) fn(api.host) },
    async requestDisplayMode() { return null },
    supports: () => false,
    ...extra,
  }
  return api
}

// Run `fn` soon, once, however many times it is asked for; then not again for a while.
function reloader(fn, { wait = 400, gap = 2000 } = {}) {
  let timer = null
  let last = 0
  return () => {
    if (timer) return
    timer = setTimeout(async () => {
      timer = null
      last = Date.now()
      try { await fn() } catch {}
    }, Math.max(wait, gap - (Date.now() - last)))
  }
}

// ───────────────────────── local: the node on this Mac ─────────────────────────
export async function connectLocal(cfg, { onWaiting } = {}) {
  const store = createStore()
  const root = cfg.base || ''
  // panel: the node's panel key (api.ts), for what only the person may do.
  const headers = { 'content-type': 'application/json', 'x-waffles-token': cfg.token || '', ...(cfg.panel ? { 'x-waffles-panel': cfg.panel } : {}) }
  async function call(method, p = {}) {
    let res
    try {
      res = await fetch(`${root}/rpc`, { method: 'POST', headers, body: JSON.stringify({ method, params: withShown(store.state, method, p) }) })
    } catch {
      unwrap({ error: { code: 'offline', message: `Can't reach Waffles on this ${machineWord()}.` } })
    }
    const body = await res.json().catch(() => ({ error: { message: `HTTP ${res.status}` } }))
    return unwrap(res.ok ? body : { error: body?.error || { message: `HTTP ${res.status}` } })
  }
  // `lite`: on an account with hundreds of chats the node sends the recent
  // chats' messages only; the rest are fetched as chats are opened.
  const load = () => call('state', { lite: true })
  store.set(await firstLoad(load, onWaiting))

  // `resync` means "a lot changed at once" (a history import): reload the
  // snapshot, a moment later and not more than every couple of seconds.
  const reload = reloader(async () => store.set(await load()))
  const take = (ev) => { store.apply(ev); if (ev.type === 'resync') reload() }
  let syncing = false
  async function catchUp() {
    if (syncing) return
    syncing = true
    try {
      const r = await call('sync', { since: store.state.seq })
      if (r.reset || r.state) store.set(r.state || (await load()))
      else for (const ev of r.events || []) take(ev)
    } catch {}
    syncing = false
  }
  function listen() {
    const es = new EventSource(`${root}/events?token=${encodeURIComponent(cfg.token || '')}`)
    es.onmessage = (e) => {
      try {
        const ev = JSON.parse(e.data)
        if (ev.seq && ev.seq > store.state.seq + 1) catchUp()
        else take(ev)
      } catch {}
    }
    es.onopen = () => catchUp()
    return es
  }
  listen()
  const api = base('local', store, { call, supports: (f) => f === 'typing' || f === 'tiers' })
  api.host.agent = agentFrom(cfg.agent) || 'claude'
  return api
}

// ───────────────────────── mcp-app: inside claude.ai, ChatGPT, Codex ─────────────────────────
export async function connectMcp({ timeout = 15000, onWaiting } = {}) {
  const { App, applyHostStyleVariables, applyHostFonts } = await import('@modelcontextprotocol/ext-apps')
  const store = createStore()
  const app = new App({ name: 'waffles', version: '0.1.0' }, {}, { autoResize: true })
  let api
  const applyCtx = (ctx = {}) => {
    if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables)
    if (ctx.styles?.css?.fonts) applyHostFonts(ctx.styles.css.fonts)
    const patch = {}
    for (const k of ['theme', 'displayMode', 'availableDisplayModes', 'containerDimensions', 'platform', 'styles', 'safeAreaInsets', 'deviceCapabilities']) if (k in ctx) patch[k] = ctx[k]
    if (ctx.styles?.variables) patch.hostVars = true
    api?.setHost(patch)
  }
  app.onhostcontextchanged = (ctx) => applyCtx(ctx)
  app.ontoolresult = () => {} // the tool that mounted us (waffles_inbox); we load our own snapshot
  app.onteardown = async () => ({})

  // The host not answering, or refusing us: either way it is the app's side, not Waffles'.
  const noHost = (e) => Object.assign(new Error("The app showing the Waffles panel didn't connect to it."), { code: 'no_host', cause: e })
  await Promise.race([app.connect().catch((e) => { throw noHost(e) }), new Promise((_, rej) => setTimeout(() => rej(noHost()), timeout))])

  const panel = panelKeeper()
  async function call(method, p = {}) {
    const tool = { send: 'send_own', send_file: 'send_file_own', fetch_file: 'file_data' }[method] || method
    p = panel.args(withShown(store.state, method, p))
    const r = await app.callServerTool({ name: `waffles_${tool}`, arguments: p })
    panel.take(r)
    const text = r?.content?.find?.((c) => c.type === 'text')?.text
    // Our key was refused (very old, or this host stripped the fresh ones): only reopening hands us a new one.
    if (r?.isError && /only the person can do|belongs to the Waffles panel/.test(text || '')) unwrap({ error: { code: 'panel_stale', message: 'This Waffles panel needs a fresh start: close it and open Waffles again.' } })
    if (r?.isError) unwrap({ error: { message: text || 'Something went wrong', ...(r.structuredContent?.error && typeof r.structuredContent.error === 'object' ? r.structuredContent.error : {}) } })
    let v = r?.structuredContent
    if (v === undefined && text) { try { v = JSON.parse(text) } catch { v = { value: text } } }
    v = unwrap(v)
    if (v && typeof v === 'object' && Object.keys(v).length === 1 && Array.isArray(v.items)) return v.items
    return v
  }

  // `lite`: see connectLocal. A server or node that doesn't know it sends everything, as before.
  const load = () => call('sync', { since: 0, lite: true })
  const first = await firstLoad(load, onWaiting, { openLink: (url) => app.openLink({ url }) })
  store.set(first.state || first)

  // waffles_sync every 2s works on every host. Mutations sync straight away.
  let busy = false
  async function sync() {
    if (busy || !store.state) return
    busy = true
    try {
      const r = await call('sync', { since: store.state.seq })
      if (r.state) store.set(r.state)
      else if (r.reset) store.set((await load()).state)
      else {
        for (const ev of r.events || []) store.apply(ev)
        // A history import landed: one reload instead of an event a message.
        if ((r.events || []).some((ev) => ev.type === 'resync')) store.set((await load()).state)
      }
      if (api.offline) { api.offline = null; store.emit({ type: 'online' }) }
    } catch (e) {
      api.offline = e.message
      store.emit({ type: 'offline', message: e.message })
    }
    busy = false
  }
  setInterval(sync, 2000)

  const hostName = app.getHostVersion?.()?.name || ''
  api = base('mcp-app', store, {
    app,
    call: async (method, p) => {
      if (method === 'typing') return null // not exposed to chat hosts
      const r = await call(method, p)
      if (method !== 'bridge' || p?.op !== 'status') setTimeout(sync, 150)
      return r
    },
    async requestDisplayMode(mode) {
      const ctx = app.getHostContext() || {}
      if (ctx.availableDisplayModes && !ctx.availableDisplayModes.includes(mode)) return null
      try { return (await app.requestDisplayMode({ mode })).mode } catch { return null }
    },
    openLink: (url) => app.openLink({ url }),
    supports: (f) => f === 'tiers' || (f === 'fullscreen' && (app.getHostContext()?.availableDisplayModes || []).includes('fullscreen')),
  })
  api.host.agent = agentFrom(params.get('agent')) || agentFrom(hostName) || agentFrom(app.getHostContext()?.userAgent) || 'claude'
  api.host.hostName = hostName
  applyCtx(app.getHostContext() || {})
  return api
}

// ───────────────────────── pick ─────────────────────────
// Which backend this page gets; null when it has none (opened by itself).
export function pick({ force, local, framed } = {}) {
  if (force === 'local' || force === 'mcp-app') return force
  if (local) return 'local'
  return framed ? 'mcp-app' : null
}
export async function connect(opts = {}) {
  const kind = pick({ force: params.get('adapter'), local: !!window.__WAFFLES__, framed: window.parent !== window })
  if (kind === 'local') return connectLocal(window.__WAFFLES__ || {}, opts)
  // If the host or the node fails, main.js shows that.
  if (kind === 'mcp-app') return connectMcp(opts)
  throw Object.assign(new Error('The Waffles panel was opened by itself: open the Waffles app, or ask your chat app to open Waffles.'), { code: 'no_backend' })
}
