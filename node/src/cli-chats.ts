// `waffles <source> chats`: which chats come into Waffles, one-to-one and
// groups (src/bridges/choice.ts). `groups` works too. The same calls as
// waffles_settings (action "chats", changes.chats), so the same rules:
// connecting needs --confirm (it widens what Waffles brings in and what your
// AI can read); disconnecting doesn't, and removes that chat's messages.
//
//   waffles whatsapp chats [words] [--groups | --dms] [--json]
//   waffles whatsapp chats connect <name or id>... [--confirm]
//   waffles whatsapp chats disconnect <name or id>...
//   waffles whatsapp chats set all|none|dms|groups|recent [--confirm]

type Rpc = (method: string, params?: Record<string, unknown>) => Promise<any>

export const SOURCES_WITH_CHATS = ['whatsapp', 'slack', 'teams', 'email', 'discord', 'imessage', 'telegram']
export const CHATS_USAGE = (n: string) => `Usage: waffles ${n} chats [words] [--groups | --dms] | waffles ${n} chats connect <name or id>... [--confirm] | waffles ${n} chats disconnect <name or id>... | waffles ${n} chats set all|none|dms|groups|recent [--confirm]`

export async function chatsCmd(network: string, args: string[], rpc: Rpc, say: (s?: string) => void, only?: 'dm' | 'group') {
  const json = args.includes('--json')
  const confirm = args.includes('--confirm')
  const kind = args.includes('--groups') ? 'group' : args.includes('--dms') ? 'dm' : only
  const words = args.filter((a) => !a.startsWith('--'))
  const [verb, ...rest] = words
  const num = (n: unknown) => Number(n || 0).toLocaleString('en-GB')

  if (verb === 'connect' || verb === 'disconnect' || verb === 'set') {
    if (!rest.length) return say(CHATS_USAGE(network))
    const chats = verb === 'set' ? { network, set: rest[0] } : { network, [verb]: rest }
    const r = await rpc('settings', { action: 'change', changes: { chats }, ...(confirm ? { confirm: true } : {}) })
    if (json) return say(JSON.stringify(r, null, 2))
    if (r.needsConfirm) {
      say('Nothing changed yet. Connecting needs your yes:')
      for (const n of r.needsConfirm) say(`  ${n.connect.join(', ')}\n  ${n.why}`)
      return say('Run the same command again with --confirm to go ahead.')
    }
    if (!r.changed) return say('Already that way.')
    if (r.connected) say(`Connected: ${r.connected.join(', ')}${r.history ? ` (${r.history})` : ''}`)
    if (r.disconnected) say(`Disconnected: ${r.disconnected.join(', ')}. ${r.removed}`)
    if (r.now?.total != null) say(`${num(r.now.connected)} of ${num(r.now.total)} chats connected.`)
    return
  }

  const r = await rpc('settings', { action: 'chats', network, ...(words.length ? { query: words.join(' ') } : {}), ...(kind ? { kind } : {}), limit: 2000 })
  if (json) return say(JSON.stringify(r, null, 2))
  if (!r.total) return say(`No ${network} chats here yet.`)
  for (const g of r.chats) {
    const bits = [g.kind === 'group' ? (g.members ? `group, ${num(g.members)} members` : 'group') : 'one-to-one', g.muted ? 'muted' : '', g.archived ? 'archived' : '', g.wroteRecently ? 'you wrote lately' : ''].filter(Boolean)
    say(`${g.connected ? '[x]' : '[ ]'} ${g.title}  · ${bits.join(' · ')}\n    ${g.id}`)
  }
  say(`\n${num(r.connected)} of ${num(r.total)} chats connected (${num(r.dms)} one-to-one, ${num(r.groups)} groups).`)
  if (r.more) say(`Showing ${num(r.showing)}. Narrow it: waffles ${network} chats <words>`)
}
