#!/usr/bin/env bun
// waffles: the Waffles node's command line.
//
//   waffles login                     link this Mac to your Waffles account
//   waffles status                    signed in? node running? connected?
//   waffles open [--browser]          bring the Mac app's window forward; without the app (or with --browser), open the sidebar in your browser
//   waffles mcp                       stdio MCP server for Claude Code / Codex CLI
//   waffles contacts [whatsapp [name]] who you can message
//   waffles invite <level>            make an invite link for someone new
//   waffles whatsapp status           what Waffles has of your WhatsApp, and whether it is keeping up
//   waffles whatsapp reimport         read WhatsApp history again (--days N, --all, --per-chat N, --chats N)
//   waffles whatsapp link             connect WhatsApp (Windows, ZapZap on Linux): restarts it once to take its key
//   waffles whatsapp unlock           take the key again (after WhatsApp was linked again on this computer)
//   waffles <source> chats [connect|disconnect <name>…]  which chats come in (`groups`: only groups)
//   waffles slack link|status|unlink|reimport|manifest  read Slack: from the Slack app on this computer, or through an app you create
//   waffles teams link|status|reimport|unlink  read your Teams chats and channels (read-only)
//   waffles discord link|status|reimport|unlink  read the chats the Discord app has loaded (read-only)
//   waffles imessage link|status|reimport|unlink  read the Messages app's chats on this Mac (read-only)
//   waffles telegram link|status|reimport|unlink  sign in to Telegram and read the chats you switch on (read-only)
//   waffles email status | connect gmail | disconnect <account>   (only with WAFFLES_EMAIL=1: not in releases)
//   waffles wrapped [facts|guide|add <file>|clear]  your year on WhatsApp, counted on this computer (wrapped.ts)
//   waffles logout                    unlink this Mac
//   waffles service install|uninstall|restart  run the node at login (launchd, systemd --user on Linux,
//                                 a Run entry and `waffles supervise` on Windows)
//   waffles daemon                    run the node in the foreground

import { TIERS, TIER_PEOPLE, isTier } from './policy'
import { appendFileSync, existsSync, openSync, readSync, closeSync, statSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { localClient } from './client'
import { findMacApp } from './mac'
import { showApp } from './show-app'
import { collapsing } from './log'
import { login, logout, openInBrowser } from './login'
import { THIS, ensureHome, loadConfig, localToken, wafflesHome } from './paths'
import { serverApi } from './server-api'
import { installService, isWindows, label as serviceLabel, lingerHint, serviceInstalled, startWindows, stopWindows, supervisorPid, uninstallService, unitName } from './service'

const HELP = `Waffles: messages beside your agent (the command is waffles)

  waffles login                  link ${THIS} to your Waffles account
  waffles status                 check that everything's running
  waffles open                   open your chats: the Waffles app, or the browser if it isn't installed
                                   --browser (always the browser)
  waffles contacts               list the people you can message
                                   waffles contacts whatsapp [name]
  waffles invite <level>         make an invite link for someone new: close, team, group or acquaintance
  waffles mcp                    MCP server for Claude Code and Codex
                                   claude mcp add waffles -- waffles mcp
  waffles whatsapp status        what Waffles has of your WhatsApp
  waffles whatsapp reimport      read WhatsApp history again
                                   --days N (only the last N days), --all,
                                   --per-chat N, --chats N
  waffles whatsapp link          connect WhatsApp (Windows; ZapZap on Linux).
                                   Restarts WhatsApp once to take its key.
  waffles whatsapp unlock        take the key again, after WhatsApp was linked again here
  waffles whatsapp chats         which chats come in (also slack, discord, teams, imessage, telegram, email)
                                   connect|disconnect <name or id>... [--confirm]
  waffles slack link             bring in your Slack (read-only)
  waffles slack status|unlink|reimport
  waffles teams link             read your Teams chats here (reply in Teams)
                                   --chats-only, --device (no browser here)
  waffles teams status|reimport|unlink
  waffles teams inspect          what the Teams app keeps on this computer
  waffles discord link           read the chats the Discord app has loaded (reply in Discord)
  waffles discord status|reimport|unlink
  waffles discord inspect        what the Discord app keeps on this computer, as counts
                                   (counts only, no messages)
  waffles imessage link          read the Messages app's chats on this Mac (reply in Messages)
  waffles imessage status|reimport|unlink
  waffles imessage inspect       what Messages keeps on this Mac, as counts
  waffles telegram link          sign in to Telegram with your phone (read-only; no chat comes in yet)
  waffles telegram chats connect <name>...   switch a chat on
  waffles telegram status|reimport|unlink
${process.env.WAFFLES_EMAIL === '1' ? `  waffles email status           your mail accounts, and which are read
  waffles email connect gmail    add a Gmail account (opens Google's consent page)
` : ''}  waffles settings               your settings, each with what it does (guide: how to set up)
                                   waffles settings set quietHours=22-8 [--confirm]
  waffles agent on|off|status    your always-on agent (off until you turn it on);
                                   runs on your own Claude Code or Codex sign-in
  waffles agent log              what it did, turn by turn
  waffles agent tell "<something>"   tell it what you're up to (--share close|team|group|private)
  waffles agent picture          what it thinks you care about now, and who may hear of each
  waffles agent audit <person>   what it shared with them and got from them
  waffles agent share <person> auto|answers|off
  waffles agent set --harness auto|claude|codex --model sonnet --turns 30
                   --quiet off|22-8 --calendar <ics> --documents <folder|none>
  waffles digest                 what your agent picked up for you (seen: mark read)
  waffles wrapped                your year on WhatsApp, counted on ${THIS}: no AI, nothing sent.
                                   The Waffles window shows it as a story in December and January.
                                   guide (for your agent: how to add its own cards)
  waffles logout                 unlink ${THIS}
  waffles service install|uninstall  start Waffles when you log in
  waffles service restart        restart the node
  waffles daemon                 run the node in this terminal
`

// `waffles supervise --home <dir>`: the Windows Run entry can't set WAFFLES_HOME, so it names the home.
const argv = process.argv.slice(2)
const homeArg = argv[0] === 'supervise' && argv.indexOf('--home') > 0 ? argv[argv.indexOf('--home') + 1] : undefined
if (homeArg) process.env.WAFFLES_HOME = resolve(homeArg)
// What never needs the home, so never moves it (build scripts run `--version`
// on a developer's own Mac): answered before anything else.
if (argv[0] === '--version' || argv[0] === 'version') {
  const { VERSION } = await import('./node')
  console.log(VERSION)
  process.exit(0)
}
if (argv[0] === 'capabilities') {
  console.log('one-reader')
  process.exit(0)
}
// The Mac app's first-run window asks this before it opens Files & Folders
// (macOS 27 lists only apps that have tried). Only as the app's own child:
// from a terminal, macOS would ask about the terminal instead. No home needed.
if (argv[0] === 'whatsapp-access') {
  if (!process.env.WAFFLES_APP) { console.error('Only the Waffles app runs this.'); process.exit(2) }
  const { tryWhatsAppAccess } = await import('./bridges/whatsapp-local')
  console.log(tryWhatsAppAccess())
  process.exit(0)
}
const home = ensureHome(wafflesHome())
const say = (s = '') => console.log(s)

async function daemon(args: string[] = []) {
  // On a Mac with Waffles.app, the app runs the node (and only its node reads
  // WhatsApp: mac.ts). A second node here would hold the port and leave the
  // app with nothing to do. --here runs one anyway (without WhatsApp).
  if (process.platform === 'darwin' && !process.env.WAFFLES_APP && !args.includes('--here')) {
    const app = findMacApp(home)
    // An older login agent (a bare `waffles daemon`) still starting us: run, but
    // without WhatsApp, and say how to hand over (exiting would only make
    // launchd start us again every ten seconds).
    if (app && (process.env.XPC_SERVICE_NAME || '').startsWith('dev.luqmaan.')) {
      console.log(`${basename(app.bundle)} is installed at ${app.bundle}: it should run the node. Run \`waffles service install\` once and login starts the app instead. Until then this node runs without WhatsApp.`)
    } else if (app) {
      console.error(`${basename(app.bundle)} runs the node on ${THIS}. Start it with:  open -a "${app.bundle}"\n(To run a node in this terminal anyway, without WhatsApp: waffles daemon --here)`)
      process.exit(1)
    }
  }
  const { startNode } = await import('./node')
  const { claimApi } = await import('./api')
  const stamp = () => new Date().toISOString().slice(0, 19).replace('T', ' ')
  // The same line over and over is written once, with a count (log.ts).
  const log = collapsing((line) => console.log(stamp(), line))
  // Claim the port first: it's the lock that keeps two nodes off one home.
  let node: Awaited<ReturnType<typeof startNode>> | null = null
  const claim = await claimApi({ node: () => node, token: localToken(home), home, log }).catch((e) => {
    console.error(`No free port for the local API (${(e as Error).message}).`)
    process.exit(1)
  })
  if ('running' in claim) {
    console.error(`A Waffles node is already running for ${home} at ${claim.running}.`)
    process.exit(1)
  }
  const { api } = claim
  node = await startNode({ home, log })
  log(`Waffles node ${home} → http://127.0.0.1:${api.port} (server ${node.config.server})`)
  const bye = async () => {
    api.stop()
    await node?.stop()
    process.exit(0)
  }
  process.on('SIGINT', bye)
  process.on('SIGTERM', bye)
}

const num = (n: unknown) => Number(n || 0).toLocaleString('en-GB')
function ago(ts: number) {
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000))
  if (s < 90) return `${s} second${s === 1 ? '' : 's'} ago`
  if (s < 5400) return `${Math.round(s / 60)} minutes ago`
  if (s < 48 * 3600) return `${Math.round(s / 3600)} hours ago`
  return `${Math.round(s / 86400)} days ago`
}
const logFile = () => join(home, 'daemon.log')
// The end of the daemon's log: what a node too busy to answer was last doing.
function lastLogLine(): string {
  try {
    const size = statSync(logFile()).size
    const fd = openSync(logFile(), 'r')
    const buf = Buffer.alloc(Math.min(size, 4096))
    readSync(fd, buf, 0, buf.length, size - buf.length)
    closeSync(fd)
    return buf.toString('utf8').trim().split('\n').pop() || ''
  } catch { return '' }
}

