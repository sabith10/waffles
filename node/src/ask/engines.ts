// The AI apps the Ask tab can talk through: each is the person's own CLI, on
// their own sign-in, run once per answer with Waffles' ask tools and nothing
// else (no shell, files, web, plugins or settings of theirs).
//
//   claude    Claude Code (`claude -p`), with a Claude account
//   chatgpt   Codex (`codex exec`), with a ChatGPT account
//   opencode  opencode (`opencode run`): whichever provider and model it has
//
// claude.ai and chatgpt.com themselves can't be used: they reach MCP servers
// from the internet, and Waffles is only on this computer.
//
// What was said before goes along in the prompt, so the AI can be changed in
// the middle of a chat, and no CLI keeps a session of its own.

import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { CODEX_MUST_DISABLE, detectClaude, detectCodex, findClaude, findCodex, spawnRunner, turnEnv, type Runner } from '../agent/detect'
import { CODEX_DISABLE, MCP_SERVER, agentMcpCommand, claudeToolName } from '../agent/harness'

export type EngineId = 'claude' | 'chatgpt' | 'opencode'
export type EngineStatus = {
  id: EngineId
  name: string
  state: 'ready' | 'signin' | 'missing' | 'problem'
  says: string
  models: { id: string; name: string }[] // '' = the app's own default
  install?: string // a PowerShell or Terminal line that installs it
}
export type AskRun = { system: string; prompt: string; token: string; tools: readonly string[]; model: string; home: string; apiBase: string; signal: AbortSignal }
// What a CLI says while it answers.
export type AskEvent = { text: string } | { delta: string } | { tool: string } | { error: string } | { session: string }

const WIN = process.platform === 'win32'
const home = (env: Record<string, string | undefined>) => env.HOME || env.USERPROFILE || homedir()

// npm's shims on Windows are .cmd files, which go through cmd.exe and its
// quoting: use the program behind them.
const PACKAGES = { claude: '@anthropic-ai/claude-code', codex: '@openai/codex', opencode: 'opencode-ai' } as const
export function nativeBin(bin: string | null, name: keyof typeof PACKAGES): string | null {
  if (!bin || !WIN || /\.exe$/i.test(bin)) return bin
  const dir = join(dirname(bin), 'node_modules', PACKAGES[name])
  try {
    for (const f of new Bun.Glob(`**/${name}.exe`).scanSync({ cwd: dir, dot: true })) return join(dir, f)
  } catch {}
  return null
}
export function findBin(id: EngineId, env: Record<string, string | undefined> = process.env): string | null {
  const e: Record<string, string | undefined> & { HOME: string } = { ...env, HOME: home(env), PATH: env.PATH || env.Path }
  const npm = WIN && e.APPDATA ? join(e.APPDATA, 'npm') : ''
  const which = (n: string, more: string[] = []) => Bun.which(n, { PATH: [e.PATH, npm, ...more].filter(Boolean).join(WIN ? ';' : ':') })
  if (id === 'claude') return nativeBin(e.WAFFLES_CLAUDE !== undefined ? findClaude(e) : findClaude(e) || which('claude', [join(e.HOME, '.local', 'bin')]), 'claude')
  if (id === 'chatgpt') return nativeBin(e.WAFFLES_CODEX !== undefined ? findCodex(e) : findCodex(e) || which('codex'), 'codex')
  if (e.WAFFLES_OPENCODE !== undefined) return e.WAFFLES_OPENCODE || null
  return nativeBin(which('opencode', [join(e.HOME, '.opencode', 'bin')]), 'opencode')
}

// Claude Code inside WSL, for a Windows computer that has it only there: how to start it.
// wsl.exe hands arguments, stdin and the working folder across as they are; none of our environment goes with them.
export async function findWslClaude(env: Record<string, string>, run: Runner = spawnRunner): Promise<string[] | null> {
  const r = await run(['wsl.exe', '-e', 'bash', '-lc', 'command -v claude'], { env, timeoutMs: 25_000 })
  const path = r.code === 0 ? r.out.trim().split('\n').pop()!.trim() : ''
  // Not a Windows copy that WSL sees through /mnt.
  return /^\/(?!mnt\/)\S+$/.test(path) ? ['wsl.exe', '-e', path] : null
}
// The command that starts Claude Code: this computer's own, else WSL's.
export async function claudeCommand(src: Record<string, string | undefined> = process.env, run: Runner = spawnRunner): Promise<string[] | null> {
  const bin = findBin('claude', src)
  if (bin) return [bin]
  return WIN && src.WAFFLES_CLAUDE === undefined ? findWslClaude(turnEnv(src), run) : null
}
const inWsl = (cmd: string[]) => cmd[0] === 'wsl.exe'
async function wslPath(p: string, env: Record<string, string>): Promise<string> {
  const r = await spawnRunner(['wsl.exe', '-e', 'wslpath', '-a', p], { env, timeoutMs: 15_000 })
  if (r.code !== 0 || !r.out.trim()) throw new Error('WSL couldn’t reach Waffles’ files on this computer.')
  return r.out.trim()
}

