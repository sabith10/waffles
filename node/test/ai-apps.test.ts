// One press adds Waffles to an AI app (src/ai-apps.ts), against made-up Windows folders in a temporary home.
import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { aiAppsStatus, claudeDesktopFiles, connectAiApp, type AiEnv } from '../src/ai-apps'

const exe = 'C:\\Users\\Ann O\'Neil\\.waffles\\bin\\waffles.exe'
function pc(): AiEnv {
  const home = mkdtempSync(join(tmpdir(), 'waffles-ai-'))
  return { home, exe, env: { LOCALAPPDATA: join(home, 'AppData/Local'), APPDATA: join(home, 'AppData/Roaming'), PATH: '' } }
}
const put = (file: string, text: string) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text) }
const of = (o: AiEnv, app: string) => aiAppsStatus(o).find((a) => a.app === app)!

test('nothing installed: nothing found, and connecting says so without writing anything', async () => {
  const o = pc()
  expect(aiAppsStatus(o).every((a) => !a.found && !a.connected)).toBe(true)
  for (const app of ['claude-desktop', 'claude-code', 'codex'] as const) await expect(connectAiApp(app, o)).rejects.toThrow('isn’t on this computer')
  expect(existsSync(join(o.home, '.codex'))).toBe(false)
  expect(existsSync(join(o.home, 'AppData'))).toBe(false)
})

test('Claude Desktop: every place it may read from gets the entry, and what was there stays', async () => {
  const o = pc()
  const roaming = join(o.env.APPDATA!, 'Claude', 'claude_desktop_config.json')
  const store = join(o.env.LOCALAPPDATA!, 'Packages', 'Claude_abc123', 'LocalCache', 'Roaming', 'Claude')
  const newer = join(o.env.LOCALAPPDATA!, 'Claude-Data', 'claude_abc123')
  put(roaming, '\uFEFF{"theme":"dark","mcpServers":{"notes":{"command":"notes.exe"}}}')
  mkdirSync(store, { recursive: true }); mkdirSync(newer, { recursive: true })
  mkdirSync(join(o.env.LOCALAPPDATA!, 'Packages', 'Other_1', 'LocalCache', 'Roaming', 'Claude'), { recursive: true })
  expect(claudeDesktopFiles(o)).toHaveLength(3)
  expect(of(o, 'claude-desktop')).toMatchObject({ found: true, connected: false })
  expect(await connectAiApp('claude-desktop', o)).toMatchObject({ connected: true })
  const j = JSON.parse(readFileSync(roaming, 'utf8'))
  expect(j).toEqual({ theme: 'dark', mcpServers: { notes: { command: 'notes.exe' }, waffles: { command: exe, args: ['mcp'] } } })
  for (const d of [store, newer]) expect(JSON.parse(readFileSync(join(d, 'claude_desktop_config.json'), 'utf8')).mcpServers.waffles.command).toBe(exe)
})

test('Claude Desktop: a broken settings file is left as it was', async () => {
  const o = pc()
  const f = join(o.env.APPDATA!, 'Claude', 'claude_desktop_config.json')
  for (const text of ['{ "mcpServers": {', '[]', '{"mcpServers":[]}']) {
    put(f, text)
    await expect(connectAiApp('claude-desktop', o)).rejects.toThrow('left')
    expect(readFileSync(f, 'utf8')).toBe(text)
  }
})

test('Codex: the entry is added after what is there, once, and an old one is replaced', async () => {
  const o = pc()
  const f = join(o.home, '.codex', 'config.toml')
  const mine = '# mine\nmodel = "x"\n\n[mcp_servers.docs]\ncommand = "docs"\nargs = [\n  "-y",\n]\n'
  put(f, mine + '\n[mcp_servers.waffles]\ncommand = "old.exe"\n\n[tui]\nnotifications = true\n')
  expect(of(o, 'codex')).toMatchObject({ found: true, connected: false })
  await connectAiApp('codex', o)
  await connectAiApp('codex', o)
  const text = readFileSync(f, 'utf8')
  expect(text.startsWith(mine)).toBe(true)
  expect(text.match(/\[mcp_servers\.waffles\]/g)).toHaveLength(1)
  expect(Bun.TOML.parse(text)).toEqual({ model: 'x', mcp_servers: { docs: { command: 'docs', args: ['-y'] }, waffles: { command: exe, args: ['mcp'] } }, tui: { notifications: true } })
})

test('Codex: a first config file, and one we must not touch', async () => {
  const o = pc()
  mkdirSync(join(o.home, '.codex'))
  expect(await connectAiApp('codex', o)).toMatchObject({ connected: true })
  const f = join(o.home, '.codex', 'config.toml')
  for (const text of ['mcp_servers = { docs = { command = "docs" } }\n', 'model = \n']) {
    put(f, text)
    await expect(connectAiApp('codex', o)).rejects.toThrow('left it alone')
    expect(readFileSync(f, 'utf8')).toBe(text)
  }
})

test('Claude Code: through its own command, with the path whole', async () => {
  const o = pc()
  put(join(o.home, '.local/bin/claude.exe'), 'x')
  const ran: string[][] = []
  o.run = async (argv) => {
    ran.push(argv.slice(1))
    if (argv[2] === 'add') put(join(o.home, '.claude.json'), JSON.stringify({ mcpServers: { waffles: { command: argv.at(-2), args: ['mcp'] } } }))
    return { code: 0, out: '', err: '' }
  }
  expect(await connectAiApp('claude-code', o)).toMatchObject({ connected: true })
  expect(ran.at(-1)).toEqual(['mcp', 'add', '-s', 'user', 'waffles', '--', exe, 'mcp'])
  o.exe = 'D:\\else\\waffles.exe'
  o.run = async () => ({ code: 1, out: '', err: 'no' })
  await expect(connectAiApp('claude-code', o)).rejects.toThrow('Claude Code didn’t take it')
})
