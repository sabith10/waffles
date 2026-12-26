// Which bridges this node has. The `bridge` RPC goes through here.
//
// WhatsApp is read from the WhatsApp app on this computer, and nowhere else:
//   on a Mac: the WhatsApp app's database (./whatsapp-local.ts). Nothing is linked.
//   on Windows: WhatsApp for Windows' IndexedDB (./whatsapp-windows.ts).
//   on Linux: ZapZap's store, by the same reader; or WhatsApp Web in Firefox
//           (./whatsapp-web.ts) where there is no ZapZap.
// On Windows and in ZapZap the text is encrypted, so connecting takes the key
// once from the app itself (./whatsapp-unlock.ts): nothing is read before that.
//
// Slack is read-only, through a Slack app the person creates in their own
// workspace (./slack.ts). It is there on every node and does nothing until
// they connect a workspace.
//
// Teams comes two ways, like WhatsApp:
//   local   read the new Teams client's own cache on this computer
//           (./teams-local.ts). The default where the Teams app is installed.
//           Nothing to sign in to; read-only; only what the client has loaded.
//   graph   Microsoft Graph with the person's own sign-in (./teams.ts): every
//           chat and channel, but most organizations must approve it first.
//           WAFFLES_TEAMS_MODE=graph, or `teams: { mode: 'graph' }`.
//
// Discord reads the Discord app's own HTTP cache on this computer
// (./discord-local.ts): what the app has fetched, read-only, never Discord's
// servers. There on every node the person runs; nothing is read until linked.
//
// iMessage reads the Messages app's database on a Mac (./imessage-local.ts):
// read-only, Mac only, and nothing is read until it is linked.
// Telegram signs in to the person's own account, as one more device
// (./telegram.ts): read-only, on every computer, and no chat comes in until the
// person switches it on. It needs the build's Telegram app id (./telegram-client.ts).
//
// Email reads the mail apps' own stores (./email.ts, a reader per app; Apple
// Mail first): every account, read-only. Off unless asked for (`email: {}` or WAFFLES_EMAIL=1);
// releases leave it off (the owner, 2026-12-17: agents reach email themselves),
// and even when on nothing is read until it is linked.

import type { Bridge, Network } from './types'
import { whatsappLocalBridge, type WhatsAppLocalOptions } from './whatsapp-local'
import { defaultWindowsStoreDir, hasWindowsStore, isWindowsStore, whatsappWindowsBridge, type WhatsAppWindowsOptions } from './whatsapp-windows'
import { defaultFirefoxWaStore } from '../lib/firefox-idb'
import { whatsappWebBridge, type WhatsAppWebOptions } from './whatsapp-web'
import { defaultZapZapStoreDir } from './whatsapp-unlock'
import { emailBridge, type EmailOptions } from './email'
import { AppleMailReader } from './mail/apple-mail'
import { GmailReader, gmailClient, type GmailOptions } from './mail/gmail'
import { otherAppsBlock } from '../mac'
import { slackBridge, type SlackOptions } from './slack'
import { teamsBridge, type TeamsOptions } from './teams'
import { teamsAppInstalled, teamsLocalBridge, type TeamsLocalOptions } from './teams-local'
import { discordLocalBridge, type DiscordLocalOptions } from './discord-local'
import { imessageLocalBridge, type IMessageLocalOptions } from './imessage-local'
import { telegramBridge, type TelegramOptions } from './telegram'
import { telegramApp, telegramClient } from './telegram-client'
import encodeQR from 'qr'

export type { Bridge, BridgeBatch, BridgedChatState, BridgeStatus, BridgedMessage, BridgedPerson, MailAccount, Network } from './types'

export const NETWORKS: Network[] = ['whatsapp', 'slack', 'teams', 'email', 'discord', 'imessage', 'telegram']

