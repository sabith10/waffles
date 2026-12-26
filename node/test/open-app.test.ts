// Opening your chats brings the Waffles app forward: `waffles open`, and
// waffles_panel in an app that draws no panel. Never the real app: a script
// stands in for /usr/bin/open (WAFFLES_MAC_OPEN) and writes down what it got.
import { describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/client'
import { InMemoryTransport } from '@modelcontextprotocol/server'
import { APP_EXECUTABLE } from '../src/identity'
import { createMcpServer } from '../src/mcp'
import { installedApp } from '../src/show-app'

function world() {
  const dir = mkdtempSync(join(tmpdir(), 'waffles-open-'))
  const bundle = join(dir, 'Waffles.app')
  mkdirSync(join(bundle, 'Contents', 'MacOS'), { recursive: true })
  writeFileSync(join(bundle, 'Contents', 'MacOS', APP_EXECUTABLE), '#!/bin/sh\nexit 1\n')
  const got = join(dir, 'opened')
  const opener = join(dir, 'open')
  writeFileSync(opener, `#!/bin/sh\necho "$@" >> "${got}"\n`)
  chmodSync(opener, 0o755)
  const run = (args: string[], env: Record<string, string> = {}) => Bun.spawnSync([process.execPath, join(import.meta.dir, '..', 'src', 'cli.ts'), 'open', ...args], {
    env: { ...(process.env as Record<string, string>), HOME: dir, WAFFLES_HOME: join(dir, '.waffles'), WAFFLES_PORT: '1', WAFFLES_MAC_APP: bundle, WAFFLES_MAC_OPEN: opener, ...env },
  }).stdout.toString()
  return { dir, bundle, run, opened: () => (existsSync(got) ? readFileSync(got, 'utf8').trim() : '') }
}

describe.skipIf(process.platform !== 'darwin')('waffles open', () => {
  test('brings the app forward', () => {
    const w = world()
    expect(w.run([])).toContain('Opened Waffles.')
    expect(w.opened()).toBe(`-a ${w.bundle}`)
  })
  test('--browser, another home or no app leaves the app alone', () => {
    const w = world()
    w.run(['--browser'])
    w.run([], { WAFFLES_HOME: join(w.dir, 'other') })
    w.run([], { WAFFLES_MAC_APP: 'none' })
    expect(w.opened()).toBe('')
  })
})

describe('the app on Windows and Linux', () => {
  const home = () => { const h = mkdtempSync(join(tmpdir(), 'waffles-open-')); mkdirSync(join(h, 'bin')); return h }
  test('is found in this home, and only where there is a screen', () => {
    const h = home()
    const linux = { platform: 'linux', env: { WAYLAND_DISPLAY: 'wayland-0' } }
    const windows = { platform: 'win32', env: {}, execPath: join(h, 'elsewhere', 'bun.exe') }
    expect(installedApp(h, linux)).toBeNull()
    expect(installedApp(h, windows)).toBeNull()
    writeFileSync(join(h, 'bin', 'waffles-app'), '')
    writeFileSync(join(h, 'bin', 'WafflesApp.exe'), '')
    expect(installedApp(h, linux)).toBe(join(h, 'bin', 'waffles-app'))
    expect(installedApp(h, { platform: 'linux', env: {} })).toBeNull() // over SSH
    expect(installedApp(h, windows)).toBe(join(h, 'bin', 'WafflesApp.exe'))
  })
  test.skipIf(process.platform !== 'linux')('waffles open starts it for this home; a failed start or --browser does not count', () => {
    const h = home()
    const app = join(h, 'bin', 'waffles-app')
    const got = join(h, 'opened')
    const install = (code: number) => { writeFileSync(app, `#!/bin/sh\necho "$WAFFLES_HOME" >> "${got}"\nexit ${code}\n`); chmodSync(app, 0o755) }
    const run = (...args: string[]) => Bun.spawnSync([process.execPath, join(import.meta.dir, '..', 'src', 'cli.ts'), 'open', ...args], {
      env: { ...(process.env as Record<string, string>), HOME: h, WAFFLES_HOME: h, WAFFLES_PORT: '1', DISPLAY: ':99' },
    }).stdout.toString()
    install(0)
    expect(run('--browser')).not.toContain('Opened Waffles.')
    expect(existsSync(got)).toBe(false)
    expect(run()).toContain('Opened Waffles.')
    expect(readFileSync(got, 'utf8').trim()).toBe(h)
    install(1)
    expect(run()).not.toContain('Opened Waffles.')
  })
})

describe('waffles_panel', () => {
  async function panel(name: string, found: boolean) {
    let shows = 0
    const server = createMcpServer({ call: (async () => ({})) as any, home: '/nonexistent', origin: 'http://localhost:1', showApp: () => { shows++; return found } })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await server.connect(a)
    const client = new Client({ name, version: 'test' })
    await client.connect(b)
    const r: any = await client.callTool({ name: 'waffles_panel', arguments: {} })
    return { shows, ...JSON.parse(r.content[0].text) }
  }
  test('brings the app forward where no panel is drawn, and says so if it could not', async () => {
    expect(await panel('claude-code', true)).toMatchObject({ shows: 1, shown: true, note: expect.stringContaining('its own window') })
    expect(await panel('claude-code', false)).toMatchObject({ shows: 1, shown: false })
  })
  test('draws the panel where it can, without touching the app', async () => {
    expect(await panel('claude-ai', true)).toMatchObject({ shows: 0, shown: true, note: expect.stringContaining('panel is open') })
  })
})
