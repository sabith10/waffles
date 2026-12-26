// The year on WhatsApp (src/wrapped.js) belongs to the Waffles window: not to the panel in an AI app.
import { expect, test } from 'bun:test'
import { mountWrapped } from '../src/wrapped.js'

test('only the node’s own page can open it', () => {
  const inApp = {}, inPanel = {}
  expect(mountWrapped({}, { kind: 'mcp-app' }, inPanel)).toBeNull()
  expect(inPanel.wafflesWrapped).toBeUndefined()
  expect(mountWrapped({}, { kind: 'local' }, inApp)).not.toBeNull()
  expect(typeof inApp.wafflesWrapped).toBe('function')
})
