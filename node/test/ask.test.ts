// The Ask tab: who may use it, what an answer can reach, and how each CLI's output is read.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startApi } from '../src/api'
import { promptOf } from '../src/ask'
import { claudeAskArgs, codexAskArgs, detectEngines, findInWsl, isOpencode2, nativeBin, opencodeConfig, opencodeEnv, opencodeGaveUp, readLine, type AskEngine, type EngineStatus } from '../src/ask/engines'
import { login } from '../src/login'
import { startNode, type WafflesNode } from '../src/node'
import { localToken, saveConfig } from '../src/paths'
import { fakeServer, type FakeServer } from './fake-server'

const ALICE = { id: 'u_alice', name: 'Alice' }
const BOB = { id: 'u_bob', name: 'Bob' }
const READY: EngineStatus[] = [
  { id: 'claude', name: 'Claude', state: 'ready', says: '', models: [{ id: '', name: 'Default model' }] },
  { id: 'chatgpt', name: 'ChatGPT', state: 'signin', says: 'Sign in with your ChatGPT account.', models: [] },
]
let fake: FakeServer, node: WafflesNode, api: ReturnType<typeof startApi>, home: string, chat: string
let engine: AskEngine = async () => {}
const seen: any[] = []

const post = (headers: Record<string, string>, method: string, params: unknown = {}) =>
  fetch(`http://127.0.0.1:${api.port}/rpc`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ method, params }) }).then((r) => r.json() as Promise<any>)
async function settled() {
  for (let i = 0; i < 200; i++) {
    const { messages } = (await node.call('ask', { op: 'messages' })) as any
    if (messages.length && messages.at(-1).state !== 'running') return messages.at(-1)
    await Bun.sleep(10)
  }
  throw new Error('still running')
}

beforeAll(async () => {
  fake = fakeServer()
  const bob = mkdtempSync(join(tmpdir(), 'waffles-ask-bob-'))
  saveConfig(bob, { server: fake.url, deviceName: 'bob' })
  fake.expectLogin(BOB)
  await login({ home: bob, openUrl: () => {}, say: () => {}, intervalMs: 5 })
  home = mkdtempSync(join(tmpdir(), 'waffles-ask-'))
  saveConfig(home, { server: fake.url, deviceName: 'ask' })
  fake.expectLogin(ALICE)
  await login({ home, openUrl: () => {}, say: () => {}, intervalMs: 5 })
  node = await startNode({ home, bridges: { whatsapp: false } as any, ask: { engine: (id, t, on) => { seen.push({ id, ...t }); return engine(id, t, on) }, detect: async () => READY } })
  api = startApi({ node, token: localToken(home), home, port: 0 } as any)
  chat = ((await node.call('create_chat', { members: [BOB.id] })) as any).chat.id
})
afterAll(async () => { api?.stop(); await node?.stop(); await fake?.stop() })

describe('who may ask', () => {
  test('only the person: the local token alone, or an agent, is refused', async () => {
    const token = localToken(home)
    for (const op of ['status', 'send', 'messages']) expect((await post({ 'x-waffles-token': token }, 'ask', { op, engine: 'claude', text: 'hi' })).error.code).toBe('needs_person')
    const { panel } = (await fetch(`http://127.0.0.1:${api.port}/panel`, { headers: { 'x-waffles-token': token } }).then((r) => r.json())) as any
    expect((await post({ 'x-waffles-token': token, 'x-waffles-panel': panel }, 'ask', { op: 'status' })).result.engines).toHaveLength(2)
  })
  test('an AI that is not signed in, or a model it does not have', async () => {
    await expect(node.call('ask', { op: 'send', engine: 'chatgpt', text: 'hi' })).rejects.toThrow(/Sign in/)
    await expect(node.call('ask', { op: 'send', engine: 'claude', model: '--evil', text: 'hi' })).rejects.toThrow(/model/)
  })
})

