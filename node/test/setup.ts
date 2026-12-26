// Loaded before every test file (bunfig.toml). On a Mac with WhatsApp
// installed, a node started without bridge options would switch the local
// WhatsApp bridge on and import the developer's real chats into a test home.
// Point it at a folder that doesn't exist; tests that want WhatsApp pass a
// fixture (`dataDir`).
import { afterAll } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Every temporary folder a test makes goes inside one per run, removed at the
// end: /tmp is often memory, and leftovers filled it. An afterAll here runs
// after the last file, failures included; bun test never fires 'exit'.
// The name is short because socket paths have a length limit.
const run = mkdtempSync(join(tmpdir(), 'wt-'))
process.env.TMPDIR = run
afterAll(() => rmSync(run, { recursive: true, force: true }))

process.env.WAFFLES_WA_DIR ||= join(tmpdir(), 'waffles-test-no-whatsapp')
// Nor WhatsApp Web in the developer's own Firefox profiles.
process.env.WAFFLES_FIREFOX_DIR = join(tmpdir(), 'waffles-test-no-firefox')
delete process.env.WAFFLES_WA_WEB_DIR
// Nor ZapZap's; and connecting never restarts a real WhatsApp to take its key.
process.env.WAFFLES_WA_TAKE_KEY = 'off'
process.env.WAFFLES_ZAPZAP_DIR = join(tmpdir(), 'waffles-test-no-zapzap')
// The same for Apple Mail: tests that want email pass a fixture (`dataDir`).
process.env.WAFFLES_MAIL_DIR ||= join(tmpdir(), 'waffles-test-no-mail')
delete process.env.WAFFLES_EMAIL
// Nor do they ever find or start the developer's real Waffles.app (mac.ts):
// tests that want an app pass their own.
process.env.WAFFLES_MAC_APP ||= 'none'

// Slack: nothing in the suite may reach the real Slack. Tests that want it
// pass a fake server (`api`); everything else is pointed at a closed port.
process.env.WAFFLES_SLACK_API ||= 'http://127.0.0.1:9/api/'

// The Slack desktop app: tests use fixtures (`desktopDir`), never the real one.
process.env.WAFFLES_SLACK_DESKTOP_DIR ||= join(tmpdir(), "waffles-test-no-slack-desktop")

// Teams: never Microsoft. A bridge that somehow signed in would reach nothing.
process.env.WAFFLES_TEAMS_LOGIN ||= 'http://127.0.0.1:9'
process.env.WAFFLES_TEAMS_GRAPH ||= 'http://127.0.0.1:9/v1.0'
// …and never the Teams app's own cache: no Teams app, and its folder points nowhere.
process.env.WAFFLES_TEAMS_APP ??= ''
process.env.WAFFLES_TEAMS_DIR ||= join(tmpdir(), 'waffles-test-no-teams')

// Discord: never the Discord app's real cache.
process.env.WAFFLES_DISCORD_DIR ||= join(tmpdir(), 'waffles-test-no-discord')

// iMessage: never the real Messages database (nor Contacts beside it).
process.env.WAFFLES_IMESSAGE_DIR ||= join(tmpdir(), 'waffles-test-no-imessage')
// Telegram: never Telegram. No app id, so nothing can sign in; tests pass a fake (`api`).
delete process.env.WAFFLES_TELEGRAM_API_ID
delete process.env.WAFFLES_TELEGRAM_API_HASH

// Gmail: never Google. No OAuth client (so nothing can start a real sign-in),
// and every endpoint at a closed port. Tests that want Gmail pass a fake.
process.env.WAFFLES_GMAIL_BASE ||= 'http://127.0.0.1:9'
delete process.env.WAFFLES_GMAIL_CLIENT_ID
delete process.env.WAFFLES_GMAIL_CLIENT_SECRET

// Nothing on the developer's screen and nothing of theirs touched, whatever
// their shell says: no browser opens, no app is started or driven, the
// one-reader rule is not switched off, and the default home is a throwaway
// one (never ~/.waffles, nor the folder's old name). Tests that want any of these set them themselves.
process.env.WAFFLES_NO_BROWSER = '1'
// A test that names an app (WAFFLES_MAC_APP) and reaches the point of starting it
// runs this no-op instead of `open` or launchctl; tests with a stand-in set their own.
process.env.WAFFLES_MAC_APP_START = ':'
process.env.WAFFLES_MAC_OPEN = '/usr/bin/false' // never brings the real app forward
delete process.env.WAFFLES_READ_OTHER_APPS
delete process.env.WAFFLES_WA_SEND
delete process.env.WAFFLES_WA_MODE
delete process.env.WAFFLES_TEAMS_MODE
process.env.WAFFLES_WA_AX_BIN = join(tmpdir(), 'waffles-test-no-wa-ax')
process.env.WAFFLES_HOME = mkdtempSync(join(tmpdir(), 'waffles-test-home-'))
