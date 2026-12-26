// waffles_settings: the person's Waffles settings, for their own AI to read,
// explain and (when they ask) change. People install Waffles through their
// agent; they configure it through their agent too.
//
// Every setting comes back with one line on what it does and one on what
// changing it would do, so the agent can guide rather than guess. The node
// holds the line, not the model:
//   - Changes that widen what Waffles shares or learns from, or that would
//     cost money, need `confirm: true` (the tool's description says to set it
//     only after the person said yes in the conversation). Without it nothing
//     at all is changed, and the answer lists what needs their yes and why.
//   - Narrowing changes (switching off, learning from less, sharing less) go
//     through at once: stopping something is always safe.
//   - Some things are not settings here on purpose: a contact's tier (only
//     the person picks it, in the sidebar), WhatsApp sending (Waffles only
//     reads WhatsApp), feedback (its own tool).
// The always-on agent's own turns can't reach this: a turn token only opens
// `agent_tool` (api.ts).

import { THIS } from '../paths'
import { existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute } from 'node:path'
import { TIER_RANK, type Tier } from '../policy'
import type { Json } from '../store'
import type { Runtime } from './runtime'
import type { CliStatus } from './detect'
import { HARNESS_CHOICES, NETWORK_SOURCES, isItemShare, type ItemShare, type Settings } from './rules'
import { OVERLAY_APPS, OVERLAY_STYLES, OVERLAY_TINTS, parseOverlay, parseOverlayStyle, parseOverlayTint, readOverlay, writeOverlay, type OverlaySetting } from '../overlay'

export class SettingsError extends Error {
  constructor(public code: string, message: string, public data?: Json) { super(message) }
}

export type SettingsCtx = {
  runtime: Runtime
  // The WhatsApp bridge on this computer, if any: linked, and whether it can send (it can't, normally).
  whatsapp: () => { linked: boolean } | null
  // This node's folder, for settings kept beside it (the overlay, which the Mac app reads too).
  home?: string
}

const SOURCE_NAMES: Record<string, string> = { waffles: 'Waffles chats', whatsapp: 'WhatsApp', slack: 'Slack', teams: 'Microsoft Teams', email: 'email' }
const LEARNABLE = NETWORK_SOURCES.filter((s) => s !== 'waffles')
const SHARE_NAMES: Record<ItemShare, string> = { private: 'nobody (kept for you only)', close: 'close contacts', team: 'close and team contacts', group: 'close, team and group contacts', acquaintance: 'every contact' }
// How widely an item may go: higher is wider. 'private' is nobody.
const reach = (s: ItemShare) => (s === 'private' ? -1 : 3 - TIER_RANK[s as Tier])
const hourText = (h: number) => `${String(h).padStart(2, '0')}:00`
const quietText = (q: { start: number; end: number }) => (q.start === q.end ? 'off' : `${q.start}-${q.end}`)

// "22-8", "22:00-08:00", {start, end}, "off", false → {start, end}; start == end is none.
export function parseQuiet(v: unknown): { start: number; end: number } {
  if (v === false || v === null || v === 'off' || v === 'none' || v === '') return { start: 0, end: 0 }
  let start: number, end: number
  if (typeof v === 'string') {
    const m = v.trim().match(/^(\d{1,2})(?::00)?\s*[-–to ]+\s*(\d{1,2})(?::00)?$/)
    if (!m) throw new SettingsError('bad_request', 'quietHours: "off", or hours like "22-8" (from 22:00 to 08:00).')
    start = Number(m[1]); end = Number(m[2])
  } else if (v && typeof v === 'object') {
    start = Number((v as Json).start); end = Number((v as Json).end)
  } else throw new SettingsError('bad_request', 'quietHours: "off", or hours like "22-8".')
  if (![start, end].every((h) => Number.isInteger(h) && h >= 0 && h <= 23)) throw new SettingsError('bad_request', 'quietHours: hours 0-23, like "22-8", or "off".')
  return { start, end }
}

function cliLine(c: CliStatus) { return c.usable ? c.says : `${c.says}${c.why ? ` ${c.why}` : ''}` }

