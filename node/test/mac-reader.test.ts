// One reader of other apps' data on a Mac (src/mac.ts): only Waffles.app's
// node reads WhatsApp's files. `waffles mcp` with the app installed only ever
// proxies, starting the app when it isn't running; it never runs the node
// itself. Nothing here starts the real app or reads the real WhatsApp: the
// "app" is test/fake-app-node.ts, started through WAFFLES_MAC_APP_START.

import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { claimApi } from '../src/api'
import { createBridges } from '../src/bridges'
import { WhatsAppLocalBridge } from '../src/bridges/whatsapp-local'
import { APP_DOWN, openBackend } from '../src/mcp'
import { findMacApp, macosMajor, otherAppsBlock, type MacApp } from '../src/mac'
import { localToken, saveApiPort } from '../src/paths'
import { APP_EXECUTABLE } from '../src/identity'
import { fakeWhatsApp } from './fake-wa-local'

const CLI = join(import.meta.dir, '..', 'src', 'cli.ts')
const FAKE_APP = `"${process.execPath}" "${join(import.meta.dir, 'fake-app-node.ts')}"`
const cleanups: (() => unknown)[] = []
afterAll(async () => { for (const c of cleanups.reverse()) await c() })

const home = (label = 'mac') => mkdtempSync(join(tmpdir(), `waffles-${label}-`))
const freePort = () => { const s = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response() }); const p = s.port!; s.stop(true); return p }
// A folder that looks like Waffles.app to findMacApp (it is never started).
function fakeBundle() {
  const b = join(home('bundle'), 'Waffles.app')
  mkdirSync(join(b, 'Contents', 'MacOS'), { recursive: true })
  writeFileSync(join(b, 'Contents', 'MacOS', APP_EXECUTABLE), '#!/bin/sh\nexit 1\n')
  chmodSync(join(b, 'Contents', 'MacOS', APP_EXECUTABLE), 0o755)
  return b
}
const starts = (h: string) => (existsSync(join(h, 'fake-app-starts')) ? readFileSync(join(h, 'fake-app-starts'), 'utf8').trim().split('\n').filter(Boolean).length : 0)
// A node started in this home would have opened its store here.
const ranANode = (h: string) => existsSync(join(h, 'node.db'))

// Run the fake app for `h` (as launchMacApp would), via the env it reads.
function withEnv<T>(vars: Record<string, string | undefined>, fn: () => T): T {
  const old: Record<string, string | undefined> = {}
  for (const k of Object.keys(vars)) { old[k] = process.env[k]; if (vars[k] === undefined) delete process.env[k]; else process.env[k] = vars[k] }
  const restore = () => { for (const k of Object.keys(old)) { if (old[k] === undefined) delete process.env[k]; else process.env[k] = old[k] } }
  try {
    const r = fn()
    if (r instanceof Promise) return r.finally(restore) as T
    restore()
    return r
  } catch (e) { restore(); throw e }
}