const INSTALL: Record<EngineId, string> = {
  claude: WIN ? 'irm https://claude.ai/install.ps1 | iex' : 'curl -fsSL https://claude.ai/install.sh | bash',
  chatgpt: 'npm install -g @openai/codex',
  opencode: 'npm install -g opencode-ai',
}
export const SIGN_IN: Record<EngineId, string[]> = { claude: ['auth', 'login'], chatgpt: ['login'], opencode: ['auth', 'login'] }
const NAME: Record<EngineId, string> = { claude: 'Claude', chatgpt: 'ChatGPT', opencode: 'opencode' }
const DEFAULT_MODEL = { id: '', name: 'Default model' }

export async function detectEngines(o: { env?: Record<string, string | undefined>; run?: Runner; home: string }): Promise<EngineStatus[]> {
  const src = o.env || process.env
  const env = turnEnv(src)
  const run = o.run || spawnRunner
  const missing = (id: EngineId): EngineStatus => ({ id, name: NAME[id], state: 'missing', says: `${id === 'claude' ? 'Claude Code' : id === 'chatgpt' ? 'Codex' : 'The opencode command'} isn’t installed on this computer.`, models: [], install: INSTALL[id] })
  const claude = async (): Promise<EngineStatus> => {
    const cmd = await claudeCommand(src, run)
    if (!cmd) return missing('claude')
    const s = await detectClaude(cmd[0], env, (argv, x) => run([...cmd, ...argv.slice(1)], x))
    return {
      id: 'claude', name: NAME.claude, state: s.usable ? 'ready' : 'signin',
      says: s.usable ? s.says : `Sign in with your Claude account${inWsl(cmd) ? ', in the Claude Code you have in WSL' : ''}.`,
      models: [DEFAULT_MODEL, { id: 'opus', name: 'Opus' }, { id: 'sonnet', name: 'Sonnet' }, { id: 'haiku', name: 'Haiku' }],
    }
  }
  const chatgpt = async (): Promise<EngineStatus> => {
    const bin = findBin('chatgpt', src)
    if (!bin) return missing('chatgpt')
    const s = await detectCodex(bin, env, run)
    const cant = s.signedIn && CODEX_MUST_DISABLE.some((f) => !s.features?.includes(f))
    // The person's own AGENTS.md is no obstacle here (it is for the always-on agent): the answer is only for them.
    return { id: 'chatgpt', name: NAME.chatgpt, state: cant ? 'problem' : s.signedIn ? 'ready' : 'signin', says: cant ? 'This Codex is too old to run safely here. Update it, then check again.' : s.signedIn ? s.says : 'Sign in with your ChatGPT account.', models: [DEFAULT_MODEL] }
  }
  const opencode = async (): Promise<EngineStatus> => {
    const bin = findBin('opencode', src)
    if (!bin) return missing('opencode')
    const r = await run([bin, 'models'], { env: opencodeEnv(env, o.home), timeoutMs: 25_000 })
    const models = r.out.split(/\r?\n/).map((l) => l.trim()).filter((l) => /^[\w.-]+\/\S+$/.test(l)).map((id) => ({ id, name: id }))
    if (!models.length) return { id: 'opencode', name: NAME.opencode, state: 'signin', says: 'Add an AI provider to opencode.', models: [] }
    return { id: 'opencode', name: NAME.opencode, state: 'ready', says: 'Messages it reads go to the provider of the model you pick. Free models may keep or train on them.', models }
  }
  return Promise.all([claude(), chatgpt(), opencode()])
}

// ── running one ──

// opencode's settings for Ask: ours only. Its sign-ins are kept elsewhere (its data folder), so they still work.
export function opencodeEnv(env: Record<string, string>, wafflesHome: string, more: Record<string, unknown> = {}): Record<string, string> {
  const dir = join(wafflesHome, 'ask', 'opencode')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const kept = Object.fromEntries(Object.entries(env).filter(([k]) => !/^OPENCODE_(CONFIG|PERMISSION)/.test(k)))
  return { ...kept, XDG_CONFIG_HOME: dir, OPENCODE_DISABLE_PROJECT_CONFIG: '1', OPENCODE_DISABLE_CLAUDE_CODE: '1', OPENCODE_CONFIG_CONTENT: JSON.stringify({ share: 'disabled', autoupdate: false, permission: { '*': 'deny' }, ...more }) }
}

