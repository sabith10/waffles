// A tiny client for the local API, used by `waffles mcp` and the CLI.

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { connect } from 'node:net'
import { THIS, apiInfo, apiPort, homeId, localPort, wafflesHome } from './paths'

export class LocalError extends Error {
  constructor(public code: string, message: string, public data?: Record<string, unknown>) {
    super(message)
  }
}

export function localClient(opts: { home?: string; base?: string } = {}) {
  const home = opts.home || wafflesHome()
  const fixed = (opts.base || process.env.WAFFLES_API || '').replace(/\/+$/, '') || null
  let found: string | null = fixed
  const token = () => {
    const p = join(home, 'local-token')
    return existsSync(p) ? readFileSync(p, 'utf8').trim() : ''
  }

  // Is a Waffles node (not some other program) answering at this base?
  async function probe(base: string, ms = 1500): Promise<any | null> {
    try {
      const r = await fetch(`${base}/health`, { signal: AbortSignal.timeout(ms) })
      const body: any = await r.json()
      return body?.app === 'waffles' && body.ok && (fixed || body.home === homeId(home)) ? body : null
    } catch {
      return null
    }
  }

  // Where this home's node is: the port it wrote down, or the default.
  async function locate(ms = 1500): Promise<{ base: string; health: any } | null> {
    const ports = [...new Set([apiPort(home), localPort()].filter((p): p is number => !!p))]
    for (const base of fixed ? [fixed] : ports.map((p) => `http://127.0.0.1:${p}`)) {
      const h = await probe(base, ms)
      if (h) return { base, health: h }
    }
    return null
  }

  // No answer in time is not the same as not running. The node wrote down
  // its port and process when it started: if that process is alive and still
  // holds the port, it is there, just too busy to answer right now.
  async function alive(): Promise<{ pid: number; port: number } | null> {
    const info = fixed ? undefined : apiInfo(home)
    if (!info?.pid) return null
    try { process.kill(info.pid, 0) } catch { return null }
    const listening = await new Promise<boolean>((res) => {
      const s = connect({ host: '127.0.0.1', port: info.port })
      const done = (ok: boolean) => { s.destroy(); res(ok) }
      s.once('connect', () => done(true))
      s.once('error', () => done(false))
      s.setTimeout(800, () => done(false))
    })
    return listening ? { pid: info.pid, port: info.port } : null
  }

  // The node's panel key (api.ts), for a panel's own calls only: `waffles
  // mcp` asks for it when its sidebar, holding its own panel key, acts for
  // the person. A node that restarted has a new one: fetched again once.
  let panelKey: string | null = null
  async function panel(base: string, fresh = false): Promise<string> {
    if (panelKey && !fresh) return panelKey
    const r: any = await fetch(`${base}/panel`, { headers: { 'x-waffles-token': token() } }).then((x) => x.json()).catch(() => null)
    return (panelKey = typeof r?.panel === 'string' ? r.panel : '')
  }

  async function rpc<T = any>(method: string, params: Record<string, unknown> = {}, from: { person?: boolean } = {}): Promise<T> {
    const base = found || (found = (await locate())?.base ?? null)
    const down = () => new LocalError('node_down', `Your Waffles node isn't running on ${THIS}.`)
    if (!base) throw down()
    for (let attempt = 0; ; attempt++) {
      let res: Response
      try {
        const headers: Record<string, string> = { 'content-type': 'application/json', 'x-waffles-token': token() }
        if (from.person) headers['x-waffles-panel'] = await panel(base, attempt > 0)
        res = await fetch(`${base}/rpc`, { method: 'POST', headers, body: JSON.stringify({ method, params }) })
      } catch {
        if (!fixed) found = null
        throw down()
      }
      const body: any = await res.json().catch(() => ({}))
      if (body.error?.code === 'needs_person' && from.person && attempt === 0) continue
      if (body.error) throw new LocalError(body.error.code || 'error', body.error.message || String(body.error), body.error.data)
      return body.result as T
    }
  }

  // A one-time link that opens the sidebar in a browser (`waffles open`); null from a node before that.
  async function openUrl(): Promise<string | null> {
    const base = found || (found = (await locate())?.base ?? null)
    if (!base) return null
    const r: any = await fetch(`${base}/open`, { method: 'POST', headers: { 'x-waffles-token': token() } }).then((x) => x.json()).catch(() => null)
    return typeof r?.url === 'string' ? r.url : null
  }

  // ok: it answered. busy: it is running but didn't answer, even given
  // `patientMs` more (never a reason to reinstall or start another).
  // Neither: nothing is running for this home.
  async function health(o: { patientMs?: number } = {}): Promise<{ ok: boolean; busy?: boolean | string | null; pid?: number; version?: string; connected?: boolean; signedIn?: boolean; base?: string }> {
    let l = await locate()
    if (!l) {
      const there = await alive()
      if (!there) return { ok: false }
      l = await locate(o.patientMs ?? 6000)
      if (!l) return { ok: false, busy: true, pid: there.pid, base: `http://127.0.0.1:${there.port}` }
    }
    found = l.base
    return { ...l.health, base: l.base }
  }

  return { rpc, health, probe, token, openUrl }
}