// A node that is running but slow to answer is "busy", never "not running":
// nobody should be told to reinstall something that is working hard.
function nodeLine(h: Awaited<ReturnType<ReturnType<typeof localClient>['health']>>): string {
  if (h.ok) return `Node: running (v${h.version}${h.pid ? `, pid ${h.pid}` : ''}), ${h.connected ? 'connected' : 'not connected to the server yet'}${h.busy ? `; ${h.busy}` : ''}`
  if (h.busy) {
    const last = lastLogLine()
    return `Node: busy (pid ${h.pid} is running, but too busy to answer just now). Give it a moment and ask again.${last ? `\n  Last in its log: ${last}` : ''}${existsSync(logFile()) ? `\n  Log: ${logFile()}` : ''}`
  }
  return serviceInstalled(home)
    ? 'Node: not running, though it is set to start at login. Run `waffles service restart`.'
    : 'Node: not running. Run `waffles service install` to start it now and at every login, or `waffles daemon` to run it in this terminal.'
}

// "the last 30 days, 50 messages a chat, the 200 most recent chats"
function historyPart(h: { days: number; perChat: number; chats: number }) {
  return [h.days ? `the last ${num(h.days)} days` : '', h.perChat ? `${num(h.perChat)} messages a chat` : '', h.chats ? `the ${num(h.chats)} most recent chats` : ''].filter(Boolean).join(', ')
}

// One network's line(s) for `waffles status` and `waffles whatsapp status`.
function whatsappLines(s: any, full = false): string[] {
  if (!s || s.status === 'unlinked' || !s.status) {
    // Windows and ZapZap: found, but connecting restarts WhatsApp once, so the person asks for it.
    const found = s?.available && s.needsConnect ? `WhatsApp: found on ${THIS}, not connected. Run \`waffles whatsapp link\` (it restarts WhatsApp once).` : ''
    return full ? [s?.error?.message ? `WhatsApp: not connected. ${s.error.message}` : found || 'WhatsApp: not connected.'] : found ? [found] : []
  }
  const out: string[] = []
  const how = s.via === 'firefox' ? `reading WhatsApp Web in Firefox on ${THIS} (reply in WhatsApp itself)` : `reading the WhatsApp app on ${THIS} (reply in WhatsApp itself)`
  out.push(`WhatsApp: connected${s.account ? ` as ${s.account}` : ''}, ${how}`)
  if (s.here) out.push(`  Here: ${num(s.here.chats)} chats, ${num(s.here.messages)} messages`)
  // The first import is all of WhatsApp's history: on a big account that is a while, so say what is going on.
  if (s.importing) out.push(`  Importing all your WhatsApp history, newest chats first: ${num(s.importing.done)} of ${num(s.importing.total)} messages`, '  Recent chats are already here. It carries on in the background, and after a restart picks up where it stopped.')
  else if (full && s.imported) out.push(`  Last import: ${num(s.imported.messages)} messages from ${num(s.imported.chats)} chats, ${ago(s.imported.at)}`)
  // Only part of the history is here: say which part, and how to get the rest.
  if (!s.importing && s.history?.partial) out.push(`  History: only part of it is here (${historyPart(s.history)}). To bring in the rest, run \`waffles whatsapp reimport --all\`.`)
  if (s.waiting) out.push(`  Waiting: ${s.waiting}`)
  if (s.error?.message) out.push(`  Problem: ${s.error.message}`)
  if (s.stalled?.message) out.push(`  Not updating: ${s.stalled.message}`)
  else if (s.lastChangeAt && (full || Date.now() - s.lastChangeAt > 3600_000)) out.push(`  WhatsApp last changed ${ago(s.lastChangeAt)}`)
  return out
}

function slackLines(s: any, full = false): string[] {
  if (!s || s.status !== 'linked') return full ? [s?.error?.message ? `Slack: not connected. ${s.error.message}` : 'Slack: not connected. Run `waffles slack link`.'] : []
  const out = [`Slack: reading ${s.account || 'your workspace'} (read-only: reply in Slack itself)`]
  for (const w of s.workspaces || []) {
    if ((s.workspaces || []).length > 1 || full) out.push(`  ${w.name}: ${num(w.conversations)} conversations, ${w.source === 'desktop' ? `from the Slack app on ${THIS}` : w.realtime ? (w.live ? 'live' : 'live connection reconnecting') : 'checked every so often'}${w.error ? `. Problem: ${w.error.message}` : ''}`)
  }
  if (s.here) out.push(`  Here: ${num(s.here.chats)} chats, ${num(s.here.messages)} messages`)
  if (s.importing) out.push(`  Importing history: ${num(s.importing.done)} of ${num(s.importing.total)} conversations`)
  else if (full && s.imported) out.push(`  Last import: ${num(s.imported.messages)} messages from ${num(s.imported.chats)} conversations, ${ago(s.imported.at)}`)
  if (s.waiting) out.push(`  Waiting: ${s.waiting}`)
  if (s.error?.message && !(s.workspaces || []).some((w: any) => w.error)) out.push(`  Problem: ${s.error.message}`)
  if (s.stalled?.message) out.push(`  ${s.stalled.message}`)
  return out
}

// Lines typed (or piped) in, the typing hidden: tokens never show on screen.
function secretLines() {
  const it = (console as unknown as AsyncIterable<string>)[Symbol.asyncIterator]()
  return async (prompt: string): Promise<string> => {
    const tty = !!process.stdin.isTTY
    if (tty) { process.stdout.write(prompt); Bun.spawnSync(['stty', '-echo'], { stdin: 'inherit' }) }
    try {
      const r = await it.next()
      return r.done ? '' : String(r.value).trim()
    } finally {
      if (tty) { Bun.spawnSync(['stty', 'echo'], { stdin: 'inherit' }); process.stdout.write('\n') }
    }
  }
}

