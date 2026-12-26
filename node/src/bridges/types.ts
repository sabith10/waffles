// The seam for bridges (WhatsApp first; then Slack, ./slack.ts, and Teams,
// ./teams.ts and ./teams-local.ts; all read-only into their networks).
//
// A bridge carries one outside network's chats into the node. It turns that
// network's messages into ordinary Waffles messages on chats whose
// `transport` is the network's name, and sends our replies back out. The
// WhatsApp bridge on a Mac (./whatsapp-local.ts) reads the WhatsApp app's
// own database; on Windows (./whatsapp-windows.ts), WhatsApp for Windows'
// IndexedDB. Discord (./discord-local.ts) reads the
// Discord app's own HTTP cache, read-only. Email (./email.ts) reads mail apps' stores
// the same way (Apple Mail first): every account, threads as chats, read-only.
// iMessage (./imessage-local.ts) reads the Messages app's database on a Mac, read-only.
// Telegram (./telegram.ts) signs in to the person's own account, read-only.
// This file is the contract they all meet.

import type { ChatInfo, SourceKind } from './choice'

export type Network = 'whatsapp' | 'slack' | 'teams' | 'email' | 'discord' | 'imessage' | 'telegram'

// One of the owner's own mail accounts, as an email bridge sees it.
export type MailAccount = { id: string; address: string | null; addresses: string[]; kind: 'gmail' | 'exchange' | 'imap' | 'local'; on: boolean; messages?: number }

export type BridgeStatus = {
  network: Network
  // 'unlinked' until the person connects it, 'linking' while a sign-in on
  // the web is under way (Teams), 'linked' once messages flow.
  status: 'unlinked' | 'linking' | 'linked'
  // How this bridge connects. 'local' uses the app already on this computer.
  // 'app' (Slack): a Slack app the person created in their own workspace.
  // 'graph' (Teams): Microsoft Graph with the person's own sign-in.
  // 'account' (Telegram): signed in to the person's own account, as one more device.
  mode?: 'local' | 'app' | 'graph' | 'account'
  account?: string | null // e.g. the WhatsApp phone number, once linked
  accountName?: string | null // the name on that account, if known
  connected?: boolean // linked and online right now
  readOnly?: boolean // chats can be read here but not answered (reply in the app itself)
  warning?: string // what linking risks, shown before the person links
  error?: { code: string; message: string } | null // the last thing that went wrong, if any
  reason?: string // why it became unlinked (e.g. 'logged_out' when the phone removed it)
  // A history import under way: how many messages are in, of how many. Null when none is running.
  importing?: { done: number; total: number } | null
  // Linked, but nothing new can arrive right now, and why (e.g. the WhatsApp
  // app isn't open on this Mac). Null when messages are flowing.
  stalled?: { code: string; message: string } | null
  lastChangeAt?: number | null // when the network last gave us anything (ms)
  waiting?: string | null // linked, but holding back, and why (e.g. 'not signed in yet')
  imported?: { at: number; messages: number; chats: number } | null // the last history import that finished
  history?: { partial: boolean; days: number; perChat: number; chats: number } | null // how much history is here (0: no limit); partial: not all of it
  problem?: string | null // error.code again, flat (e.g. 'wa_db_unreadable'); null when all is well
  import?: { done: number; total: number } | null // the same as `importing`
  available?: boolean // a 'local' bridge: the app's data is on this Mac, so it can be switched on
  // Slack: each workspace read here, and how (live over Socket Mode, or polled).
  workspaces?: { team: string; name: string; url?: string | null; user?: string | null; realtime: boolean; live: boolean; conversations: number; error?: { code: string; message: string } | null }[]
  accounts?: MailAccount[] // email: the owner's accounts, and which are switched on
  // Only who wrote, when and where: the words can't be read here (WhatsApp on
  // Windows encrypts them). Each message's text says what kind it is ("[Photo]").
  activityOnly?: boolean
  needsConnect?: boolean // found here, but connecting is for the person to ask for (WhatsApp on Windows and ZapZap: it restarts their app)
  photos?: boolean // pictures in these chats can be opened here (Bridge.photo)
  via?: 'firefox' // WhatsApp: read from WhatsApp Web in Firefox, not from the WhatsApp app
  note?: string | null // a standing line about this bridge, for the status and the UI
  // Telegram, while linking: the code to scan with the phone (it changes every half minute), as a link and as a picture.
  qr?: { url: string; svg: string; expiresAt: number } | null
  needsPassword?: boolean // Telegram: scanned; the account's two-step password is wanted next
  // Discord: what the app's cache holds, by kind of chat (counts only).
  cache?: { chats: number; messages: number; dms: number; groups: number; channels: number; named: number; fetchedAt: number | null }
}

// A person on the other network, as the node keeps them:
// {id:'wa:<jid>', name, handle: phone, bridge: network}.
export type BridgedPerson = { id: string; name: string; handle?: string }

// What a bridge hands the node when something arrives from outside.
export type BridgedMessage = {
  network: Network
  // `account`: which of the owner's own addresses this chat is on (email, where a person has several).
  chat: { id: string; kind: 'dm' | 'group'; title: string; members: BridgedPerson[]; account?: string }
  id: string
  from: string // a bridged person's id; '' when fromMe
  fromMe?: boolean // the owner wrote it (on their phone, or through us)
  sender?: BridgedPerson // who wrote it, for groups where they may be new
  ts: number
  text?: string
  replyTo?: string
  history?: boolean // part of the first import, not a new arrival
  attachment?: { type: 'link' | 'file' | 'event'; title: string; subtitle?: string; url?: string }
}

