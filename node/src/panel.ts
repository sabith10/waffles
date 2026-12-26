// What only the person may do, and how a call proves it came from them.
//
// An agent can propose; only the person can approve a send, widen what is
// shared, or change a relationship tier. In MCP Apps the panel's tool calls
// travel through the host over the same connection and token as the model's,
// so "who is calling" can't be read off the connection. Instead the panel
// carries a panel key that only it is handed:
//   - embedded in the UI resource (ui://waffles/panel-<hash>, panelUri) when it is read,
//     which hosts load into the panel and never show the model;
//   - renewed in `_meta` of the app-only tools' results (MCP Apps and the
//     OpenAI Apps SDK keep `_meta` out of the model's context).
// Keys are HMACs over (account, client, issued at, nonce): stateless, so a
// restart doesn't log the panel out; bound to the account and the OAuth
// client; short-lived; compared in constant time; never in a tool's text,
// structuredContent, description or a log line.
//
// The node keeps its own list (personOnly) and refuses those methods unless
// the caller vouched for the person: the server after checking a panel key,
// the local API on its in-memory panel key.

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { DEFAULT_TIER, TIERS } from './policy'

export const PANEL_META = 'waffles/panel'
// How long a key works for the person's actions, and how long one can still be
// swapped for a fresh one (a host that cached the panel's HTML).
export const ACTION_TTL_MS = 12 * 60 * 60 * 1000
export const RENEW_TTL_MS = 30 * 24 * 60 * 60 * 1000

// The always-on agent's per-person dial, narrowest first.
const SHARE_RANK: Record<string, number> = { off: 0, answers: 1, auto: 2 }

// Methods (node RPC names) only the person may call, and what to tell an
// agent that tries. null: an agent may.
export function personOnly(method: string, p: Record<string, any> = {}): string | null {
  switch (method) {
    case 'approve': return 'Approving a suggestion (sending it)'
    case 'dismiss': return 'Dismissing a suggestion'
    // Every chat counts there, also those the AI may not see (`waffles wrapped facts` leaves them out).
    case 'wrapped': return 'Opening their year on WhatsApp'
    case 'ask': return 'Asking in the Ask tab'
    case 'set_tier': return 'Changing a contact\'s tier'
    // Turning someone down (to a level no wider than now) is fine; up is the person's.
    case 'agent_share': return p.level === 'off' || (p.current && SHARE_RANK[p.level] !== undefined && SHARE_RANK[p.level] <= (SHARE_RANK[p.current] ?? 2)) ? null : 'Letting the always-on agent share more with someone'
    case 'set_sees': return p.on ? 'Letting the AI see a chat' : null
    // Pointing the always-on agent at a folder of documents widens what it reads: the person's (or waffles_settings with their yes).
    case 'agent': return p.op === 'set' && p.documents ? 'Letting the always-on agent read a folder of documents' : null
    // Linking a network (bridge) is not here: it takes the person's own phone
    // code, QR scan or tokens. The MCP servers still keep waffles_bridge to the panel.
    default: return null
  }
}

// What a refused agent reads. Well-behaved agents stop and tell the user.
export const needsPerson = (what = 'This') =>
  `${what} is something only the person can do, in the Waffles panel (in their AI app, or the Waffles app window). You can't do it for them, and retrying won't work. Tell the user what you suggest and ask them to do it there themselves.`

// An app-only tool called without the panel's key (a model in a client that
// doesn't hide them, or a script with the person's token).
export const panelOnly = (method: string, p: Record<string, any> = {}) => {
  const what = personOnly(method, p)
  return what ? needsPerson(what) : `This tool belongs to the Waffles panel, which only the person uses; you can't call it, and retrying won't work. Tell the user what you suggest and ask them to do it in the Waffles panel themselves.`
}

// Invites: an agent may make one at the default tier or below; above it, the person picks.
const rank = (t: string) => TIERS.indexOf(t as any)
export const inviteTierTooHigh = (tier: unknown) => typeof tier === 'string' && rank(tier) >= 0 && rank(tier) < rank(DEFAULT_TIER)
export const inviteTierRefusal = (tier: string) =>
  needsPerson(`Making an invite at the "${tier}" tier (above "${DEFAULT_TIER}")`).replace('retrying won\'t work.', `retrying won't work. You can make the link at "${DEFAULT_TIER}" or lower, and the person can raise the tier later in the panel.`)

// The proposal as the person saw it, in one canonical form: approval sends
// only if what is stored now is exactly what was shown.
export function canonical(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v ?? null)
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`
  const o = v as Record<string, unknown>
  return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(',')}}`
}
export const sameProposal = (shown: unknown, stored: unknown) => !!shown && !!stored && canonical(shown) === canonical(stored)

// ---- keys -----------------------------------------------------------------

const b64u = (b: Buffer) => b.toString('base64url')