export function claudeAskArgs(bin: string, t: AskRun, mcpConfig: string): string[] {
  return [
    bin, '-p', // the prompt comes on stdin
    '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
    ...(t.model ? ['--model', t.model] : []),
    '--system-prompt', t.system,
    '--tools', '',
    '--strict-mcp-config', '--mcp-config', mcpConfig,
    '--allowedTools', ...t.tools.map(claudeToolName),
    '--permission-prompts', 'none', '--restricted', '--no-session-persistence', '--disable-slash-commands',
  ]
}
export function codexAskArgs(bin: string, t: AskRun, o: { work: string; features: readonly string[]; mcp: string[] }): string[] {
  const s = (v: string) => JSON.stringify(v)
  const list = (v: readonly string[]) => `[${v.map(s).join(', ')}]`
  const [cmd, ...args] = o.mcp
  const c = (k: string, v: string) => ['-c', `${k}=${v}`]
  const m = `mcp_servers.${MCP_SERVER}`
  return [
    bin, 'exec', '--json', '--ephemeral', '--skip-git-repo-check', '--ignore-user-config', '--ignore-rules', '-s', 'read-only', '-C', o.work,
    ...c('approval_policy', '"never"'), ...c('web_search', '"disabled"'), ...c('project_doc_max_bytes', '0'),
    ...c('include_environment_context', 'false'), ...c('include_apps_instructions', 'false'),
    ...c('memories.use_memories', 'false'), ...c('memories.generate_memories', 'false'), ...c('skills.bundled.enabled', 'false'),
    ...c('developer_instructions', s(t.system)),
    ...c(`${m}.command`, s(cmd)), ...c(`${m}.args`, list(args)), ...c(`${m}.env_vars`, list(['WAFFLES_HOME', 'WAFFLES_TURN', 'WAFFLES_API_BASE'])),
    ...c(`${m}.enabled_tools`, list(t.tools)), ...c(`${m}.default_tools_approval_mode`, '"approve"'), ...c(`${m}.startup_timeout_sec`, '20'),
    ...CODEX_DISABLE.filter((f) => o.features.includes(f)).flatMap((f) => ['--disable', f]),
    ...(t.model ? ['-m', t.model] : []),
    '-',
  ]
}

const tool = (n: unknown) => String(n || '').replace(/^mcp__waffles__|^waffles_/, '')
// One line of a CLI's output, as events. Unknown lines say nothing.
export function readLine(id: EngineId, line: string): AskEvent[] {
  let e: any
  try { e = JSON.parse(line) } catch { return [] }
  if (id === 'claude') {
    const s = e?.type === 'stream_event' ? e.event : null
    if (s?.type === 'content_block_delta' && s.delta?.type === 'text_delta') return [{ delta: String(s.delta.text || '') }]
    if (s?.type === 'content_block_start' && s.content_block?.type === 'tool_use') return [{ tool: tool(s.content_block.name) }]
    if (e?.type === 'result') return e.is_error ? [{ error: String(e.result || e.errors?.[0] || 'Claude stopped with an error.') }] : [{ text: String(e.result || '') }]
  } else if (id === 'chatgpt') {
    if (e?.type === 'item.started' && e.item?.type === 'mcp_tool_call') return [{ tool: tool(e.item.tool) }]
    if (e?.type === 'item.completed' && e.item?.type === 'agent_message') return [{ text: String(e.item.text || '') }]
    if (e?.type === 'turn.failed') return [{ error: String(e.error?.message || 'ChatGPT stopped with an error.') }]
  } else {
    const out: AskEvent[] = e?.sessionID ? [{ session: String(e.sessionID) }] : []
    if (e?.type === 'text') out.push({ text: String(e.part?.text || '') })
    if (e?.type === 'tool_use') out.push({ tool: tool(e.part?.tool) })
    if (e?.type === 'error') out.push({ error: String(e.error?.data?.message || e.error?.message || e.error?.name || 'opencode stopped with an error.') })
    return out
  }
  return []
}

// Signing in happens in the CLI itself: a console window on Windows, else the person runs the line.
export async function openSignIn(id: EngineId) {
  const one = findBin(id)
  const start = id === 'claude' ? await claudeCommand() : one ? [one] : null
  if (!start) throw new Error(`${NAME[id]} isn’t installed on this computer.`)
  const [bin, ...first] = start
  if (!WIN) throw new Error(`In Terminal, run: ${id === 'chatgpt' ? 'codex' : id} ${SIGN_IN[id].join(' ')}`)
  const q = (s: string) => `'${s.replace(/'/g, "''")}'`
  const r = await spawnRunner(['powershell.exe', '-NoProfile', '-Command', `Start-Process -FilePath ${q(bin)} -ArgumentList ${[...first, ...SIGN_IN[id]].map(q).join(',')}`], { env: turnEnv(), timeoutMs: 15_000 })
  if (r.code !== 0) throw new Error('The sign-in window didn’t open.')
}

