// `waffles mcp` over stdio, as Claude Desktop runs it from the .mcpb: proxying
// to a running node, running its own node in-process, signing in on first
// run, and serving the tools and the sidebar resource.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { startApi } from '../src/api'
import { login } from '../src/login'
import { startNode, type WafflesNode } from '../src/node'
import { localToken, saveConfig } from '../src/paths'
import { fakeServer, type FakeServer } from './fake-server'

delete process.env.WAFFLES_SERVER
delete process.env.WAFFLES_AGENT
delete process.env.WAFFLES_API
delete process.env.WAFFLES_KEEP_RUNNING

const ALICE = { id: 'u_alice', name: 'Alice' }
const BOB = { id: 'u_bob', name: 'Bob' }
const CAROL = { id: 'u_carol', name: 'Carol' }
const CLI = join(import.meta.dir, '..', 'src', 'cli.ts')
const APP_ONLY = ['waffles_sync', 'waffles_messages', 'waffles_approve', 'waffles_dismiss', 'waffles_set_sees', 'waffles_react', 'waffles_mark_read', 'waffles_bridge', 'waffles_send_own', 'waffles_create_chat', 'waffles_send_file_own', 'waffles_file_data', 'waffles_set_tier', 'waffles_digest', 'waffles_agent_audit', 'waffles_agent_share']
const MODEL = ['waffles_panel', 'waffles_inbox', 'waffles_read', 'waffles_send', 'waffles_propose', 'waffles_sign_in', 'waffles_contacts', 'waffles_invite', 'waffles_send_file', 'waffles_fetch_file', 'waffles_agent_send', 'waffles_feedback', 'waffles_settings', 'waffles_free_busy']

let fake: FakeServer
const uiFile = join(mkdtempSync(join(tmpdir(), 'waffles-ui-')), 'sidebar.html')
const cleanups: (() => Promise<unknown> | unknown)[] = []

async function until<T>(fn: () => T | Promise<T>, what = 'condition', ms = 8000): Promise<NonNullable<T>> {
  const end = Date.now() + ms
  for (;;) {
    let v: T | undefined
    try { v = await fn() } catch {}
    if (v) return v as NonNullable<T>
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await Bun.sleep(25)
  }
}

function freePort() {
  const s = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response() })
  const p = s.port!
  s.stop(true)
  return p
}

function freshHome(label: string) {
  const home = mkdtempSync(join(tmpdir(), `waffles-${label}-`))
  saveConfig(home, { server: fake.url, deviceName: label })
  return home
}

async function linked(user: typeof ALICE, label: string) {
  const home = freshHome(label)
  fake.expectLogin(user)
  await login({ home, openUrl: () => {}, say: () => {}, intervalMs: 5 })
  return home
}

// A tool's answer: structuredContent where the tool sends it (sidebar-only
// tools), else the JSON text (the tools the model calls send only that).
const sc = (r: any) => r.structuredContent ?? JSON.parse(r.content.find((c: any) => c.type === 'text').text)

// Start `waffles mcp` the way Claude Desktop does, and talk MCP to it.
async function mcp(home: string, port: number) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [CLI, 'mcp'],
    env: { ...(process.env as Record<string, string>), WAFFLES_HOME: home, WAFFLES_PORT: String(port), WAFFLES_UI: uiFile, WAFFLES_NO_BROWSER: '1', WAFFLES_AGENT: 'claude' },
    stderr: 'pipe',
  })
  let stderr = ''
  transport.stderr?.on('data', (d: Buffer) => { stderr += d.toString() })
  const client = new Client({ name: 'claude-ai', version: 'test' })
  await client.connect(transport)
  cleanups.push(() => client.close().catch(() => {}))
  // The sidebar's own tools carry the panel key, as the real panel does: read
  // from the UI resource, renewed from each result's _meta.
  let panel = ''
  const panelKey = async () => panel || (panel = String(((await client.readResource({ uri: 'ui://waffles/panel' })).contents[0] as any).text.match(/__WAFFLES_PANEL__="([^"]+)"/)?.[1] || ''))
  const bare = async (name: string, args: Record<string, unknown> = {}) => (await client.callTool({ name, arguments: args })) as any
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await bare(name, APP_ONLY.includes(name) ? { ...args, panel: await panelKey() } : args)
    if (r?._meta?.['waffles/panel']) panel = r._meta['waffles/panel']
    return r
  }
  return { client, call, bare, stderr: () => stderr }
}

beforeAll(() => {
  fake = fakeServer()
  writeFileSync(uiFile, '<!doctype html><html><head><title>Waffles</title></head><body>SIDEBAR-MARKER</body></html>')
})

afterAll(async () => {
  for (const c of cleanups.reverse()) await c()
  fake.stop()
})