describe('who may read other apps\' data', () => {
  test('on a Mac only the app\'s node, or a folder given on purpose', () => {
    const mac = (env: Record<string, string>) => otherAppsBlock({ platform: 'darwin', env })
    expect(mac({})?.code).toBe('wa_needs_app')
    expect(mac({})?.message).toContain('/add')
    expect(mac({ WAFFLES_APP: '/Applications/Waffles.app' })).toBeNull()
    expect(mac({ WAFFLES_WA_DIR: '/tmp/fixture' })).toBeNull()
    expect(otherAppsBlock({ platform: 'darwin', env: {}, explicitDir: true })).toBeNull()
    expect(mac({ WAFFLES_READ_OTHER_APPS: '1' })).toBeNull()
    // The app holds its node back until the person has chosen (Permissions.swift).
    expect(mac({ WAFFLES_APP: '/Applications/Waffles.app', WAFFLES_WA_HOLD: '1' })?.code).toBe('wa_needs_access')
    // Not a Mac: no such protection, nothing to gate.
    expect(otherAppsBlock({ platform: 'linux', env: {} })).toBeNull()
  })

  test('macOS versions from the Darwin release', () => {
    expect(macosMajor('21.6.0', 'darwin')).toBe(12)
    expect(macosMajor('23.4.0', 'darwin')).toBe(14)
    expect(macosMajor('24.1.0', 'darwin')).toBe(15)
    expect(macosMajor('25.6.0', 'darwin')).toBe(26)
    expect(macosMajor('26.0.0', 'darwin')).toBe(27)
    expect(macosMajor('6.8.0', 'linux')).toBeNull()
  })

  test('a blocked WhatsApp bridge never reads, links, imports or remembers "off"', async () => {
    const h = home('blocked')
    const wa = fakeWhatsApp(join(h, 'wa')) // readable data right there: still not read
    const b = new WhatsAppLocalBridge({ home: h, dataDir: wa.dir, account: { jid: '440000000001@s.whatsapp.net' }, pollMs: 10, blocked: { code: 'wa_needs_app', message: 'needs the app' } })
    const got: unknown[] = []
    b.onBatch(() => { got.push(1); return true })
    b.start()
    await Bun.sleep(80)
    expect(b.current()).toMatchObject({ status: 'unlinked', problem: 'wa_needs_app', available: false })
    await expect(b.link()).rejects.toThrow('needs the app')
    await expect(b.reimport()).rejects.toThrow('needs the app')
    await expect(b.unlink()).rejects.toThrow('needs the app')
    expect(got).toHaveLength(0)
    expect(existsSync(join(h, 'bridges', 'whatsapp-local', 'state.json'))).toBe(false)
    await b.stop()
  })

  test.skipIf(process.platform !== 'darwin')('a node that isn\'t the app\'s gets a blocked bridge on a Mac', () => {
    withEnv({ WAFFLES_WA_DIR: undefined, WAFFLES_APP: undefined, WAFFLES_READ_OTHER_APPS: undefined }, () => {
      const b = createBridges({ home: home('gate'), whatsapp: { mode: 'local' } }).get('whatsapp')!
      // current() of a blocked bridge looks at nothing on disk.
      expect(b.current!()).toMatchObject({ status: 'unlinked', problem: 'wa_needs_app', available: false })
    })
  })
})

describe('finding Waffles.app', () => {
  test('WAFFLES_MAC_APP names it, or none', () => {
    const b = fakeBundle()
    expect(findMacApp(home(), { platform: 'darwin', env: { WAFFLES_MAC_APP: b } })).toMatchObject({ bundle: b, executable: join(b, 'Contents', 'MacOS', APP_EXECUTABLE), agent: null })
    expect(findMacApp(home(), { platform: 'darwin', env: { WAFFLES_MAC_APP: 'none' } })).toBeNull()
    expect(findMacApp(home(), { platform: 'darwin', env: { WAFFLES_MAC_APP: join(home(), 'missing.app') } })).toBeNull()
    expect(findMacApp(home(), { platform: 'linux', env: { WAFFLES_MAC_APP: b } })).toBeNull()
  })
})

