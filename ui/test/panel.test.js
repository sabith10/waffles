// The panel's side of the person-only gate (node/src/panel.ts): it carries the
// panel key on every call and approves the proposal exactly as it showed it.
import { expect, test } from 'bun:test'

globalThis.location ??= { search: '' }
const { panelKeeper, withShown, PANEL_META } = await import('../src/adapters.js')

test('the key from the UI resource goes on every call, and a fresh one from _meta replaces it', () => {
  const k = panelKeeper('wpk1.a.b.c')
  expect(k.args({ id: 'x' })).toEqual({ id: 'x', panel: 'wpk1.a.b.c' })
  k.take({ content: [], _meta: { [PANEL_META]: 'wpk1.d.e.f' } })
  expect(k.args({})).toEqual({ panel: 'wpk1.d.e.f' })
  k.take({ content: [] }) // no _meta: keep the one we have
  expect(k.key).toBe('wpk1.d.e.f')
  expect(panelKeeper(undefined).args({ a: 1 })).toEqual({ a: 1 }) // no key (demo): nothing added
})

test('approve carries the proposal as the panel has it; other calls are untouched', () => {
  const proposal = { label: 'Send it?', action: 'Send', payload: { kind: 'text', text: 'hi' } }
  const state = { assists: { a1: { id: 'a1', state: 'ready', proposal } } }
  expect(withShown(state, 'approve', { id: 'a1' })).toEqual({ id: 'a1', shown: proposal })
  expect(withShown(state, 'dismiss', { id: 'a1' })).toEqual({ id: 'a1' })
  expect(withShown(state, 'approve', { id: 'gone' })).toEqual({ id: 'gone' })
})

// A person must never be shown made-up chats as theirs: the panel people get
// has no demo to show.
test('a framed panel is the MCP app; a page with no backend gets none', async () => {
  const { pick, waitable } = await import('../src/adapters.js')
  expect(pick({ framed: true })).toBe('mcp-app')
  expect(pick({ framed: true, local: true })).toBe('local')
  expect(pick({ framed: false, local: true })).toBe('local')
  expect(pick({ framed: false })).toBe(null)
  expect(pick({ framed: true, force: 'demo' })).toBe('mcp-app') // ?adapter=demo means nothing here
  expect(pick({ framed: false, force: 'mcp-app' })).toBe('mcp-app')
  // The desktop app not answering yet is waited for, like being offline.
  expect(waitable({ code: 'node_down', message: "Waffles for Mac isn't answering. Open Waffles (in Applications)." })).toBe(true)
  expect(waitable({ message: "Waffles for Mac isn't answering." })).toBe(true)
  expect(waitable({ message: 'bad_request' })).toBe(false)
})

test('connect() throws when the MCP host fails, and when the page has no backend', async () => {
  const { connect } = await import('../src/adapters.js')
  const had = globalThis.window
  try {
    globalThis.window = { parent: {}, addEventListener() {}, removeEventListener() {} } // framed: parent is another window
    await expect(connect({})).rejects.toMatchObject({ code: 'no_host' })
    const alone = {}
    alone.parent = alone
    globalThis.window = alone
    await expect(connect({})).rejects.toMatchObject({ code: 'no_backend' })
  } finally {
    globalThis.window = had
  }
})

test('the panel people get has none of the demo in it; the dev page has all of it', async () => {
  const { DEMO_MARKS, demoIn } = await import('../demo-marks.ts')
  // In a process of its own: Bun's bundler reuses the handles of files this one has already loaded,
  // which are closed by then (EBADF) when node_modules is a symlink, as in the check runner's copy.
  const bundle = async (entry) => {
    const p = Bun.spawn([process.execPath, 'build', `${import.meta.dir}/../src/${entry}`, '--target=browser', '--format=esm', '--minify'], { stdout: 'pipe', stderr: 'pipe' })
    const [js, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
    expect(p.exitCode, err).toBe(0)
    return js
  }
  expect(demoIn(await bundle('main.js'))).toEqual([])
  expect(demoIn(await bundle('dev.js'))).toEqual(DEMO_MARKS)
})
