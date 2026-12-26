// The always-on agent's rules, as data and pure functions (docs/always-on-agent.md).
//
// The runtime (./runtime.ts) wakes on events, runs one bounded model turn,
// and goes back to sleep. What a turn may DO is fixed by its kind, here, and
// checked by the node on every tool call; what a turn may SEE is assembled by
// the runtime from the same tables. The one rule that makes the rest safe:
//
//   A turn that can send anything outward (to another person's agent) is only
//   ever shown what that person's tier may receive. A turn that is shown
//   something private (the owner's own picture of what they care about) can
//   only write to the owner.
//
// So a message that talks the model into anything still can't move private
// information to someone who mayn't have it: the model never had it in a turn
// that could send.

import { TIER_RANK, type Tier } from '../policy'
import type { ContextSharingMode } from '../context-sharing/gate'

// What an agent-stream message is for. Sent by always-on agents (older agents
// and agents in a Claude session send none: read as 'ask').
export const INTENTS = ['ask', 'answer', 'context', 'note'] as const
export type Intent = (typeof INTENTS)[number]
export const isIntent = (x: unknown): x is Intent => typeof x === 'string' && (INTENTS as readonly string[]).includes(x)

export type TurnKind = 'reply' | 'enrich' | 'settle' | 'judge' | 'refresh'

// The whole capability of a turn: these tools and nothing else. None of them
// names a chat or a person: the turn is bound to one when it starts.
export const TURN_TOOLS: Record<TurnKind, readonly string[]> = {
  reply: ['answer', 'propose', 'note_for_owner'], // their agent asked something
  enrich: ['share_context', 'ask', 'note_for_owner'], // two people just talked: give their agent the context
  settle: ['sorted', 'propose', 'note_for_owner'], // their agent answered or gave context: tell the owner
  judge: ['note_for_owner'], // their agent's "what's new": worth the owner's attention?
  refresh: ['picture_add', 'picture_drop'], // keep the owner's picture of what they care about
}
// What a turn may read on top (runtime.ts turnTools): a file their agent sent in this chat, and the
// owner's documents (only when the owner chose a documents folder, and in an outward turn only for a
// tier that may have files: UNPROMPTED[tier].documents).
export const READ_TOOLS: Partial<Record<TurnKind, { file: boolean; documents: boolean }>> = {
  reply: { file: true, documents: true },
  settle: { file: true, documents: true },
  enrich: { file: false, documents: true },
}
export const FILE_TOOLS = ['open_file'] as const
export const DOC_TOOLS = ['find_document', 'read_document'] as const
// Turns that can reach another person's agent. Only these get tier-filtered inputs; the rest may see private things.
export const OUTWARD: Record<TurnKind, boolean> = { reply: true, enrich: true, settle: false, judge: false, refresh: false }
// How many times a turn may use each tool.
export const TOOL_MAX: Record<string, number> = { answer: 1, share_context: 1, ask: 1, propose: 1, note_for_owner: 2, sorted: 1, picture_add: 5, picture_drop: 5, open_file: 3, find_document: 3, read_document: 3 }
// The intent each outward tool sends with.
export const TOOL_INTENT: Record<string, Intent> = { answer: 'answer', share_context: 'context', ask: 'ask' }

// Per person, the owner's dial (on top of the tier): auto = what the tier
// allows; answers = never volunteer, only answer their agent; off = nothing
// at all, and what their agent sends is kept but not acted on.
export const SHARE_LEVELS = ['auto', 'answers', 'off'] as const
export type ShareLevel = (typeof SHARE_LEVELS)[number]
export const isShareLevel = (x: unknown): x is ShareLevel => typeof x === 'string' && (SHARE_LEVELS as readonly string[]).includes(x)

// An item in the owner's picture may go to this tier and closer. 'private': nobody.
export type ItemShare = 'private' | Tier
export const ITEM_SHARES: readonly ItemShare[] = ['private', 'close', 'team', 'group', 'acquaintance']
export const isItemShare = (x: unknown): x is ItemShare => typeof x === 'string' && (ITEM_SHARES as readonly string[]).includes(x)
export const mayReceive = (share: ItemShare, tier: Tier) => share !== 'private' && TIER_RANK[tier] >= TIER_RANK[share]