export type BridgeOptions = {
  home: string
  platform?: string // which system's local bridge (tests); default this one
  log?: (...a: unknown[]) => void
  // false turns WhatsApp off; `local` are the local bridge's options (a
  // folder there runs the local bridge on any system, for tests).
  whatsapp?: { mode?: WhatsAppMode; local?: Partial<Omit<WhatsAppLocalOptions, 'home' | 'log'>>; web?: Partial<Omit<WhatsAppWebOptions, 'home' | 'log'>> } | false
  // false turns Slack off; an object overrides its options.
  slack?: Partial<Omit<SlackOptions, 'home' | 'log'>> | false
  // false turns Teams off. It reads nothing until someone switches it on.
  teams?: (Partial<Omit<TeamsOptions, 'home' | 'log'>> & { mode?: TeamsMode; local?: Partial<Omit<TeamsLocalOptions, 'home' | 'log'>> }) | false
  // false turns Discord off. It reads nothing until someone switches it on.
  discord?: Partial<Omit<DiscordLocalOptions, 'home' | 'log'>> | false
  // false turns iMessage off. Mac only (a folder given here runs it anywhere, for tests); it reads nothing until someone switches it on.
  imessage?: Partial<Omit<IMessageLocalOptions, 'home' | 'log'>> | false
  // false turns Telegram off. `api` stands in for Telegram (tests). It reads nothing until someone signs in, and then only the chats they switch on.
  telegram?: (Partial<Omit<TelegramOptions, 'home' | 'log'>> & { version?: string }) | false
  // Email (Apple Mail on a Mac, Gmail by signing in). Absent: only when WAFFLES_EMAIL=1. false: off.
  email?: (Partial<Omit<EmailOptions, 'home' | 'log'>> & { gmail?: Partial<Omit<GmailOptions, 'home' | 'log'>> }) | false
}

// 'local' reads the installed WhatsApp app's store (Mac, WhatsApp for
// Windows, ZapZap). 'web' reads WhatsApp Web's IndexedDB in Firefox,
// with message text (./whatsapp-web.ts).
export type WhatsAppMode = 'local' | 'web'
export type TeamsMode = 'local' | 'graph'

// Which Teams bridge to run here: local where the Teams app is installed.
export function teamsMode(t: { mode?: TeamsMode; local?: unknown } = {}, env = process.env): TeamsMode {
  if (t.mode) return t.mode
  if (env.WAFFLES_TEAMS_MODE === 'local' || env.WAFFLES_TEAMS_MODE === 'graph') return env.WAFFLES_TEAMS_MODE
  if (t.local) return 'local'
  return teamsAppInstalled(env) ? 'local' : 'graph'
}

// On a Mac only Waffles.app's node reads another app's data (mac.ts): the
// same rule as WhatsApp's, in each network's own words and codes
// (slack_needs_app, teams_needs_app, …).
function appBlock(network: string, name: string, explicitDir: boolean): { code: string; message: string } | null {
  const b = otherAppsBlock({ explicitDir })
  if (!b) return null
  if (b.code === 'wa_needs_access') return { code: `${network}_needs_access`, message: 'Waffles is waiting for you to say how it may read other apps. Open Waffles from the menu bar.' }
  return { code: `${network}_needs_app`, message: b.message.replace(/WhatsApp chats/g, `${name} chats`).replace(/WhatsApp/g, name) }
}

