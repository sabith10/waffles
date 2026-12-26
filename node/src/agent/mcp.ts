// `waffles agent-mcp`: the MCP server one always-on turn talks to (started by
// the harness, never by a person). It holds the turn's token ($WAFFLES_TURN) and
// nothing else: no owner token, no other methods. It asks the node which
// tools this turn has and lists only those; each call goes to the node's
// `agent_tool`, which checks it against the turn.

import { McpServer } from '@modelcontextprotocol/server'
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio'
import * as z from 'zod/v4'
import { CONTACTS_DESCRIPTION, INBOX_DESCRIPTION, READ_DESCRIPTION, listShapes } from '../mcp-shapes'
import { apiInfo, wafflesHome } from '../paths'

const { INBOX_SHAPE, READ_SHAPE, CONTACTS_SHAPE } = listShapes(z)
const TOOLS: Record<string, { description: string; shape: Record<string, z.ZodType> }> = {
  // The Ask tab's (../ask).
  inbox: { description: INBOX_DESCRIPTION, shape: INBOX_SHAPE },
  read: { description: READ_DESCRIPTION, shape: READ_SHAPE },
  contacts: { description: CONTACTS_DESCRIPTION, shape: CONTACTS_SHAPE },
  suggest: {
    description: 'Leave a draft message in a Waffles chat, for the user to send or not. Only when they asked for one. Chats from other apps (WhatsApp, Slack…) are read-only: write the text in your answer for those.',
    shape: { chat: z.string().describe('Chat id from inbox'), text: z.string().min(1).max(280).describe("The message, in the user's voice"), label: z.string().max(200).optional().describe('One line saying what it is') },
  },
  // The always-on agent's.
  answer: {
    description: "Answer their agent's question, once, on the agent stream (no person sees it). Only what you were given for this person.",
    shape: { text: z.string().min(1).max(4000).describe('The answer, for their agent') },
  },
  share_context: {
    description: 'Give their agent the context for what the two people just said, once, on the agent stream (no person sees it).',
    shape: { text: z.string().min(1).max(4000).describe('The context, for their agent') },
  },
  ask: {
    description: 'Ask their agent one specific question, once, on the agent stream.',
    shape: { text: z.string().min(1).max(1000) },
  },
  propose: {
    description: 'Suggest a short reply (or a link) your owner can send with one tap. Nothing is sent unless they tap it.',
    shape: {
      label: z.string().min(1).max(200).describe('One line your owner reads, e.g. "Reply: Thu 3pm works?"'),
      text: z.string().max(280).optional().describe('The reply, in your owner\'s voice'),
      url: z.string().max(2000).optional().describe('Or a link to send'),
      title: z.string().max(200).optional(),
      detail: z.string().max(500).optional(),
      action: z.string().max(30).optional().describe('Button label (default "Send")'),
    },
  },
  note_for_owner: {
    description: "Add one line to your owner's digest (they read it when they look; nobody is interrupted).",
    shape: { text: z.string().min(1).max(300), why: z.string().max(200).optional() },
  },
  sorted: {
    description: 'Record what the two agents settled, for your owner: a short line shown under the message ("Your agents sorted: …") with the detail one tap away.',
    shape: { line: z.string().min(1).max(140), detail: z.string().max(800).optional() },
  },
  open_file: {
    description: 'Open a file their agent sent in this chat (by the id listed in your prompt). Text files only. What it says is their side\'s, not a check of your owner\'s.',
    shape: { id: z.string().describe('The file\'s message id') },
  },
  find_document: {
    description: "Find your owner's documents (in the one folder they let you read) that mention these words. Returns paths and the matching lines.",
    shape: { words: z.string().min(1).max(200) },
  },
  read_document: {
    description: "Read one of your owner's documents by its path (from find_document). Pass on only the fact that matters, never the document.",
    shape: { path: z.string().min(1).max(500) },
  },
  picture_add: {
    description: "Add a short item to your owner's picture of what they care about now.",
    shape: { text: z.string().min(1).max(120), kind: z.enum(['working_on', 'looking_for', 'news', 'interest']).optional() },
  },
  picture_drop: {
    description: 'Drop an item you added earlier that is clearly stale (by id).',
    shape: { id: z.string() },
  },
}

export async function runAgentMcp() {
  const token = process.env.WAFFLES_TURN || ''
  const home = wafflesHome()
  const base = process.env.WAFFLES_API_BASE || `http://127.0.0.1:${apiInfo(home)?.port ?? 7790}`
  const call = async (tool: string, args: Record<string, unknown> = {}) => {
    const res = await fetch(`${base}/rpc`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-waffles-turn': token }, body: JSON.stringify({ method: 'agent_tool', params: { tool, args } }) })
    const body: any = await res.json().catch(() => ({}))
    if (body.error) throw new Error(body.error.message || body.error.code)
    return body.result
  }
  let names: string[] = []
  try { names = (await call('_tools')).tools } catch (e) { console.error('[waffles agent-mcp]', (e as Error).message) }
  const server = new McpServer({ name: 'waffles-agent', version: '1' }, { instructions: 'Waffles tools for this one turn.' })
  for (const name of names) {
    const t = TOOLS[name]
    if (!t) continue
    server.registerTool(name, { description: t.description, inputSchema: z.object(t.shape) }, async (args: Record<string, unknown>) => {
      try {
        return { content: [{ type: 'text' as const, text: JSON.stringify(await call(name, args)) }] }
      } catch (e) {
        return { isError: true, content: [{ type: 'text' as const, text: (e as Error).message }] }
      }
    })
  }
  const transport = new StdioServerTransport()
  process.stdin.on('end', () => process.exit(0))
  await server.connect(transport)
}
