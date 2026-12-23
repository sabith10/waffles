// Parse a WhatsApp "Export chat" .txt file into normalized messages, for the
// history backfill (./bridges/whatsapp-web.ts importArchive).
//
// WhatsApp Web only syncs a recent window of history to the browser, so older
// messages come from an exported chat. The export is one chat per file, in one
// of two formats:
//   iOS:     [2026-08-07, 14:32:00] Jakaria: look at this
//   Android: 07/08/2026, 14:32 - Jakaria: look at this
// Messages can span several lines; lines without a timestamp header continue
// the previous one. System notices ("… created group", the encryption banner)
// have no "Name:" and are dropped. Media placeholders ("<Media omitted>",
// "<attached: …>", "image omitted") carry no text.
//
// The export has no stanza ids, sender jids, or sub-minute times (Android), so
// the bridge dedupes by bounding the import to times older than the live store
// and synthesizes stable ids.

export type ArchiveMessage = { ts: number; sender: string; fromMe: boolean; media: boolean; text: string }
export type ParsedExport = { messages: ArchiveMessage[]; senders: string[] }

const IOS = /^\[(\d{1,4})[-/.](\d{1,2})[-/.](\d{1,4}),?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([AaPp][Mm])?\]\s*\u200e?(.*)$/
const ANDROID = /^(\d{1,4})[-/.](\d{1,2})[-/.](\d{1,4}),?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([AaPp][Mm])?\s+[-\u2013]\s+\u200e?(.*)$/
const MEDIA = /^(?:\u200e)?(?:<(?:Media omitted|attached:[^>]*)>|image omitted|video omitted|audio omitted|sticker omitted|GIF omitted|document omitted|Contact card omitted|This message was deleted|You deleted this message)\.?$/i

export function parseExport(text: string, opts: { me?: string; dayFirst?: boolean } = {}): ParsedExport {
  const me = (opts.me || '').trim()
  const dayFirst = opts.dayFirst !== false // default DD/MM outside the US
  const n = (x: string) => parseInt(x, 10)
  const toTs = (a: string, b: string, c: string, hh: string, mm: string, ss: string | undefined, ap: string | undefined): number => {
    let Y: number, M: number, D: number
    if (a.length === 4) { Y = n(a); M = n(b); D = n(c) } // YYYY-MM-DD (iOS)
    else {
      Y = n(c) + (n(c) < 100 ? 2000 : 0)
      const p = n(a), q = n(b)
      if (p > 12) { D = p; M = q } else if (q > 12) { M = p; D = q } else if (dayFirst) { D = p; M = q } else { M = p; D = q }
    }
    let H = n(hh)
    if (ap) { const pm = /p/i.test(ap); if (H === 12) H = pm ? 12 : 0; else if (pm) H += 12 }
    return Date.UTC(Y, M - 1, D, H, n(mm), ss ? n(ss) : 0)
  }
  const messages: ArchiveMessage[] = []
  const senders = new Set<string>()
  let cur: ArchiveMessage | null = null
  const push = () => { if (cur) { cur.text = cur.text.replace(/\s+$/, ''); messages.push(cur); cur = null } }
  for (const line of text.split(/\r?\n/)) {
    const m = IOS.exec(line) || ANDROID.exec(line)
    if (!m) { if (cur) cur.text += (cur.text ? '\n' : '') + line; continue } // continuation
    const [, a, b, c, hh, mm, ss, ap, rest] = m
    const cm = /^([^:]{1,60}): \u200e?([\s\S]*)$/.exec(rest)
    if (!cm) { push(); continue } // system notice: end current, skip
    push()
    const sender = cm[1].trim(), bodyRaw = cm[2]
    senders.add(sender)
    const media = MEDIA.test(bodyRaw.trim())
    cur = { ts: toTs(a, b, c, hh, mm, ss, ap), sender, fromMe: !!me && sender === me, media, text: media ? '' : bodyRaw }
  }
  push()
  return { messages, senders: [...senders] }
}
