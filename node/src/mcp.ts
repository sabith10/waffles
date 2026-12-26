// `waffles mcp`: Waffles as a local (stdio) MCP server.
//
// It's how Claude Desktop (the .mcpb), Claude Code and Codex reach the node:
//   - If a node already answers on the local API (Waffles.app's, the login
//     service's, or another `waffles mcp`'s), it proxies to it.
//   - On a Mac with Waffles.app, it starts the app and proxies to the app's
//     node. It never runs the node itself there, and never reads another
//     app's data (mac.ts says why: macOS asks per program).
//   - With no app, it starts the login service if there is one; otherwise it
//     runs the node in this process (WhatsApp off on a Mac) and serves the
//     local API too, so other local clients can share it.
//   - If this Mac isn't linked yet, it opens the sign-in page once, and
//     every tool answers "Not signed in yet — open <link>" until it is.
//
// The desktop serves both tools and the panel over stdio.
//   model-visible  waffles_panel, waffles_inbox, waffles_read, waffles_send,
//                  waffles_agent_send, waffles_propose, waffles_contacts, waffles_invite, waffles_feedback,
//                  waffles_settings, waffles_free_busy, waffles_send_file, waffles_fetch_file,
//                  waffles_sign_in (local only: the link to link this computer)
//   app-only       the panel's own tools (waffles_sync, _approve, _dismiss, _digest, ...)
//   resource       ui://waffles/panel-<hash> (text/html;profile=mcp-app; earlier hashes still read)
//
//   claude mcp add waffles -- waffles mcp      (Claude Code; Codex likewise)

import { McpServer, ResourceTemplate } from '@modelcontextprotocol/server'
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio'
import { RESOURCE_MIME_TYPE, registerAppResource, registerAppTool } from '@modelcontextprotocol/ext-apps/server'
import * as z from 'zod/v4'
import { sidebarHtml as builtSidebar } from './api'
import { localClient, LocalError } from './client'
import { VERSION, type WafflesNode } from './node'
import { ensureHome, loadConfig, localToken, saveConfig, wafflesHome } from './paths'
import { installService, label as serviceLabel, serviceInstalled, uninstallService, unitName } from './service'
import { showApp } from './show-app'
import { agentStartsApp, findMacApp, launchMacApp, type MacApp } from './mac'
import { AGENT_SEND_DESCRIPTION, CHANNEL_INSTRUCTIONS, CORE_INSTRUCTIONS, FEEDBACK_DESCRIPTION, FETCH_FILE_DESCRIPTION, PROPOSE_DESCRIPTION, SEND_DESCRIPTION, SEND_FILE_DESCRIPTION } from './instructions'
import { CONTACTS_DESCRIPTION, FREE_BUSY_DESCRIPTION, LOCAL_INBOX_DESCRIPTION, INVITE_DESCRIPTION, READ_DESCRIPTION, SETTINGS_DESCRIPTION, freeBusyShape, inviteShape, listShapes, settingsShape } from './mcp-shapes'
import { APP_NOT_SHOWN, APP_SHOWN, PANEL_META, PANEL_SHOWN, PANEL_TOOL, PANEL_TOOL_DESCRIPTION, PANEL_URI_BASE, PANEL_URI_TEMPLATE, PROPOSE_WAITING, RENEW_TTL_MS, drawsNoPanel, panelUri, freshSecret, localPanelSecret, panelKeys, panelOnly, withPanelKey } from './panel'
import type { CallFrom } from './node'

// The URI before versioning; still readable (registered below).

// The always-on agent, local only: its messages carry `intent`.
const INSTRUCTIONS = CORE_INSTRUCTIONS + `
- When the user asks about their WhatsApp, Slack, Teams, Discord, iMessage or Telegram messages, call waffles_inbox first. Don't open WhatsApp Web or a browser for them unless Waffles says it can't read that app.
- Agent messages with \`intent\` (ask, answer, context, note) come from always-on agents, which answer other people's agents within each tier while no session is open.`

// How the tools reach a node: (method, params) → result, or a thrown error
// with a message the person can read (and maybe a code and data).
// `from`: who is asking (node.ts CallFrom). Tools the model calls say
// { person: false }; only the panel, holding its key, is the person.
export type Call = (method: string, params?: Record<string, unknown>, from?: CallFrom) => Promise<any>
const AGENT: CallFrom = { person: false }

// Which harness is asking, from the MCP client's name. Claude Desktop,
// Claude Code and claude.ai all count as Claude.
export function harnessFrom(clientName = ''): string | undefined {
  const n = clientName.toLowerCase()
  if (n.includes('codex')) return 'codex'
  if (n.includes('claude') || n.includes('anthropic')) return 'claude'
  if (n.includes('opencode')) return 'opencode'
  if (n === 'pi' || n.startsWith('pi-') || n.includes('pi-agent')) return 'pi'
  return undefined
}