export function panelKeys(secret: Uint8Array | string, now: () => number = Date.now) {
  const mac = (bind: string, iat: string, nonce: string) => createHmac('sha256', secret).update(`wpk1|${bind}|${iat}|${nonce}`).digest()
  return {
    // bind: what the key is for, e.g. `${userId}|${clientId}`.
    issue(bind: string): string {
      const iat = now().toString(36)
      const nonce = b64u(randomBytes(12))
      return `wpk1.${iat}.${nonce}.${b64u(mac(bind, iat, nonce))}`
    },
    // ok, with the key's age; or why not (never echoing the key).
    verify(key: unknown, bind: string, maxAgeMs = ACTION_TTL_MS): { ok: true; age: number } | { ok: false; why: 'missing' | 'bad' | 'expired' } {
      if (typeof key !== 'string' || !key) return { ok: false, why: 'missing' }
      const parts = key.split('.')
      if (parts.length !== 4 || parts[0] !== 'wpk1' || key.length > 200) return { ok: false, why: 'bad' }
      const [, iat, nonce, sig] = parts
      const want = mac(bind, iat, nonce)
      let got: Buffer
      try { got = Buffer.from(sig, 'base64url') } catch { return { ok: false, why: 'bad' } }
      if (got.length !== want.length || !timingSafeEqual(got, want)) return { ok: false, why: 'bad' }
      const age = now() - parseInt(iat, 36)
      if (!(age >= -60_000) || age > maxAgeMs) return { ok: false, why: 'expired' }
      return { ok: true, age }
    },
  }
}

// A random secret, as text, for a process that keeps its key in memory only.
export const freshSecret = () => b64u(randomBytes(32))

// A secret derived from the local token, for the panels on this computer: it
// survives a restart of the node or of `waffles mcp` (an open panel keeps
// working), and gives a token holder nothing more than GET /panel already does.
export const localPanelSecret = (token: string, what: string) => b64u(createHmac('sha256', token).update(`waffles-panel|${what}`).digest())

// Constant-time string equality (local API panel key).
export function sameSecret(a: unknown, b: string): boolean {
  if (typeof a !== 'string' || !a || !b) return false
  const x = Buffer.from(a), y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

// Clients that never draw a panel, and whose models can read MCP resources
// (Claude Code's ReadMcpResource, Codex, editors): their copy of the UI
// resource carries no key, so a model there can't lift it. A name is not
// proof (a hostile client can lie); this keeps honest generic clients out.
export const drawsNoPanel = (clientName = '') => /claude[ -]?code|codex|cursor|windsurf|cline|continue|goose|opencode|zed|copilot|\bpi\b|mcp-remote|cli\b/i.test(clientName)

// Put the panel key in a UI resource's HTML, for the panel's own script to read.
export function withPanelKey(html: string, key: string): string {
  const boot = `<script>window.__WAFFLES_PANEL__=${JSON.stringify(key)}</script>`
  return html.includes('</head>') ? html.replace('</head>', `${boot}</head>`) : boot + html
}

// ---- the panel's resource URI ----------------------------------------------
//
// Hosts cache a UI resource by its URI (ChatGPT: "treat the URI as a cache
// key"; Claude kept showing the old panel after a deploy). So the URI the
// tools advertise carries a hash of the panel bundle: a release with a changed
// panel gets a new URI and every host fetches it fresh. An earlier hash
// (ui://waffles/panel-<old hash>) and the unversioned ui://waffles/panel
// still read, and get the current panel, never an error: Claude has been seen
// asking for the URI a tool advertised earlier.
export const PANEL_URI_BASE = 'ui://waffles/panel'
export const PANEL_URI_TEMPLATE = `${PANEL_URI_BASE}-{version}`
let lastHtml = '', lastUri = ''
export function panelUri(html: string): string {
  if (html !== lastHtml) { lastHtml = html; lastUri = `${PANEL_URI_BASE}-${createHash('sha256').update(html).digest('hex').slice(0, 12)}` }
  return lastUri
}
export const isPanelUri = (uri: string) => uri === PANEL_URI_BASE || /^ui:\/\/waffles\/panel-[\w.-]{1,64}$/.test(uri)

// ---- which tool draws the panel --------------------------------------------
//
// An MCP Apps host draws a tool's UI for every call to a tool that declares one
// (`_meta.ui.resourceUri`, ChatGPT's `openai/outputTemplate`), and a result
// can't decline. So only waffles_panel declares it: the data tools the model
// calls again and again (inbox, read, contacts, person…) answer with data and
// draw nothing, and the model opens the panel once per request.
export const PANEL_TOOL = 'waffles_panel'
export const PANEL_TOOL_DESCRIPTION = 'Show the user the Waffles panel: their chats, and the suggestions waiting for their approval. Use it at most once per reply, when the user asks to see their chats or after you made a suggestion; never to look things up.'
export const PANEL_SHOWN = 'The panel is open for the user. Don\'t repeat what it shows, and don\'t open it again in this reply.'
// The same tool where no panel can be drawn (drawsNoPanel): the desktop app comes forward instead.
export const APP_SHOWN = 'Waffles is open in front of the user, in its own window. Don\'t repeat what it shows, and don\'t open it again in this reply.'
export const APP_NOT_SHOWN = 'Nothing was opened: this app can\'t draw the panel, and the Waffles app wasn\'t found here to bring forward. The user can open Waffles themselves, or run `waffles open`.'
// What waffles_propose answers beside the suggestion's id: structure, and no
// tool names (a host with a cached tool list may not have waffles_panel).
export const PROPOSE_WAITING = { status: 'waiting_for_user', where: 'Waffles panel', next: 'The user approves or dismisses it in the Waffles panel; nothing is sent before that. If you can show the user the Waffles panel, show it once, after your last suggestion; either way, tell them in a line what you suggested.' }
