// The Windows app's first-run screens (src/setup.js): what each row says, and that only presses ask the app for anything.
import { expect, test } from 'bun:test'
import { AIS, SOURCES, aiRow, overlayHTML, setupHTML, sourceRow } from '../src/setup.js'

const src = (id) => SOURCES.find(([s]) => s === id)
const ai = (id) => AIS.find(([s]) => s === id)

test('welcome: Continue, the usage choice as given, and nothing about apps to connect', () => {
  const on = setupHTML({ page: 'welcome', share: true })
  expect(on).toContain('data-continue')
  expect(on).toContain('aria-checked="true" aria-label="Share usage data"')
  expect(on).not.toContain('data-source')
  expect(setupHTML({ page: 'welcome', share: false })).toContain('aria-checked="false" aria-label="Share usage data"')
  expect(setupHTML({ page: 'welcome', failed: 'No <space>' })).toContain('No &lt;space&gt;')
})

test('a chat app: connect it, look again when it is not here, and say why it failed', () => {
  expect(sourceRow(src('whatsapp'), { available: true })).toContain('Restarts WhatsApp once')
  expect(sourceRow(src('slack'), { available: true })).toContain('data-source="slack"')
  expect(sourceRow(src('slack'), { available: false })).toContain('data-look="slack"')
  expect(sourceRow(src('slack'), { status: 'linked' })).not.toContain('<button')
  expect(sourceRow(src('discord'), { busy: 'link' })).toContain('disabled')
  const bad = sourceRow(src('discord'), { available: true, error: '<b>closed</b>' })
  expect(bad).toContain('&lt;b&gt;closed')
  expect(bad).toContain('data-source="discord"')
  for (const s of SOURCES) expect(sourceRow(s, { available: true }).includes('Experimental')).toBe(s[0] === 'teams')
})

test('the overlay: one switch, and a switch per app only where it is drawn', () => {
  const off = overlayHTML({ on: false })
  expect(off.match(/role="switch"/g)).toHaveLength(1)
  const on = overlayHTML({ on: true, apps: {} })
  expect(on).toContain('aria-checked="true" aria-label="Overlay on WhatsApp"')
  expect(on.match(/role="switch"/g)).toHaveLength(2)
  expect(on.match(/Not on Windows yet/g)).toHaveLength(3)
  expect(overlayHTML({ on: true, apps: { whatsapp: false } })).toContain('aria-checked="false" aria-label="Overlay on WhatsApp"')
})

test('an AI app: Claude Desktop needs reopening only when it was just added', () => {
  expect(aiRow(ai('codex'), { found: true })).toContain('data-ai="codex"')
  expect(aiRow(ai('codex'), { found: false })).toContain('data-look-ai="codex"')
  expect(aiRow(ai('claude-desktop'), { found: true, connected: true, fresh: true })).toContain('Quit Claude and open it again')
  expect(aiRow(ai('claude-desktop'), { found: true, connected: true })).not.toContain('Quit Claude')
})

test('no page sends anyone to a terminal', () => {
  for (const page of ['welcome', 'apps', 'ai']) expect(setupHTML({ page, share: true, overlay: { on: true } })).not.toMatch(/terminal|powershell|command|alpha/i)
})
