// waffles_settings (src/agent/settings.ts), harness detection (src/agent/detect.ts)
// and the Codex harness's arguments (src/agent/harness.ts).
//
// Detection runs against MOCK CLIs: small shell scripts named claude and
// codex that print what the real CLIs' status commands print, and write down
// how they were called (so the test can check nothing but status commands
// ran). The settings tool runs on a real node against the fake server, with
// a scripted harness, and through `waffles mcp` over stdio like Claude Code.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { startApi } from '../src/api'
import { login } from '../src/login'
import { startNode, type WafflesNode } from '../src/node'
import { localToken, saveConfig } from '../src/paths'
import { chooseHarness, detectHarnesses, type Detection } from '../src/agent/detect'
import { CODEX_DISABLE, claudeArgs, codexArgs, parseCodexEvents, scriptedHarness, type TurnRun } from '../src/agent/harness'
import { DEFAULT_SETTINGS } from '../src/agent/rules'
import { migrateSettings } from '../src/agent/state'
import { fakeServer, type FakeServer } from './fake-server'

delete process.env.WAFFLES_SERVER
delete process.env.WAFFLES_AGENT

const CLI = join(import.meta.dir, '..', 'src', 'cli.ts')
const tmp = (label: string) => mkdtempSync(join(tmpdir(), `waffles-settings-${label}-`))

// ── Mock CLIs ────────────────────────────────────────────────────────────
// A fake `claude` / `codex` on PATH. Each call appends its argv to calls.log.
function mockCli(dir: string, name: string, cases: Record<string, { out?: string; err?: string; code?: number }>) {
  const lines = ['#!/bin/sh', `echo "${name} $*" >> "${join(dir, 'calls.log')}"`, 'case "$*" in']
  for (const [args, r] of Object.entries(cases)) {
    const outFile = join(dir, `${name}-${args.replace(/\W+/g, '_')}.out`)
    writeFileSync(outFile, r.out ?? '')
    lines.push(`  "${args}") cat "${outFile}"; ${r.err ? `echo "${r.err}" >&2; ` : ''}exit ${r.code ?? 0};;`)
  }
  lines.push(`  *) echo "unexpected: $*" >&2; exit 2;;`, 'esac')
  const p = join(dir, name)
  writeFileSync(p, lines.join('\n') + '\n')
  chmodSync(p, 0o755)
  return p
}
const FEATURES = ['shell_tool  stable  true', 'unified_exec  stable  true', 'view_image  stable  true', 'apps  stable  true', 'hooks  stable  true', 'js_repl  removed  false', 'memories  stable  false'].join('\n')
const claudeStatus = (o: Record<string, unknown>) => JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', email: 'someone@example.com', orgName: 'Someone Org', subscriptionType: 'max', ...o })

function rig(o: { claude?: Record<string, unknown> | null | 'out'; codex?: 'chatgpt' | 'apikey' | 'out' | null; features?: string; agentsMd?: boolean; env?: Record<string, string> } = {}) {
  const dir = tmp('cli')
  const home = join(dir, 'home')
  mkdirSync(join(home, '.codex'), { recursive: true })
  if (o.agentsMd) writeFileSync(join(home, '.codex', 'AGENTS.md'), 'My name is Pat and I am secretly job hunting.\n')
  const env: Record<string, string> = { HOME: home, PATH: '/usr/bin:/bin', WAFFLES_CLAUDE: join(dir, 'none'), WAFFLES_CODEX: join(dir, 'none'), ...(o.env || {}) }
  if (o.claude !== null && o.claude !== undefined) {
    env.WAFFLES_CLAUDE = mockCli(dir, 'claude', { 'auth status --json': o.claude === 'out' ? { out: JSON.stringify({ loggedIn: false, authMethod: 'none', apiProvider: 'firstParty' }) } : { out: claudeStatus(o.claude) } })
  }
  if (o.codex) {
    const status = o.codex === 'chatgpt' ? { err: 'Logged in using ChatGPT' } : o.codex === 'apikey' ? { err: 'Logged in using an API key - sk-proj-***ABCD' } : { err: 'Not logged in', code: 1 }
    env.WAFFLES_CODEX = mockCli(dir, 'codex', { 'login status': status, 'features list': { out: o.features ?? FEATURES } })
  }
  const calls = () => { try { return readFileSync(join(dir, 'calls.log'), 'utf8').trim().split('\n') } catch { return [] } }
  return { env, calls }
}