async function slack(sub: string | undefined, args: string[]) {
  if (sub === 'manifest') {
    const { slackCreateAppUrl, slackManifest } = await import('./bridges/slack-manifest')
    // --link: Slack's "create an app" page with this manifest filled in.
    if (args.includes('--link')) return say(slackCreateAppUrl())
    return say(JSON.stringify(slackManifest(), null, 2))
  }
  const local = localClient({ home })
  const h = await local.health()
  if (!h.ok) return say(nodeLine(h))
  const st = () => local.rpc('bridge', { op: 'status', network: 'slack' })
  if (sub === 'status' || sub === undefined) { for (const l of slackLines(await st(), true)) say(l); return }
  if (sub === 'link') {
    const before = await st()
    const app = args.includes('--app') || args.includes('--add')
    // Local first: the Slack app's own cache on this computer, when it's here (no token).
    const r = await local.rpc('bridge', { op: 'link', network: 'slack' }).catch((e) => ({ status: 'error', message: (e as Error).message }))
    if (r.status === 'error') say(`Couldn't read the Slack app on ${THIS}: ${r.message}`)
    const ask = secretLines()
    if (r.status === 'linked' && !app) {
      if (before.status !== 'linked' && r.mode === 'local') {
        say(`Reading ${r.account} from the Slack app on ${THIS}: your recent conversations, as they come in while Slack is open. Nothing to paste.`)
        say('For older history and messages the instant they arrive, add a small Slack app: waffles slack link --app')
      } else say(`Slack is already connected (${r.account}). For full history, or another workspace: waffles slack link --app`)
      return
    }
    const { slackCreateAppUrl, SLACK_STEPS } = await import('./bridges/slack-manifest')
    const url = r.manifestUrl || slackCreateAppUrl()
    if (process.stdin.isTTY) {
      say('Waffles reads Slack through a small app you create in your workspace. It can only read, and messages go')
      say(`from Slack straight to ${THIS}.\n`)
      say(`1. ${SLACK_STEPS[0]}\n   ${url}\n`)
      SLACK_STEPS.slice(1).forEach((s, i) => say(`${i + 2}. ${s}\n`))
      if (args.includes('--open')) openInBrowser(url)
    }
    const token = await ask('User OAuth Token (xoxp-…): ')
    if (!token) return say('Nothing pasted; Slack is not connected.')
    const appToken = await ask('App-level token (xapp-…, optional, press Return to skip): ')
    try {
      const done = await local.rpc('bridge', { op: 'link', network: 'slack', token, ...(appToken ? { appToken } : {}) })
      say(`Connected ${done.account}. ${done.realtime ? 'New messages come in as they arrive.' : 'New messages come in every so often (add an app-level token for real time).'}`)
      say('History is coming in now: `waffles slack status` shows how far it is.')
    } catch (e) {
      say(`Couldn't connect Slack: ${(e as Error).message}`)
      process.exitCode = 1
    }
    return
  }
  if (sub === 'unlink') {
    const s = await st()
    const name = args[0]
    const w = name ? (s.workspaces || []).find((x: any) => x.team === name || x.name.toLowerCase() === name.toLowerCase()) : null
    if (name && !w) return say(`No Slack workspace called "${name}" here. Connected: ${(s.workspaces || []).map((x: any) => x.name).join(', ') || 'none'}.`)
    await local.rpc('bridge', { op: 'unlink', network: 'slack', ...(w ? { team: w.team } : {}) })
    return say(`Stopped reading ${w ? w.name : 'Slack'}. Its key is deleted from ${THIS}; what came in stays. To remove the app itself, open your workspace's app settings in Slack.`)
  }
  if (sub === 'reimport') {
    const all = args.includes('--all')
    const days = flag(args, '--days')
    if (days !== undefined && !/^\d+$/.test(days)) return say('--days takes a number of days, like --days 30. For everything, use --all.')
    const r = await local.rpc('bridge', { op: 'reimport', network: 'slack', ...(all ? { all: true } : {}), ...(days !== undefined ? { days: Number(days) } : {}), ...(flag(args, '--per-chat') ? { perChat: Number(flag(args, '--per-chat')) } : {}) })
    return say(`Reading Slack again: ${num(r.total)} conversations${all ? ' (all history)' : days !== undefined ? ` (the last ${days} days)` : ''}. What is already here is left as it is. \`waffles slack status\` shows how far it is.`)
  }
  say('Usage: waffles slack link [--app] [--open] | waffles slack chats | waffles slack status | waffles slack unlink [workspace] | waffles slack reimport [--days N | --all] | waffles slack manifest [--link]')
}

// Teams' line(s) for `waffles status` and `waffles teams status`.
function teamsLines(s: any, full = false): string[] {
  if (!s || s.status === 'unlinked' || !s.status) return full || s?.reason === 'signed_out' ? [s?.error?.message ? `Teams: not connected. ${s.error.message}` : 'Teams: not connected. `waffles teams link` to read your Teams chats here.'] : []
  if (s.status === 'linking') return ['Teams: waiting for you to finish signing in.']
  const out = [s.mode === 'local' ? `Teams: reading the Teams app on ${THIS}${s.account ? ` (${s.account})` : ''}, read-only (reply in Teams itself)` : `Teams: connected${s.account ? ` as ${s.account}` : ''} through Microsoft, read-only (reply in Teams itself)`]
  if (s.here) out.push(`  Here: ${num(s.here.chats)} chats and channels, ${num(s.here.messages)} messages`)
  if (s.importing) out.push(`  Importing history: ${num(s.importing.done)} of at most ${num(s.importing.total)} messages`)
  else if (full && s.imported) out.push(`  Last import: ${num(s.imported.messages)} messages from ${num(s.imported.chats)} chats and channels, ${ago(s.imported.at)}`)
  if (s.warning) out.push(`  Note: ${s.warning}`)
  if (s.waiting) out.push(`  Waiting: ${s.waiting}`)
  if (s.error?.message) out.push(`  Problem: ${s.error.message}`)
  if (s.stalled?.message) out.push(`  Not updating: ${s.stalled.message}`)
  if (s.mode === 'local' && full) out.push("  Only what the Teams app has loaded is here. For a work account, this reads your organization's Teams data without your organization approving an app.")
  return out
}

async function status() {
  const cfg = loadConfig(home)
  const local = localClient({ home })
  const h = await local.health()
  say(cfg.user ? `Signed in as ${cfg.user.name}${cfg.user.email ? ` <${cfg.user.email}>` : ''}` : 'Not signed in. Run `waffles login`.')
  say(`Server: ${cfg.server}`)
  say(nodeLine(h))
  if (!h.ok) return
  try {
    const s = await local.rpc('status')
    if (s.outbox) say(`Waiting to send: ${s.outbox}`)
    if (s.agent) say(agentLine(s.agent))
    const wa = s.bridges?.whatsapp
    if (wa && s.signedIn) for (const l of whatsappLines(await local.rpc('bridge', { op: 'status', network: 'whatsapp' }).catch(() => wa))) say(l)
    else if (wa?.available) say(!wa.needsConnect ? `WhatsApp: found on ${THIS}; it starts coming in once you sign in (\`waffles login\`).` : `WhatsApp: found on ${THIS}. Sign in (\`waffles login\`), then connect it with \`waffles whatsapp link\`.`)
    else if (wa?.available === false && isWindows()) say("WhatsApp: WhatsApp for Windows isn't on this computer. Once it is (and signed in), run `waffles whatsapp link`. Or sign in to web.whatsapp.com in Firefox and restart Waffles.")
    const sl = s.bridges?.slack
    if (sl && s.signedIn) for (const l of slackLines(await local.rpc('bridge', { op: 'status', network: 'slack' }).catch(() => sl))) say(l)
    if (s.bridges?.teams && s.signedIn) for (const l of teamsLines(await local.rpc('bridge', { op: 'status', network: 'teams' }).catch(() => s.bridges.teams))) say(l)
    if (s.bridges?.discord && s.signedIn) for (const l of discordLines(await local.rpc('bridge', { op: 'status', network: 'discord' }).catch(() => s.bridges.discord))) say(l)
    if (s.bridges?.imessage?.mode && s.signedIn) for (const l of imessageLines(await local.rpc('bridge', { op: 'status', network: 'imessage' }).catch(() => s.bridges.imessage))) say(l)
    if (s.bridges?.telegram && s.signedIn) for (const l of telegramLines(await local.rpc('bridge', { op: 'status', network: 'telegram' }).catch(() => s.bridges.telegram))) say(l)
  } catch {}
}

const flag = (args: string[], name: string) => {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : undefined
}

