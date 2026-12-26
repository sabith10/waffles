// How to reach a person on each channel: what waffles_contacts (with `who`)
// hands an agent beside a contact's verified identities.
//
// Waffles covers chats here (Waffles, and WhatsApp on a Mac running the
// desktop app) and agent-to-agent. For everything else the agent should use
// the host's own official connector, with the address Waffles verified:
// email → Gmail / Outlook, Slack → Slack, Teams → Microsoft 365 / Teams.
// Which connectors exist where (research.md §3, Dec 2026):
//   Gmail       Claude: every plan incl. Free.   ChatGPT: paid plans.
//   Outlook     Claude: Microsoft 365 (work: admin consent; personal: Free–Ultra, no Teams). ChatGPT: paid.
//   Slack       Claude: Team/Enterprise only, search (no sending).  ChatGPT: Plus and up, search (no sending).
//   Teams       Claude: Microsoft 365 connector (work accounts).    ChatGPT: Teams app (work accounts).
//   Discord     none in either.
//
// The identity shape is the server's; only the
// fields an agent needs are kept: channel, the address, and how sure.

export type IdentityLike = { channel: string; handle?: string; display?: string; assurance?: string; how?: string; verifiedByName?: string; detail?: Record<string, any> }
export type Compact = { channel: string; value: string; assurance?: string; username?: string }

// One line, given once per answer (not per contact): which tool for which channel.
export const CHANNELS_NOTE = 'Waffles holds the chats here and messages to their agents. For other channels use your own connector, if you have one, with the addresses given: email, your Gmail or Outlook connector; Slack, your Slack connector; Teams, your Microsoft 365 or Teams connector. WhatsApp, iMessage, Discord and Telegram chats the user connected on their computer are in the inbox, for reading. Contact anyone only when the user asks.'

export function compactIdentity(i: IdentityLike): Compact {
  const value = String(i.display || i.handle || '')
  return {
    channel: i.channel, value,
    ...(i.assurance ? { assurance: i.assurance === 'device' ? 'self-reported' : i.assurance } : {}),
    ...(i.detail?.username && i.detail.username !== value ? { username: String(i.detail.username) } : {}),
  }
}

// Steps for one person, one per channel they can be reached on.
export function reachSteps(p: { name: string; chat?: string; identities: IdentityLike[]; whatsappChat?: string }): string[] {
  const out: string[] = []
  const first = (c: string) => p.identities.find((i) => i.channel === c)
  if (p.chat) out.push(`Waffles: chat "${p.chat}" (their words with waffles_send, context for their agent with waffles_agent_send).`)
  const wa = first('whatsapp')
  if (wa || p.whatsappChat) out.push(`WhatsApp: ${p.whatsappChat ? `chat "${p.whatsappChat}", for reading (needs the Waffles desktop app on the user's computer)` : 'in the inbox with network "whatsapp", for reading'}; the user replies in WhatsApp.`)
  const emails = p.identities.filter((i) => i.channel === 'email' || (i.channel === 'microsoft' || i.channel === 'google') && i.detail?.email)
  const addr = [...new Set(emails.map((i) => String(i.channel === 'email' ? i.display || i.handle : i.detail?.email)).filter(Boolean))]
  if (addr.length) out.push(`Email: search your Gmail or Outlook connector for ${addr.map((a) => `from:${a} OR to:${a}`).join(' OR ')}.`)
  const sl = first('slack')
  if (sl) out.push(`Slack: search your Slack connector for ${sl.detail?.username ? `@${sl.detail.username}` : p.name}.`)
  if (first('microsoft')) out.push(`Teams: your Microsoft 365 or Teams connector, ${p.name} (work account).`)
  if (first('discord')) out.push('Discord: in the inbox with network "discord" if the user connected it on their computer, for reading.')
  return out
}
