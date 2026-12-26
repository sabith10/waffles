// Adding Waffles to the AI apps on this computer, in one press (the Windows
// setup's last page, ui/src/setup.js): nobody edits a config file or
// opens a terminal. Each app gets one entry, `waffles`, that runs `waffles mcp`.
//
//   Claude Desktop  claude_desktop_config.json. Which file it reads depends on how it was
//                   installed: %APPDATA%\Claude, the Store package's own copy of that folder, or
//                   (newer packages) %LOCALAPPDATA%\Claude-Data\<package>. Every one that exists gets it.
//   Claude Code     `claude mcp add`: it rewrites ~/.claude.json while it runs, so we don't.
//   Codex           ~/.codex/config.toml, which its CLI, editor extension and desktop app share.
//
// A file we can't read as what it should be is left alone, and the error says so.

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { spawnRunner, type Runner } from './agent/detect'

export type AiApp = 'claude-desktop' | 'claude-code' | 'codex'
export const AI_APPS: AiApp[] = ['claude-desktop', 'claude-code', 'codex']
export type AiAppStatus = { app: AiApp; found: boolean; connected: boolean }
export type AiEnv = { home: string; exe: string; env: Record<string, string | undefined>; run?: Runner }

type Json = Record<string, any>
const isObject = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v)
const dirs = (p: string) => { try { return readdirSync(p, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name) } catch { return [] } }
const readJson = (file: string): Json => {
  const text = readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
  if (!text.trim()) return {}
  const j = JSON.parse(text)
  if (!isObject(j)) throw new Error('not an object')
  return j
}
function write(file: string, text: string) {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.waffles-tmp`
  writeFileSync(tmp, text)
  renameSync(tmp, file)
}
const samePath = (a: unknown, b: string) => typeof a === 'string' && a.replaceAll('/', '\\').toLowerCase() === b.replaceAll('/', '\\').toLowerCase()

// ── Claude Desktop ──
export function claudeDesktopFiles({ home, env }: AiEnv): string[] {
  const local = env.LOCALAPPDATA || join(home, 'AppData', 'Local')
  const roaming = env.APPDATA || join(home, 'AppData', 'Roaming')
  const pkg = /^(AnthropicPBC\.)?Claude_/i
  return [
    ...dirs(join(local, 'Claude-Data')).filter((d) => pkg.test(d)).map((d) => join(local, 'Claude-Data', d)),
    ...dirs(join(local, 'Packages')).filter((d) => pkg.test(d)).map((d) => join(local, 'Packages', d, 'LocalCache', 'Roaming', 'Claude')),
    join(roaming, 'Claude'),
  ].filter((d) => existsSync(d)).map((d) => join(d, 'claude_desktop_config.json'))
}
const hasEntry = (file: string, exe: string) => {
  try { return samePath(readJson(file).mcpServers?.waffles?.command, exe) } catch { return false }
}
function addToClaudeDesktop(file: string, exe: string) {
  let j: Json
  try { j = existsSync(file) ? readJson(file) : {} } catch { throw new Error(`Claude’s settings file can’t be read, so Waffles left it alone: ${file}`) }
  if (j.mcpServers !== undefined && !isObject(j.mcpServers)) throw new Error(`Claude’s settings file isn’t what Waffles expects, so it was left alone: ${file}`)
  j.mcpServers = { ...j.mcpServers, waffles: { command: exe, args: ['mcp'] } }
  write(file, JSON.stringify(j, null, 2) + '\n')
}

// ── Claude Code ──
function claudeBin({ home, env }: AiEnv): string | null {
  for (const p of [join(home, '.local', 'bin', 'claude.exe'), env.APPDATA && join(env.APPDATA, 'npm', 'claude.cmd')]) if (p && existsSync(p)) return p
  return Bun.which('claude', { PATH: env.PATH || env.Path || '' })
}
const claudeCodeFile = ({ home, env }: AiEnv) => join(env.CLAUDE_CONFIG_DIR || home, '.claude.json')

// ── Codex ──
const codexDir = ({ home, env }: AiEnv) => env.CODEX_HOME || join(home, '.codex')
const codexFound = (o: AiEnv) => existsSync(codexDir(o)) || !!Bun.which('codex', { PATH: o.env.PATH || o.env.Path || '' })
function codexConfig(o: AiEnv): { file: string; text: string; servers: Json | undefined } {
  const file = join(codexDir(o), 'config.toml')
  const text = existsSync(file) ? readFileSync(file, 'utf8').replace(/^\uFEFF/, '') : ''
  return { file, text, servers: (Bun.TOML.parse(text) as Json).mcp_servers }
}
function addToCodex(o: AiEnv) {
  const cannot = () => new Error('Codex’s settings file can’t be read, so Waffles left it alone: ' + join(codexDir(o), 'config.toml'))
  let c: ReturnType<typeof codexConfig>
  try { c = codexConfig(o) } catch { throw cannot() }
  // `mcp_servers = { … }` can't take another table after it (Codex would refuse the whole file; Bun's parser wouldn't notice).
  if (/^\s*mcp_servers\s*=/m.test(c.text)) throw cannot()
  // An older entry of ours goes first (its own table only), the rest of the file stays as it is.
  let ours = false
  const kept = c.text.split('\n').filter((l) => {
    if (/^\s*\[/.test(l)) ours = /^\s*\[\s*mcp_servers\s*\.\s*("waffles"|'waffles'|waffles)\s*\]/.test(l)
    return !ours
  }).join('\n').trimEnd()
  const next = `${kept ? kept + '\n\n' : ''}[mcp_servers.waffles]\ncommand = ${JSON.stringify(o.exe)}\nargs = ["mcp"]\n`
  // Checked before it is written: the new file has our entry, and every other one it had.
  try {
    const now = (Bun.TOML.parse(next) as Json).mcp_servers
    if (now?.waffles?.command !== o.exe || Object.keys(c.servers ?? {}).some((k) => !(k in now))) throw 0
  } catch { throw cannot() }
  write(c.file, next)
}

export function aiAppsStatus(o: AiEnv): AiAppStatus[] {
  const desktop = claudeDesktopFiles(o)
  let codex = false
  try { codex = samePath(codexConfig(o).servers?.waffles?.command, o.exe) } catch {}
  return [
    { app: 'claude-desktop', found: desktop.length > 0, connected: desktop.length > 0 && desktop.every((f) => hasEntry(f, o.exe)) },
    { app: 'claude-code', found: !!claudeBin(o), connected: hasEntry(claudeCodeFile(o), o.exe) },
    { app: 'codex', found: codexFound(o), connected: codex },
  ]
}

export async function connectAiApp(app: AiApp, o: AiEnv): Promise<AiAppStatus> {
  const before = aiAppsStatus(o).find((a) => a.app === app)!
  if (before.connected) return before
  if (!before.found) throw new Error('It isn’t on this computer yet. Install it, open it once, then try again.')
  if (app === 'claude-desktop') for (const f of claudeDesktopFiles(o)) addToClaudeDesktop(f, o.exe)
  else if (app === 'codex') addToCodex(o)
  else {
    const run = o.run ?? spawnRunner, bin = claudeBin(o)!
    const env = Object.fromEntries(Object.entries(o.env).filter(([, v]) => v !== undefined)) as Record<string, string>
    // An entry for a Waffles that was somewhere else: `add` refuses to replace it.
    await run([bin, 'mcp', 'remove', '-s', 'user', 'waffles'], { env, timeoutMs: 30_000 })
    const r = await run([bin, 'mcp', 'add', '-s', 'user', 'waffles', '--', o.exe, 'mcp'], { env, timeoutMs: 30_000 })
    if (r.code !== 0) throw new Error('Claude Code didn’t take it. Open Claude Code once, then try again.')
  }
  const after = aiAppsStatus(o).find((a) => a.app === app)!
  if (!after.connected) throw new Error('That didn’t take. Try again.')
  return after
}