// MCP wants structuredContent to be an object (same rule as the server).
// A fetched file for the model: pictures as images, small text as text,
// and always the metadata (with the path it was saved to on this computer).
function fileResult(r: any) {
  const meta = { name: r?.name, mime: r?.mime, size: r?.size, from: r?.from, ...(r?.path ? { path: r.path } : {}), ...(r?.preview ? { preview: true, note: r.note } : {}) }
  const content: any[] = []
  const mime = String(r?.mime || '')
  if (r?.data && /^image\/(png|jpeg|gif|webp)$/.test(mime)) content.push({ type: 'image', data: r.data, mimeType: mime })
  else if (r?.data && (/^text\//.test(mime) || /json|csv|xml|markdown/.test(mime)) && r.size <= 200_000) content.push({ type: 'text', text: Buffer.from(r.data, 'base64').toString('utf8') })
  content.push({ type: 'text', text: JSON.stringify(meta) })
  return { content }
}

const asObject = (result: unknown): Record<string, unknown> => result && typeof result === 'object' && !Array.isArray(result)
  ? (result as Record<string, unknown>)
  : Array.isArray(result) ? { items: result } : { value: result ?? null }

// Tools the model calls: the answer once, as JSON text. Clients differ on
// which half of a result they show the model when there are two: Claude
// Code sends only structuredContent, claude.ai and ChatGPT have sent both
// (the same JSON twice), OpenCode only the text. Text alone reaches every
// one of them once, and the sidebar parses it when there's no
// structuredContent (ui/src/adapters.js).
export function forModel(result: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(asObject(result)) }] }
}
// Tools only the sidebar calls (visibility ['app']): the model never sees
// them, so the duplicate costs no tokens; structuredContent is what MCP
// Apps hosts hand a view, and the text is there for hosts that drop it.
export function ok(result: unknown) {
  const sc = asObject(result)
  return { content: [{ type: 'text' as const, text: JSON.stringify(sc) }], structuredContent: sc }
}
// What a tool says when the node on this computer predates it.
export const oldNodeMessage = (what: string) =>
  `${what} needs a newer Waffles on this computer: the Waffles app (or \`waffles daemon\`) running here is an older version. Quit and reopen the Waffles desktop app so it updates itself (or, without the app, run the install command again and restart \`waffles daemon\`), then try again. Until then, waffles_contacts still lists the user's contacts, and feedback can go to Luqmaan as a Waffles message.`

function fail(e: unknown) {
  const err = e as LocalError
  const error = { code: err.code || 'error', message: err.message || String(e), ...(err.data || {}) }
  return { isError: true, content: [{ type: 'text' as const, text: error.message }], structuredContent: { error } }
}

// The sidebar bundle (read fresh, so a rebuild shows without a restart).
function sidebarHtml(home: string) {
  const html = builtSidebar(home)
  if (html) return html
  return `<!doctype html><html><head><meta charset="utf-8"><title>Waffles</title></head>
<body style="margin:0;font:14px/1.5 -apple-system,system-ui,sans-serif;color:#111;background:#fff">
<div style="padding:20px"><b>Waffles</b><p style="color:#666">The panel isn't installed with this copy of Waffles.</p></div></body></html>`
}