describe('harness detection (mock CLIs)', () => {
  test('Claude Code on a subscription: picked by auto, says no extra cost, keeps no email or org', async () => {
    const r = rig({ claude: {} })
    const d = await detectHarnesses({ env: r.env })
    const c = d.clis.find((x) => x.name === 'claude')!
    expect(c).toMatchObject({ installed: true, signedIn: true, billing: 'subscription', plan: 'max', usable: true })
    expect(c.says).toContain('Claude Max subscription')
    expect(c.says).toContain('no extra cost')
    expect(JSON.stringify(d)).not.toContain('someone@example.com')
    expect(JSON.stringify(d)).not.toContain('Someone Org')
    expect(chooseHarness(d, 'auto')).toMatchObject({ name: 'claude' })
    // Only the status command ran.
    expect(r.calls()).toEqual(['claude auth status --json'])
  })

  test('Claude Code on an API key (or Bedrock) is billed per use: says it costs money, and auto won\'t pick it', async () => {
    for (const [o, billing] of [[{ apiKeySource: 'ANTHROPIC_API_KEY' }, 'api'], [{ authMethod: 'api_key', subscriptionType: undefined }, 'api'], [{ authMethod: 'third_party', apiProvider: 'bedrock' }, 'cloud']] as const) {
      const d = await detectHarnesses({ env: rig({ claude: o }).env })
      const c = d.clis.find((x) => x.name === 'claude')!
      expect(c.billing).toBe(billing)
      expect(c.says).toContain('costs money')
      const auto = chooseHarness(d, 'auto')
      expect(auto.name).toBeNull()
      expect(auto.why).toContain('won\'t spend money by itself')
      expect(chooseHarness(d, 'claude')).toMatchObject({ name: 'claude' }) // chosen by name: allowed (with confirm, in settings)
    }
  })

  test('installed but signed out, or not installed: not usable, and says what to do', async () => {
    const d = await detectHarnesses({ env: rig({ claude: 'out', codex: 'out' }).env })
    const [claude, codex] = d.clis
    expect(claude).toMatchObject({ installed: true, signedIn: false, usable: false })
    expect(claude.why).toContain('run `claude`')
    expect(codex).toMatchObject({ installed: true, signedIn: false, usable: false })
    expect(codex.why).toContain('codex login')
    const none = await detectHarnesses({ env: rig().env })
    expect(none.clis.map((c) => c.installed)).toEqual([false, false])
    expect(chooseHarness(none, 'auto').why).toContain('No AI app on this computer can run it yet')
  })

  test('Codex with ChatGPT: a subscription, picked by auto when Claude Code isn\'t there; features listed without removed ones', async () => {
    const r = rig({ codex: 'chatgpt' })
    const d = await detectHarnesses({ env: r.env })
    const c = d.clis.find((x) => x.name === 'codex')!
    expect(c).toMatchObject({ installed: true, signedIn: true, billing: 'subscription', plan: 'ChatGPT', usable: true })
    expect(c.says).toContain('ChatGPT plan')
    expect(c.features).toContain('shell_tool')
    expect(c.features).not.toContain('js_repl') // "removed": can't be switched
    expect(chooseHarness(d, 'auto')).toMatchObject({ name: 'codex' })
    expect(r.calls()).toEqual(['codex login status', 'codex features list'])
  })

  test('Claude Code comes first when both are on subscriptions', async () => {
    const d = await detectHarnesses({ env: rig({ claude: {}, codex: 'chatgpt' }).env })
    expect(chooseHarness(d, 'auto')).toMatchObject({ name: 'claude' })
    expect(chooseHarness(d, 'codex')).toMatchObject({ name: 'codex' })
  })

  test('Codex on an API key (login or CODEX_API_KEY) costs money; the key itself is never kept', async () => {
    const d = await detectHarnesses({ env: rig({ codex: 'apikey' }).env })
    const c = d.clis.find((x) => x.name === 'codex')!
    expect(c.billing).toBe('api')
    expect(c.says).toContain('costs money')
    expect(JSON.stringify(d)).not.toContain('sk-proj')
    const e = await detectHarnesses({ env: rig({ codex: 'chatgpt', env: { CODEX_API_KEY: 'test-not-a-key' } }).env })
    expect(e.clis[1].billing).toBe('api')
    expect(JSON.stringify(e)).not.toContain('test-not-a-key')
  })

  test('Codex that can\'t switch its shell off, or with the person\'s own AGENTS.md, is not used', async () => {
    const old = await detectHarnesses({ env: rig({ codex: 'chatgpt', features: 'apps  stable  true' }).env })
    expect(old.clis[1].usable).toBe(false)
    expect(old.clis[1].why).toContain('shell_tool')
    const md = await detectHarnesses({ env: rig({ codex: 'chatgpt', agentsMd: true }).env })
    expect(md.clis[1].usable).toBe(false)
    expect(md.clis[1].why).toContain('~/.codex/AGENTS.md')
    expect(JSON.stringify(md)).not.toContain('job hunting') // named, never read out
    expect(chooseHarness(md, 'auto').name).toBeNull()
  })
})

