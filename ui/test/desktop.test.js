// The desktop app's update button and settings (src/desktop.js): only in its own window.
import { expect, test } from 'bun:test'
import { connectDesktop, settingsHTML, updateBarHTML } from '../src/desktop.js'

const state = (update, more = {}) => ({
  version: '0.2.0', build: 202612221938, update,
  switches: [{ id: 'autoUpdate', label: 'Update automatically', on: true }, { id: 'login', label: 'Start at login', on: false }],
  buttons: [{ id: 'pause', label: 'Pause' }], ...more,
})

test('a page outside the app has no settings and asks nobody for them', () => {
  const win = {}
  const d = connectDesktop(win, () => { throw new Error('nothing to draw') })
  expect(win.wafflesDesktop).toBeUndefined()
  expect(d.state).toBeNull()
  d.set('login', true) // and a stray press does nothing
  d.do('install')
  expect(updateBarHTML(d.state)).toBe('')
})

test('in the app: it says hello, keeps what the app sends, and passes presses on', () => {
  const sent = []
  const win = { webkit: { messageHandlers: { desktop: { postMessage: (m) => sent.push(m) } } } }
  let drawn = 0
  const d = connectDesktop(win, () => { drawn++ })
  win.wafflesDesktop(state({ phase: 'idle' }))
  expect(drawn).toBe(1)
  expect(d.state.version).toBe('0.2.0')
  d.set('login', true)
  d.do('install')
  expect(sent).toEqual([{ op: 'hello' }, { op: 'set', id: 'login', on: true }, { op: 'do', id: 'install' }])
})

test('the update bar shows only when there is an update to install', () => {
  for (const phase of ['idle', 'checking', 'current', 'downloading', 'failed']) expect(updateBarHTML(state({ phase, version: '0.3.0' }))).toBe('')
  const bar = updateBarHTML(state({ phase: 'ready', version: '0.3.0' }))
  expect(bar).toContain('data-desktop="install"')
  expect(bar).toContain('Restart to update')
})

test('settings: a switch asks for the other value, and the update row fits what is happening', () => {
  const html = settingsHTML(state({ phase: 'current', updated: 'updated just now' }))
  expect(html).toContain('aria-checked="true" data-desktop-set="autoUpdate" data-on=""')
  expect(html).toContain('aria-checked="false" data-desktop-set="login" data-on="1"')
  expect(html).toContain('>Up to date<')
  expect(html).toContain('data-desktop="check" >')
  expect(settingsHTML(state({ phase: 'checking' }))).toContain('data-desktop="check" disabled')
  expect(settingsHTML(state({ phase: 'ready', version: '0.3.0' }))).toContain('data-desktop="install"')
  expect(settingsHTML(state({ phase: 'failed', message: 'No <b>net</b>' }))).toContain('No &lt;b&gt;net&lt;/b&gt;')
})

test('in the Windows app: the same, through WebView2, and a row for what it can’t do yet has no switch', () => {
  const sent = []
  const win = { chrome: { webview: { postMessage: (m) => sent.push(m) } } }
  connectDesktop(win, () => {}).do('check')
  expect(sent).toEqual([{ op: 'hello' }, { op: 'do', id: 'check' }])
  const html = settingsHTML(state({ phase: 'idle' }, { switches: [{ id: 'overlay:slack', label: 'Slack', sub: true, soon: 'Not on Windows yet' }] }))
  expect(html).toContain('Not on Windows yet')
  expect(html).not.toContain('role="switch"')
})
