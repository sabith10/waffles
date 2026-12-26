// What steers an agent to the right tool. Asked to summarise WhatsApp, agents
// opened the settings tool, or WhatsApp Web in a browser, instead of the inbox.
import { expect, test } from 'bun:test'
import { INBOX_DESCRIPTION, LOCAL_INBOX_DESCRIPTION, SETTINGS_DESCRIPTION } from '../src/mcp-shapes'

test('the inbox on this computer claims questions about messages in the chat apps', () => {
  for (const app of ['WhatsApp', 'Slack', 'Teams', 'Discord']) expect(LOCAL_INBOX_DESCRIPTION).toContain(app)
  expect(LOCAL_INBOX_DESCRIPTION).toContain('before a browser or WhatsApp Web')
  expect(LOCAL_INBOX_DESCRIPTION.length).toBeLessThan(600)
})
test('the base inbox description claims none of them', () => {
  expect(INBOX_DESCRIPTION).not.toMatch(/WhatsApp|Slack|Discord/)
})
test('settings says it holds no messages, and where they are', () => {
  expect(SETTINGS_DESCRIPTION).toContain('waffles_inbox')
  expect(SETTINGS_DESCRIPTION.length).toBeLessThan(600)
})