async function whatsapp(sub: string | undefined, args: string[]) {
  const local = localClient({ home })
  const h = await local.health()
  if (!h.ok) return say(nodeLine(h))
  if (sub === 'status' || sub === undefined) {
    const s = await local.rpc('bridge', { op: 'status', network: 'whatsapp' })
    for (const l of whatsappLines(s, true)) say(l)
    return
  }
  if (sub === 'reimport') {
    const all = args.includes('--all')
    const days = flag(args, '--days')
    if (days !== undefined && !/^\d+$/.test(days)) return say('--days takes a number of days, like --days 90. For everything, use --all.')
    const r = await local.rpc('bridge', { op: 'reimport', network: 'whatsapp', ...(all ? { all: true } : {}), ...(days !== undefined ? { days: Number(days) } : {}), ...(flag(args, '--per-chat') ? { perChat: Number(flag(args, '--per-chat')) } : {}), ...(flag(args, '--chats') ? { chats: Number(flag(args, '--chats')) } : {}) })
    say(`Reading WhatsApp again: ${num(r.total)} messages${all ? ' (all history)' : days !== undefined ? ` (the last ${days} days)` : ''}. What is already here is left as it is.`)
    // Follow it; the import carries on in the node if this is interrupted.
    const tty = process.stdout.isTTY
    for (let i = 0; i < 3600; i++) {
      const s = await local.rpc('bridge', { op: 'status', network: 'whatsapp' }).catch(() => null)
      if (!s) { await Bun.sleep(1000); continue }
      if (!s.importing) {
        if (tty) process.stdout.write('\r\x1b[K')
        return say(`Done. Here now: ${num(s.here?.chats)} chats, ${num(s.here?.messages)} messages.`)
      }
      if (tty) process.stdout.write(`\r\x1b[K  ${num(s.importing.done)} of ${num(s.importing.total)}`)
      else if (i % 10 === 0) say(`  ${num(s.importing.done)} of ${num(s.importing.total)}`)
      await Bun.sleep(500)
    }
    return
  }
  if (sub === 'link' || sub === 'unlock') {
    // Windows, and ZapZap on Linux: connecting takes the key that reads message
    // text from the WhatsApp app as it starts (./bridges/whatsapp-unlock.ts).
    // `unlock` takes it again (after WhatsApp was linked again here). Done from
    // this terminal, in the person's own session, and handed to the node.
    const s = await local.rpc('bridge', { op: 'status', network: 'whatsapp' })
    if (s.status === 'linked' && sub === 'link') return say('WhatsApp is already connected.')
    if (process.platform === 'darwin' || s.via === 'firefox') { const r = await local.rpc('bridge', { op: 'link', network: 'whatsapp' }); return say(r.status === 'linked' ? 'WhatsApp is connected.' : `WhatsApp: not connected. ${r.message || ''}`) }
    if (s.available === false) return say(`WhatsApp: ${isWindows() ? "WhatsApp for Windows isn't" : "ZapZap isn't"} set up on this computer. Open it, sign in, then try again.`)
    const { unlock, saveCapture } = await import('./bridges/whatsapp-unlock')
    say('This closes WhatsApp and opens it again, twice, to read its key. Nothing is sent anywhere.')
    try {
      const capture = await unlock({ say: (l) => say(`  ${l}`) })
      await local.rpc('bridge', { op: 'link', network: 'whatsapp', capture: saveCapture(home, capture) })
    } catch (e) { return say(`WhatsApp: not connected. ${(e as Error).message}`) }
    say('WhatsApp is connected. Your chats are coming in.')
    return
  }
  say('Usage: waffles whatsapp status | waffles whatsapp reimport [--days N | --all] [--per-chat N] [--chats N] | waffles whatsapp link | waffles whatsapp unlock | waffles whatsapp chats')
}

async function teams(sub: string | undefined, args: string[]) {
  // A look at the Teams app's own cache on this computer, as counts and field
  // names only (no words, names or ids). Read-only; needs no node.
  if (sub === 'inspect') {
    const { discoverTeamsCaches, inspectTeamsCache } = await import('./bridges/teams-local')
    const dirs = args.filter((a) => !a.startsWith('--')).length ? args.filter((a) => !a.startsWith('--')) : discoverTeamsCaches()
    if (!dirs.length) return say("No Teams cache found on this computer.")
    for (const d of dirs) say(JSON.stringify({ profile: d.split(/[\\/]/).slice(-3, -2)[0], ...inspectTeamsCache(d) }, null, 2))
    return
  }
  const local = localClient({ home })
  const h = await local.health()
  if (!h.ok) return say(nodeLine(h))
  const st = () => local.rpc('bridge', { op: 'status', network: 'teams' })
  if (sub === 'status' || sub === undefined) {
    for (const l of teamsLines(await st(), true)) say(l)
    return
  }
  if (sub === 'link') {
    const device = args.includes('--device')
    const r = await local.rpc('bridge', { op: 'link', network: 'teams', ...(device ? { device: true } : {}), ...(args.includes('--chats-only') ? { channels: false } : {}) })
    if (r.status === 'linked' && !r.url) {
      const s = await st().catch(() => null)
      if (s?.mode === 'local') return say(`Connected: Waffles reads the Teams app's own copy of your chats on ${THIS} (read-only; reply in Teams). \`waffles teams status\` shows what came in.\nFor a work account, this reads your organization's Teams data without your organization approving an app.`)
      return say(`Teams is already connected${r.account ? ` as ${r.account}` : ''}.`)
    }
    if (device) say(`On any device, open ${r.url} and enter the code ${r.code}, then sign in with your work account.`)
    else {
      say(`Sign in with your work account in the browser:\n  ${r.url}`)
      if (!args.includes('--no-open')) openInBrowser(r.url)
    }
    say('Waiting for you to finish there…')
    for (let i = 0; i < 1200; i++) {
      await Bun.sleep(1000)
      const s = await st().catch(() => null)
      if (!s) continue
      if (s.status === 'linked') {
        say(`Connected${s.account ? ` as ${s.account}` : ''}. Your recent Teams chats are coming in; \`waffles teams status\` shows how far along it is.`)
        if (s.warning) say(s.warning)
        return
      }
      if (s.status === 'unlinked') return say(s.error?.message || "Teams didn't connect.")
    }
    return say('Gave up waiting. Run `waffles teams link` again when you are ready.')
  }
  if (sub === 'reimport') {
    const all = args.includes('--all')
    const days = flag(args, '--days')
    if (days !== undefined && !/^\d+$/.test(days)) return say('--days takes a number of days, like --days 30. For everything, use --all.')
    const r = await local.rpc('bridge', { op: 'reimport', network: 'teams', ...(all ? { all: true } : {}), ...(days !== undefined ? { days: Number(days) } : {}), ...(flag(args, '--per-chat') ? { perChat: Number(flag(args, '--per-chat')) } : {}), ...(flag(args, '--chats') ? { chats: Number(flag(args, '--chats')) } : {}) })
    return say(`Reading Teams again (at most ${num(r.total)} messages${all ? ', all history' : days !== undefined ? `, the last ${days} days` : ''}). \`waffles teams status\` shows how far along it is.`)
  }
  if (sub === 'unlink') {
    await local.rpc('bridge', { op: 'unlink', network: 'teams' })
    return say('Teams is disconnected and its sign-in forgotten. What came in stays here.')
  }
  say('Usage: waffles teams link [--chats-only] [--device] | status | reimport [--days N | --all] | unlink | inspect [folder]')
}

// iMessage's line(s) for `waffles status` and `waffles imessage status`.
function imessageLines(s: any, full = false): string[] {
  if (s?.code === 'not_set_up') return full ? ['iMessage comes in on a Mac only, through Waffles for Mac: it reads the Messages app there.'] : []
  if (!s || s.status === 'unlinked' || !s.status) return full ? [s?.error?.message ? `iMessage: not connected. ${s.error.message}` : 'iMessage: not connected. `waffles imessage link` to read the Messages app on this Mac.'] : []
  const out = [`iMessage: reading the Messages app on this Mac${s.account ? ` (${s.account})` : ''}, read-only (reply in Messages itself)`]
  if (s.here) out.push(`  Here: ${num(s.here.chats)} chats, ${num(s.here.messages)} messages`)
  if (s.importing) out.push(`  Importing: ${num(s.importing.done)} of ${num(s.importing.total)} messages`)
  else if (full && s.imported) out.push(`  Last import: ${num(s.imported.messages)} messages from ${num(s.imported.chats)} chats, ${ago(s.imported.at)}`)
  if (full && s.history?.partial) out.push(`  Only part of the history is here${s.history.days ? ` (the last ${s.history.days} days)` : ''}. \`waffles imessage reimport --all\` brings in the rest.`)
  if (s.error?.message) out.push(`  Problem: ${s.error.message}`)
  return out
}