const turn = (o: Partial<TurnRun> = {}): TurnRun => ({ kind: 'reply', token: 'tok_SECRET_123', system: 'You are Pat\'s agent.\nBe brief "always".', prompt: 'p', tools: ['answer', 'propose'], model: '', usdCap: null, timeoutMs: 1, home: '/h', apiBase: 'http://127.0.0.1:1', signal: new AbortController().signal, ...o })

describe('the harnesses\' arguments', () => {
  const disabledAll = (features: string[]) => { const a = codexArgs('/bin/codex', turn(), { work: '/w', features, mcp: ['x'] }); return a.flatMap((x, i) => (x === '--disable' ? [a[i + 1]] : [])) }
  test('codex exec: no shell, files, images, web, apps or user config; only the turn\'s tools; the token never in argv', () => {
    const features = ['shell_tool', 'unified_exec', 'view_image', 'apps', 'hooks', 'memories', 'some_new_thing']
    const a = codexArgs('/bin/codex', turn(), { work: '/h/agent/work', features, mcp: ['/bin/waffles', 'agent-mcp'] })
    expect(a.slice(0, 2)).toEqual(['/bin/codex', 'exec'])
    for (const f of ['--json', '--ephemeral', '--ignore-user-config', '--ignore-rules', '--skip-git-repo-check']) expect(a).toContain(f)
    const after = (flag: string) => a[a.indexOf(flag) + 1]
    expect(after('-s')).toBe('read-only')
    expect(after('-C')).toBe('/h/agent/work')
    const disabled = a.flatMap((x, i) => (x === '--disable' ? [a[i + 1]] : []))
    expect(disabled.sort()).toEqual(['apps', 'hooks', 'memories', 'shell_tool', 'unified_exec', 'view_image'])
    expect(disabled).not.toContain('some_new_thing') // only switches this Codex knows, and only ones we mean
    expect(disabled.every((f) => (CODEX_DISABLE as readonly string[]).includes(f))).toBe(true)
    const cfg = a.flatMap((x, i) => (x === '-c' ? [a[i + 1]] : []))
    expect(cfg).toContain('approval_policy="never"')
    expect(cfg).toContain('web_search="disabled"')
    expect(cfg).toContain('project_doc_max_bytes=0')
    expect(cfg).toContain(`developer_instructions=${JSON.stringify('You are Pat\'s agent.\nBe brief "always".')}`)
    expect(cfg).toContain('mcp_servers.waffles.command="/bin/waffles"')
    expect(cfg).toContain('mcp_servers.waffles.args=["agent-mcp"]')
    expect(cfg).toContain('mcp_servers.waffles.enabled_tools=["answer", "propose"]')
    expect(cfg).toContain('mcp_servers.waffles.env_vars=["WAFFLES_HOME", "WAFFLES_TURN", "WAFFLES_API_BASE"]')
    expect(cfg).toContain('mcp_servers.waffles.default_tools_approval_mode="approve"') // its own tools only; anything else that asks is refused
    expect(disabledAll(['code_mode_host'])).not.toContain('code_mode_host') // Codex calls MCP tools through it
    expect(a.join(' ')).not.toContain('tok_SECRET_123') // the token goes by environment
    expect(a).not.toContain('-m') // '' = Codex's own default model
    expect(a.at(-1)).toBe('-') // the prompt comes on stdin
    expect(codexArgs('/bin/codex', turn({ model: 'gpt-5.2' }), { work: '/w', features, mcp: ['x'] })).toContain('gpt-5.2')
  })

  test('codex exec --json: the last message, tokens and tool calls; failures say why', () => {
    const out = [
      { type: 'thread.started', thread_id: 't' },
      { type: 'item.completed', item: { id: '1', type: 'mcp_tool_call', server: 'waffles', tool: 'answer', status: 'completed' } },
      { type: 'item.completed', item: { id: '2', type: 'agent_message', text: 'Answered once.' } },
      { type: 'turn.completed', usage: { input_tokens: 4100, cached_input_tokens: 3000, output_tokens: 120 } },
    ].map((e) => JSON.stringify(e)).join('\n')
    expect(parseCodexEvents(out)).toEqual({ text: 'Answered once.', usage: { inputTokens: 4100, outputTokens: 120, usd: 0 }, toolCalls: 1 })
    expect(parseCodexEvents(JSON.stringify({ type: 'turn.failed', error: { message: 'usage limit reached' } })).error).toBe('usage limit reached')
  })

  test('claude -p: a dollar cap only when billed per use', () => {
    const sub = claudeArgs('/bin/claude', turn({ model: 'sonnet', usdCap: null }), '/h/c.json')
    expect(sub).not.toContain('--max-budget-usd')
    const api = claudeArgs('/bin/claude', turn({ model: 'sonnet', usdCap: 0.12 }), '/h/c.json')
    expect(api[api.indexOf('--max-budget-usd') + 1]).toBe('0.12')
    expect(claudeArgs('/bin/claude', turn({ model: '' }), '/h/c.json')).not.toContain('--model')
  })
})