// Which WhatsApp bridge to run here, or null for none.
//
// 'web' (Firefox WhatsApp Web, with text) is chosen when asked for explicitly
// (mode, WAFFLES_WA_MODE=web, WAFFLES_WA_WEB_DIR or a `web` options block), and
// on Windows it is preferred automatically when WhatsApp for Windows is not
// installed but Firefox has a WhatsApp Web store — so a Firefox-only person
// gets message text instead of nothing.
export function whatsappMode(wa: Exclude<BridgeOptions['whatsapp'], false | undefined> = {}, env = process.env, platform: string = process.platform): WhatsAppMode | null {
  if (wa.mode) return wa.mode
  if (env.WAFFLES_WA_MODE === 'web' || env.WAFFLES_WA_MODE === 'local') return env.WAFFLES_WA_MODE
  if (env.WAFFLES_WA_WEB_DIR || wa.web) return 'web'
  if (wa.local) return 'local'
  if (platform === 'darwin') return 'local'
  if (platform === 'win32') {
    // Prefer the installed app's store; fall back to Firefox WhatsApp Web.
    // A folder named on purpose (WAFFLES_WA_DIR) is always the local bridge's.
    if (!env.WAFFLES_WA_DIR && !hasWindowsStore(env) && defaultFirefoxWaStore(env)) return 'web'
    return 'local'
  }
  // Linux: ZapZap if it has WhatsApp's data, else WhatsApp Web in Firefox if that is there.
  if (platform === 'linux' && defaultZapZapStoreDir(env)) return 'local'
  return defaultFirefoxWaStore(env) ? 'web' : null
}

