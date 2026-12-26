# Waffles protocol (v0)

Three programs, one contract.

- **server** handles sign-in, contacts, presence and sealed envelope delivery.
- **node**: Bun, compiled to one binary, running on each person's computer (Mac, Windows or Linux) and started at login. It holds that person's messages in local SQLite, their device keys and their bridges (WhatsApp first), and serves local clients.
- **ui** is an HTML bundle served by the local node as an MCP App resource or a local page.

## Identity and keys
- **Users** sign in with Clerk (whichever of Google, Apple, email, phone and passkeys the Clerk app has switched on), on the server's own `/signin` page. That page posts the Clerk session token to `POST /auth/clerk`, and the server verifies it (`@clerk/backend`) and sets its own httpOnly session cookie. Users are keyed by our own id (`users.id`, made by the server); the Clerk user id is only a lookup column (`clerk_id`) used at sign-in, so the sign-in provider can be swapped without migrating anyone. Sessions, devices, contacts and invites use our id.
- **Devices.** Each node generates a NaCl box keypair (X25519) and a signing keypair (Ed25519) on first run and stores them in `~/.waffles/keys.json` (mode 600). Public keys are registered with the server when the device is linked.
- **Linking a device** (`waffles login`, a device-code flow):
  1. The node calls `POST /api/device/start {name, boxPub, signPub}` and gets back `{deviceCode, userCode, verifyUrl}`.
  2. The node opens `verifyUrl`. The user signs in and approves.
  3. The node polls `POST /api/device/poll {deviceCode}` until it gets `{deviceToken, user}`.
- **Teams.** Users on the same Google Workspace domain are suggested to each other. Anyone can create an invite link, `POST /api/invites` → `{url}`, and opening it while signed in adds a mutual contact.

## Server HTTP API (JSON; `Authorization: Bearer <deviceToken>` for nodes, cookie for browsers)
- `GET /api/me` → `{user, devices}`
- `GET /api/contacts` → `[{user:{id,name,email,avatar}, relationship:{tier, relation, tags, notes}}]`
- `PUT /api/relationships/:userId` `{tier?, relation?, tags?, notes?}`. This is the owner's private view of the relationship. `tier` is `close | team | group | acquaintance` (see `docs/permissions.md`); setting it stops automatic changes.
- `GET /api/users/:id/devices` → `[{deviceId, boxPub, signPub, name, lastSeen}]`. Only for contacts.
- `POST /api/invites` → `{code, url}`. `POST /api/invites/:code/accept`.
- `POST /api/groups` `{title}` → `{id, chat, title, url, owner, members}`. `GET /api/groups` → yours. `POST /api/groups/:code/join`. `POST /api/groups/:id/leave`. The link page is `/g/:code`.

## Node ⇄ server WebSocket: `wss://waffles.to/ws/node` (Bearer deviceToken)
Frames are JSON:
- node → server `{t:'env', to:[deviceId…], env:{from, nonce, box}}`. The server delivers to online devices and puts the rest in the mailbox.
- server → node `{t:'env', from:deviceId, env:{…}}`. The node acks with `{t:'ack', id}`. Mailbox items are deleted on ack.
- server → node `{t:'presence', userId, online}` for contacts.
- server → node `{t:'group', group:{id:'grp:<id>', title, members}}` when a group you are (or were) in changes, and `{t:'relationship', userId, tier}` when you set a tier.

An envelope plaintext (`nacl.box` to the recipient device's boxPub, signed inside) is one **event**:
`{v:0, kind:'message'|'reaction'|'read'|'typing', chat:{id, kind:'dm'|'group', members:[userId…], title?}, id, from:userId, ts, text?, attachment?, emoji?, msgId?, assistedBy?, sig}`.
A chat id is `dm:<sortedUserIds>` for DMs, `grp:<id>` for server groups (members from the server, not from events), and a uuid for other groups. Each sender fans out one envelope per member device.

## Local MCP
- **Tools** run through `waffles mcp` over stdio. Relay frames cannot invoke tools.
  - model-visible: `waffles_panel` (shows the panel; no node call), `waffles_inbox`, `waffles_read {chat}`, `waffles_send {chat, text}` (exact words only), `waffles_propose {chat, msgId?, label, detail?, action, payload}`.
  - app-only (`_meta.ui.visibility:['app']`): `waffles_sync {since}`, `waffles_approve {id}`, `waffles_dismiss {id}`, `waffles_set_sees {chat, on}`, `waffles_react`, `waffles_mark_read`, `waffles_bridge {op}`.
- **UI resource:** `ui://waffles/panel-<first 12 hex of sha256(bundle)>`, `text/html;profile=mcp-app`, so a changed panel is a new URI and hosts fetch it fresh. `ui://waffles/panel` and any `ui://waffles/panel-<old>` still read and return the current panel. `_meta.ui.csp.connectDomains: ['https://waffles.to']`. Only `waffles_panel` declares it (hosts draw a card for every call of a tool that does), so lookups draw nothing and the model shows the panel once per request. ChatGPT also gets `openai/ui` entrypoints `[{type:'thread'},{type:'global'}]` on that tool. The UI live-updates by calling `waffles_sync` every 2s, which works on every host.

## Node RPC (the same methods everywhere)
Locally the methods are `POST http://127.0.0.1:7790/rpc {method, params}` and `GET /events` (SSE), with header `x-waffles-token` read from `~/.waffles/local-token`.


| method | params → result |
|---|---|
| `state` | → full UI snapshot `{me, users, chats, messages, assists, bridges, seq}` |
| `sync` | `{since}` → `{seq, events}` (UI events: message, message_update, assist, chat_update, presence, bridge) |
| `inbox` | → chats with unread, last message, pending proposals, `sees` |
| `read` | `{chat, limit}` → messages; refused if `sees` is off. A read records a `reading` assist on the newest message, so the agent's chibi glances at it |
| `send` | `{chat, text, replyTo?}`. Routes over our network or the chat's bridge |
| `propose` | `{chat, msgId?, label, detail?, action, payload:{kind:'text'|'link'|'file'|'event', …}}` → assist `ready` |
| `approve` / `dismiss` | `{id}`. Approving sends the payload as the owner's message with `assistedBy` |
| `set_sees` | `{chat, on}` |
| `react`, `mark_read` | as named |
| `bridge` | `{op:'status'|'link'|'unlink', network:'whatsapp'|'slack'}`. `link` returns a QR code payload for WhatsApp |

**UI data shapes** match `shared/shapes.js` (chats with `transport`, messages, assists with `state/line/proposal/log`, `sees`) so the mockups' rendering carries over. Bridged chats carry `transport:'whatsapp'|'slack'` and the UI labels them unmistakably.

## Ports and paths
- node local API: `127.0.0.1:7790`, or the next free port when something else holds it; the node writes the port it took to `~/.waffles/api.json`, and `/health` answers `{app:'Waffles', …}` so clients don't mistake another program for it
- node data: `~/.waffles/` (`keys.json`, `node.db`, `local-token`, `bridges/`)
- install: the desktop app from https://waffles.to/download, then `waffles mcp` as a local server in the person's AI app (https://waffles.to/add). It uses the running node, or hosts one in-process.