// What the agent does without being asked, per tier (the owner's question
// (ii), at the recommended answer). enrich: after a human exchange, give their
// agent context. notesEveryDays: a "what's new" note at most this often (null:
// never). freeBusy: may say when the owner is busy. derived: may pass on what
// it worked out from the owner's own messages (not only what the owner wrote).
// documents: a turn that can send to them may read the owner's documents (only if the owner chose a folder).
export const UNPROMPTED: Record<Tier, { enrich: boolean; notesEveryDays: number | null; freeBusy: boolean; derived: boolean; judge: boolean; documents: boolean }> = {
  close: { enrich: true, notesEveryDays: 2, freeBusy: true, derived: true, judge: true, documents: true },
  team: { enrich: true, notesEveryDays: 7, freeBusy: true, derived: false, judge: true, documents: true },
  group: { enrich: false, notesEveryDays: null, freeBusy: false, derived: false, judge: true, documents: false },
  acquaintance: { enrich: false, notesEveryDays: null, freeBusy: false, derived: false, judge: false, documents: false },
}

export type Settings = {
  on: boolean
  // What runs a turn: 'auto' (a CLI on this computer that is signed in with
  // the person's own subscription: Claude Code, then Codex), or 'claude' /
  // 'codex' by name (or whatever an embedder registers). harness.ts, detect.ts.
  harness: string
  models: Record<string, string> // per harness; '' = that CLI's own default
  turnsPerDay: number // the limit people see: turns, not money
  // A safety cap that only applies when the CLI is billed per use (an API
  // key, Bedrock, Vertex): on a Claude or ChatGPT subscription the plan's own
  // limits apply and nothing is billed. Not shown unless that is the case.
  apiUsdPerTurn: number
  apiUsdPerDay: number
  quiet: { start: number; end: number } // local hours it waits; start == end: none (the default: it works through the night)
  sources: Record<string, boolean> // where the picture may learn from: the owner's own words only
  derivedShare: ItemShare // what the agent works out from the owner's words goes to this tier and closer
  calendar?: string // an .ics file or URL: free/busy only
  documents?: string // a folder of the owner's documents it may read (none unless the owner chose one)
  workHours: { start: number; end: number }
  // Automated context sharing (docs/context-sharing.md): decide share / ask /
  // nothing before each outward agent message, from the tier, pair memory and
  // a judge. 'off' (the default): nothing changes. 'rules': keyword judge.
  // 'model': a local System One decision model at contextSharingModel.
  contextSharing: ContextSharingMode
  contextSharingModel?: string // http://127.0.0.1:<port>: local only, so message text stays on this computer
}
export const DEFAULT_SETTINGS: Settings = {
  on: false,
  harness: 'auto',
  models: { claude: 'sonnet', codex: '' },
  turnsPerDay: 30,
  apiUsdPerTurn: 0.15,
  apiUsdPerDay: 1.5,
  quiet: { start: 0, end: 0 },
  sources: { waffles: true, whatsapp: false, slack: false, teams: false, email: false },
  derivedShare: 'close',
  workHours: { start: 9, end: 18 },
  contextSharing: 'off',
}
export const HARNESS_CHOICES = ['auto', 'claude', 'codex'] as const
export const NETWORK_SOURCES = ['waffles', 'whatsapp', 'slack', 'teams', 'email', 'discord', 'imessage', 'telegram'] as const

// How long to wait for a conversation to settle before taking a turn on it.
export const DEBOUNCE_MS: Record<TurnKind, number> = { reply: 4000, enrich: 20000, settle: 6000, judge: 30000, refresh: 0 }
export const ENRICH_COOLDOWN_MS = 5 * 60_000 // one enrichment per chat per five minutes
export const FRESH_MS = 10 * 60_000 // older messages (history, a node catching up) never wake the agent
export const TURN_TIMEOUT_MS = 3 * 60_000