describe('defaults and old settings', () => {
  test('no quiet hours, no dollars in the defaults people see, auto harness', () => {
    expect(DEFAULT_SETTINGS.quiet.start).toBe(DEFAULT_SETTINGS.quiet.end)
    expect(DEFAULT_SETTINGS.harness).toBe('auto')
    expect(DEFAULT_SETTINGS.on).toBe(false)
    expect(Object.keys(DEFAULT_SETTINGS).filter((k) => /usd/i.test(k)).every((k) => k.startsWith('apiUsd'))).toBe(true)
  })
  test('settings saved before v2 (every field, old defaults included) read as "never picked"', () => {
    expect(migrateSettings({ on: true, harness: 'claude', model: 'sonnet', turnsPerDay: 30, usdPerTurn: 0.15, usdPerDay: 1.5, quiet: { start: 22, end: 8 }, sources: { waffles: true, whatsapp: false }, derivedShare: 'close' }))
      .toEqual({ v: 2, on: true, sources: { waffles: true, whatsapp: false }, derivedShare: 'close' })
    expect(migrateSettings({ quiet: { start: 23, end: 7 }, model: 'haiku', usdPerDay: 3 })).toEqual({ v: 2, quiet: { start: 23, end: 7 }, models: { claude: 'haiku' }, apiUsdPerDay: 3 })
  })
})