describe('an answer', () => {
  test('streams, reads chats with its own token, and can do nothing else', async () => {
    const events: any[] = []
    const off = node.subscribe((e: any) => { if (e.type === 'ask') events.push(structuredClone(e.message)) })
    let token = ''
    engine = async (_id, t, on) => {
      token = t.token
      const h = { 'x-waffles-turn': t.token }
      expect((await post(h, 'agent_tool', { tool: '_tools' })).result.tools).toEqual(['inbox', 'read', 'contacts', 'suggest'])
      expect((await post(h, 'agent_tool', { tool: 'inbox' })).result.chats ?? []).toBeArray()
      for (const tool of ['send', 'approve', 'set_sees', 'settings', 'answer']) expect((await post(h, 'agent_tool', { tool, args: { chat, text: 'x' } })).error.code).toBe('unknown_tool')
      for (const m of ['send', 'ask', 'read', 'state']) expect((await post(h, m, {})).error.code).toBe('unauthorized')
      on({ delta: 'Let me look.' }); on({ tool: 'inbox' }); await Bun.sleep(80)
      on({ delta: 'Bob ' }); on({ delta: 'wrote.' }); on({ text: 'Bob wrote.' })
    }
    await node.call('ask', { op: 'send', engine: 'claude', text: 'who wrote?' })
    const m = await settled()
    off()
    expect(m).toMatchObject({ state: 'done', text: 'Let me look.\n\nBob wrote.', engine: 'claude' })
    expect(events.length).toBeGreaterThan(1)
    // Its token is no use once it is over.
    expect((await post({ 'x-waffles-turn': token }, 'agent_tool', { tool: 'inbox' })).error).toBeTruthy()
  })
  test('it says it looked through chats only when it did', async () => {
    engine = async (_i, _t, on) => { on({ tool: 'something of its own' }); on({ text: 'Lima.' }) }
    await node.call('ask', { op: 'send', engine: 'claude', text: 'capital of Peru?' })
    expect((await settled()).steps).toEqual([])
    engine = async (_i, t, on) => { await post({ 'x-waffles-turn': t.token }, 'agent_tool', { tool: 'inbox' }); on({ text: 'Nothing new.' }) }
    await node.call('ask', { op: 'send', engine: 'claude', text: 'anything new?' })
    expect((await settled()).steps).toEqual(['Looking through your chats'])
  })
  test('a draft waits for the person; nothing is sent', async () => {
    const sent = ((await node.call('read', { chat })) as any).messages.length
    engine = async (_i, t, on) => {
      const r = await post({ 'x-waffles-turn': t.token }, 'agent_tool', { tool: 'suggest', args: { chat, text: 'See you at 7' } })
      expect(r.error).toBeUndefined()
      on({ text: 'Drafted.' })
    }
    await node.call('ask', { op: 'send', engine: 'claude', text: 'tell them 7' })
    const m = await settled()
    expect(m.drafts).toMatchObject([{ chat, text: 'See you at 7' }])
    expect(((await node.call('read', { chat })) as any).messages.length).toBe(sent)
  })
  test('the next question brings the conversation along; clearing forgets it', async () => {
    engine = async (_i, _t, on) => on({ text: 'ok' })
    await node.call('ask', { op: 'send', engine: 'claude', text: 'and then?' }); await settled()
    expect(seen.at(-1).prompt).toContain('who wrote?')
    expect(seen.at(-1).prompt).toEndWith('and then?')
    await node.call('ask', { op: 'clear' })
    await node.call('ask', { op: 'send', engine: 'claude', text: 'new' }); await settled()
    expect(seen.at(-1).prompt).toBe('new')
  })
  test('stop, one at a time, and an error the person can read', async () => {
    engine = (_i, t, on) => new Promise((r) => { on({ delta: 'half' }); t.signal.addEventListener('abort', () => r()) })
    await node.call('ask', { op: 'send', engine: 'claude', text: 'long' })
    await expect(node.call('ask', { op: 'send', engine: 'claude', text: 'another' })).rejects.toThrow(/still answering/)
    await node.call('ask', { op: 'stop' })
    expect(await settled()).toMatchObject({ state: 'stopped', text: 'half' })
    engine = async () => { throw new Error('Usage limit reached') }
    await node.call('ask', { op: 'send', engine: 'claude', text: 'again' })
    expect(await settled()).toMatchObject({ state: 'failed', error: 'Usage limit reached' })
  })
})