// ── When does a human message warrant context? ───────────────────────────
// A cheap check first, so most messages cost nothing; the model then decides
// whether there is anything worth sending.
const ACK = /^(ok(ay)?|k+|kk|thanks?( you)?|thx|ty|cool|nice|great|lol|lmao|haha+|ha|yes|yep|yeah|yup|no|nope|sure|done|np|perfect|amazing|love it|gn|gm|night|morning|bye|see ya|👍|🙏|❤️|😂|🔥|✅)[.!\s]*$/iu
const TIME = /\b(today|tonight|tomorrow|tmrw|mon(day)?|tues?(day)?|wed(nesday)?|thu(rs)?(day)?|fri(day)?|sat(urday)?|sun(day)?|weekend|next week|this week|morning|afternoon|evening|lunch|dinner|breakfast|coffee|drinks|call|meet(ing|up)?|catch ?up|sync|free|available|availability|schedule|calendar|when)\b|\b\d{1,2}(:\d{2})?\s?(am|pm)\b|\b\d{1,2}:\d{2}\b/i
const DOC = /https?:\/\/|\b(doc|docs|deck|slides?|spec|pdf|draft|pr|pull request|repo|sheet|spreadsheet|figma|notion|file|proposal|contract|invoice|report|brief|demo|prototype|build|release|launch)\b/i

export type Warrant = 'time' | 'document' | 'question' | 'topic'
// `topics`: words from what the owner may share with this person (their projects), lower-case.
export function warrantsContext(text: string, o: { attachment?: boolean; topics?: string[] } = {}): Warrant | null {
  const t = String(text || '').trim()
  if (o.attachment) return 'document'
  if (t.length < 4 || ACK.test(t)) return null
  if (TIME.test(t)) return 'time'
  if (DOC.test(t)) return 'document'
  const words = t.toLowerCase().match(/[\p{L}\p{N}]{5,}/gu) || []
  if (o.topics?.length && words.some((w) => o.topics!.includes(w))) return 'topic'
  if (t.includes('?') && t.split(/\s+/).length >= 4) return 'question'
  return null
}
export const topicWords = (texts: string[]) => [...new Set(texts.join(' ').toLowerCase().match(/[\p{L}\p{N}]{5,}/gu) || [])]

// ── Quiet hours (local time) ─────────────────────────────────────────────
export function inQuiet(at: Date, q: { start: number; end: number }): boolean {
  if (q.start === q.end) return false
  const h = at.getHours() + at.getMinutes() / 60
  return q.start < q.end ? h >= q.start && h < q.end : h >= q.start || h < q.end
}
// When quiet hours next end, from `at` (which is inside them).
export function quietEndsAt(at: Date, q: { start: number; end: number }): number {
  const d = new Date(at)
  d.setMinutes(0, 0, 0)
  d.setHours(q.end)
  if (d.getTime() <= at.getTime()) d.setDate(d.getDate() + 1)
  return d.getTime()
}
// Even in quiet hours, someone close or on your team asking your agent something gets an answer (no one is woken).
export const quietAllows = (kind: TurnKind, tier: Tier) => kind === 'reply' && TIER_RANK[tier] >= TIER_RANK.team