async function imessage(sub: string | undefined, args: string[]) {
  // A look at the Messages database on this Mac, as counts only (no names, no
  // text). Reads it from this program, so macOS judges the terminal, not the app.
  if (sub === 'inspect') {
    const { inspectMessages } = await import('./bridges/imessage-local')
    return say(JSON.stringify(inspectMessages(args.find((a) => !a.startsWith('--'))), null, 2))
  }
  const local = localClient({ home })
  const h = await local.health()
  if (!h.ok) return say(nodeLine(h))
  const st = () => local.rpc('bridge', { op: 'status', network: 'imessage' })
  if (sub === 'status' || sub === undefined) {
    for (const l of imessageLines(await st(), true)) say(l)
    return
  }
  if (sub === 'link') {
    await local.rpc('bridge', { op: 'link', network: 'imessage' })
    return say('Connected: Waffles reads the Messages app\'s chats on this Mac (read-only; reply in Messages). Nothing is sent, and nothing leaves this Mac.\nEvery chat with a person or a group comes in, with its history; texts from short codes and named senders (one-time codes, delivery notices) are left out. `waffles imessage chats` chooses which chats; `waffles imessage status` shows how far along it is.')
  }
  if (sub === 'reimport') {
    const all = args.includes('--all')
    const days = flag(args, '--days')
    if (days !== undefined && !/^\d+$/.test(days)) return say('--days takes a number of days, like --days 30. For everything, use --all.')
    const r = await local.rpc('bridge', { op: 'reimport', network: 'imessage', ...(all ? { all: true } : {}), ...(days !== undefined ? { days: Number(days) } : {}) })
    return say(`Reading Messages again (${num(r.total)} messages${all ? ', all history' : days !== undefined ? `, the last ${days} days` : ''}). What is already here is left as it is. \`waffles imessage status\` shows how far along it is.`)
  }
  if (sub === 'unlink') {
    await local.rpc('bridge', { op: 'unlink', network: 'imessage' })
    return say('iMessage is disconnected: Waffles stops reading the Messages app. What came in stays here.')
  }
  say('Usage: waffles imessage link | status | reimport [--days N | --all] | unlink | inspect')
}

// Telegram's line(s) for `waffles status` and `waffles telegram status`.
function telegramLines(s: any, full = false): string[] {
  if (!s || s.status === 'unlinked' || !s.status) {
    if (!full) return []
    if (s && s.available === false) return ["Telegram: this copy of Waffles has no Telegram app id, so it can't sign in to Telegram."]
    return [s?.error?.message ? `Telegram: not connected. ${s.error.message}` : 'Telegram: not connected. `waffles telegram link` to sign in with your phone.']
  }
  if (s.status === 'linking') return ['Telegram: waiting for you to finish signing in (`waffles telegram link`).']
  const out = [`Telegram: signed in as ${s.accountName || s.account || 'you'}, read-only (reply in Telegram itself)`]
  const k = s.chats
  if (k && k.total !== null) out.push(k.connected ? `  Chats switched on: ${num(k.connected)} of ${num(k.total)}` : `  No chat is switched on yet, so nothing comes in. \`waffles telegram chats\` lists them; \`waffles telegram chats connect <name>\` switches one on.`)
  if (s.here?.messages) out.push(`  Here: ${num(s.here.chats)} chats, ${num(s.here.messages)} messages`)
  if (s.importing) out.push(`  Bringing in history: ${num(s.importing.done)} of ${num(s.importing.total)} chats`)
  if (s.error?.message) out.push(`  Problem: ${s.error.message}`)
  if (full) out.push('  This session is listed in Telegram under Settings › Devices. `waffles telegram unlink` ends it.')
  return out
}

async function telegram(sub: string | undefined, args: string[]) {
  const local = localClient({ home })
  const h = await local.health()
  if (!h.ok) return say(nodeLine(h))
  const st = async () => ({ ...(await local.rpc('bridge', { op: 'status', network: 'telegram' })), chats: (await local.rpc('state').catch(() => null))?.bridges?.telegram?.chats })
  if (sub === 'status' || sub === undefined) {
    for (const l of telegramLines(await st(), true)) say(l)
    return
  }
  if (sub === 'link') {
    let r = await local.rpc('bridge', { op: 'link', network: 'telegram' })
    if (r.status !== 'linked') {
      const { default: encodeQR } = await import('qr')
      const ask = secretLines()
      say('Waffles signs in to your Telegram account as one more device, to read the chats you then switch on. It never sends and never marks anything read.')
      say('On your phone: Telegram › Settings › Devices › Link Desktop Device, and scan this code. It changes every half minute.\n')
      let shown = ''
      const until = Date.now() + 5 * 60_000
      while (r.status === 'linking' && Date.now() < until) {
        if (r.needsPassword) {
          if (r.error?.code === 'telegram_wrong_password') say(r.error.message)
          const password = await ask("Your Telegram two-step password (it goes to Telegram from this computer, and isn't kept): ")
          if (!password) { await local.rpc('bridge', { op: 'unlink', network: 'telegram' }); return say('Cancelled.') }
          await local.rpc('bridge', { op: 'link', network: 'telegram', password })
          shown = ''
        } else if (r.qr?.url && r.qr.url !== shown) {
          shown = r.qr.url
          say(encodeQR(shown, 'ascii'))
        }
        await Bun.sleep(1000)
        r = await local.rpc('bridge', { op: 'status', network: 'telegram' })
      }
      if (r.status !== 'linked') {
        if (r.status === 'linking') await local.rpc('bridge', { op: 'unlink', network: 'telegram' }).catch(() => {})
        return say(r.error?.message || 'Telegram was not connected: the code was not scanned in time. Run `waffles telegram link` again.')
      }
    }
    return say(`Connected as ${r.accountName || r.account || 'you'}. No chat comes in yet: you choose them.\n\`waffles telegram chats\` lists your chats; \`waffles telegram chats connect <name>\` switches one on, and brings in its recent history.\nBots, channels, Saved Messages, protected chats and self-destructing messages are never read.`)
  }
  if (sub === 'reimport') {
    const all = args.includes('--all')
    const days = flag(args, '--days')
    if (days !== undefined && !/^\d+$/.test(days)) return say('--days takes a number of days, like --days 30. For everything, use --all.')
    const r = await local.rpc('bridge', { op: 'reimport', network: 'telegram', ...(all ? { all: true } : {}), ...(days !== undefined ? { days: Number(days) } : {}) })
    return say(`Reading ${num(r.total)} Telegram chat${r.total === 1 ? '' : 's'} again${all ? ', all history' : days !== undefined ? `, the last ${days} days` : ''}. \`waffles telegram status\` shows how far along it is.`)
  }
  if (sub === 'unlink') {
    await local.rpc('bridge', { op: 'unlink', network: 'telegram' })
    return say('Telegram is disconnected: Waffles signed out, and the session is gone from Telegram\'s Devices list. What came in stays here.')
  }
  say('Usage: waffles telegram link | status | chats [connect|disconnect <name>...] | reimport [--days N | --all] | unlink')
}

// Discord's line(s) for `waffles status` and `waffles discord status`.
function discordLines(s: any, full = false): string[] {
  if (!s || s.status === 'unlinked' || !s.status) return full ? [s?.error?.message ? `Discord: not connected. ${s.error.message}` : 'Discord: not connected. `waffles discord link` to read the chats the Discord app has loaded.'] : []
  const out = [`Discord: reading the Discord app on ${THIS}, read-only (reply in Discord itself)`]
  if (s.here) out.push(`  Here: ${num(s.here.chats)} chats and channels, ${num(s.here.messages)} messages`)
  if (s.importing) out.push(`  Importing: ${num(s.importing.done)} of ${num(s.importing.total)} messages`)
  else if (full && s.imported) out.push(`  Last import: ${num(s.imported.messages)} messages from ${num(s.imported.chats)} chats, ${ago(s.imported.at)}`)
  if (full && s.cache) out.push(`  In the app's cache: ${num(s.cache.dms)} DMs, ${num(s.cache.groups)} group DMs, ${num(s.cache.channels)} server channels`)
  if (s.error?.message) out.push(`  Problem: ${s.error.message}`)
  if (s.stalled?.message) out.push(`  Not updating: ${s.stalled.message}`)
  if (full && s.note) out.push(`  ${s.note}`)
  return out
}