// ── The tool, on a real node ─────────────────────────────────────────────
const PAT = { id: 'u_pat', name: 'Pat Example' }
let fake: FakeServer
let node: WafflesNode
let api: ReturnType<typeof startApi>
let home = ''
let det: Detection
const cli = (o: Partial<Detection['clis'][number]> & { name: 'claude' | 'codex' }) => ({ label: o.name === 'claude' ? 'Claude Code' : 'Codex', installed: true, signedIn: true, billing: 'subscription' as const, usable: true, says: `${o.name === 'claude' ? 'Claude Code' : 'Codex'}: on a subscription.`, ...o })
const rpc = (m: string, p: Record<string, unknown> = {}) => node.call(m, p) as Promise<any>
const change = (changes: Record<string, unknown>, confirm?: boolean) => rpc('settings', { action: 'change', changes, ...(confirm !== undefined ? { confirm } : {}) })
const value = async (key: string) => (await rpc('settings', { action: 'read' })).settings.find((s: any) => s.key === key)?.value

beforeAll(async () => {
  fake = fakeServer()
  home = tmp('node')
  saveConfig(home, { server: fake.url, deviceName: 'pat-mac' })
  fake.expectLogin(PAT)
  await login({ home, openUrl: () => {}, say: () => {}, intervalMs: 5 })
  det = { at: Date.now(), clis: [cli({ name: 'claude', plan: 'pro' }), cli({ name: 'codex', plan: 'ChatGPT' })] }
  const scripted = scriptedHarness(() => {}, async () => ({}))
  node = await startNode({
    home, readingMs: 50, bridges: { whatsapp: false },
    agentRuntime: { harness: (name) => (name === 'claude' || name === 'codex' ? { ...scripted, name } : null), detect: async () => ({ ...det, at: Date.now() }), debounceScale: 0, tickMs: 1e9 },
  })
  api = startApi({ node, token: localToken(home), port: 0, home })
})
afterAll(async () => { api?.stop?.(); await node?.stop(); fake?.stop() })