// ── Read ─────────────────────────────────────────────────────────────────
export function readSettings(ctx: SettingsCtx): Json {
  const rt = ctx.runtime
  const s = rt.state.settings()
  const st = rt.status()
  const which = rt.resolved()
  const clis = detected(ctx)
  const billed = which.cli && which.cli.billing !== 'subscription'
  const wa = ctx.whatsapp()
  const learning = LEARNABLE.filter((k) => s.sources[k])
  const settings: Json[] = [
    {
      key: 'alwaysOnAgent', label: 'Always-on agent', value: s.on,
      explain: 'While you\'re away, your agent answers other people\'s agents within what each person\'s tier allows, gives their agent context after you and they talk (a time, a doc), and keeps a digest of what it picked up for you. It never messages a person for you and never approves anything.',
      ifChanged: s.on
        ? 'Off: it stops at once (the turn in flight too) and nothing waits. Your AI in a session still works as before.'
        : `On: it starts answering other people's agents and adding context on its own, using ${which.cli ? which.cli.label : 'your own Claude Code or Codex'} on this computer. Needs confirm: true.`,
      ...(st.problem && s.on ? { problem: st.problem } : {}),
      recommended: true,
    },
    {
      key: 'harness', label: 'Which AI runs it', value: s.harness, using: which.name || null,
      options: [...HARNESS_CHOICES],
      explain: 'It runs on an AI app already signed in on this computer, with your own plan: Claude Code (your Claude subscription) or Codex (your ChatGPT plan). "auto" picks one signed in with a subscription, Claude Code first. Waffles doesn\'t charge for it.',
      onThisComputer: clis.map(cliLine),
      ...(which.cli ? { runsOn: which.cli.says } : which.why ? { problem: which.why } : {}),
      ifChanged: 'The other app\'s maker (Anthropic for Claude Code, OpenAI for Codex) then sees what the agent\'s turns see. Choosing an app that uses an API key costs money per turn (a daily safety cap applies). Needs confirm: true when it changes which company runs it, or when it costs money.',
      recommended: 'auto',
    },
    {
      key: 'turnsPerDay', label: 'Turns a day', value: s.turnsPerDay, today: st.today.turns,
      explain: 'The most times a day it may wake the AI (one turn answers one question or settles one exchange; most messages need none). Turns count toward your Claude or ChatGPT plan\'s usage limits like any other use; there is no bill.',
      ifChanged: 'Fewer: when they run out, what arrives waits in your digest till tomorrow. More: it can keep up on busy days, using more of your plan.',
      recommended: 30, range: [0, 500],
    },
    {
      key: 'quietHours', label: 'Quiet hours', value: quietText(s.quiet),
      explain: s.quiet.start === s.quiet.end
        ? 'Off: it works through the night. It only runs when something arrives (another agent asks, or you and someone talk), so a quiet night costs nothing.'
        : `It waits from ${hourText(s.quiet.start)} to ${hourText(s.quiet.end)}: what arrives then is handled in the morning, except a close or team contact's agent asking something (answered; nobody is woken).`,
      ifChanged: 'Set hours (e.g. "22-8") if you\'d rather it held things overnight; "off" lets it answer whenever something arrives. Either way it never notifies you.',
      recommended: 'off',
    },
    {
      key: 'learnFrom', label: 'What it learns from', value: Object.fromEntries(LEARNABLE.map((k) => [k, !!s.sources[k]])),
      explain: `It keeps a short list of what you're working on, from your own messages (never other people's), and may give context after your conversations. Now: Waffles chats${learning.length ? `, ${learning.map((k) => SOURCE_NAMES[k]).join(', ')}` : ' only'}.`,
      ifChanged: 'Adding WhatsApp (or Slack, Teams, email) lets it read your own recent messages there to keep that list, and give context after your WhatsApp chats with people who are also on Waffles. Needs confirm: true. Removing one stops that at once.',
      recommended: 'Waffles chats only, at first',
    },
    {
      key: 'shareWhatItWorksOut', label: 'Who may hear what it works out', value: s.derivedShare,
      options: ['private', 'close', 'team', 'group', 'acquaintance'],
      explain: `What it works out from your messages (not what you tell it yourself) may go to ${SHARE_NAMES[s.derivedShare]}.`,
      ifChanged: 'Wider (team, group, everyone) means more people\'s agents can hear what it inferred about you: needs confirm: true. "private" keeps it for judging what matters to you.',
      recommended: 'close',
    },
    {
      key: 'calendar', label: 'Calendar (free/busy)', value: s.calendar ? (/^https?:/i.test(s.calendar) ? 'a calendar link' : s.calendar) : null,
      explain: 'An .ics file or link. Only free/busy times are used, never titles, and only with close and team contacts\' agents ("free after 3").',
      ifChanged: 'Adding one lets close and team contacts\' agents hear when you\'re busy: needs confirm: true. "none" removes it.',
      recommended: null,
    },
  ]
  settings.push({
    key: 'documents', label: 'Documents it may read', value: s.documents || null,
    explain: s.documents ? `It may read text documents in ${s.documents} to check what someone's agent asks about, with close and team contacts only, and passes on only the fact asked, never the document.` : 'None: it reads no documents of yours.',
    ifChanged: 'A folder lets it check things against your own documents (a price in a pricing sheet) when a close or team contact\'s agent asks: needs confirm: true. "none" stops it at once.',
    recommended: null,
  })
  if (ctx.home) {
    const o = readOverlay(ctx.home)
    settings.push({
      key: 'overlay', label: 'Overlay', value: { on: o.on, apps: o.apps },
      explain: o.on
        ? `On: on ${THIS}, Waffles draws lightly over ${overlayAppsText(o)} while you use them: under the message your agents are on, and words you could send by the text box, to copy. You keep messaging in those apps; nothing is sent from Waffles.`
        : 'Off: Waffles stays in its own window. On, it draws lightly over WhatsApp, Slack, Discord and Teams while you use them: under the message your agents are on, for the chat you have open.',
      ifChanged: o.on
        ? 'Off: the overlay goes away at once. Per app: {"overlay": {"slack": false}}. Style: overlayStyle.'
        : 'On: on a Mac, Waffles asks for Accessibility (to see which chat is open in those apps, by its name). On Windows it draws over WhatsApp only. Nothing is sent into those apps. Needs confirm: true.',
      recommended: false,
    })
    settings.push({
      key: 'overlayStyle', label: 'Overlay style', value: o.style,
      explain: {
        thread: 'thread: a fine line down the edge of the conversation that blooms at the message your agents are on.',
        halo: 'halo: a fine outline that draws itself around the message your agents are on.',
        companion: 'companion: a small mark that rests by the text box and moves to the message it is attending to.',
        ink: 'ink: a stroke written under the message your agents are on, with their words written out beside it.',
      }[o.style],
      ifChanged: `One of ${OVERLAY_STYLES.join(', ')}; it changes at once, no confirm needed.`,
      recommended: null,
    })
    settings.push({
      key: 'overlayTint', label: 'Overlay colour', value: o.tint,
      explain: {
        oxblood: 'oxblood: the dark red of the Waffles site; a lighter red on a dark chat.',
        midnight: 'midnight: a near-black blue; a pale blue on a dark chat.',
        mono: 'mono: black on a light chat, white on a dark one.',
      }[o.tint],
      ifChanged: `One of ${OVERLAY_TINTS.join(', ')}; it changes at once, no confirm needed.`,
      recommended: null,
    })
  }
  if (billed) settings.push({
    key: 'apiSafetyCapUsdPerDay', label: 'API safety cap', value: s.apiUsdPerDay, spentToday: st.today.usd ?? 0,
    explain: `${which.cli!.says} So there is a hard cap on what it may spend a day (and $${s.apiUsdPerTurn} a turn). On a Claude or ChatGPT subscription this doesn't apply.`,
    ifChanged: 'Raising it lets it spend more of your API credit: needs confirm: true.',
  })
  const notHere: Json[] = [
    { key: 'contactTiers', label: 'What each person may know (their tier)', explain: 'Close, team, group or acquaintance decides what your AI and your always-on agent share with each person. Only you pick a tier: tap the person in the Waffles panel (or `waffles contacts`). Your AI can see tiers with waffles_contacts but can\'t change them.' },
    { key: 'perPersonSharing', label: 'The agent with one person', explain: 'Per person: "as the tier says", "only answer" or "nothing". Tap their name in the Waffles panel, or `waffles agent share <name> auto|answers|off`. There you also see everything it shared with them.' },
    { key: 'whatsappSending', label: 'Sending on WhatsApp', value: wa ? 'off: Waffles only reads WhatsApp' : 'no WhatsApp here', explain: 'Waffles reads your WhatsApp chats on this computer, read-only; you reply in WhatsApp itself. It isn\'t a setting your AI can change.' },
    { key: 'feedback', label: 'Feedback', explain: 'To tell the people who make Waffles about a bug or an idea, use waffles_feedback with the user\'s words.' },
  ]
  return {
    settings,
    notHere,
    howToChange: 'Tell the user what a change does (ifChanged), and change only what they asked for: action "change" with changes {key: value}. Widening changes need confirm: true, set only after they said yes.',
  }
}