async function discord(sub: string | undefined, args: string[]) {
  // A look at the Discord app's cache on this computer, as counts only (no
  // words, names or ids). Read-only; needs no node.
  if (sub === 'inspect') {
    const { findDiscordCaches } = await import('./bridges/discord-cache')
    const { inspectDiscordCache } = await import('./bridges/discord-local')
    const dirs = args.filter((a) => !a.startsWith('--')).length ? args.filter((a) => !a.startsWith('--')) : findDiscordCaches()
    if (!dirs.length) return say('No Discord app data found on this computer.')
    for (const d of dirs) say(JSON.stringify({ app: d.split(/[\\/]/).pop(), ...inspectDiscordCache(d) }, null, 2))
    return
  }
  const local = localClient({ home })
  const h = await local.health()
  if (!h.ok) return say(nodeLine(h))
  const st = () => local.rpc('bridge', { op: 'status', network: 'discord' })
  if (sub === 'status' || sub === undefined) {
    for (const l of discordLines(await st(), true)) say(l)
    return
  }
  if (sub === 'link') {
    await local.rpc('bridge', { op: 'link', network: 'discord' })
    return say(`Connected: Waffles reads the Discord app's own copy of the chats it has loaded on ${THIS} (read-only; reply in Discord). Nothing is sent to Discord.\nOnly chats you have opened in the Discord app come in, as they were when you last opened them. \`waffles discord status\` shows what came in.`)
  }
  if (sub === 'reimport') {
    const all = args.includes('--all')
    const days = flag(args, '--days')
    if (days !== undefined && !/^\d+$/.test(days)) return say('--days takes a number of days, like --days 30. For everything, use --all.')
    const r = await local.rpc('bridge', { op: 'reimport', network: 'discord', ...(all ? { all: true } : {}), ...(days !== undefined ? { days: Number(days) } : {}) })
    return say(`Reading Discord again (${num(r.total)} messages last time${all ? ', all history' : days !== undefined ? `, now the last ${days} days` : ''}). What is already here is left as it is. \`waffles discord status\` shows how far along it is.`)
  }
  if (sub === 'unlink') {
    await local.rpc('bridge', { op: 'unlink', network: 'discord' })
    return say('Discord is disconnected: Waffles stops reading the Discord app. What came in stays here.')
  }
  say('Usage: waffles discord link | status | reimport [--days N | --all] | unlink | inspect [folder]')
}

// Email: which accounts, and adding a Gmail one by signing in. The node keeps
// the secret; this only shows the consent page and waits for the account.
async function email(sub: string | undefined, args: string[]) {
  const local = localClient({ home })
  const h = await local.health()
  if (!h.ok) return say(nodeLine(h))
  const status = () => local.rpc('bridge', { op: 'status', network: 'email' }).catch((e) => ({ status: 'unlinked', error: { message: (e as Error).message } }))
  const lines = (s: any) => {
    const out = [`Email: ${s.status === 'linked' ? 'on' : 'off'}${s.importing ? `, bringing in ${num(s.importing.done)} of ${num(s.importing.total)}` : ''}`]
    for (const a of s.accounts || []) out.push(`  ${a.kind} ${a.address || a.id}${a.on ? '' : ' (off)'}: ${num(a.messages || 0)} messages`)
    if (s.here) out.push(`  Here: ${num(s.here.chats)} conversations, ${num(s.here.messages)} messages`)
    if (s.error?.message) out.push(`  ${s.error.message}`)
    return out
  }
  if (sub === 'status' || sub === undefined) { for (const l of lines(await status())) say(l); return }
  if (sub === 'connect' && (args[0] || 'gmail') === 'gmail') {
    const before = new Set(((await status()).accounts || []).map((a: any) => a.id))
    const r = await local.rpc('bridge', { op: 'connect', network: 'email', provider: 'gmail', ...(args[1] ? { hint: args[1] } : {}) })
    say('Opening Google so you can let Waffles read this Gmail account (read-only). If no browser opens, go to:')
    say(r.url)
    if (process.env.WAFFLES_NO_BROWSER !== '1') openInBrowser(r.url)
    for (let i = 0; i < 600; i++) {
      await Bun.sleep(1000)
      const s = await status()
      const added = (s.accounts || []).find((a: any) => !before.has(a.id))
      if (added) { say(`Connected ${added.address}. Its mail is coming in now; \`waffles email status\` shows how far.`); return }
    }
    return say('No account was connected within ten minutes. Run it again when ready.')
  }
  if (sub === 'disconnect' && args[0]) {
    await local.rpc('bridge', { op: 'disconnect', network: 'email', account: args[0] })
    return say(`Disconnected ${args[0]}: its access and its mail on this machine are gone.`)
  }
  say('Usage: waffles email status | waffles email connect gmail [address] | waffles email disconnect <account id>')
}

// Restart the node the service runs. Asked nicely (SIGTERM, so it finishes
// what it is writing; an import carries on from where it was), then started
// again. launchd won't start a job twice within ten seconds, so this can
// take that long.
async function restartService() {
  if (!serviceInstalled(home)) return say("Waffles isn't set to run by itself here. `waffles service install` does that (and starts it).")
  if (process.platform === 'linux') {
    const r = Bun.spawnSync(['systemctl', '--user', 'restart', unitName(home)], { stdout: 'pipe', stderr: 'pipe' })
    if (r.exitCode !== 0) throw new Error(`systemctl couldn't restart ${unitName(home)}: ${r.stderr.toString().trim()}`)
  } else if (isWindows()) {
    // The supervisor starts the node again once it stops; with no supervisor, start one.
    if (supervisorPid(home)) {
      const { apiInfo } = await import('./paths')
      const pid = apiInfo(home)?.pid
      if (pid) try { process.kill(pid) } catch {}
    } else {
      await stopWindows(home)
      startWindows(home)
    }
  } else {
    const target = `gui/${process.getuid?.() ?? 501}/${serviceLabel()}`
    const launchctl = (...a: string[]) => Bun.spawnSync(['launchctl', ...a], { stdout: 'pipe', stderr: 'pipe' })
    const pid = Number(/\bpid = (\d+)/.exec(launchctl('print', target).stdout.toString())?.[1] || 0)
    const gone = () => { try { process.kill(pid, 0); return false } catch { return true } }
    if (pid) {
      try { process.kill(pid, 'SIGTERM') } catch {}
      for (let i = 0; i < 80 && !gone(); i++) await Bun.sleep(100)
    }
    // Start it now (-k also ends one that ignored the request to stop).
    const r = launchctl('kickstart', ...(pid && !gone() ? ['-k'] : []), target)
    if (r.exitCode !== 0) throw new Error(`launchctl couldn't start ${target}: ${r.stderr.toString().trim() || r.stdout.toString().trim()}`)
  }
  say('Restarting (this can take ten seconds)…')
  const local = localClient({ home })
  for (let i = 0; i < 100; i++) {
    const h = await local.health({ patientMs: 500 })
    if (h.ok) return say(`Restarted. ${nodeLine(h)}`)
    await Bun.sleep(200)
  }
  say("Restarted, but the node hasn't answered yet. `waffles status` in a moment will say how it is.")
}

// ── Settings (the same as waffles_settings) ──────────────────────────────
// `waffles settings [read|guide] [--json]`, `waffles settings set k=v … [--confirm]`.
// An installing agent with a shell uses this before the MCP tools appear.
async function settingsCmd(sub = 'read', args: string[]) {
  const json = args.includes('--json')
  if (sub === 'set' || sub === 'change') {
    const changes: Record<string, unknown> = {}
    for (const a of args) {
      const m = a.match(/^([A-Za-z]+)=(.*)$/)
      if (!m) continue
      const [, k, v] = m
      if (k === 'learnFrom') changes[k] = Object.fromEntries(v.split(',').filter(Boolean).map((x) => (x.startsWith('-') ? [x.slice(1), false] : [x, true])))
      else if (k === 'alwaysOnAgent') changes[k] = /^(on|true|yes|1)$/i.test(v)
      else if (k === 'turnsPerDay' || k === 'apiSafetyCapUsdPerDay') changes[k] = Number(v)
      else changes[k] = v
    }
    if (!Object.keys(changes).length) return say('Usage: waffles settings set alwaysOnAgent=on quietHours=off learnFrom=whatsapp,-slack turnsPerDay=30 harness=auto [--confirm]')
    const r = await nodeRpc('settings', { action: 'change', changes, confirm: args.includes('--confirm') })
    if (json) return say(JSON.stringify(r, null, 2))
    if (r.needsConfirm) {
      say('Nothing changed yet. These need your yes:')
      for (const n of r.needsConfirm) say(`  ${n.key}${n.to !== undefined ? ` → ${n.to}` : ''}: ${n.why}`)
      return say('Run the same command again with --confirm to go ahead.')
    }
    return say(r.changed ? `Changed: ${r.did.join('; ')}` : r.message || 'Nothing to change.')
  }
  const r = await nodeRpc('settings', { action: sub === 'guide' ? 'guide' : 'read' })
  if (json) return say(JSON.stringify(r, null, 2))
  if (sub === 'guide') {
    say(r.whatItIs)
    for (const st of r.steps) say(`\n${st.step}. ${st.ask || st.say}${st.recommended !== undefined ? `\n   recommended: ${JSON.stringify(st.recommended)}` : ''}${st.onThisComputer ? `\n   ${st.onThisComputer.join('\n   ')}` : ''}${st.cantYet ? `\n   (not yet: ${st.cantYet})` : ''}`)
    return say(`\n${r.afterwards}`)
  }
  for (const x of r.settings) say(`${x.label}: ${typeof x.value === 'object' && x.value ? JSON.stringify(x.value) : x.value ?? 'none'}\n   ${x.explain}\n   change: ${x.ifChanged}${x.problem ? `\n   now: ${x.problem}` : ''}`)
  say('')
  for (const x of r.notHere) say(`${x.label}: ${x.value ? `${x.value}. ` : ''}${x.explain}`)
}

