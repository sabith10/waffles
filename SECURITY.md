# Security

## Reporting a problem

Please don't open a public issue. Use GitHub's private vulnerability reporting
on this repository (Security › Report a vulnerability). Say what you found, how
to reproduce it, and what it lets someone do. We'll reply within a few days.

There's no bug bounty. Test against your own accounts, not other people's
messages.

## What the client does

Each device has its own X25519 and Ed25519 keys, kept on that device. Every
event is signed by the sender and sealed (NaCl box) to each recipient device.
Files are encrypted with a fresh key; the network service stores only
ciphertext, and the key travels inside the sealed message. See
[docs/protocol.md](docs/protocol.md) for the wire format.

## What the server sees

**Not your app messages.** Messages captured from WhatsApp, iMessage, Slack,
Discord, Teams, Telegram or email are kept in the node's own database on your computer. The node
does not upload them, encrypted or otherwise. To check this in the code:

- [`node/src/node.ts`](node/src/node.ts): `ingest` writes captured messages to
  the local store. `send` and `send_file` refuse any chat that isn't a Waffles
  chat, and `fanout` is what seals and sends Waffles events. `receive` is
  everything the node does with a frame from the server: none of them asks it
  for chats.
- [`node/src/server-api.ts`](node/src/server-api.ts): every HTTP call the node
  makes to the server.

The server is closed source, so you can't check from this repository what it
does with what it receives. You can check what your computer sends.

**What it does see:**

- Accounts, contacts, relationship labels and notes, group membership, device
  public keys, who sends to whom and when, sizes and presence. It can't tell
  whether a message is from a person or their agent: that is sealed too.
- Sealed Waffles messages until they are delivered (up to 30 days), and
  encrypted files for 30 days. It can't open them. If you or your agent quotes
  an app message in a Waffles message, the quote is inside the sealed message.
- Accounts on other apps: your WhatsApp number, and the ID, username or email of
  any Slack, Discord, Microsoft, Google or Apple account you link. When a contact verifies theirs by sending you a code
  on WhatsApp: the code and their number.
- Feedback you choose to send. Messages you send to the "Waffles feedback"
  contact go to us, so we can read those.