// opencode tries again by itself, for ever and without a word on stdout, when a provider turns it
// away; its log says why. These don't get better by waiting.
export function opencodeGaveUp(log: string): string | null {
  const m = log.match(/AI_APICallError: ([^"\n]*)/)
  return m && /limit reached|quota|credit|billing|payment|unauthori|api key|forbidden|not found/i.test(m[1]) ? m[1].replace(/\s*https?:\S+/g, '').trim().slice(0, 300) : null
}

export type AskEngine = (id: EngineId, t: AskRun, on: (e: AskEvent) => void) => Promise<void>

export const runEngine: AskEngine = async (id, t, on) => {
  const start = id === 'claude' ? await claudeCommand() : [findBin(id)].filter((b) => b !== null)
  if (!start?.length) throw new Error(`${NAME[id]} isn’t installed on this computer.`)
  if (t.signal.aborted) return
  const [bin, ...first] = start
  const dir = join(t.home, 'ask')
  const work = join(dir, 'work') // an empty folder: nothing to read
  mkdirSync(work, { recursive: true, mode: 0o700 })
  const [cmd, ...args] = agentMcpCommand()
  const turn = { WAFFLES_HOME: t.home, WAFFLES_TURN: t.token, WAFFLES_API_BASE: t.apiBase }
  const cfg = join(dir, `turn-${t.token.slice(0, 10)}.json`)
  let env = turnEnv()
  let argv: string[]
  if (id === 'claude') {
    // From WSL, Claude starts Waffles' Windows program; WSLENV names what of its environment goes back across.
    const wsl = inWsl(start)
    const [command, cfgPath] = wsl ? await Promise.all([wslPath(cmd, env), wslPath(cfg, env)]) : [cmd, cfg]
    writeFileSync(cfg, JSON.stringify({ mcpServers: { [MCP_SERVER]: { command, args, env: wsl ? { ...turn, WSLENV: Object.keys(turn).join(':') } : turn } } }), { mode: 0o600 })
    argv = [bin, ...first, ...claudeAskArgs(bin, t, cfgPath).slice(1)]
  } else if (id === 'chatgpt') {
    const { features = [] } = await detectCodex(bin, env)
    if (CODEX_MUST_DISABLE.some((f) => !features.includes(f))) throw new Error('This Codex is too old to run safely here. Update it, then try again.')
    argv = codexAskArgs(bin, t, { work, features, mcp: [cmd, ...args] })
    env = { ...env, ...turn }
  } else {
    env = opencodeEnv(env, t.home, {
      permission: { '*': 'deny', [`${MCP_SERVER}_*`]: 'allow' },
      agent: { ask: { mode: 'primary', prompt: t.system } },
      mcp: { [MCP_SERVER]: { type: 'local', command: [cmd, ...args], environment: turn, enabled: true } },
    })
    argv = [bin, 'run', '--format', 'json', '--pure', '--print-logs', '--log-level', 'ERROR', '--agent', 'ask', '--title', 'Waffles', ...(t.model ? ['-m', t.model] : [])]
  }
  let session = ''
  try {
    const p = Bun.spawn(argv, { cwd: work, env, stdin: new Blob([t.prompt]), stdout: 'pipe', stderr: 'pipe', windowsHide: true })
    const kill = () => { try { p.kill() } catch {} }
    t.signal.addEventListener('abort', kill)
    if (t.signal.aborted) kill()
    let failed = ''
    const stderr = (async () => {
      let all = ''
      const d = new TextDecoder()
      for await (const c of p.stderr) {
        all = (all + d.decode(c, { stream: true })).slice(-20_000)
        const why = id === 'opencode' && !failed ? opencodeGaveUp(all) : null
        if (why) { failed = why; kill() }
      }
      return all
    })()
    let said = false
    const take = (line: string) => {
      for (const e of readLine(id, line)) {
        if ('session' in e) { session = e.session; continue }
        if ('error' in e) { failed ||= e.error; continue }
        if ('text' in e || 'delta' in e) said = true
        on(e)
      }
    }
    let rest = ''
    const dec = new TextDecoder()
    for await (const chunk of p.stdout) {
      const lines = (rest + dec.decode(chunk, { stream: true })).split('\n')
      rest = lines.pop()!
      lines.forEach(take)
    }
    if (rest) take(rest)
    await p.exited
    t.signal.removeEventListener('abort', kill)
    if (t.signal.aborted) return
    if (failed || (p.exitCode !== 0 && !said)) throw new Error((failed || (await stderr).trim().split('\n').pop() || `${NAME[id]} stopped (${p.exitCode}).`).slice(0, 400))
  } finally {
    rmSync(cfg, { force: true })
    // opencode has no switch to not keep a session, so ours is deleted.
    if (id === 'opencode' && session) await spawnRunner([bin, 'session', 'delete', session], { env, timeoutMs: 15_000 })
  }
}