// These start processes the Mac way (/bin/sleep, a fake Waffles.app): not on Windows, which has no Waffles.app.
describe.skipIf(process.platform === 'win32')('waffles mcp with Waffles.app: proxy only', () => {
  const log = () => {}
  const app: MacApp = { bundle: '/nowhere/Waffles.app', executable: `/nowhere/Waffles.app/Contents/MacOS/${APP_EXECUTABLE}`, agent: null }
  let saved: string | undefined
  afterEach(() => { if (saved === undefined) delete process.env.WAFFLES_PORT; else process.env.WAFFLES_PORT = saved })
  const usePort = () => { saved = process.env.WAFFLES_PORT; const p = freePort(); process.env.WAFFLES_PORT = String(p); return p }

  function fakeLaunch(h: string, env: Record<string, string> = {}) {
    let n = 0
    const launch = () => {
      n++
      const p = Bun.spawn([process.execPath, join(import.meta.dir, 'fake-app-node.ts')], { env: { ...process.env, WAFFLES_HOME: h, ...env }, stdio: ['ignore', 'ignore', 'inherit'] })
      cleanups.push(() => p.kill())
      return true
    }
    return { launch, count: () => n }
  }

  test('starts the app and proxies to its node; never runs one itself', async () => {
    const h = home('app-start')
    usePort()
    const f = fakeLaunch(h, { FAKE_APP_DELAY_MS: '300' })
    const b = await openBackend({ home: h, log, findApp: () => app, launchApp: f.launch, appWaitMs: 8000 })
    expect(b.mode).toBe('app')
    expect(await b.call('status')).toMatchObject({ fromApp: true, method: 'status' })
    expect(await b.call('inbox')).toMatchObject({ fromApp: true, method: 'inbox' })
    expect(f.count()).toBe(1)
    expect(ranANode(h)).toBe(false)
  }, 15000)

  test('the app already running: plain proxy, nothing started', async () => {
    const h = home('app-up')
    const port = usePort()
    const p = Bun.spawn([process.execPath, join(import.meta.dir, 'fake-app-node.ts')], { env: { ...process.env, WAFFLES_HOME: h, FAKE_APP_PORT: String(port) }, stdio: ['ignore', 'ignore', 'inherit'] })
    cleanups.push(() => p.kill())
    for (let i = 0; i < 80 && !existsSync(join(h, 'api.json')); i++) await Bun.sleep(50)
    let launched = 0
    const b = await openBackend({ home: h, log, findApp: () => app, launchApp: () => { launched++; return true } })
    expect(b.mode).toBe('proxy')
    expect(await b.call('status')).toMatchObject({ fromApp: true })
    expect(launched).toBe(0)
  }, 15000)

  test('the app never comes up: a clear error, no node here, no launch storm', async () => {
    const h = home('app-down')
    usePort()
    let launched = 0
    const b = await openBackend({ home: h, log, findApp: () => app, launchApp: () => { launched++; return true }, appWaitMs: 500 })
    expect(b.mode).toBe('app')
    const e = await b.call('inbox').catch((x) => x)
    expect(e.code).toBe('node_down')
    expect(e.message).toBe(APP_DOWN)
    await b.call('inbox').catch(() => {})
    expect(launched).toBe(1) // asked again only after a pause
    expect(ranANode(h)).toBe(false)
    expect(existsSync(join(h, 'api.json'))).toBe(false) // never claimed the local API
  }, 15000)

  test('without the app it starts the login service before being the node', async () => {
    const h = home('svc')
    usePort()
    const f = fakeLaunch(h)
    const b = await openBackend({ home: h, log, findApp: () => null, startService: f.launch })
    expect(b.mode).toBe('proxy')
    expect(await b.call('status')).toMatchObject({ fromApp: true })
    expect(ranANode(h)).toBe(false)
  }, 15000)

  test.skipIf(process.platform !== 'darwin')('over stdio, as Claude runs it: tools answer from the app\'s node', async () => {
    const h = home('stdio')
    const port = freePort()
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [CLI, 'mcp'],
      env: { ...(process.env as Record<string, string>), WAFFLES_HOME: h, WAFFLES_PORT: String(port), WAFFLES_NO_BROWSER: '1', WAFFLES_MAC_APP: fakeBundle(), WAFFLES_MAC_APP_START: FAKE_APP },
      stderr: 'pipe',
    })
    let stderr = ''
    transport.stderr?.on('data', (d: Buffer) => { stderr += d.toString() })
    const client = new Client({ name: 'claude-ai', version: 'test' })
    await client.connect(transport)
    cleanups.push(() => client.close().catch(() => {}))
    const r: any = await client.callTool({ name: 'waffles_inbox', arguments: {} })
    expect(r.isError).toBeFalsy()
    expect(JSON.parse(r.content[0].text)).toMatchObject({ fromApp: true, method: 'inbox' })
    expect(starts(h)).toBe(1)
    expect(ranANode(h)).toBe(false)
    expect(stderr).not.toContain('in-process')
    expect(stderr).toContain('this process never does')
  }, 20000)
})