export const dayKey = (t: number) => {
  const d = new Date(t)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

// ── Claims an agent may not make without a source ────────────────────────
// A suggestion is the owner's words once they tap it, and an agent message is
// read as the owner's side's word. So a figure (a price, an amount, a
// percentage) that the turn only heard from the other side, or never saw at
// all, can't be put forward as checked. The model is told this; these are
// the node's own checks on what it writes (runtime.ts tool()).
const FIGURE = /[£$€]\s?\d[\d,]*(?:\.\d+)?(?:\s?[km]\b)?|\b\d[\d,]*(?:\.\d+)?\s?(?:%|percent\b|gbp\b|usd\b|eur\b|pounds?\b|dollars?\b|euros?\b|p\b)|\b\d[\d,]*(?:\.\d+)?\s?(?:\/|a |per )\s?(?:month|mo|year|yr|week|day|hour|seat|user)\b/gi
const num = (s: string) => (s.match(/\d[\d,]*(?:\.\d+)?/)?.[0] || '').replace(/,/g, '')
export const figuresIn = (text: string): string[] => [...new Set((String(text || '').match(FIGURE) || []).map(num).filter(Boolean))]
// Does `text` hold this number as a number (not inside a longer one)?
const hasNumber = (text: string, n: string) => {
  const flat = String(text || '').replace(/(\d),(\d{3})/g, '$1$2')
  return new RegExp(`(?<![\\d.])${n.replace('.', '\\.')}(?![\\d]|\\.\\d)`).test(flat)
}
// Says something is (or isn't) right, rather than asking or holding.
const ASSERTS = /\b(right|correct|incorrect|accurate|confirm(?:ed|s)?|checks? out|good to go|all good|spot on|verified|matches|is fine|looks? (?:good|right|fine)|wrong|out of date|outdated|should be|is now|it'?s now|changed to|actually)\b/i
const HOLDS = /\?\s*$|\b(i'?ll|i will|let me|i need to|i have to|need to|will) (?:check|look|confirm|verify|get back|come back)\b|\bnot sure\b|\bcan'?t confirm\b|\bhaven'?t (?:checked|seen)\b/i

// `seen`: everything the turn was shown or read. `own`: what the turn read
// from its owner's own side (the owner's documents, the owner's own messages
// and picture), the only thing a figure can be checked against.
// kind 'proposal': the owner's words; 'agent': a message to their agent.
export function unverifiedClaim(text: string, o: { seen: string; own: string; kind: 'proposal' | 'agent' }): string | null {
  const figs = figuresIn(text)
  if (!figs.length) return null
  const invented = figs.filter((n) => !hasNumber(o.seen, n))
  if (invented.length && o.kind === 'proposal') return `${invented.join(', ')} appears nowhere in what you were given or read. Don't put a number in your owner's mouth that you haven't seen in a source.`
  const asserts = ASSERTS.test(text) && !HOLDS.test(text)
  if (!asserts && o.kind === 'agent') return null
  const unchecked = figs.filter((n) => !hasNumber(o.own, n))
  if (!unchecked.length) return null
  if (!asserts) return null // a question or a hold that repeats their figure is fine
  return `You haven't checked ${unchecked.join(', ')} against anything of your owner's own (a document you opened, or what your owner wrote). Saying it is right or wrong would be a guess. Say what you would need to check it, ask, or propose nothing.`
}

// The owner's behaviour is the owner's: no agent says when, or whether, they will reply or do something.
const PROMISES = /\bexpect (?:a |her |his |their |an )?(?:reply|answer|response)\b|\b(?:she|he|they|[A-Z][a-z]+) (?:will|'ll|should|is going to|are going to) (?:reply|respond|answer|get back|be back|confirm|check|look|send|have)\b|\b(?:reply|answer|response) (?:by|on|from) (?:mon|tue|wed|thu|fri|sat|sun|tomorrow|tonight|next)/i
export function promisesForOwner(text: string, owner: string): string | null {
  const t = String(text || '')
  const m = t.match(PROMISES)
  if (!m) return null
  // "I'll check" from the agent about itself is not about the owner; "Sam will" about the other person is theirs to say.
  if (/^(?:she|he|they)\b/i.test(m[0]) || new RegExp(`^${owner.split(' ')[0]}\\b`, 'i').test(m[0]) || /^expect|^(?:reply|answer|response)/i.test(m[0])) return `Don't say when or whether ${owner} will reply or do something ("${m[0]}"): that is ${owner}'s to say. Say only what you know.`
  return null
}

// Context an agent volunteers is what it has, never what it lacks: "I don't have the draft" read by their
// agent contradicts the owner's own AI sending it a moment later (e2e-enrich bug 3).
const LACKS = /\b(?:i|we|this agent)\s+(?:don'?t|do not|haven'?t|have not|can'?t|cannot)\s+(?:have|see|access|seen|got|open)\b|\b(?:no|not)\s+(?:draft|link|file|document|copy)\s+(?:has been |was )?(?:shared|sent|attached)|\bhasn'?t been (?:shared|sent)\b/i
export const saysWhatItLacks = (text: string): string | null =>
  LACKS.test(String(text || '')) ? "Volunteered context says only what you have, never what you don't have or haven't seen. If you have nothing useful, send nothing." : null