describe('waffles mcp', () => {
  test('the model cannot do what only the person may: app-only tools need the panel key, which only the UI resource carries', async () => {
    await linked(ALICE, 'alice-for-carol') // someone for Carol to talk to
    const home = await linked(CAROL, 'carol-mac')
    const node: WafflesNode = await startNode({ home, bridges: { whatsapp: false } })
    const port = freePort()
    const api = startApi({ node, token: localToken(home), port, home })
    cleanups.push(async () => { api.stop(); await node.stop() })
    await until(() => node.connected, 'Carol connected')
    const m = await mcp(home, port)
    // A chat the model may see, and a proposal in it.
    const sent: any = await node.call('send', { chat: ALICE.id, text: 'hi Alice' })
    const chat = sent.message.chatId
    await node.call('set_sees', { chat, on: true })
    const proposal = { label: 'Send Alice the doc?', action: 'Send', payload: { kind: 'text', text: 'the doc' } }
    const p = sc(await m.call('waffles_propose', { chat, ...proposal }))

    // Straight from the model (no key): every app-only tool says the panel is the person's, and nothing happens.
    for (const [name, args] of [
      ['waffles_approve', { id: p.id, shown: proposal }], ['waffles_dismiss', { id: p.id }], ['waffles_set_tier', { user: ALICE.id, tier: 'close' }],
      ['waffles_agent_share', { user: ALICE.id, level: 'auto' }], ['waffles_set_sees', { chat, on: true }], ['waffles_sync', { since: 0 }], ['waffles_messages', { chat }],
      ['waffles_send_own', { chat, text: 'unmarked' }], ['waffles_bridge', { op: 'link', network: 'whatsapp' }],
    ] as const) {
      const r = await m.bare(name, args as any)
      expect({ name, error: !!r.isError, code: r.structuredContent?.error?.code }).toEqual({ name, error: true, code: 'needs_person' })
      expect(r.content[0].text).toContain('Waffles panel')
    }
    // A made-up or stolen-looking key is no key.
    expect((await m.bare('waffles_approve', { id: p.id, shown: proposal, panel: 'wpk1.abc.def.ghi' })).structuredContent.error.code).toBe('needs_person')
    expect((node.store.assist(p.id) as any).state).toBe('ready')
    expect(((await node.call('read', { chat }, { person: false })) as any).messages.map((x: any) => x.text)).not.toContain('the doc')

    // Invites: the model's link is at the default tier at most.
    const close = await m.call('waffles_invite', { tier: 'close' })
    expect(close.isError).toBe(true)
    expect(close.content[0].text).toContain('only the person')
    expect((await m.call('waffles_invite', { tier: 'team' })).isError).toBeFalsy()

    // The key: in the UI resource; never in a tool description, a model tool's answer, or stderr.
    const html = String(((await m.client.readResource({ uri: 'ui://waffles/panel' })).contents[0] as any).text)
    const key = html.match(/__WAFFLES_PANEL__="([^"]+)"/)?.[1]
    expect(key).toMatch(/^wpk1\./)
    const { tools } = await m.client.listTools()
    expect(JSON.stringify(tools)).not.toContain('wpk1.')
    for (const name of ['waffles_inbox', 'waffles_read', 'waffles_contacts']) {
      const r = await m.call(name, { chat })
      expect(JSON.stringify(r)).not.toContain('wpk1.')
    }
    // With the key (the panel): the person's call, the shown proposal goes out, and a fresh key comes back in _meta only.
    const ok = await m.call('waffles_approve', { id: p.id, shown: proposal })
    expect(sc(ok).message).toMatchObject({ text: 'the doc', approved: true })
    expect(ok._meta['waffles/panel']).toMatch(/^wpk1\./)
    expect(JSON.stringify(ok.content) + JSON.stringify(ok.structuredContent)).not.toContain('wpk1.')
    expect(m.stderr()).not.toContain('wpk1.')
  }, 20000)

  test('proxies to a node that is already running', async () => {
    const home = await linked(ALICE, 'alice-mac')
    const node: WafflesNode = await startNode({ home })
    const port = freePort()
    const api = startApi({ node, token: localToken(home), port, home })
    cleanups.push(async () => { api.stop(); await node.stop() })
    await until(() => node.connected, 'Alice connected')

    const m = await mcp(home, port)
    const r = await m.call('waffles_inbox')
    expect(r.isError).toBeFalsy()
    expect(sc(r).me.id).toBe(ALICE.id)
    expect(m.stderr()).not.toContain('in-process')
  }, 20000)

  test('runs its own node in-process when none is running, with every tool and the local API', async () => {
    const home = await linked(BOB, 'bob-mac')
    const port = freePort()
    const m = await mcp(home, port)

    const { tools } = await m.client.listTools()
    expect(tools.map((t) => t.name).sort()).toEqual([...MODEL, ...APP_ONLY].sort())

    // Its own node answers, connects to the server and serves the local API.
    const r = await until(async () => {
      const x = await m.call('waffles_inbox')
      return !x.isError && x
    }, 'inbox from the in-process node')
    expect(sc(r).me.id).toBe(BOB.id)
    await until(() => m.stderr().includes('in-process'), 'in-process log line')
    const health = await until(async () => (await fetch(`http://127.0.0.1:${port}/health`)).json(), 'local API')
    expect(health).toMatchObject({ ok: true, signedIn: true })
    await until(async () => (await fetch(`http://127.0.0.1:${port}/health`).then((x) => x.json())).connected, 'connected to the server')

    // One person is waffles_contacts with `who`; the old name waffles_person is gone.
    expect(tools.find((t) => t.name === 'waffles_person')).toBeUndefined()
    const viaNew = await m.call('waffles_contacts', { who: 'nobody-here' })
    expect(sc(viaNew).found).toBe(0)
    for (const old of ['waffles_person']) expect(await m.call(old, {}).then((r: any) => !!r.isError, (e: Error) => /not found/.test(e.message))).toBe(true)
    // No model-visible description or the instructions name the panel tool except its own; no em dashes anywhere.
    for (const t of tools) if (t.name !== 'waffles_panel') expect(t.description).not.toContain('waffles_panel')
    expect(m.client.getInstructions()).not.toContain('waffles_panel')
    expect(JSON.stringify(tools) + m.client.getInstructions()).not.toContain('\u2014')

    // A message from Alice reaches Bob's in-process node, seen through waffles_sync.
    const alice = await linked(ALICE, 'alice-laptop')
    const an = await startNode({ home: alice })
    cleanups.push(() => an.stop())
    await until(() => an.connected, 'Alice laptop connected')
    await an.call('send', { chat: BOB.id, text: 'hi from alice' })
    const s = await until(async () => {
      const x = await m.call('waffles_sync', { since: 0 })
      const msgs = Object.values(sc(x).state.messages).flat() as any[]
      return msgs.some((mm) => mm.text === 'hi from alice') && x
    }, 'message at the in-process node')
    expect(sc(s).seq).toBe(sc(s).state.seq)

    // The harness comes from the client (Claude) for assistedBy.
    const chat = sc(s).state.chats[0].id
    await m.call('waffles_set_sees', { chat, on: true })
    const p = await m.call('waffles_propose', { chat, label: 'Wave back?', action: 'Send', payload: { kind: 'text', text: '👋' } })
    expect(p.isError).toBeFalsy()
    const sent = await m.call('waffles_approve', { id: sc(p).id, shown: { label: 'Wave back?', action: 'Send', payload: { kind: 'text', text: '👋' } } })
    expect(sc(sent).message).toMatchObject({ text: '👋', assistedBy: 'claude' })

    // The model's tools answer once, as JSON text; the sidebar's keep structuredContent too.
    for (const [name, args] of [['waffles_inbox', {}], ['waffles_read', { chat }], ['waffles_contacts', {}], ['waffles_invite', { tier: 'team' }], ['waffles_sign_in', {}]] as const) {
      const r = await m.call(name, args)
      expect({ name, error: !!r.isError, structured: 'structuredContent' in r, texts: r.content.filter((c: any) => c.type === 'text').length }).toEqual({ name, error: false, structured: false, texts: 1 })
      expect(typeof JSON.parse(r.content[0].text)).toBe('object')
    }
    for (const [name, args] of [['waffles_sync', { since: 0 }], ['waffles_messages', { chat }], ['waffles_mark_read', { chat }]] as const) {
      const r = await m.call(name, args)
      expect({ name, structured: 'structuredContent' in r }).toEqual({ name, structured: true })
      expect(JSON.parse(r.content[0].text)).toEqual(r.structuredContent)
    }
  }, 30000)

  test('another program on the port (agentbus holds 7790 on some Macs) is not mistaken for a node', async () => {
    const home = await linked(BOB, 'bob-3')
    const port = freePort()
    // An impostor with a /health that says ok, like agentbus's.
    const impostor = Bun.serve({ port, hostname: '127.0.0.1', fetch: () => Response.json({ ok: true, version: '0.6.0' }) })
    cleanups.push(() => impostor.stop(true))

    const first = await mcp(home, port)
    const r = await until(async () => {
      const x = await first.call('waffles_inbox')
      return !x.isError && x
    }, 'inbox')
    expect(sc(r).me.id).toBe(BOB.id)
    await until(() => first.stderr().includes('in-process'), 'in-process')
    // It took the next port and wrote it down for others.
    const { port: got } = JSON.parse(await Bun.file(join(home, 'api.json')).text())
    expect(got).toBeGreaterThan(port)
    expect(await (await fetch(`http://127.0.0.1:${got}/health`)).json()).toMatchObject({ app: 'waffles', ok: true })

    // A second `waffles mcp` (say, Claude Code's) finds it and shares it.
    const second = await mcp(home, port)
    const r2 = await second.call('waffles_inbox')
    expect(sc(r2).me.id).toBe(BOB.id)
    await Bun.sleep(300)
    expect(second.stderr()).not.toContain('in-process')
  }, 30000)

  test('tools and the sidebar resource: app-only visibility, mime and meta', async () => {
    const home = await linked(BOB, 'bob-2')
    const m = await mcp(home, freePort())
    const { tools } = await m.client.listTools()
    const byName = Object.fromEntries(tools.map((t) => [t.name, t as any]))
    // One tool draws the panel, at a URI with the bundle's hash; no other model-visible tool draws one.
    const uri = byName.waffles_panel._meta.ui.resourceUri
    expect(uri).toMatch(/^ui:\/\/waffles\/panel-[0-9a-f]{12}$/)
    expect(byName.waffles_panel._meta['openai/outputTemplate']).toBe(uri)
    expect(tools.filter((t: any) => (t._meta?.ui?.visibility ?? ['model', 'app']).includes('model') && (t._meta?.ui?.resourceUri || t._meta?.['ui/resourceUri'] || t._meta?.['openai/outputTemplate'])).map((t) => t.name)).toEqual(['waffles_panel'])
    for (const n of APP_ONLY) {
      expect(byName[n]._meta.ui.visibility).toEqual(['app'])
      expect(byName[n]._meta.ui.resourceUri).toBe(uri)
    }
    for (const n of MODEL) expect(byName[n]._meta?.ui?.visibility ?? ['model']).toContain('model')
    expect(byName.waffles_inbox._meta.ui.resourceUri).toBeUndefined()
    expect(byName.waffles_send.description).toContain('280 characters at most')

    const { resources } = await m.client.listResources()
    const res = resources.find((r) => r.uri === uri) as any
    expect(res).toBeTruthy()
    expect(res.mimeType).toBe('text/html;profile=mcp-app')
    const read = await m.client.readResource({ uri })
    const c = read.contents[0] as any
    // The unversioned URI and earlier hashes still read, and get the current panel.
    for (const old of ['ui://waffles/panel', 'ui://waffles/panel-0123456789ab']) {
      const o = (await m.client.readResource({ uri: old })).contents[0] as any
      expect(o.uri).toBe(old)
      expect(o.text).toContain('SIDEBAR-MARKER')
    }
    expect(c.mimeType).toBe('text/html;profile=mcp-app')
    expect(c.text).toContain('SIDEBAR-MARKER')
    expect(c._meta.ui.csp.connectDomains).toEqual([fake.url])
    expect(c._meta.ui.prefersBorder).toBe(false)
  }, 20000)

  test('first run: signs in by itself; until linked every tool says how', async () => {
    const home = freshHome('carol-mac')
    fake.expectLogin(CAROL, { manual: true })
    const m = await mcp(home, freePort())

    // It asked the server for a sign-in link on its own.
    await until(() => fake.pendingLogins > 0, 'a sign-in to start')
    const r = await m.call('waffles_inbox')
    expect(r.isError).toBe(true)
    expect(r.content[0].text).toMatch(/^Not signed in yet — open http:\/\/\S+\/verify\/\S+ to link this (Mac|computer) to Waffles\.$/)
    expect(r.structuredContent.error).toMatchObject({ code: 'not_signed_in' })
    const link = r.structuredContent.error.url
    for (const name of ['waffles_read', 'waffles_send', 'waffles_sync']) {
      const x = await m.call(name, name === 'waffles_sync' ? {} : { chat: 'x', text: 'y' })
      expect(x.isError).toBe(true)
      expect(x.content[0].text).toContain(link)
    }
    const s = await m.call('waffles_sign_in')
    expect(sc(s)).toMatchObject({ signedIn: false, url: link, opened: true })

    // Carol signs in with Clerk and clicks "Link this Mac".
    fake.approveAll()
    const ok = await until(async () => {
      const x = await m.call('waffles_inbox')
      return !x.isError && x
    }, 'linked', 10000)
    expect(sc(ok).me.id).toBe(CAROL.id)
    expect(sc(await m.call('waffles_sign_in'))).toMatchObject({ signedIn: true, user: { id: CAROL.id } })
  }, 30000)
})