export function createMcpServer(o: { call: Call; home: string; origin: string; harness?: string; panelSecret?: string; showApp?: () => boolean | Promise<boolean> }) {
  const { INBOX_SHAPE, READ_SHAPE, CONTACTS_SHAPE } = listShapes(z)
  const server = new McpServer({ name: 'waffles', title: 'Waffles', version: VERSION, websiteUrl: o.origin }, {
    instructions: INSTRUCTIONS + CHANNEL_INSTRUCTIONS,
    // Claude Code channels (research preview): new messages are pushed into
    // the session (startChannel). Other hosts ignore the capability.
    capabilities: { experimental: { 'claude/channel': {} } },
  })
  const harness = () => harnessFrom(server.server.getClientVersion()?.name) || o.harness || 'claude'

  const tool = (method: string, withHarness = false, shape: (r: any) => any = forModel) => async (args: Record<string, unknown> = {}) => {
    try {
      return shape(await o.call(method, withHarness ? { ...args, harness: harness() } : args, AGENT))
    } catch (e) {
      return fail(e)
    }
  }

  // The panel's key (panel.ts): in this process's memory, handed to the
  // sidebar in the UI resource and renewed in app-only results' _meta.
  const keys = o.panelSecret === undefined ? panelKeys(freshSecret()) : panelKeys(o.panelSecret)
  const BIND = 'local'
  const panelArg = z.string().max(200).optional().describe('Set by the Waffles panel itself')
  // An app-only tool: only with the panel's key, and then as the person.
  const panelTool = (method: string, withHarness = false, extra: Record<string, unknown> = {}) => async (args: Record<string, unknown> = {}) => {
    const { panel, ...rest } = args
    const params = { ...rest, ...extra }
    // Whether WhatsApp & co. are linked is not the person's secret from their own AI: readable without the key.
    if (method === 'bridge' && params.op === 'status' && !keys.verify(panel, BIND).ok) return tool('bridge', false, ok)(params)
    if (!keys.verify(panel, BIND).ok) return fail({ code: 'needs_person', message: panelOnly(method, params) })
    try {
      const r = ok(await o.call(method, withHarness ? { ...params, harness: harness() } : params, { person: true, panel: true }))
      return { ...r, _meta: { [PANEL_META]: keys.issue(BIND) } }
    } catch (e) {
      return fail(e)
    }
  }

  // A tool newer than the node answering it (a new MCP with an older desktop
  // app or `waffles daemon` still running): say so plainly, not "Unknown method".
  const newer = (method: string, missing: string, withHarness = false) => async (args: Record<string, unknown> = {}) => {
    try {
      return forModel(await o.call(method, withHarness ? { ...args, harness: harness() } : args, AGENT))
    } catch (e) {
      const err = e as LocalError
      if (err.code === 'unknown_method' || /Unknown method/.test(err.message || '')) return fail({ code: 'node_too_old', message: oldNodeMessage(missing) })
      return fail(e)
    }
  }

  // The panel's current URI (its bundle's hash): a changed panel is a new URI, so hosts fetch it fresh.
  const PANEL_URI = panelUri(sidebarHtml(o.home))
  const ui = { resourceUri: PANEL_URI }
  const appOnly = { ui: { ...ui, visibility: ['app'] }, 'openai/visibility': 'private', 'openai/widgetAccessible': true }

  // ---- model-visible ----------------------------------------------------

  // The one tool that draws the panel (panel.ts PANEL_TOOL); the panel loads its own state.
  registerAppTool(server, PANEL_TOOL, {
    title: 'Waffles',
    description: PANEL_TOOL_DESCRIPTION,
    inputSchema: z.object({}),
    annotations: { title: 'Show Waffles', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    _meta: { ui: { ...ui, visibility: ['model', 'app'] }, 'openai/outputTemplate': PANEL_URI, 'openai/widgetAccessible': true },
  }, async () => {
    if (!drawsNoPanel(server.server.getClientVersion()?.name)) return forModel({ shown: true, note: PANEL_SHOWN })
    // Claude Code and the like draw no panel: the desktop app shows the chats instead.
    return forModel((await o.showApp?.()) ? { shown: true, note: APP_SHOWN } : { shown: false, note: APP_NOT_SHOWN })
  })

  // Data only: no panel (an inbox card on every lookup stacked up in one answer).
  registerAppTool(server, 'waffles_inbox', {
    title: 'Waffles inbox',
    description: LOCAL_INBOX_DESCRIPTION,
    inputSchema: z.object(INBOX_SHAPE),
    annotations: { title: 'Check Waffles inbox', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    _meta: { ui: { visibility: ['model', 'app'] } },
  }, tool('inbox'))

  server.registerTool('waffles_read', {
    title: 'Read a Waffles chat',
    description: READ_DESCRIPTION,
    inputSchema: z.object(READ_SHAPE),
    annotations: { title: 'Read chat', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, tool('read', true))

  server.registerTool('waffles_send', {
    title: 'Send a Waffles message',
    description: SEND_DESCRIPTION,
    inputSchema: z.object({
      chat: z.string().describe('Chat id, or a contact\'s name'),
      text: z.string().min(1).max(280).describe('The user\'s words, 280 characters at most'),
      replyTo: z.string().optional().describe('Message id this replies to'),
    }),
    annotations: { title: 'Send message', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    _meta: { ui: { visibility: ['model'] } },
  }, async (args: Record<string, unknown> = {}) => tool('send', true)({ ...args, agent: true }))

  // The agent stream: context for the other side's agent. No person sees it.
  server.registerTool('waffles_agent_send', {
    title: 'Message their agent',
    description: AGENT_SEND_DESCRIPTION,
    inputSchema: z.object({
      chat: z.string().describe('Chat id, or a contact\'s name or email'),
      text: z.string().min(1).max(16000).describe('For their agent, not for them'),
      replyTo: z.string().optional().describe('Message id this answers'),
    }),
    annotations: { title: 'Message their agent', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    _meta: { ui: { visibility: ['model'] } },
  }, async (args: Record<string, unknown> = {}) => tool('agent_send', true)({ ...args }))

  server.registerTool('waffles_propose', {
    title: 'Suggest something in Waffles',
    description: PROPOSE_DESCRIPTION,
    inputSchema: z.object({
      chat: z.string().describe('Chat id'),
      msgId: z.string().optional().describe('The message this is about'),
      label: z.string().min(1).max(200).describe('One line the user reads, e.g. "Send Finn the demo link?"'),
      detail: z.string().max(500).optional().describe('A short second line'),
      action: z.string().min(1).max(30).describe('The button label, e.g. "Send"'),
      payload: z.looseObject({ kind: z.enum(['text', 'link', 'file', 'event']) }).describe('What gets sent on approval: {kind:"text", text} | {kind:"link", title, url} | {kind:"file", …} | {kind:"event", …}'),
    }),
    annotations: { title: 'Suggest something', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, tool('propose', true, (r) => forModel(r && typeof r === 'object' && !Array.isArray(r) ? { ...r, ...PROPOSE_WAITING } : r)))

  // Local only: the link that links this Mac (opens it in the browser too).
  server.registerTool('waffles_sign_in', {
    title: 'Sign in to Waffles',
    description: 'Get the link that links this computer to the user\'s Waffles account (it also opens in their browser). Use it when a tool says this computer isn\'t signed in; says so if it already is.',
    inputSchema: z.object({}),
    annotations: { title: 'Sign in', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    _meta: { ui: { visibility: ['model', 'app'] } },
  }, async () => {
    try {
      return forModel(await o.call('sign_in', { open: true }, AGENT))
    } catch (e) {
      return fail(e)
    }
  })

  // ---- app-only (the panel) ---------------------------------------------

  registerAppTool(server, 'waffles_sync', {
    title: 'Sync the panel', description: 'Panel only: events since a sequence number, or the full state when since is 0.',
    inputSchema: z.object({ since: z.number().int().min(0).optional(), lite: z.boolean().optional(), panel: panelArg }),
    annotations: { title: 'Sync the panel', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    _meta: appOnly,
  }, async (args: { since?: number; lite?: boolean; panel?: string }) => {
    if (args.since) return panelTool('sync')({ since: args.since, panel: args.panel })
    // The first load may come with a key from a cached copy of the panel: a day-old one still opens it, and gets a fresh one.
    if (!keys.verify(args.panel, BIND, RENEW_TTL_MS).ok) return fail({ code: 'needs_person', message: panelOnly('sync') })
    try {
      const state = await o.call('state', args.lite ? { lite: true } : {}, { person: true, panel: true })
      return { ...ok({ seq: state?.seq ?? 0, state }), _meta: { [PANEL_META]: keys.issue(BIND) } }
    } catch (e) {
      return fail(e)
    }
  })

  // readOnly: hosts don't ask the person to approve the panel's reads (the panel polls some).
  const app = (name: string, method: string, description: string, schema: z.ZodObject<any>, hints: { readOnly?: boolean; destructive?: boolean; openWorld?: boolean; idempotent?: boolean }, withHarness = false) =>
    registerAppTool(server, name, {
      title: description, description: `Panel only: ${description.toLowerCase()}.`, inputSchema: schema.extend({ panel: panelArg }),
      annotations: { title: description, readOnlyHint: !!hints.readOnly, destructiveHint: !!hints.destructive, idempotentHint: !!(hints.idempotent || hints.readOnly), openWorldHint: !!hints.openWorld },
      _meta: appOnly,
    }, panelTool(method, withHarness))

  // shown: the proposal as the panel showed it; the node sends only if it is still exactly that.
  app('waffles_approve', 'approve', 'Approve a suggestion and send it', z.object({ id: z.string(), shown: z.record(z.string(), z.unknown()).optional() }), { destructive: true, openWorld: true }, true)
  app('waffles_dismiss', 'dismiss', 'Dismiss a suggestion', z.object({ id: z.string() }), { idempotent: true })
  // The always-on agent's digest, for the sidebar (the model gets it in waffles_inbox).
  // Per person: what the always-on agent shared and received, and the owner's dial (the model can't turn it).
  app('waffles_agent_audit', 'agent_audit', 'What your agent shared with someone', z.object({ user: z.string() }), { readOnly: true })
  app('waffles_agent_share', 'agent_share', 'How much your agent shares with someone', z.object({ user: z.string(), level: z.enum(['auto', 'answers', 'off']) }), { idempotent: true })
  // Read-only for hosts: op "seen" only marks the person's own digest as read in their panel.
  app('waffles_digest', 'digest', 'What your agent picked up for you', z.object({ op: z.enum(['list', 'seen', 'all']).optional(), id: z.string().optional() }), { readOnly: true })
  app('waffles_set_sees', 'set_sees', 'Let your AI see a chat, or not', z.object({ chat: z.string(), on: z.boolean() }), { idempotent: true })
  app('waffles_react', 'react', 'React to a message', z.object({ chat: z.string(), msgId: z.string(), emoji: z.string().max(16) }), { openWorld: true })
  app('waffles_mark_read', 'mark_read', 'Mark a chat read', z.object({ chat: z.string(), msgId: z.string().optional() }), { idempotent: true })
  // More of one chat, fetched when the person opens it (the first load brings only the recent chats' messages).
  app('waffles_messages', 'messages', 'Load a chat\'s messages', z.object({ chat: z.string(), before: z.union([z.string(), z.number()]).optional(), limit: z.number().int().min(1).max(200).optional() }), { readOnly: true })
  app('waffles_bridge', 'bridge', 'Link or unlink WhatsApp, Slack, Teams or email', z.object({
    op: z.enum(['status', 'link', 'unlink', 'connect', 'disconnect']), network: z.enum(['whatsapp', 'slack', 'teams', 'email', 'discord', 'imessage', 'telegram']).optional(), accounts: z.array(z.string()).optional(),
    provider: z.enum(['gmail']).optional(), hint: z.string().max(200).optional(), account: z.string().max(300).optional(),
  }), { destructive: true, openWorld: true })

  // The person's own sends and contacts, from the sidebar only. The model's
  // waffles_send is marked as an agent's, so the node holds it to "sees".
  // The person's own files, from the sidebar: uploads (not "sent with Claude",
  // no caption cap) and the decrypted bytes to show or save, kept out of the model.
  app('waffles_send_file_own', 'send_file', 'Send your own file', z.object({
    chat: z.string(), data: z.string().min(1), name: z.string().min(1).max(200), mime: z.string().max(100).optional(),
    text: z.string().max(4000).optional(), thumb: z.string().max(81920).optional(),
  }), { destructive: true, openWorld: true })
  registerAppTool(server, 'waffles_file_data', {
    title: 'File contents', description: 'Panel only: the decrypted bytes of a file, to show or save.', inputSchema: z.object({ msgId: z.string(), panel: panelArg }),
    annotations: { title: 'File contents', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    _meta: appOnly,
  }, panelTool('fetch_file', false, { inline: true }))
  app('waffles_send_own', 'send', 'Send your own message', z.object({ chat: z.string(), text: z.string().min(1).max(10_000), replyTo: z.string().optional() }), { destructive: true, openWorld: true })
  app('waffles_create_chat', 'create_chat', 'Start a chat', z.object({ members: z.array(z.string()).min(1), title: z.string().optional() }), { openWorld: true })
  // Only the person picks a tier (from the sidebar); the model never can.
  app('waffles_set_tier', 'set_tier', 'Choose what your AI shares with someone', z.object({ user: z.string(), tier: z.enum(['close', 'team', 'group', 'acquaintance']) }), { idempotent: true })
  // Who the person can message, and invite links: safe for the model too.
  // Neither widens what it can see.
  // Data for the model (and callable by the panel); they draw no panel themselves.
  const modelToo = { ui: { visibility: ['model', 'app'] }, 'openai/widgetAccessible': true }
  registerAppTool(server, 'waffles_contacts', {
    title: 'Waffles contacts',
    description: CONTACTS_DESCRIPTION,
    inputSchema: z.object(CONTACTS_SHAPE),
    annotations: { title: 'List Waffles contacts', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    _meta: modelToo,
  }, async (args: Record<string, unknown> = {}) => {
    // One person: their addresses on every channel and how to reach them.
    if (typeof args.who === 'string' && args.who.trim()) return newer('person', 'Looking people up')({ who: args.who })
    return tool('contacts')({ ...args, summary: true })
  })
  registerAppTool(server, 'waffles_invite', {
    title: 'Waffles invite link',
    description: INVITE_DESCRIPTION,
    inputSchema: z.object({ ...inviteShape(z), panel: panelArg }),
    annotations: { title: 'Make a Waffles invite link', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    _meta: modelToo,
  }, async (args: Record<string, unknown> = {}) => {
    // The model's link is at the default tier or below (the node refuses more); the panel is the person.
    const { panel, ...rest } = args
    try { return forModel(await o.call('invite', rest, keys.verify(panel, BIND).ok ? { person: true, panel: true } : AGENT)) } catch (e) { return fail(e) }
  })
  registerAppTool(server, 'waffles_feedback', {
    title: 'Send feedback about Waffles',
    description: FEEDBACK_DESCRIPTION(4000),
    inputSchema: z.object({
      text: z.string().min(1).max(4000).describe('The feedback, in the user\'s words'),
      include_context: z.boolean().optional().describe('true only if the user agreed: adds which app this is, the platform and version below'),
      platform: z.string().max(80).optional().describe('e.g. "Claude Desktop on a Mac" (only with include_context)'),
      version: z.string().max(40).optional().describe('App version, if known (only with include_context)'),
    }),
    annotations: { title: 'Send feedback', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    _meta: { ui: { visibility: ['model'] } },
  }, async (args: Record<string, unknown> = {}) => newer('feedback', 'Sending feedback', true)({ ...args, client: server.server.getClientVersion()?.name }))

  // The person's own calendar, free/busy only (the always-on agent has the same).
  registerAppTool(server, 'waffles_free_busy', {
    title: 'When the user is free',
    description: FREE_BUSY_DESCRIPTION,
    inputSchema: z.object(freeBusyShape(z)),
    annotations: { title: 'Free/busy', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    _meta: { ui: { visibility: ['model'] } },
  }, newer('free_busy', "Reading the user's free/busy"))

  // The person's settings, for their AI to explain and change when they ask (agent/settings.ts).
  registerAppTool(server, 'waffles_settings', {
    title: 'Waffles settings',
    description: SETTINGS_DESCRIPTION,
    inputSchema: z.object(settingsShape(z)),
    annotations: { title: 'Waffles settings', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    _meta: { ui: { visibility: ['model'] } },
  }, newer('settings', 'Setting Waffles up from your AI'))

  // Files, any kind, end-to-end encrypted (node send_file / fetch_file).
  registerAppTool(server, 'waffles_send_file', {
    title: 'Send a file on Waffles',
    description: SEND_FILE_DESCRIPTION(true),
    inputSchema: z.object({
      chat: z.string().describe('Chat id, or a contact\'s email'),
      path: z.string().optional().describe('A file on this computer'),
      url: z.string().url().optional().describe('Or a public http(s) link to fetch the file from'),
      data: z.string().optional().describe('Or the file, base64'),
      name: z.string().max(200).optional().describe('File name (defaults to the path\'s)'),
      mime: z.string().max(100).optional(),
      text: z.string().max(280).optional().describe('Caption'),
      thumb: z.string().max(81920).optional().describe('A small data:image/jpeg;base64 preview (optional)'),
      to: z.enum(['person', 'agent']).optional().describe('person: shown in the chat (the user asked to share it). agent: only for their agent (default)'),
    }),
    annotations: { title: 'Send a file', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    _meta: modelToo,
  }, async (args: Record<string, unknown> = {}) => tool('send_file', true)({ to: 'agent', ...args, agent: true }))
  registerAppTool(server, 'waffles_fetch_file', {
    title: 'Open a file from Waffles',
    description: FETCH_FILE_DESCRIPTION(true),
    inputSchema: z.object({ msgId: z.string().describe('The message id') }),
    annotations: { title: 'Open a file', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    _meta: modelToo,
  }, tool('fetch_file', false, fileResult))

  // ---- the panel resource -----------------------------------------------

  const csp = { connectDomains: [o.origin], resourceDomains: [] as string[] }
  const read = async (uri: URL | string) => ({
    contents: [{
      uri: String(uri),
      mimeType: RESOURCE_MIME_TYPE,
      text: drawsNoPanel(server.server.getClientVersion()?.name) ? sidebarHtml(o.home) : withPanelKey(sidebarHtml(o.home), keys.issue(BIND)),
      _meta: {
        ui: { csp, prefersBorder: false },
        'openai/widgetCSP': { connect_domains: csp.connectDomains, resource_domains: csp.resourceDomains },
        'openai/widgetDescription': 'The user\'s Waffles chats and suggestions waiting for approval. The user reads and acts here; don\'t repeat what it shows.',
        'openai/widgetPrefersBorder': false,
      },
    }],
  })
  const resMeta = { description: 'The Waffles panel: your chats, beside your AI.', _meta: { ui: { csp, prefersBorder: false } } }
  registerAppResource(server, 'Waffles panel', PANEL_URI, resMeta, (uri) => read(uri))
  // The unversioned URI, and earlier hashes a host still holds: the current panel.
  registerAppResource(server, 'Waffles panel (unversioned)', PANEL_URI_BASE, resMeta, (uri) => read(uri))
  server.registerResource('Waffles panel (earlier version)', new ResourceTemplate(PANEL_URI_TEMPLATE, { list: undefined }), { mimeType: RESOURCE_MIME_TYPE, ...resMeta }, (uri) => read(uri))

  return server
}

// ── Finding (or being) the node ──────────────────────────────────────────
//
// One node per WAFFLES_HOME, and on a Mac one reader of other apps' data: the
// node Waffles.app runs (mac.ts). So, in order:
//   1. A node answers on the local API: proxy to it.
//   2. Waffles.app is on this Mac: start it (in the menu bar, no window) and
//      proxy to its node once it answers. Never run the node here instead,
//      even if the app doesn't come up: say so, and try again next call.
//   3. A login service is installed (a bare `waffles daemon`, no app): start it
//      and proxy.
//   4. Nothing: run the node in this process, and serve the local API so
//      other clients share it. On a Mac that node runs Waffles's own chats
//      but never reads WhatsApp (its bridge says the app is needed).

export type Backend = { mode: 'proxy' | 'in-process' | 'app'; call: Call; stop: () => Promise<void> }

export type BackendOpts = {
  home: string
  log: (...a: unknown[]) => void
  keepRunning?: boolean
  manageService?: boolean
  // Where Waffles.app is (default: findMacApp), and how to start it (tests pass fakes).
  findApp?: () => MacApp | null
  launchApp?: (app: MacApp) => boolean
  appWaitMs?: number // how long a call waits for the app's node (default 45 s)
  // Start the installed login service (a bare `waffles daemon`); default launchctl/systemctl.
  startService?: () => boolean
}

async function healthy(local: ReturnType<typeof localClient>, ms: number) {
  const end = Date.now() + ms
  for (;;) {
    const h = await local.health({ patientMs: 500 })
    if (h.ok) return h
    if (Date.now() > end) return null
    await Bun.sleep(150)
  }
}

// The launchd agent, by the person's choice in Claude's settings
// ("Keep Waffles running when Claude is closed"). On: install the agent,
// or replace one that's missing, broken or older. Off: remove it, but only
// if this bundle installed it. With Waffles.app on this Mac none of this
// applies: the app has its own Start at Login, and the agent is the app's.
async function honourKeepRunning(home: string, keep: boolean, log: (...a: unknown[]) => void, app: MacApp | null) {
  if (app) return
  const cfg = loadConfig(home)
  try {
    if (keep) {
      const h = await localClient({ home }).health()
      // Install it, or take over one that's missing, broken or older than us.
      // (A node that is alive but slow to answer is neither: leave it be.)
      if (!serviceInstalled() || (!h.ok && !h.busy) || (h.ok && h.version !== VERSION)) {
        installService(home)
        saveConfig(home, { ...loadConfig(home), service: 'mcpb' })
        log('installed the launchd agent (keep running when Claude is closed)')
      }
    } else if (cfg.service === 'mcpb' && serviceInstalled() && !agentStartsApp(home)) {
      uninstallService()
      const next = loadConfig(home)
      delete next.service
      saveConfig(home, next)
      log('removed the launchd agent (Waffles runs only while Claude is open)')
    }
  } catch (e) {
    log('launchd:', (e as Error).message)
  }
}

// Start the login service this home has (no app): launchd or systemd.
function kickService(home: string, log: (...a: unknown[]) => void): boolean {
  if (!serviceInstalled(home)) return false
  const cmd = process.platform === 'linux'
    ? ['systemctl', '--user', 'start', unitName(home)]
    : ['launchctl', 'kickstart', `gui/${process.getuid?.() ?? 501}/${serviceLabel(home)}`]
  try {
    const r = Bun.spawnSync(cmd, { stdout: 'pipe', stderr: 'pipe' })
    if (r.exitCode !== 0) log(`${cmd.join(' ')}: ${r.stderr.toString().trim()}`)
    return r.exitCode === 0
  } catch { return false }
}

export const APP_DOWN = "Waffles for Mac isn't answering. Open Waffles (in Applications), or click its icon in the menu bar; if it says Paused, choose Resume."

// Proxy to Waffles.app's node, starting the app when it isn't running.
function appBackend(app: MacApp, o: BackendOpts): Backend {
  const local = localClient({ home: o.home })
  const launch = o.launchApp ?? ((a: MacApp) => launchMacApp(a, o.home, o.log))
  const waitMs = o.appWaitMs ?? 45_000
  let lastLaunch = 0
  let waiting: Promise<boolean> | null = null
  const bringUp = async () => {
    let h = await local.health({ patientMs: 500 })
    if (h.ok) return true
    if (!h.busy && Date.now() - lastLaunch > 15_000) {
      lastLaunch = Date.now()
      o.log(`starting ${app.bundle} (its node reads WhatsApp; this process never does)`)
      launch(app)
    }
    const end = Date.now() + waitMs
    while (Date.now() < end) {
      await Bun.sleep(250)
      h = await local.health({ patientMs: 500 })
      if (h.ok) return true
    }
    // Running but too busy to answer (a big import; macOS asking about WhatsApp): it is there.
    return !!h.busy
  }
  const up = () => (waiting ||= bringUp().finally(() => { waiting = null }))
  return {
    mode: 'app',
    async call(m, p = {}, from = AGENT) {
      for (let attempt = 0; ; attempt++) {
        if (!(await up())) throw new LocalError('node_down', APP_DOWN)
        try {
          return await local.rpc(m, p, from)
        } catch (e) {
          if ((e as LocalError).code !== 'node_down' || attempt > 0) throw e
        }
      }
    },
    stop: async () => {},
  }
}

export async function openBackend(o: BackendOpts): Promise<Backend> {
  const { home, log } = o
  const local = localClient({ home })
  const app = (o.findApp ?? (() => findMacApp(home)))()
  if (o.manageService) await honourKeepRunning(home, !!o.keepRunning, log, app)

  const proxy = (): Backend => ({ mode: 'proxy', call: (m, p = {}, from = AGENT) => local.rpc(m, p, from), stop: async () => {} })

  // 1. A node is already running here: share it.
  if (await healthy(local, o.keepRunning && !app ? 8000 : 300)) return proxy()

  // 2. Waffles.app runs the node on this Mac. Never be the node instead.
  if (app && !process.env.WAFFLES_API) return appBackend(app, o)

  // 3. A login service is installed: start it.
  if (!process.env.WAFFLES_API && (o.startService ?? (() => kickService(home, log)))()) {
    if (await healthy(local, 10_000)) return proxy()
  }

  // 4. Be the node. Claiming the port first is the lock: if someone else
  //    holds it, they're starting a node (or are busy), so use theirs.
  let node: WafflesNode | null = null
  let api: { stop: () => void } | null = null
  if (!process.env.WAFFLES_API) {
    const { claimApi } = await import('./api')
    const claim = await claimApi({ node: () => node, token: localToken(home), home, log }).catch((e) => {
      log(`no port for the local API (${(e as Error).message}); running without it`)
      return null
    })
    if (claim && 'running' in claim) return proxy()
    if (claim) {
      api = claim.api
      log(`local API on ${claim.api.port}`)
    }
  }
  const { startNode } = await import('./node')
  node = await startNode({ home, log })
  log(`Waffles node running in-process (${home})`)
  return {
    mode: 'in-process',
    call: (m, p = {}, from = AGENT) => node!.call(m, p, from),
    stop: async () => {
      api?.stop()
      await node?.stop()
    },
  }
}

// If the node we were proxying to goes away (its Claude closed), find or
// start another the same way (on a Mac with the app: the app, never us).
function resilient(first: Backend, reopen: () => Promise<Backend>): Backend {
  let cur = first
  let swapping: Promise<Backend> | null = null
  return {
    get mode() { return cur.mode },
    async call(m, p, from) {
      try {
        return await cur.call(m, p, from)
      } catch (e) {
        if (cur.mode !== 'proxy' || (e as LocalError).code !== 'node_down') throw e
        swapping ||= reopen().then((b) => (cur = b)).finally(() => { swapping = null })
        await swapping
        return cur.call(m, p, from)
      }
    },
    stop: () => cur.stop(),
  }
}


// Push each new message from someone else into a Claude Code session (the
// channels research preview). Listens to the node's event stream over its
// local API, whichever process runs the node. Only messages from Waffles
// contacts reach a node, and our own messages are skipped.
function startChannel(server: McpServer, home: string, log: (...a: unknown[]) => void) {
  const client = server.server.getClientVersion()
  if (!/claude/i.test(client?.name || '')) return
  const local = localClient({ home })
  let stopped = false
  ;(async () => {
    let me = ''
    // Replay from where we were, so nothing that lands while the node starts
    // (or while we reconnect) is missed. Start from "now": no backlog dump.
    let since = -1
    while (!stopped) {
      try {
        const h = await local.health()
        if (!h.ok || !h.base) { await Bun.sleep(500); continue }
        const st: any = await local.rpc('status').catch(() => null)
        if (!me) me = st?.user?.id || ''
        if (since < 0) since = st?.seq ?? 0
        const res = await fetch(`${h.base}/events?since=${since}&token=${encodeURIComponent(local.token())}`)
        const reader = res.body!.getReader()
        const dec = new TextDecoder()
        let buf = ''
        for (;;) {
          const { done, value } = await reader.read()
          if (done || stopped) break
          buf += dec.decode(value, { stream: true })
          let i
          while ((i = buf.indexOf('\n\n')) >= 0) {
            const chunk = buf.slice(0, i); buf = buf.slice(i + 2)
            const line = chunk.split('\n').find((l) => l.startsWith('data:'))
            if (!line) continue
            let ev: any
            try { ev = JSON.parse(line.slice(5)) } catch { continue }
            if (typeof ev.seq === 'number') { if (ev.seq <= since) continue; since = ev.seq }
            if (ev.type !== 'message' || !ev.message || ev.message.from === me) continue
            const m = ev.message
            const a = m.attachment || {}
            const sender = ((await local.rpc('user', { id: m.from }).catch(() => null)) as any)?.name || m.from
            const content = [m.text, a.file ? `[file: ${a.name || a.title}, ${a.mime || ''}, ${a.subtitle || ''}]` : a.title ? `[${a.type}: ${a.title}]` : ''].filter(Boolean).join('\n') || '(empty message)'
            // Two streams, never blurred: a person's message, or their agent talking to you.
            const meta: Record<string, string> = { chat_id: String(ev.chatId || m.chatId), sender: String(sender), author: m.author === 'agent' ? `${sender}'s agent (not shown to your user)` : m.assistedBy ? `${sender} (via their agent)` : 'human', msg_id: String(m.id) }
            if (a.file) meta.file_name = String(a.name || a.title)
            await server.server.notification({ method: 'notifications/claude/channel', params: { content, meta } } as any).catch((e) => log('channel:', (e as Error).message))
          }
        }
      } catch (e) {
        log('channel stream:', (e as Error).message)
      }
      if (!stopped) await Bun.sleep(2000)
    }
  })()
  return () => { stopped = true }
}

export async function runMcp() {
  const home = ensureHome(wafflesHome())
  // stdout is the MCP protocol: everything else goes to stderr (Claude's log).
  const log = (...a: unknown[]) => console.error(new Date().toISOString().slice(0, 19).replace('T', ' '), '[waffles]', ...a)
  const keepRunning = /^(1|true|yes)$/i.test(process.env.WAFFLES_KEEP_RUNNING || '')
  // Only manage launchd when a host passed the setting (the .mcpb does).
  const manageService = process.env.WAFFLES_KEEP_RUNNING !== undefined && !process.env.WAFFLES_API
  // Answer the host straight away; tools wait for the node to be found or started.
  const ready = openBackend({ home, log, keepRunning, manageService }).then((b) => resilient(b, () => openBackend({ home, log })))
  ready.catch((e) => log('could not start the node:', (e as Error).message))
  const backend = {
    call: async (m: string, p?: Record<string, unknown>, from?: CallFrom) => (await ready).call(m, p, from),
    stop: async () => (await ready.catch(() => null))?.stop(),
  }

  // The sidebar's key survives a restart of this process (Claude restarts its MCP servers): derived from the local token.
  const server = createMcpServer({ call: backend.call, home, origin: loadConfig(home).server, harness: process.env.WAFFLES_AGENT || 'claude', panelSecret: localPanelSecret(localToken(home), 'mcp'), showApp: () => showApp(home) })
  const transport = new StdioServerTransport()
  let closing = false
  const bye = async () => {
    if (closing) return
    closing = true
    await backend.stop().catch(() => {})
    process.exit(0)
  }
  transport.onclose = bye
  process.on('SIGTERM', bye)
  process.on('SIGINT', bye)
  process.stdin.on('end', bye)
  // The client says who it is in `initialize`, after connect: start the channel then.
  server.server.oninitialized = () => { startChannel(server, home, log) }
  await server.connect(transport)

  // First run: open the sign-in page (at most every 12 hours).
  backend.call('sign_in', { auto: true }).then(
    (r) => { if (!r.signedIn) log(`not signed in yet: ${r.url}${r.opened ? ' (opened in the browser)' : ''}`) },
    (e) => log('sign-in:', (e as Error).message),
  )
}