describe('waffles_settings on a node', () => {
  test('read: every setting has a value, a one-line explanation and what changing it does; no dollars on a subscription', async () => {
    const r = await rpc('settings', { action: 'read' })
    const keys = r.settings.map((s: any) => s.key)
    expect(keys).toEqual(['alwaysOnAgent', 'harness', 'turnsPerDay', 'quietHours', 'learnFrom', 'shareWhatItWorksOut', 'calendar', 'documents', 'overlay', 'overlayStyle', 'overlayTint'])
    for (const s of r.settings) { expect(s.explain.length).toBeGreaterThan(20); expect(s.ifChanged.length).toBeGreaterThan(20) }
    expect(await value('quietHours')).toBe('off')
    expect(r.settings.find((s: any) => s.key === 'quietHours').explain).toContain('works through the night')
    expect(r.settings.find((s: any) => s.key === 'harness')).toMatchObject({ value: 'auto', using: 'claude' })
    expect(JSON.stringify(r.settings)).not.toMatch(/\$\d/) // no prices on a subscription
    expect(r.notHere.map((x: any) => x.key)).toEqual(['contactTiers', 'perPersonSharing', 'whatsappSending', 'feedback'])
    expect(r.notHere.find((x: any) => x.key === 'contactTiers').explain).toContain('Only you pick a tier')
    expect(r.notHere.find((x: any) => x.key === 'feedback').explain).toContain('waffles_feedback')
  })

  test('guide: what it is, examples, and the steps in order with recommendations', async () => {
    const g = await rpc('settings', { action: 'guide' })
    expect(g.howToUse).toContain('one at a time')
    expect(g.examples.length).toBeGreaterThanOrEqual(3)
    expect(g.steps.map((s: any) => s.setting)).toEqual(['alwaysOnAgent', 'harness', 'learnFrom', 'quietHours', 'turnsPerDay', 'contactTiers', 'whatYoureWorkingOn'])
    expect(g.steps[0]).toMatchObject({ recommended: true, needsConfirm: true })
    expect(g.steps[1].onThisComputer).toEqual(['Claude Code: on a subscription.', 'Codex: on a subscription.'])
    expect(g.steps[3].recommended).toBe('off')
    expect(g.current.length).toBe(11) // with the overlay, its style and its tint (Mac app), off by default
  })

  test('a narrowing or neutral change goes through without confirm', async () => {
    const r = await change({ quietHours: '22-8', turnsPerDay: 20 })
    expect(r.changed).toBe(true)
    expect(r.did).toEqual(['turns a day: 30 → 20', 'quiet hours: off → 22-8'])
    expect(await value('quietHours')).toBe('22-8')
    expect((await rpc('agent')).quiet).toMatchObject({ start: 22, end: 8, on: true })
    await change({ quietHours: 'off', turnsPerDay: 30 })
  })

  test('turning the agent on is refused without confirm: nothing changes, and it says why', async () => {
    const r = await change({ alwaysOnAgent: true })
    expect(r.changed).toBe(false)
    expect(r.needsConfirm).toEqual([expect.objectContaining({ key: 'alwaysOnAgent' })])
    expect(r.needsConfirm[0].why).toContain('Claude Code')
    expect(r.message).toContain('Nothing was changed')
    expect((await rpc('agent')).on).toBe(false)
    const ok = await change({ alwaysOnAgent: true }, true)
    expect(ok.changed).toBe(true)
    expect((await rpc('agent')).on).toBe(true)
    // Off is always fine without confirm (the kill switch).
    expect((await change({ alwaysOnAgent: false })).changed).toBe(true)
    expect((await rpc('agent')).on).toBe(false)
  })

  test('widening is all-or-nothing: one widening change in a batch holds the whole batch', async () => {
    const r = await change({ quietHours: '23-7', learnFrom: { whatsapp: true }, shareWhatItWorksOut: 'team' })
    expect(r.changed).toBe(false)
    expect(r.needsConfirm.map((n: any) => n.key)).toEqual(['learnFrom', 'shareWhatItWorksOut'])
    expect(await value('quietHours')).toBe('off')
    expect((await value('learnFrom')).whatsapp).toBe(false)
    expect(await value('shareWhatItWorksOut')).toBe('close')
    const ok = await change({ quietHours: '23-7', learnFrom: { whatsapp: true }, shareWhatItWorksOut: 'team' }, true)
    expect(ok.changed).toBe(true)
    expect((await value('learnFrom')).whatsapp).toBe(true)
    // Back down: no confirm needed.
    const down = await change({ quietHours: 'off', learnFrom: { whatsapp: false }, shareWhatItWorksOut: 'private' })
    expect(down.changed).toBe(true)
    expect(await value('shareWhatItWorksOut')).toBe('private')
    await change({ shareWhatItWorksOut: 'close' }, true)
  })

  test('a calendar needs confirm; removing it doesn\'t', async () => {
    expect((await change({ calendar: 'https://example.com/pat.ics' })).needsConfirm[0].key).toBe('calendar')
    expect((await change({ calendar: 'https://example.com/pat.ics' }, true)).changed).toBe(true)
    expect(await value('calendar')).toBe('a calendar link')
    expect((await change({ calendar: 'none' })).changed).toBe(true)
    expect(await value('calendar')).toBeNull()
  })

  test('a documents folder needs confirm and must be a real folder; removing it doesn\'t', async () => {
    const dir = require('node:os').tmpdir()
    expect((await change({ documents: dir })).needsConfirm[0].key).toBe('documents')
    expect(await value('documents')).toBeNull()
    await expect(change({ documents: 'relative/folder' }, true)).rejects.toThrow(/full path of a folder/)
    expect((await change({ documents: dir }, true)).changed).toBe(true)
    expect(await value('documents')).toBe(dir)
    expect((await change({ documents: 'none' })).changed).toBe(true)
    expect(await value('documents')).toBeNull()
  })

  test('switching to the other company\'s app needs confirm; an API-key app says it costs money and shows the cap', async () => {
    const r = await change({ harness: 'codex' })
    expect(r.needsConfirm[0].why).toContain('a different company')
    expect((await change({ harness: 'codex' }, true)).changed).toBe(true)
    expect((await rpc('agent')).harness).toBe('codex')
    await change({ harness: 'auto' }, true)
    det.clis[0] = cli({ name: 'claude', billing: 'api', says: 'Claude Code: using an Anthropic API key (billed per use: it costs money).' })
    await node.agent.detect(true)
    const paid = await change({ harness: 'claude' })
    expect(paid.needsConfirm[0].why).toContain('cost money')
    await change({ harness: 'claude' }, true)
    const read = await rpc('settings', { action: 'read' })
    const cap = read.settings.find((s: any) => s.key === 'apiSafetyCapUsdPerDay')
    expect(cap.explain).toContain('costs money')
    expect((await rpc('agent')).today.apiUsdPerDay).toBe(1.5)
    expect((await change({ apiSafetyCapUsdPerDay: 3 })).needsConfirm[0].key).toBe('apiSafetyCapUsdPerDay')
    expect((await change({ apiSafetyCapUsdPerDay: 1 })).changed).toBe(true)
    det.clis[0] = cli({ name: 'claude', plan: 'pro' })
    await node.agent.detect(true)
    await change({ harness: 'auto' }, true)
  })

  test('turning on with no AI app that can run it is refused with what to do', async () => {
    const saved = det.clis
    det.clis = [cli({ name: 'claude', installed: true, signedIn: false, usable: false, why: 'Claude Code is installed but not signed in. Open Terminal, run `claude`, and sign in.' }), cli({ name: 'codex', installed: false, signedIn: false, usable: false, why: 'Codex isn\'t installed.' })]
    await node.agent.detect(true)
    await expect(change({ alwaysOnAgent: true }, true)).rejects.toThrow(/can't run on this computer yet.*run `claude`/)
    det.clis = saved
    await node.agent.detect(true)
  })

  test('unknown settings, and things that aren\'t settings here, are refused', async () => {
    await expect(change({ tier: 'close' })).rejects.toThrow(/Not a setting here: tier/)
    await expect(change({ quietHours: 'all night' })).rejects.toThrow(/quietHours/)
    await expect(rpc('settings', { action: 'change' })).rejects.toThrow(/changes:/)
  })

  test('through `waffles mcp` over stdio (as Claude Code runs it): listed for the model, guide → change → read', async () => {
    const transport = new StdioClientTransport({
      command: process.execPath, args: [CLI, 'mcp'],
      env: { ...(process.env as Record<string, string>), WAFFLES_HOME: home, WAFFLES_PORT: String(api.port), WAFFLES_NO_BROWSER: '1', WAFFLES_AGENT: 'claude' },
      stderr: 'pipe',
    })
    const client = new Client({ name: 'claude-code', version: 'test' })
    await client.connect(transport)
    try {
      const tools = await client.listTools()
      const t = tools.tools.find((x) => x.name === 'waffles_settings')!
      expect(t).toBeTruthy()
      expect(t.description).toContain('confirm: true')
      expect(t.description).toContain('Never change a setting on your own initiative')
      const call = async (args: Record<string, unknown>) => { const r: any = await client.callTool({ name: 'waffles_settings', arguments: args }); return { isError: !!r.isError, body: r.isError ? r.content[0].text : JSON.parse(r.content[0].text) } }
      expect((await call({ action: 'guide' })).body.steps[0].setting).toBe('alwaysOnAgent')
      expect((await call({ action: 'change', changes: { alwaysOnAgent: true } })).body.changed).toBe(false)
      expect((await call({ action: 'change', changes: { alwaysOnAgent: true }, confirm: true })).body.changed).toBe(true)
      expect((await call({ action: 'read' })).body.settings[0]).toMatchObject({ key: 'alwaysOnAgent', value: true })
      expect((await call({ action: 'change', changes: { alwaysOnAgent: false } })).body.changed).toBe(true)
    } finally { await client.close().catch(() => {}) }
  }, 30_000)
})