describe('the CLIs', () => {
  const t = { system: 'S', prompt: 'SECRET QUESTION', token: 'tok', tools: ['inbox', 'read'], model: '', home: '/h', apiBase: 'http://127.0.0.1:1', signal: new AbortController().signal }
  test('get no other tools, and never the question or the token in their arguments', () => {
    const c = claudeAskArgs('claude', t, 'cfg.json')
    expect(c[c.indexOf('--tools') + 1]).toBe('')
    for (const f of ['--strict-mcp-config', '--restricted', '--no-session-persistence']) expect(c).toContain(f)
    const x = codexAskArgs('codex', t, { work: '/w', features: ['shell_tool', 'view_image'], mcp: ['waffles', 'agent-mcp'] })
    expect(x.join(' ')).toContain('--disable shell_tool --disable view_image')
    for (const a of [c, x]) { expect(a.join(' ')).not.toContain('SECRET'); expect(a).not.toContain('tok') }
    const o = JSON.parse(opencodeEnv({ OPENCODE_CONFIG_CONTENT: 'theirs', OPENCODE_PERMISSION: '{"*":"allow"}' }, home, opencodeConfig(false)).OPENCODE_CONFIG_CONTENT)
    expect(o.permission).toEqual({ '*': 'deny' })
    expect(opencodeEnv({ OPENCODE_PERMISSION: 'x' }, home, {}).OPENCODE_PERMISSION).toBeUndefined()
  })
  test('output', () => {
    const j = JSON.stringify
    expect(readLine('claude', j({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'hi' } } }))).toEqual([{ delta: 'hi' }])
    expect(readLine('claude', j({ type: 'result', is_error: true, result: 'no' }))).toEqual([{ error: 'no' }])
    expect(readLine('chatgpt', j({ type: 'item.completed', item: { type: 'agent_message', text: 'hi' } }))).toEqual([{ text: 'hi' }])
    expect(readLine('opencode', j({ type: 'text', sessionID: 's', part: { text: 'hi' } }))).toEqual([{ session: 's' }, { text: 'hi' }])
    expect(readLine('opencode', 'not json')).toEqual([])
    expect(opencodeGaveUp('x error.error="AI_APICallError: Free usage limit reached. Free models')).toStartWith('Free usage limit reached')
    expect(opencodeGaveUp('AI_APICallError: Overloaded')).toBeNull()
  })
  test('none installed: says so, with the line that installs each', async () => {
    const e = await detectEngines({ home, env: { WAFFLES_CLAUDE: '', WAFFLES_CODEX: '', WAFFLES_OPENCODE: '', HOME: home } })
    expect(e.map((x) => x.state)).toEqual(['missing', 'missing', 'missing'])
    expect(e.every((x) => x.install)).toBe(true)
  })
  test.if(process.platform === 'win32')('installed with npm: the program itself, not the .cmd in front of it', () => {
    const npm = mkdtempSync(join(tmpdir(), 'waffles-npm-'))
    const dir = join(npm, 'node_modules', 'opencode-ai', 'bin')
    mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'opencode.exe'), 'x')
    expect(nativeBin(join(npm, 'opencode.cmd'), 'opencode')).toBe(join(dir, 'opencode.exe'))
    expect(nativeBin(join(npm, 'codex.cmd'), 'codex')).toBeNull()
  })
  test('a CLI in WSL: its own, not a Windows one seen from there', async () => {
    const says = (code: number, out: string) => findInWsl('claude', {}, async () => ({ code, out, err: '' }))
    expect(await says(0, 'motd\n/home/a/.local/bin/claude\n')).toEqual(['wsl.exe', '-e', '/home/a/.local/bin/claude'])
    expect(await says(0, '/mnt/c/Users/a/.local/bin/claude.exe\n')).toBeNull()
    expect(await says(1, '')).toBeNull()
    expect(await says(0, 'Windows Subsystem for Linux has no installed distributions.')).toBeNull()
  })
  test('opencode 2: its own settings, everything refused but Waffles\u2019 tools, and into WSL by name', async () => {
    const says = (out: string) => isOpencode2(['opencode'], {}, async () => ({ code: 0, out, err: '' }))
    expect(await says('opencode v2.0.31\n')).toBe(true)
    expect(await says('1.19.6\n')).toBe(false)
    expect(says('')).rejects.toThrow()
    const t = { system: 'be brief', command: ['waffles.exe', 'x'], environment: { WAFFLES_TURN: 't' } }
    const c = opencodeConfig(true, t) as any
    expect(c.permissions).toEqual([{ action: '*', resource: '*', effect: 'deny' }, { action: 'waffles_*', resource: '*', effect: 'allow' }])
    expect(c.agents.ask.system).toBe('be brief')
    expect(c.mcp.servers.waffles).toMatchObject({ command: t.command, codemode: false })
    expect((opencodeConfig(true) as any).permissions).toEqual([{ action: '*', resource: '*', effect: 'deny' }])
    const env = opencodeEnv({}, home, c, true)
    expect(env.WSLENV.split(':')).toContain('XDG_CONFIG_HOME/p')
    for (const k of ['OPENCODE_CONFIG_CONTENT', 'OPENCODE_DISABLE_PROJECT_CONFIG', 'OPENCODE_PASSWORD']) expect(env.WSLENV.split(':')).toContain(k)
    expect(opencodeEnv({}, home, c).WSLENV).toBeUndefined()
  })
  test('a long conversation keeps its newest part', () => {
    const p = promptOf([{ id: '1', role: 'user', text: 'old'.repeat(9000), at: 0 }, { id: '2', role: 'ai', text: 'recent', at: 1 }], 'q')
    expect(p).toContain('recent'); expect(p.length).toBeLessThan(1000)
  })
})