// ── The always-on agent ──────────────────────────────────────────────────
async function nodeRpc(method: string, params: Record<string, unknown> = {}) {
  const local = localClient({ home })
  const h = await local.health()
  if (!h.ok) { say(nodeLine(h)); process.exit(1) }
  return local.rpc(method, params) as Promise<any>
}
const when = (t: number) => new Date(t).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
const opt = (args: string[], name: string) => flag(args, `--${name}`)
const positional = (args: string[]) => { const out: string[] = []; for (let i = 0; i < args.length; i++) { if (args[i].startsWith('--')) { i++; continue } out.push(args[i]) } return out }

function agentLine(a: any): string {
  if (!a) return 'Agent: not available on this node.'
  const t = a.today
  return [
    `Agent: ${a.on ? 'on' : 'off'}${a.working ? ` (working: ${a.working})` : a.waiting ? ` (${a.waiting} waiting)` : ''}, ${a.harness}${a.harnessSetting === 'auto' ? ' (auto)' : ''} / ${a.model}`,
    a.runsOn ? `  runs on: ${a.runsOn}` : '',
    // Money only when the AI app bills per use (an API key): on a subscription there is no bill.
    `  today: ${t.turns} of ${t.turnsPerDay} turns, ${num(t.tokens)} tokens${t.usd !== undefined ? `, $${Number(t.usd).toFixed(2)} of the $${Number(t.apiUsdPerDay).toFixed(2)} API safety cap` : ''}${a.over ? ` (stopped for today: ${a.over})` : ''}`,
    `  quiet hours: ${a.quiet.start === a.quiet.end ? 'none (works through the night)' : `${a.quiet.start}:00-${a.quiet.end}:00${a.quiet.now ? ' (now)' : ''}`}; learns from: ${Object.entries(a.sources).filter(([, v]) => v).map(([k]) => (k === 'waffles' ? 'Waffles' : k)).join(', ') || 'nothing'}; calendar: ${a.calendar || 'none'}; documents: ${a.documents || 'none'}`,
    a.digest ? `  digest: ${a.digest} new (waffles digest)` : '',
    a.problem ? `  can't run: ${a.problem}` : '',
  ].filter(Boolean).join('\n')
}

async function agentCmd(sub = 'status', args: string[]) {
  switch (sub) {
    case 'on': case 'off': {
      const a = await nodeRpc('agent', { op: sub })
      say(agentLine(a))
      if (sub === 'on') say("\nIt answers other people's agents within each person's tier, gives context after your human messages, and puts anything for you in `waffles digest`. It never messages a person for you. It runs on your own Claude Code or Codex sign-in: on a subscription, turns count toward your plan's usage and nothing is billed. `waffles settings` explains the rest.")
      return
    }
    case 'status':
      return say(agentLine(await nodeRpc('agent', { op: 'status' })))
    case 'log': {
      const { log } = await nodeRpc('agent', { op: 'log', limit: Number(opt(args, 'n') || 30) })
      if (!log.length) return say('Nothing yet.')
      for (const r of log.reverse()) say(`${when(r.at)}  ${String(r.kind).padEnd(8)} ${String(r.outcome || '').padEnd(8)} ${r.did?.length ? r.did.join(', ') : ''}${r.why ? ` (${r.why})` : ''}${r.usage ? `  ${num((r.usage.inputTokens || 0) + (r.usage.outputTokens || 0))} tok` : ''}${r.note ? `\n    ${String(r.note).split('\n').pop()}` : ''}`)
      return
    }
    case 'set': {
      const p: Record<string, unknown> = {}
      if (opt(args, 'model') !== undefined) p.model = opt(args, 'model') === 'default' ? '' : opt(args, 'model')
      if (opt(args, 'harness')) p.harness = opt(args, 'harness')
      if (opt(args, 'turns')) p.turnsPerDay = Number(opt(args, 'turns'))
      // Only used when the AI app is billed per use (an API key): a safety cap.
      if (opt(args, 'usd')) p.apiUsdPerDay = Number(opt(args, 'usd'))
      if (opt(args, 'usd-per-turn')) p.apiUsdPerTurn = Number(opt(args, 'usd-per-turn'))
      const q = opt(args, 'quiet')
      if (q) p.quiet = q === 'off' ? 'off' : { start: Number(q.split('-')[0]), end: Number(q.split('-')[1]) }
      if (opt(args, 'calendar') !== undefined) p.calendar = opt(args, 'calendar') === 'none' ? '' : opt(args, 'calendar')
      if (opt(args, 'documents') !== undefined) p.documents = opt(args, 'documents') === 'none' ? '' : opt(args, 'documents')
      if (opt(args, 'learn-from')) p.sources = Object.fromEntries(String(opt(args, 'learn-from')).split(',').map((x) => [x.trim(), true]))
      if (opt(args, 'stop-learning-from')) p.sources = Object.fromEntries(String(opt(args, 'stop-learning-from')).split(',').map((x) => [x.trim(), false]))
      if (opt(args, 'derived-share')) p.derivedShare = opt(args, 'derived-share')
      return say(agentLine(await nodeRpc('agent', { op: 'set', ...p })))
    }
    case 'tell': {
      const text = positional(args).join(' ').trim()
      if (!text) return say('What should it know? waffles agent tell "hiring a designer for the app" --share team')
      const { item } = await nodeRpc('picture', { op: 'add', text, share: opt(args, 'share'), kind: opt(args, 'kind'), days: opt(args, 'days') })
      return say(`Noted: "${item.text}" (${item.share === 'private' ? 'private: only for judging what matters to you' : `may go to ${item.share} contacts and closer`}). Change it with: waffles agent picture share ${item.id} <tier|private>`)
    }
    case 'picture': {
      const [op, id, val] = positional(args)
      if (op === 'drop') { await nodeRpc('picture', { op: 'drop', id }); return say('Dropped.') }
      if (op === 'share') { const { item } = await nodeRpc('picture', { op: 'edit', id, share: val }); return say(`"${item.text}" now: ${item.share}.`) }
      const { items } = await nodeRpc('picture', { op: 'list' })
      if (!items.length) return say('Nothing yet. Tell it: waffles agent tell "what you are up to"')
      for (const i of items) say(`${i.id}  ${String(i.share).padEnd(12)} ${i.source === 'derived' ? '(worked out) ' : ''}${i.text}`)
      return say('\nshare = the widest tier that may hear of it. waffles agent picture share <id> close|team|group|private, or drop <id>.')
    }
    case 'audit': {
      const who = positional(args).join(' ')
      const a = await nodeRpc('agent_audit', { user: who })
      say(`${a.name}: your tier ${a.tier}; sharing ${a.sharing}`)
      say(`  may volunteer: ${a.volunteers.enrich ? 'context after your messages' : 'nothing unprompted'}${a.volunteers.notesEveryDays ? `, a "what's new" note every ${a.volunteers.notesEveryDays} days at most` : ''}${a.volunteers.freeBusy ? ', free/busy' : ''}`)
      say(`  may pass on: ${a.mayShare.length ? a.mayShare.join(' · ') : 'nothing from your picture'}`)
      say(`\nShared with them (${a.shared.length}):`)
      for (const r of a.shared.slice(0, 20)) say(`  ${when(r.at)}  ${r.by}${r.intent ? ` (${r.intent})` : ''}: ${String(r.text).replace(/\s+/g, ' ').slice(0, 160)}`)
      say(`Received from them (${a.received.length}):`)
      for (const r of a.received.slice(0, 20)) say(`  ${when(r.at)}  ${r.intent || 'message'}: ${String(r.text).replace(/\s+/g, ' ').slice(0, 160)}`)
      if (a.digest.length) { say('Put in your digest:'); for (const d of a.digest.slice(0, 10)) say(`  ${when(d.at)}  ${d.text}`) }
      return say(`\nTurn it down: waffles agent share ${a.name.split(' ')[0]} answers (only answers their agent) or off.`)
    }
    case 'share': {
      const [who, level] = positional(args)
      const a = await nodeRpc('agent_share', { user: who, level })
      return say(`${a.name}: sharing ${a.sharing}.`)
    }
    default:
      return say('Usage: waffles agent on|off|status|log|tell|picture|audit|share|set')
  }
}