// Who reacted to a message, and with what: all of it, each time (none left: `by` is empty).
// In `by`, '' is the owner; anyone else is a bridged person's id, with their name in `people`.
export type BridgedReactions = { chat: string; id: string; by: Record<string, string[]>; people: BridgedPerson[] }

export type BridgedPhoto = { data: Uint8Array; mime: string; preview?: boolean }

// What the network itself says about a chat: its own unread count (so a chat
// read on the phone is read here too), and whether it is archived there.
// `marked`: "marked as unread" there, with no unread messages (WhatsApp shows
// a dot, not a number). `muted`: muted there; its count still shows on the chat
// but stays out of totals. `readThereOnly`: the count is the network's alone and
// only clears when the chat is read there (Waffles can't mark a WhatsApp chat
// read), so opening it in Waffles leaves it as it is.
export type BridgedChatState = { id: string; unread: number; archived?: boolean; marked?: boolean; muted?: boolean; readThereOnly?: boolean }

// A bridge that follows a store (the local WhatsApp bridge) hands things over
// in batches. The node answers whether it took the batch: `false` means "not
// now" (not signed in, say), and the bridge keeps its place and offers the
// same things again later. Nothing is ever skipped because nobody was ready.
export type BridgeBatch = {
  network: Network
  messages: BridgedMessage[] // new arrivals, or history when `history` is set
  history?: boolean
  // The network keeps its own unread counts and sends them in `chats`: the
  // node takes those as they are, and doesn't count arrivals itself.
  ownsUnread?: boolean
  updates?: BridgedMessage[] // messages handed over before whose words changed since (an edit, a caption that came later), or that had no words then
  filled?: boolean // `updates` are words that could not be read before (a key that came later), not edits
  removed?: string[] // message ids that were deleted
  reactions?: BridgedReactions[] // to messages handed over before, or in this batch
  chats?: BridgedChatState[]
}

export interface Bridge {
  readonly network: Network
  status(): Promise<BridgeStatus>
  // The last known status, without asking the sidecar (for `state`).
  current?(): BridgeStatus
  // Start linking. A 'local' bridge checks access and answers
  // {status:'linked'}, or throws an error that says what to switch on.
  //
  // Slack: with `token` (the person's own app's user token, xoxp-…) and
  // optionally `appToken` (xapp-…, for real time), checks them with Slack and
  // starts reading that workspace. Without a token it answers
  // {status:'needs_token', manifestUrl, steps}: what to create in Slack first.
  //
  // A bridge that signs in on the web (Teams) answers with the `url` to open,
  // or with `device`, a `code` to type at that url; it links itself once the
  // person is done there.
  //
  // Email: `accounts` picks which of the owner's mail accounts to read (all by default).
  //
  // Telegram: answers {status:'linking', qr}; `password` is the account's two-step password, when asked for.
  link(opts?: { token?: string; appToken?: string; team?: string; device?: boolean; channels?: boolean; accounts?: string[]; capture?: string; password?: string }): Promise<{ qr?: BridgeStatus['qr']; needsPassword?: boolean; url?: string; code?: string; expiresAt?: number; status?: string; account?: string | null; accountName?: string | null; warning?: string; manifestUrl?: string; steps?: string[]; team?: string; realtime?: boolean }>
  // `team` (Slack): only that workspace.
  unlink(opts?: { team?: string }): Promise<void>
  // Called for every inbound message; returns an unsubscribe function.
  onMessage(fn: (m: BridgedMessage) => void): () => void
  // Batches instead of single messages (see BridgeBatch). A node that listens
  // here does not also listen with onMessage.
  onBatch?(fn: (b: BridgeBatch) => boolean | void): () => void
  // Called whenever the status (or account) changes.
  onStatus?(fn: (s: BridgeStatus) => void): () => void
  // Read history again, on purpose. Bounds default to the first import's.
  reimport?(opts?: { days?: number | null; perChat?: number | null; chats?: number | null }): Promise<{ total: number }>
  // Personal (WhatsApp, Discord, iMessage) or professional (Slack, Teams, email): how
  // connecting it looks (./choice.ts). Personal shows what comes in, with
  // every chat switchable; professional connects silently.
  readonly source?: SourceKind
  // Chosen chat by chat: nothing comes in until the person switches a chat on (./choice.ts).
  readonly chatsOptIn?: boolean
  // Every chat the person can choose from, with what the picker shows.
  // Optional: the node learns chats from what passes through.
  chats?(): Promise<ChatInfo[]> | ChatInfo[]
  // Skip what the person switched off before reading it (an import plan).
  setChatFilter?(keep: (chatId: string) => boolean): void
  // Bring these chats' history in (just connected again).
  importChats?(ids: string[]): Promise<{ total: number }>
  // The picture in a message whose text starts with "[Photo]" or "[Sticker]", read from the
  // app's own files when someone looks at it; Waffles keeps no copy. Null when
  // it isn't on this computer. `preview`: only the app's small, blurry copy is.
  photo?(m: { id: string; chatId: string; ts: number }): Promise<BridgedPhoto | null>
  // Begin work if there is a session already; stop everything.
  start?(): void
  stop?(): Promise<void>
}