export function createBridges(opts?: BridgeOptions): Map<Network, Bridge> {
  const bridges = new Map<Network, Bridge>()
  if (opts && opts.whatsapp !== false) {
    const { local } = opts.whatsapp || {}
    // On Windows the local store is WhatsApp for Windows' IndexedDB, unless a
    // folder of the Mac app's kind is named (tests of the Mac reader, which run anywhere).
    const dir = local?.dataDir ?? process.env.WAFFLES_WA_DIR
    const mode = whatsappMode(opts.whatsapp || {}, process.env, opts.platform ?? process.platform)
    const web = (opts.whatsapp || ({} as Exclude<BridgeOptions['whatsapp'], false | undefined>)).web
    if (mode === 'web') {
      // Firefox WhatsApp Web, with message text (./whatsapp-web.ts).
      bridges.set('whatsapp', whatsappWebBridge({ home: opts.home, log: opts.log, dataDir: web?.dataDir ?? process.env.WAFFLES_WA_WEB_DIR, pollMs: web?.pollMs, batch: web?.batch }))
    } else if (mode === 'local' && (opts.platform ?? process.platform) === 'win32' && (!dir || isWindowsStore(dir))) {
      // Windows (./whatsapp-windows.ts).
      const { dataDir, pollMs, historyDays, batch, takeKey } = (local || {}) as Partial<WhatsAppWindowsOptions>
      bridges.set('whatsapp', whatsappWindowsBridge({ home: opts.home, log: opts.log, dataDir, pollMs, historyDays, batch, takeKey }))
    } else if (mode === 'local' && (opts.platform ?? process.platform) === 'linux' && !local?.dataDir && defaultZapZapStoreDir()) {
      // Linux: ZapZap keeps WhatsApp Web's store the way WhatsApp for Windows does.
      bridges.set('whatsapp', whatsappWindowsBridge({ home: opts.home, log: opts.log, dataDir: defaultZapZapStoreDir()!, app: 'ZapZap', takeKey: (local as Partial<WhatsAppWindowsOptions> | undefined)?.takeKey }))
    } else if (mode === 'local') {
      // On a Mac only Waffles.app's node reads WhatsApp's files (mac.ts).
      const blocked = local?.blocked !== undefined ? local.blocked : otherAppsBlock({ explicitDir: !!local?.dataDir })
      bridges.set('whatsapp', whatsappLocalBridge({ home: opts.home, log: opts.log, ...(local || {}), blocked }))
    }
  }
  if (opts && opts.slack !== false) {
    // The same rule for the Slack app's files (the token route is Slack's API, so it stays open).
    const sl = opts.slack || {}
    const blocked = sl.blocked !== undefined ? sl.blocked : appBlock('slack', 'Slack', !!sl.desktopDir || !!process.env.WAFFLES_SLACK_DESKTOP_DIR)
    bridges.set('slack', slackBridge({ home: opts.home, log: opts.log, ...sl, blocked }))
  }
  if (opts && opts.teams !== false) {
    const { mode: _m, local, ...graph } = opts.teams || {}
    bridges.set('teams', teamsMode(opts.teams || {}) === 'local'
      ? teamsLocalBridge({ home: opts.home, log: opts.log, ...(local || {}), blocked: local?.blocked !== undefined ? local.blocked : appBlock('teams', 'Teams', !!local?.dirs || !!process.env.WAFFLES_TEAMS_DIR) })
      : teamsBridge({ home: opts.home, log: opts.log, ...graph }))
  }
  if (opts && opts.discord !== false) {
    // The Discord app's own cache (./discord-local.ts): read-only, off until linked.
    const dc = opts.discord || {}
    bridges.set('discord', discordLocalBridge({ home: opts.home, log: opts.log, ...dc, blocked: dc.blocked !== undefined ? dc.blocked : appBlock('discord', 'Discord', !!dc.dirs || !!process.env.WAFFLES_DISCORD_DIR) }))
  }
  if (opts && opts.imessage !== false && ((opts.platform ?? process.platform) === 'darwin' || opts.imessage?.dataDir)) {
    // The Messages app's database (./imessage-local.ts): read-only, off until linked.
    const im = opts.imessage || {}
    bridges.set('imessage', imessageLocalBridge({ home: opts.home, log: opts.log, ...im, blocked: im.blocked !== undefined ? im.blocked : appBlock('imessage', 'iMessage', !!im.dataDir || !!process.env.WAFFLES_IMESSAGE_DIR) }))
  }
  if (opts && opts.telegram !== false) {
    // The person's own Telegram account (./telegram.ts): off until they sign in.
    const { version, ...tgo } = opts.telegram || {}
    const app = telegramApp()
    const log = opts.log
    bridges.set('telegram', telegramBridge({
      home: opts.home, log, qrSvg: (url) => encodeQR(url, 'svg'),
      ...(app ? { api: (dir: string) => telegramClient(dir, app, { version, log }) } : {}),
      ...tgo,
    }))
  }
  const email = opts?.email
  if (opts && email !== false && (email || process.env.WAFFLES_EMAIL === '1')) {
    // The same rule as WhatsApp: on a Mac only Waffles.app's node reads Mail's folder (mac.ts).
    const blocked = email && email.blocked !== undefined ? email.blocked : otherAppsBlock({ explicitDir: !!(email && (email.dataDir || email.readers)) })
    const appleBlocked = blocked ? { code: 'mail_needs_app', message: 'On a Mac, email comes in through Waffles for Mac, so macOS asks about reading Mail once, for the app, instead of for every program. Open Waffles from the menu bar (or install it) and switch Email on there.' } : null
    const e = email || {}
    // Apple Mail where the Mac has it; Gmail by signing in, wherever Waffles runs.
    const readers = e.readers || [
      ...(process.platform === 'darwin' || e.dataDir ? [new AppleMailReader({ dataDir: e.dataDir, ownAddresses: e.ownAddresses, appRunning: e.appRunning, blocked: appleBlocked })] : []),
      new GmailReader({ home: opts.home, log: opts.log, client: e.gmail?.client !== undefined ? e.gmail.client : gmailClient(), ...(e.gmail || {}) }),
    ]
    bridges.set('email', emailBridge({ home: opts.home, log: opts.log, ...e, readers, blocked: appleBlocked }))
  }
  return bridges
}

// Plain English for "this bridge doesn't exist yet".
export function notSetUp(network: string) {
  const name = network === 'whatsapp' ? 'WhatsApp' : network === 'slack' ? 'Slack' : network === 'teams' ? 'Teams' : network === 'email' ? 'Email' : network === 'discord' ? 'Discord' : network === 'imessage' ? 'iMessage' : network === 'telegram' ? 'Telegram' : network
  return { code: 'not_set_up', message: `${name} bridging isn't set up yet.` }
}
