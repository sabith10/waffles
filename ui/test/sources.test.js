import { expect, test } from 'bun:test'
import { MORE_SOURCES, onLinux, sourceRow } from '../src/sources.js'

test('Teams and email rows: none when the node has no such bridge', () => {
  expect(MORE_SOURCES).toEqual(['teams', 'email', 'discord', 'imessage', 'telegram'])
  expect(sourceRow('email', undefined)).toBeNull()
  // bridgesState() names every network; without a bridge there is no mode.
  expect(sourceRow('email', { name: 'Email', status: 'unlinked' })).toBeNull()
})

test('a connected source shows its status', () => {
  expect(sourceRow('teams', { mode: 'local', status: 'linked', account: 'Contoso' })).toMatchObject({ linked: true, title: 'Teams', note: 'Getting messages · Contoso' })
  expect(sourceRow('email', { mode: 'local', status: 'linked', accounts: [{ id: 'a', address: 'me@example.com', on: true }, { id: 'b', address: 'off@example.com', on: false }] })).toMatchObject({ linked: true, note: 'Getting messages · me@example.com' })
  // The node's own note (importing, stalled, an error) wins.
  expect(sourceRow('teams', { mode: 'graph', status: 'linked' }, { note: 'Bringing in your Teams history: 1 of 9 messages' }).note).toBe('Bringing in your Teams history: 1 of 9 messages')
})

test('not connected: every row connects from the window, and none names a terminal', () => {
  expect(sourceRow('teams', { mode: 'local', status: 'unlinked', available: true }, { THIS: 'this computer' })).toMatchObject({ here: true, note: 'Uses Teams on this computer' })
  expect(sourceRow('email', { mode: 'local', status: 'unlinked', available: true })).toMatchObject({ here: true, note: 'Uses Mail on this Mac' })
  // Signed in through the browser, which the window opens.
  expect(sourceRow('teams', { mode: 'graph', status: 'unlinked' })).toMatchObject({ here: true, browser: true, note: 'Sign in with Microsoft' })
  expect(sourceRow('email', { mode: 'local', status: 'unlinked', available: false })).toMatchObject({ here: true, browser: true, note: 'Sign in with Google' })
  expect(sourceRow('teams', { mode: 'graph', status: 'linking' })).toMatchObject({ here: true, browser: true, note: 'Waiting for you to finish signing in' })
  // The app isn't on this computer: the click still asks the node, which says what is missing.
  expect(sourceRow('discord', { mode: 'local', status: 'unlinked', available: false }, { THIS: 'this computer' })).toMatchObject({ here: true, note: 'Needs Discord on this computer' })
  expect(sourceRow('discord', { mode: 'local', status: 'unlinked', available: false }, { THIS: 'this computer' }).browser).toBeFalsy()
  expect(sourceRow('teams', { mode: 'local', status: 'unlinked', available: false, error: { code: 'teams_needs_app', message: 'x' } })).toMatchObject({ here: false, note: 'Needs Waffles for Mac' })
  for (const b of [{ mode: 'graph', status: 'unlinked' }, { mode: 'local', status: 'unlinked', available: false }, { mode: 'local', status: 'unlinked', available: true }, { mode: 'graph', status: 'linking' }])
    for (const n of MORE_SOURCES) expect(JSON.stringify(sourceRow(n, b))).not.toMatch(/terminal|waffles \w+ link/i)
})

test('Discord: one click for the app on this Mac, and its name rather than its number once connected', () => {
  expect(sourceRow('discord', { mode: 'local', status: 'unlinked', available: true })).toMatchObject({ here: true, title: 'Connect Discord', note: 'Uses Discord on this Mac' })
  expect(sourceRow('discord', { mode: 'local', status: 'linked', account: '100000000000000001', accountName: 'Pat Doe' })).toMatchObject({ linked: true, title: 'Discord', note: 'Getting messages · Pat Doe' })
  expect(sourceRow('discord', { mode: 'local', status: 'unlinked', available: false, error: { code: 'discord_needs_app', message: 'x' } })).toMatchObject({ note: 'Needs Waffles for Mac' })
})

test('Telegram: signed in from this window where the build can; no row where it cannot', () => {
  expect(sourceRow('telegram', { mode: 'account', status: 'unlinked', available: true })).toMatchObject({ here: true, title: 'Connect Telegram', note: 'Sign in with your phone' })
  expect(sourceRow('telegram', { mode: 'account', status: 'linking', available: true })).toMatchObject({ here: true, note: 'Waiting for your phone to scan the code' })
  expect(sourceRow('telegram', { mode: 'account', status: 'unlinked', available: false })).toBeNull()
  expect(sourceRow('telegram', { mode: 'account', status: 'linked', account: '@pat', accountName: 'Pat Doe' })).toMatchObject({ linked: true, title: 'Telegram', note: 'Getting messages · Pat Doe' })
})

test('onLinux: only a Linux desktop (the + menu hides WhatsApp there; elsewhere the row leads to the desktop app)', () => {
  expect(onLinux('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko)')).toBe(true)
  expect(onLinux('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15')).toBe(false)
  expect(onLinux('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Edg/131.0')).toBe(false)
  expect(onLinux('Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36')).toBe(false)
  expect(onLinux('')).toBe(false)
})