async function digestCmd(sub: string | undefined, args: string[]) {
  if (sub === 'seen') { await nodeRpc('digest', { op: 'seen' }); return say('Marked as read.') }
  const { items, unseen } = await nodeRpc('digest', { op: sub === 'all' ? 'all' : 'list' })
  if (!items.length) return say(sub === 'all' ? 'Your agent has not picked anything up yet.' : 'Nothing new. (waffles digest all for everything)')
  for (const d of items) say(`${when(d.at)}  ${d.text}${d.why ? `\n    ${d.why}` : ''}`)
  if (unseen) say(`\n${unseen} new. waffles digest seen marks them read.`)
}

async function main() {
  const [cmd, sub, ...rest] = process.argv.slice(2)
  // `waffles <source> chats` (and `groups`, only groups): which chats come in (cli-chats.ts).
  if ((sub === 'chats' || sub === 'groups') && ['whatsapp', 'slack', 'teams', 'email', 'discord', 'imessage', 'telegram'].includes(cmd)) {
    const local = localClient({ home })
    const h = await local.health()
    if (!h.ok) return say(nodeLine(h))
    return (await import('./cli-chats')).chatsCmd(cmd, rest, (m, p) => local.rpc(m, p), say, sub === 'groups' && !['connect', 'disconnect', 'set'].includes(rest[0]) ? 'group' : undefined)
  }
  switch (cmd) {
    case 'daemon':
      return daemon([sub, ...rest].filter(Boolean) as string[])
    case 'mcp': {
      const { runMcp } = await import('./mcp')
      return runMcp()
    }
    case 'login': {
      const cfg = await login({ home })
      say(`You're in, ${cfg.user?.name}. ${THIS[0].toUpperCase() + THIS.slice(1)} is linked.`)
      const local = localClient({ home })
      const h = await local.health()
      // Not when it is merely busy; and under the Mac app, the app is what runs the node.
      if (!h.ok && !h.busy) say(process.env.WAFFLES_APP ? 'Open Waffles (the app) so messages arrive while you work.' : 'Start the node with `waffles service install` so messages arrive while you work.')
      return
    }
    case 'logout':
      logout(home)
      return say(`${THIS[0].toUpperCase() + THIS.slice(1)} is unlinked. Your messages stay in ${home}.`)
    case 'status':
      return status()
    case 'open': {
      if (sub !== '--browser' && (await showApp(home))) return say('Opened Waffles.')
      const h = await localClient({ home }).health()
      if (!h.base) return say(nodeLine(h))
      // A one-time link: the sidebar page only opens with one (api.ts).
      const url = (await localClient({ home }).openUrl()) || h.base + '/'
      openInBrowser(url)
      return say(`Opened Waffles in your browser (${h.base}).`)
    }
    case 'contacts': {
      const cfg = loadConfig(home)
      if (!cfg.deviceToken) return say('Not signed in. Run `waffles login`.')
      const local = localClient({ home })
      // People from WhatsApp live in the node; there can be thousands, so they are looked up, not listed.
      if (sub === 'whatsapp') {
        const r = await local.rpc('contacts', { summary: true, network: 'whatsapp', query: rest.join(' '), limit: 50 }).catch(() => null)
        if (!r) return say("The node isn't answering, and WhatsApp people are kept there. `waffles status` says how it is.")
        for (const c of r.items) say(`${String(c.name).padEnd(28)} ${c.handle || ''}`)
        return say(r.total ? `${num(r.showing)} of ${num(r.total)} WhatsApp people${r.more ? '. Narrow it with a name: waffles contacts whatsapp <name>' : ''}` : rest.length ? `Nobody in your WhatsApp chats matches "${rest.join(' ')}".` : 'No WhatsApp people here yet.')
      }
      const list = await serverApi(cfg.server, cfg.deviceToken).contacts()
      const wa = Number((await local.rpc('contacts', { summary: true, limit: 1 }).catch(() => null))?.whatsapp || 0)
      for (const c of list) say(`${c.user.name.padEnd(24)} ${c.user.email || ''}`)
      say(`${list.length} Waffles contact${list.length === 1 ? '' : 's'}${wa ? `, ${num(wa)} WhatsApp` : ''}`)
      if (!list.length) say('Nobody you know is on Waffles yet. Run `waffles invite` and send someone the link.')
      if (wa) say('The people from WhatsApp are in your chats: `waffles open`, or look one up with `waffles contacts whatsapp <name>`.')
      return
    }
    case 'invite': {
      const cfg = loadConfig(home)
      if (!cfg.deviceToken) return say('Not signed in. Run `waffles login`.')
      const level = sub
      const levels = TIERS.map((t) => `  ${t.padEnd(13)} ${TIER_PEOPLE[t].who}`).join('\n')
      if (!isTier(level)) return say(`How do you know them? \`waffles invite <level>\`:\n${levels}`)
      const { url } = await serverApi(cfg.server, cfg.deviceToken).invite({ tier: level })
      return say(`Send this link to someone you want on Waffles:\n  ${url}\n\nYou'll be on each other's list as ${TIER_PEOPLE[level].name}. ${TIER_PEOPLE[level].shares}`)
    }
    case 'supervise': {
      const { supervise } = await import('./supervise')
      const stamp = () => new Date().toISOString().slice(0, 19).replace('T', ' ')
      return supervise({ home, log: (line) => { try { appendFileSync(logFile(), `${stamp()} supervisor: ${line}\n`) } catch {} } })
    }
    case 'service':
      if (sub === 'install') {
        say(`Installed. Waffles now starts when you log in (${await installService(home)}).`)
        const hint = lingerHint()
        if (hint) say(hint)
        return
      }
      if (sub === 'uninstall') return say(`Removed ${await uninstallService()}.`)
      if (sub === 'restart') return restartService()
      // Windows: stop the node, and leave it set to start at the next login (the installer uses this before replacing waffles.exe).
      if (sub === 'stop' && isWindows()) { await stopWindows(home); return say('Stopped. It starts again at your next login, or with `waffles service restart`.') }
      return say('Usage: waffles service install|uninstall|restart')
    case 'agent':
      return agentCmd(sub, rest)
    case 'settings':
      return settingsCmd(sub, rest)
    case 'agent-mcp': {
      const { runAgentMcp } = await import('./agent/mcp')
      return runAgentMcp()
    }
    case 'wrapped':
      return (await import('./wrapped')).wrappedCmd(home, [sub, ...rest].filter(Boolean) as string[], say)
    case 'digest':
      return digestCmd(sub, rest)
    case 'whatsapp':
      return whatsapp(sub, rest)
    case 'slack':
      return slack(sub, rest)
    case 'teams':
      return teams(sub, rest)
    case 'email':
      return email(sub, rest)
    case 'discord':
      return discord(sub, rest)
    case 'imessage':
      return imessage(sub, rest)
    case 'telegram':
      return telegram(sub, rest)
    case undefined:
    case 'help':
    case '-h':
    case '--help':
      return say(HELP)
    // For installers: what this `waffles` does. one-reader: on a Mac it never reads
    // another app's data itself, and `waffles mcp` proxies to Waffles.app (mac.ts).
    case 'capabilities':
      return say('one-reader')
    case '--version':
    case 'version': {
      const { VERSION } = await import('./node')
      return say(VERSION)
    }
    default:
      say(`Unknown command "${cmd}".\n`)
      say(HELP)
      process.exit(1)
  }
}

main().catch((e) => {
  console.error((e as Error).message || e)
  process.exit(1)
})
