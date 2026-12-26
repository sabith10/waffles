// The suite never reads the developer's real data or puts anything on their
// screen (test/setup.ts), and on a Mac every local source keeps the one-reader
// rule (mac.ts): a node that isn't Waffles.app's reads no other app's data and
// says which app it needs. Nothing but WhatsApp switches itself on.

import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { createBridges } from '../src/bridges'
import { defaultMailDir } from '../src/bridges/mail/apple-mail'
import { gmailClient, gmailEndpoints } from '../src/bridges/mail/gmail'
import { findSlackDesktop, slackDesktopDirs } from '../src/bridges/slack-desktop/reader'
import { defaultSlackApi } from '../src/bridges/slack-api'
import { discoverTeamsCaches, teamsAppInstalled } from '../src/bridges/teams-local'
import { defaultWhatsAppDataDir } from '../src/bridges/whatsapp-local'
import { defaultMessagesDir } from '../src/bridges/imessage-local'
import { defaultWindowsStoreDir } from '../src/bridges/whatsapp-windows'
import { defaultFirefoxWaStore } from '../src/lib/firefox-idb'
import { findMacApp } from '../src/mac'
import { wafflesHome } from '../src/paths'
import { DEFAULT_SETTINGS } from '../src/agent/rules'

const homes: string[] = []
const tmpHome = () => { const h = mkdtempSync(join(tmpdir(), 'waffles-iso-')); homes.push(h); return h }
afterAll(() => { for (const h of homes) rmSync(h, { recursive: true, force: true }) })

const closed = (u: string) => new URL(u).host === '127.0.0.1:9'

describe('test/setup.ts points every source away from real data', () => {
  test('WhatsApp (Mac, Windows and Firefox), Slack (desktop and API), Teams (cache and Graph), Apple Mail, Gmail', () => {
    const t = tmpdir()
    expect(defaultWhatsAppDataDir().startsWith(t)).toBe(true)
    expect(defaultWindowsStoreDir().startsWith(t)).toBe(true)
    expect(process.env.WAFFLES_FIREFOX_DIR!.startsWith(t)).toBe(true)
    expect(defaultFirefoxWaStore()).toBeNull()
    expect(slackDesktopDirs()).toEqual([process.env.WAFFLES_SLACK_DESKTOP_DIR!])
    expect(process.env.WAFFLES_SLACK_DESKTOP_DIR!.startsWith(t)).toBe(true)
    expect(findSlackDesktop()).toBeNull()
    expect(closed(defaultSlackApi())).toBe(true)
    expect(discoverTeamsCaches()).toEqual([])
    expect(teamsAppInstalled()).toBe(false)
    expect(closed(process.env.WAFFLES_TEAMS_LOGIN!)).toBe(true)
    expect(closed(process.env.WAFFLES_TEAMS_GRAPH!)).toBe(true)
    expect(defaultMailDir().startsWith(t)).toBe(true)
    expect(process.env.WAFFLES_DISCORD_DIR!.startsWith(t)).toBe(true)
    expect(defaultMessagesDir().startsWith(t)).toBe(true)
    expect(gmailClient()).toBeNull()
    for (const u of Object.values(gmailEndpoints())) expect(closed(u)).toBe(true)
  })

  test('nothing on the screen, nothing of the developer\'s: no browser, no app, a throwaway home', () => {
    expect(process.env.WAFFLES_NO_BROWSER).toBe('1')
    expect(findMacApp(tmpHome())).toBeNull()
    expect(process.env.WAFFLES_MAC_APP_START).toBe(':') // a no-op, never `open` or launchctl
    expect(process.env.WAFFLES_READ_OTHER_APPS).toBeUndefined()
    expect(process.env.WAFFLES_WA_SEND).toBeUndefined()
    expect(wafflesHome()).not.toBe(join(homedir(), '.waffles'))
    expect(wafflesHome().startsWith(tmpdir())).toBe(true)
  })
})