describe.skipIf(process.platform === 'win32')('one node per home', () => {
  test('a node too busy to answer still holds the home: no second node', async () => {
    const h = home('busy')
    // Something holding the port that never answers HTTP: a node stuck on
    // macOS's question about WhatsApp, say. api.json names a live process.
    const port = freePort()
    const sock = Bun.listen({ hostname: '127.0.0.1', port, socket: { data() {}, open() {} } })
    cleanups.push(() => sock.stop(true))
    const holder = Bun.spawn(['/bin/sleep', '30'])
    cleanups.push(() => holder.kill())
    saveApiPort(h, port)
    writeFileSync(join(h, 'api.json'), JSON.stringify({ port, pid: holder.pid }))
    const r = await withEnv({ WAFFLES_PORT: String(port) }, () => claimApi({ node: () => null, token: localToken(h), home: h }))
    expect(r).toEqual({ running: `http://127.0.0.1:${port}`, busy: true })
  }, 15000)

  test.skipIf(process.platform !== 'darwin')('waffles daemon on a Mac with the app points at the app instead', () => {
    const r = Bun.spawnSync([process.execPath, CLI, 'daemon'], { env: { ...process.env, WAFFLES_HOME: home('daemon'), WAFFLES_MAC_APP: fakeBundle(), WAFFLES_APP: '' }, stdout: 'pipe', stderr: 'pipe' })
    if (process.platform !== 'darwin') return
    expect(r.exitCode).toBe(1)
    expect(r.stderr.toString()).toContain('Waffles.app runs the node')
  })
})

describe('whatsapp-access: the attempt the Mac app makes before it opens Files & Folders', () => {
  const run = (env: Record<string, string>) => {
    const h = home('access')
    const r = Bun.spawnSync([process.execPath, CLI, 'whatsapp-access'], { env: { PATH: process.env.PATH!, HOME: h, WAFFLES_HOME: join(h, 'w'), ...env } })
    return { h, code: r.exitCode, out: r.stdout.toString().trim() }
  }
  test('says readable, denied or missing, and makes no home', () => {
    const dir = join(home('wa'), 'container')
    fakeWhatsApp(dir)
    const ok = run({ WAFFLES_APP: '/Applications/Waffles.app', WAFFLES_WA_DIR: dir })
    expect(ok).toMatchObject({ code: 0, out: 'readable' })
    expect(existsSync(join(ok.h, 'w'))).toBe(false)
    chmodSync(dir, 0o000)
    try { expect(run({ WAFFLES_APP: '/Applications/Waffles.app', WAFFLES_WA_DIR: dir }).out).toBe('denied') } finally { chmodSync(dir, 0o700) }
    expect(run({ WAFFLES_APP: '/Applications/Waffles.app', WAFFLES_WA_DIR: join(dir, 'none') }).out).toBe('missing')
  })
  test('refuses outside the app, where macOS would ask about the terminal', () => {
    expect(run({ WAFFLES_WA_DIR: home('wa') })).toMatchObject({ code: 2, out: '' })
  })
  test('a refused folder is reported as unreadable, not as WhatsApp having no chats', async () => {
    const dir = join(home('wa'), 'container')
    fakeWhatsApp(dir)
    chmodSync(dir, 0o000)
    try {
      await expect(new WhatsAppLocalBridge({ home: home('br'), dataDir: dir }).link()).rejects.toMatchObject({ code: 'wa_db_unreadable' })
    } finally { chmodSync(dir, 0o700) }
  })
})