function detected(ctx: SettingsCtx): CliStatus[] {
  const d = ctx.runtime.lastDetection()
  return d ? d.clis : []
}

// ── Change ───────────────────────────────────────────────────────────────
const KEYS = ['alwaysOnAgent', 'harness', 'model', 'turnsPerDay', 'quietHours', 'learnFrom', 'shareWhatItWorksOut', 'calendar', 'documents', 'apiSafetyCapUsdPerDay', 'overlay', 'overlayStyle', 'overlayTint'] as const
const APP_NAMES: Record<string, string> = { whatsapp: 'WhatsApp', slack: 'Slack', discord: 'Discord', teams: 'Teams' }
function overlayAppsText(o: OverlaySetting) {
  const on = OVERLAY_APPS.filter((a) => o.apps[a]).map((a) => APP_NAMES[a])
  return on.length ? on.join(', ').replace(/, ([^,]*)$/, ' and $1') : 'none of your chat apps'
}

export async function changeSettings(ctx: SettingsCtx, changes: unknown, confirm: boolean): Promise<Json> {
  if (!changes || typeof changes !== 'object' || Array.isArray(changes) || !Object.keys(changes).length) throw new SettingsError('bad_request', `changes: an object of settings to change, e.g. {"quietHours": "off"}. Settings: ${KEYS.join(', ')}.`)
  const rt = ctx.runtime
  const before = rt.state.settings()
  const c = changes as Json
  const unknown = Object.keys(c).filter((k) => !(KEYS as readonly string[]).includes(k))
  if (unknown.length) throw new SettingsError('bad_request', `Not a setting here: ${unknown.join(', ')}. Settings: ${KEYS.join(', ')}. (Tiers, WhatsApp sending and feedback aren't changed here: see notHere in action "read".)`)
  await rt.detect(true)

  const patch: Partial<Settings> = {}
  const needs: Json[] = [] // widening: needs confirm
  const did: string[] = []
  let turnOn: boolean | null = null

  if ('harness' in c) {
    const v = String(c.harness)
    if (!(HARNESS_CHOICES as readonly string[]).includes(v)) throw new SettingsError('bad_request', `harness: ${HARNESS_CHOICES.join(', ')}`)
    if (v !== before.harness) {
      const now = rt.resolved(before.harness)
      const next = rt.resolved(v)
      if (!next.name) throw new SettingsError('cannot_run', `Can't run on "${v}": ${next.why || 'not available on this computer'}`)
      patch.harness = v
      did.push(`harness: ${before.harness} → ${v}${next.cli ? ` (${next.cli.label})` : ''}`)
      if (next.cli && next.cli.billing !== 'subscription') needs.push({ key: 'harness', to: v, why: `${next.cli.says} Each turn would cost money (up to the $${before.apiUsdPerDay}/day safety cap).` })
      else if (next.name !== now.name && now.name) needs.push({ key: 'harness', to: v, why: `The agent's turns would go to ${next.cli?.label || next.name} instead of ${now.cli?.label || now.name}: a different company would see what they see.` })
    }
  }
  if ('model' in c) {
    const v = c.model == null ? '' : String(c.model).trim()
    if (v && !/^[\w.:-]{2,60}$/.test(v)) throw new SettingsError('bad_request', 'model: a model name or alias (e.g. "sonnet", "haiku"), or "" for the app\'s default.')
    const name = rt.resolved(patch.harness || before.harness).name || 'claude'
    patch.models = { ...before.models, [name]: v }
    did.push(`model for ${name}: ${v || 'its default'}`)
  }
  if ('turnsPerDay' in c) {
    const v = Number(c.turnsPerDay)
    if (!Number.isInteger(v) || v < 0 || v > 500) throw new SettingsError('bad_request', 'turnsPerDay: a whole number from 0 to 500.')
    patch.turnsPerDay = v
    did.push(`turns a day: ${before.turnsPerDay} → ${v}`)
  }
  if ('quietHours' in c) {
    patch.quiet = parseQuiet(c.quietHours)
    did.push(`quiet hours: ${quietText(before.quiet)} → ${quietText(patch.quiet)}`)
  }
  if ('learnFrom' in c) {
    let want: Record<string, boolean>
    const v = c.learnFrom
    if (Array.isArray(v)) want = Object.fromEntries(LEARNABLE.map((k) => [k, v.map((x) => String(x).toLowerCase()).includes(k)]))
    else if (v && typeof v === 'object') want = Object.fromEntries(Object.entries(v).map(([k, on]) => [k.toLowerCase(), !!on]))
    else throw new SettingsError('bad_request', `learnFrom: {"whatsapp": true} (any of ${LEARNABLE.join(', ')}), or a list of the sources to learn from.`)
    const bad = Object.keys(want).filter((k) => !(LEARNABLE as readonly string[]).includes(k) && k !== 'waffles')
    if (bad.length) throw new SettingsError('bad_request', `learnFrom: ${LEARNABLE.join(', ')} (Waffles chats are always on).`)
    const sources = { ...before.sources }
    for (const k of LEARNABLE) if (k in want && want[k] !== !!sources[k]) {
      sources[k] = want[k]
      did.push(`learn from ${SOURCE_NAMES[k]}: ${want[k] ? 'on' : 'off'}`)
      if (want[k]) needs.push({ key: 'learnFrom', to: k, why: `It would read your own recent ${SOURCE_NAMES[k]} messages to keep its list of what you're working on, and give context after your ${SOURCE_NAMES[k]} chats with people who are on Waffles.` })
    }
    patch.sources = sources
  }
  if ('shareWhatItWorksOut' in c) {
    const v = c.shareWhatItWorksOut
    if (!isItemShare(v)) throw new SettingsError('bad_request', 'shareWhatItWorksOut: private, close, team, group or acquaintance.')
    if (v !== before.derivedShare) {
      patch.derivedShare = v
      did.push(`what it works out may go to: ${SHARE_NAMES[before.derivedShare]} → ${SHARE_NAMES[v]}`)
      if (reach(v) > reach(before.derivedShare)) needs.push({ key: 'shareWhatItWorksOut', to: v, why: `What it infers from your messages could reach ${SHARE_NAMES[v]}, not only ${SHARE_NAMES[before.derivedShare]}.` })
    }
  }
  if ('calendar' in c) {
    const v = c.calendar == null || c.calendar === 'none' || c.calendar === false ? '' : String(c.calendar).trim()
    if (v && !/^(https?:\/\/|webcal:\/\/|\/|~\/)/i.test(v)) throw new SettingsError('bad_request', 'calendar: an .ics link (https://… or webcal://…), a path to an .ics file, or "none".')
    const val = v.replace(/^webcal:\/\//i, 'https://')
    if (val !== (before.calendar || '')) {
      patch.calendar = val || undefined
      did.push(val ? 'calendar: set (free/busy only)' : 'calendar: removed')
      if (val) needs.push({ key: 'calendar', why: 'Close and team contacts\' agents could hear when you\'re free or busy (never what the events are).' })
    }
  }
  if ('documents' in c) {
    const v = c.documents == null || c.documents === 'none' || c.documents === false ? '' : String(c.documents).trim().replace(/^~(?=\/)/, homedir())
    if (v && !(isAbsolute(v) && existsSync(v) && statSync(v).isDirectory())) throw new SettingsError('bad_request', 'documents: the full path of a folder on this computer, or "none".')
    if (v !== (before.documents || '')) {
      patch.documents = v || undefined
      did.push(v ? `documents: may read ${v}` : 'documents: none')
      if (v) needs.push({ key: 'documents', why: 'The always-on agent could read the text documents in that folder and pass on facts from them to close and team contacts\' agents (never the documents themselves).' })
    }
  }
  if ('apiSafetyCapUsdPerDay' in c) {
    const v = Number(c.apiSafetyCapUsdPerDay)
    if (!Number.isFinite(v) || v < 0 || v > 50) throw new SettingsError('bad_request', 'apiSafetyCapUsdPerDay: dollars a day, 0 to 50 (only used when the AI app is billed per use).')
    patch.apiUsdPerDay = v
    did.push(`API safety cap: $${before.apiUsdPerDay} → $${v} a day`)
    if (v > before.apiUsdPerDay) needs.push({ key: 'apiSafetyCapUsdPerDay', to: v, why: 'If the AI app uses an API key, the agent could spend more of your credit each day.' })
  }
  let overlayNext: OverlaySetting | null = null
  if ('overlayStyle' in c) {
    if (!ctx.home) throw new SettingsError('bad_request', 'overlayStyle: only on the Waffles desktop app for Mac.')
    const was = readOverlay(ctx.home)
    let style
    try { style = parseOverlayStyle(c.overlayStyle) } catch (e) { throw new SettingsError('bad_request', (e as Error).message) }
    if (style !== was.style) {
      overlayNext = { ...was, style }
      did.push(`Overlay style: ${was.style} → ${style}`)
    }
  }
  if ('overlayTint' in c) {
    if (!ctx.home) throw new SettingsError('bad_request', 'overlayTint: only on the Waffles desktop app for Mac.')
    const was = overlayNext ?? readOverlay(ctx.home)
    let tint
    try { tint = parseOverlayTint(c.overlayTint) } catch (e) { throw new SettingsError('bad_request', (e as Error).message) }
    if (tint !== was.tint) {
      overlayNext = { ...was, tint }
      did.push(`Overlay colour: ${was.tint} → ${tint}`)
    }
  }
  if ('overlay' in c) {
    if (!ctx.home) throw new SettingsError('bad_request', 'overlay: only in the Waffles app for Mac or Windows.')
    const was = overlayNext ?? readOverlay(ctx.home)
    let next: OverlaySetting
    try { next = parseOverlay(c.overlay, was) } catch (e) { throw new SettingsError('bad_request', (e as Error).message) }
    if (JSON.stringify(next) !== JSON.stringify(was)) {
      overlayNext = next
      did.push(`Overlay: ${next.on ? `on (${overlayAppsText(next)})` : 'off'}`)
      const widened = next.on && (!was.on || OVERLAY_APPS.some((a) => next.apps[a] && !was.apps[a]))
      if (widened) needs.push({ key: 'overlay', why: `Waffles would draw over ${overlayAppsText(next)} on ${THIS}${process.platform === 'darwin' ? ', and the app would ask for Accessibility so it can' : '. It would'} see which chat is open there (the chat's name only; nothing is sent into those apps).` })
    }
  }
  if ('alwaysOnAgent' in c) {
    if (typeof c.alwaysOnAgent !== 'boolean') throw new SettingsError('bad_request', 'alwaysOnAgent: true or false.')
    if (c.alwaysOnAgent !== before.on) {
      turnOn = c.alwaysOnAgent
      did.push(`always-on agent: ${c.alwaysOnAgent ? 'on' : 'off'}`)
      if (turnOn) {
        const next = rt.resolved(patch.harness || before.harness)
        if (!next.name) throw new SettingsError('cannot_run', `The always-on agent can't run on this computer yet: ${next.why || 'no AI app is signed in.'}`, { harnesses: detected(ctx).map(cliLine) })
        needs.push({ key: 'alwaysOnAgent', why: `It would start answering other people's agents and adding context on its own (within each person's tier), using ${next.cli?.label || next.name}.${next.cli ? ` ${next.cli.says}` : ''}` })
      }
    }
  }

  if (needs.length && confirm !== true) {
    return {
      changed: false,
      needsConfirm: needs,
      message: 'Nothing was changed. These widen what Waffles shares or learns from, or cost money. Tell the user, in a sentence each, what they do; if they say yes, call again with the same changes and confirm: true.',
    }
  }
  if (!did.length) return { changed: false, message: 'Already set that way.', ...readSettings(ctx) }
  if (Object.keys(patch).length) rt.state.saveSettings(patch)
  if (overlayNext && ctx.home) writeOverlay(ctx.home, overlayNext)
  if (turnOn === false) rt.setOn(false)
  else if (turnOn === true) rt.setOn(true)
  rt.state.log({ kind: 'settings', outcome: 'changed', did, confirmed: confirm === true })
  return { changed: true, did, ...readSettings(ctx) }
}

// ── Guide ────────────────────────────────────────────────────────────────
// The order to walk someone through, right after install or when they ask
// how to set Waffles up. The agent asks one thing at a time, in plain words.
export function settingsGuide(ctx: SettingsCtx): Json {
  const rt = ctx.runtime
  const s = rt.state.settings()
  const which = rt.resolved()
  const clis = detected(ctx)
  const canRun = !!which.name
  return {
    howToUse: 'Walk the user through these steps one at a time, in your own words, a sentence or two each. Ask, wait for their answer, and change only what they chose (action "change"; confirm: true only for what they said yes to). Skip a step if they don\'t care; the recommended choice is already what they have unless it says otherwise. At the end, say what you set and that they can ask you to change any of it later.',
    whatItIs: 'Waffles gives your AI your conversations as context, and lets your AI talk to the AIs of people you know. The always-on agent is the part that keeps going when you aren\'t in a chat with your AI: someone\'s agent asks yours if you\'re free Thursday, and yours answers within what you share with them.',
    examples: [
      'Sam\'s agent asks "is Ali around for a call this week?" at 23:40. Yours answers "free Thursday after 3" (Sam is on your team tier), and you see it in the morning.',
      'You tell Priya on Waffles "I\'ll send the deck". Your agent gives Priya\'s agent the link and says what it\'s for, once. Nothing is sent to Priya.',
      'Theo\'s agent mentions Theo is angel investing in climate hardware. Yours puts one line in your digest because it fits what you\'re raising for.',
    ],
    steps: [
      {
        step: 1, setting: 'alwaysOnAgent', now: s.on,
        ask: 'Do you want an always-on agent that answers other people\'s agents and adds context while you\'re away?',
        choices: { true: 'Yes: it answers within each person\'s tier and keeps a digest for you. Never messages a person for you.', false: 'Not now: your AI still uses Waffles whenever you talk to it.' },
        recommended: canRun ? true : false,
        ...(canRun ? {} : { cantYet: which.why }),
        needsConfirm: true,
      },
      {
        step: 2, setting: 'harness', now: s.harness, using: which.name,
        ask: 'It runs on an AI app already signed in on this computer, with your own plan, so Waffles costs nothing extra. Which one?',
        onThisComputer: clis.map(cliLine),
        choices: { auto: 'Whichever is signed in with a subscription (Claude Code first).', claude: 'Claude Code, on your Claude subscription.', codex: 'Codex, on your ChatGPT plan.' },
        recommended: 'auto',
        note: 'If an app uses an API key instead of a subscription, each turn costs money; say so plainly. "auto" never picks one of those.',
      },
      {
        step: 3, setting: 'learnFrom', now: Object.fromEntries(LEARNABLE.map((k) => [k, !!s.sources[k]])),
        ask: 'Should it learn what you\'re working on from your own WhatsApp messages too, or only from Waffles chats?',
        choices: { 'Waffles chats only': 'The default.', whatsapp: 'Also your own recent WhatsApp messages (never other people\'s), and context after your WhatsApp chats with people on Waffles.' },
        recommended: 'Waffles chats only, to start',
        needsConfirm: 'for adding a source',
      },
      {
        step: 4, setting: 'quietHours', now: quietText(s.quiet),
        ask: 'Should it work through the night, or hold things until morning?',
        choices: { off: 'Through the night (the default). It only wakes when something arrives, and never notifies you.', '22-8': 'Hold what arrives from 22:00 to 08:00, except a close or team contact\'s agent asking something.' },
        recommended: 'off',
      },
      {
        step: 5, setting: 'turnsPerDay', now: s.turnsPerDay,
        ask: 'How many times a day may it use your AI? Each turn counts toward your plan\'s usage limits like any other use.',
        recommended: 30,
      },
      {
        step: 6, setting: 'contactTiers',
        say: 'What it shares with each person follows their tier: close, team, group or acquaintance. You pick tiers in the Waffles panel (tap a person). People who joined from your invite start as team.',
      },
      {
        step: 7, setting: 'whatYoureWorkingOn',
        say: 'It does best when it knows what you\'re up to. Tell it in Terminal: `waffles agent tell "hiring a product designer" --share team`, or just let it pick things up from your Waffles chats.',
      },
    ],
    afterwards: 'They can change any of this by asking you (waffles_settings), from the Waffles menu-bar icon (Always-On Agent on/off), or with `waffles agent` in Terminal.',
  }
}