describe('nothing switches itself on but WhatsApp', () => {
  test('Slack, Teams, Discord, iMessage, Telegram and email are there, unlinked, and read nothing until connected', async () => {
    const home = tmpHome()
    const bridges = createBridges({ home, platform: 'darwin', whatsapp: false, email: { dataDir: join(home, 'no-mail') } })
    expect([...bridges.keys()]).toEqual(['slack', 'teams', 'discord', 'imessage', 'telegram', 'email'])
    for (const b of bridges.values()) b.start?.()
    await Bun.sleep(50)
    for (const [n, b] of bridges) expect({ n, status: (await b.status()).status }).toEqual({ n, status: 'unlinked' })
    await Promise.all([...bridges.values()].map((b) => b.stop?.()))
  })

  test('the always-on agent is off, and learns from no network but Waffles, until the owner says so', () => {
    expect(DEFAULT_SETTINGS.on).toBe(false)
    expect(DEFAULT_SETTINGS.sources).toEqual({ waffles: true, whatsapp: false, slack: false, teams: false, email: false })
  })

  test('email is only there when asked for (WAFFLES_EMAIL=1; releases, the Mac app included, leave it off)', () => {
    expect(createBridges({ home: tmpHome(), whatsapp: false }).has('email')).toBe(false)
    process.env.WAFFLES_EMAIL = '1'
    try { expect(createBridges({ home: tmpHome(), whatsapp: false }).has('email')).toBe(true) } finally { delete process.env.WAFFLES_EMAIL }
  })
})

// The rule itself is only in force on a Mac; elsewhere no app's data is protected.
describe.if(process.platform === 'darwin')('on a Mac, a node that is not Waffles.app\'s', () => {
  // Without the suite's escape hatches (a given folder lifts the rule). Only
  // paths that never look at the disk run here: a blocked bridge decides
  // before it looks (Bun keeps homedir() even if HOME changes, so a test
  // can't point the default folders somewhere safe).
  const KEYS = ['WAFFLES_WA_DIR', 'WAFFLES_SLACK_DESKTOP_DIR', 'WAFFLES_TEAMS_DIR', 'WAFFLES_APP', 'WAFFLES_READ_OTHER_APPS', 'WAFFLES_WA_HOLD'] as const
  const withRule = async (fn: () => Promise<void>) => {
    const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]))
    for (const k of KEYS) delete process.env[k]
    try { await fn() } finally { for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k] } }
  }

  test('reads no Slack, Teams or Mail data and says it needs the app', async () => {
    await withRule(async () => {
      const home = tmpHome()
      const bridges = createBridges({ home, whatsapp: false, teams: { mode: 'local' }, email: {} })
      const slack = await bridges.get('slack')!.status()
      expect(slack).toMatchObject({ status: 'unlinked', available: false, problem: 'slack_needs_app' })
      expect(slack.error?.message).toContain('Waffles for Mac')
      // The token route is Slack's API, not another app's files: still offered.
      expect(await bridges.get('slack')!.link()).toMatchObject({ status: 'needs_token' })
      expect(await bridges.get('teams')!.status()).toMatchObject({ status: 'unlinked', available: false, problem: 'teams_needs_app' })
      await expect(bridges.get('teams')!.link()).rejects.toMatchObject({ code: 'teams_needs_app' })
      const email = bridges.get('email')! as ReturnType<typeof bridges.get> & { mailDir?: string }
      expect(await email.status()).toMatchObject({ status: 'unlinked', available: false })
      expect(email.mailDir).toBeUndefined() // so relationships never reads Mail's index either
      await expect(email.link()).rejects.toMatchObject({ code: 'mail_needs_app' })
    })
  })

  test('Waffles.app\'s own node is not blocked', async () => {
    await withRule(async () => {
      process.env.WAFFLES_APP = '/Applications/Waffles.app'
      try {
        // Teams only: with WAFFLES_TEAMS_APP='' (setup) its status looks at nothing.
        const bridges = createBridges({ home: tmpHome(), whatsapp: false, slack: false, teams: { mode: 'local' } })
        expect((await bridges.get('teams')!.status()).problem ?? null).toBeNull()
      } finally { delete process.env.WAFFLES_APP }
    })
  })
})
