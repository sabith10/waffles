import { expect, test } from 'bun:test'
import { carryOver, createStore, loadChat, normalize, reduce } from '../src/store.js'

const msg = (id, chatId, ts, from = 'wa:a') => ({ id, chatId, from, kind: 'text', text: id, ts, reactions: {} })
// A `lite` snapshot: every chat listed, one with its messages, one with only its last.
const lite = () => ({
  seq: 10, me: 'u_me', lite: true,
  users: { u_me: { id: 'u_me', name: 'Me' }, 'wa:a': { id: 'wa:a', name: 'A', bridge: 'whatsapp' } },
  chats: [
    { id: 'wa:a', kind: 'dm', title: 'A', transport: 'whatsapp', members: ['u_me', 'wa:a'], unread: { u_me: 0 }, sees: { u_me: true } },
    { id: 'wa:g', kind: 'group', title: 'G', transport: 'whatsapp', members: ['u_me', 'wa:a'], memberCount: 400, unread: { u_me: 3 }, sees: { u_me: true }, archived: true },
  ],
  messages: { 'wa:a': [msg('a1', 'wa:a', 100), msg('a2', 'wa:a', 200)], 'wa:g': [msg('g9', 'wa:g', 900)] },
  partial: { 'wa:g': true },
  bridges: { whatsapp: { status: 'linked', mode: 'local', importing: { done: 30000, total: 92784 } } },
})

test('a lite snapshot keeps which chats are partial; a full one has none', () => {
  const s = normalize(lite())
  expect(s.partial).toEqual({ 'wa:g': true })
  expect(s.chats[1]).toMatchObject({ archived: true, memberCount: 400 })
  expect(s.bridges.whatsapp.importing).toEqual({ done: 30000, total: 92784 })
  const { partial, ...full } = lite()
  expect(normalize(full).partial).toEqual({})
})

test('opening a partial chat fetches its messages once, with the people who wrote them', async () => {
  const store = createStore()
  store.set(lite())
  const calls = []
  const events = []
  store.subscribe((_, ev) => ev && events.push(ev.type))
  const call = async (method, p) => {
    calls.push([method, p])
    return { chat: p.chat, messages: [msg('g7', 'wa:g', 700, 'wa:b'), msg('g8', 'wa:g', 800), msg('g9', 'wa:g', 900), { ...msg('gx', 'wa:g', 850), author: 'agent' }], users: { 'wa:b': { id: 'wa:b', name: 'B' } }, more: true }
  }
  // Two renders ask at once: one request.
  const [a, b] = await Promise.all([loadChat(store, call, 'wa:g'), loadChat(store, call, 'wa:g')])
  expect([a, b]).toEqual([true, false])
  expect(calls).toEqual([['messages', { chat: 'wa:g', limit: 100 }]])
  // In order, nothing twice, agent-to-agent messages left out, the sender known.
  expect(store.state.messages['wa:g'].map((m) => m.id)).toEqual(['g7', 'g8', 'g9'])
  expect(store.state.users['wa:b'].name).toBe('B')
  expect(store.state.partial['wa:g']).toBeUndefined()
  expect(store.state.older['wa:g']).toBe(true)
  expect(events).toContain('loaded')
  // Loaded: not asked for again. A chat that came whole is never asked for.
  expect(await loadChat(store, call, 'wa:g')).toBe(false)
  expect(await loadChat(store, call, 'wa:a')).toBe(false)
  expect(calls.length).toBe(1)

  // "Earlier messages": the ones before the oldest we have.
  const older = async (method, p) => { calls.push([method, p]); return { messages: [msg('g5', 'wa:g', 500), msg('g6', 'wa:g', 600)], users: {}, more: false } }
  expect(await loadChat(store, older, 'wa:g', { older: true })).toBe(true)
  expect(calls.at(-1)).toEqual(['messages', { chat: 'wa:g', limit: 100, before: 'g7' }])
  expect(store.state.messages['wa:g'].map((m) => m.id)).toEqual(['g5', 'g6', 'g7', 'g8', 'g9'])
  expect(store.state.older['wa:g']).toBeUndefined()
})

test('a backend that cannot load messages is asked once, not on every render', async () => {
  const store = createStore()
  store.set(lite())
  let n = 0
  const call = async () => { n++; throw Object.assign(new Error('Unknown method messages'), { code: 'unknown_method' }) }
  expect(await loadChat(store, call, 'wa:g')).toBe(false)
  expect(await loadChat(store, call, 'wa:g')).toBe(false)
  expect(n).toBe(1)
  expect(store.state.messages['wa:g'].map((m) => m.id)).toEqual(['g9']) // what it had stays
})

test('a reload after a history import keeps the messages already fetched for open chats', () => {
  const prev = normalize(lite())
  prev.messages['wa:g'] = [msg('g7', 'wa:g', 700), msg('g8', 'wa:g', 800), msg('g9', 'wa:g', 900)]
  delete prev.partial['wa:g']
  prev.users['wa:b'] = { id: 'wa:b', name: 'B' }
  const snap = lite()
  snap.messages['wa:g'] = [msg('g10', 'wa:g', 1000)] // something newer arrived meanwhile
  const next = carryOver(prev, normalize(snap))
  expect(next.messages['wa:g'].map((m) => m.id)).toEqual(['g7', 'g8', 'g9', 'g10'])
  expect(next.partial['wa:g']).toBeUndefined()
  expect(next.users['wa:b'].name).toBe('B')
  // A chat never opened stays partial.
  const untouched = carryOver(normalize(lite()), normalize(lite()))
  expect(untouched.partial['wa:g']).toBe(true)
})

test('events the sidebar does not draw (resync) still move the sequence on; edits and deletes replace the message', () => {
  const s = normalize(lite())
  reduce(s, { type: 'resync', seq: 11 })
  expect(s.seq).toBe(11)
  reduce(s, { type: 'message_update', seq: 12, chatId: 'wa:a', message: { ...msg('a2', 'wa:a', 200), text: 'edited', edited: true } })
  expect(s.messages['wa:a'][1]).toMatchObject({ text: 'edited', edited: true })
  reduce(s, { type: 'message_update', seq: 13, chatId: 'wa:a', message: { ...msg('a2', 'wa:a', 200), text: '', deleted: true } })
  expect(s.messages['wa:a'][1].deleted).toBe(true)
  // WhatsApp's own unread count arrives as a chat_update and replaces ours.
  reduce(s, { type: 'chat_update', seq: 14, chatId: 'wa:g', chat: { ...s.chats[1], unread: { u_me: 0 }, archived: false } })
  expect(s.chats[1].unread.u_me).toBe(0)
})

test('every waiting suggestion on a message shows, each on its own; Not now on one leaves the others', async () => {
  const { assistsUnder } = await import('../src/store.js')
  const p = (id, startedAt, extra = {}) => ({ id, msgId: 'm1', startedAt, state: 'ready', proposal: { label: id, action: 'Send', payload: { kind: 'text', text: id } }, ...extra })
  // Two drafts from Sam's AI and one from his always-on agent (the e2e-enrich s3 case had two).
  let list = [p('a', 1), p('b', 2), p('c', 3, { by: 'always-on' })]
  expect(assistsUnder(list).shown.map((x) => x.id)).toEqual(['a', 'b', 'c'])
  // Not now on the newest: the other two are still there to send.
  list = [p('a', 1), p('b', 2), { ...p('c', 3), state: 'dismissed', proposal: undefined }]
  expect(assistsUnder(list).shown.map((x) => x.id)).toEqual(['a', 'b'])
  // A "sorted" line stays beside the suggestions.
  const sorted = { id: 's', msgId: 'm1', startedAt: 5, state: 'done', sorted: true, line: 'Your agents sorted: Thu 13:00' }
  expect(assistsUnder([...list, sorted])).toEqual({ sorted, shown: [list[0], list[1]] })
  // Nothing waiting: the sorted line alone, or else the newest activity.
  expect(assistsUnder([sorted, { ...p('d', 9), state: 'done', proposal: undefined }]).shown).toEqual([])
  expect(assistsUnder([{ ...p('d', 9), state: 'done', proposal: undefined }, { ...p('e', 4), state: 'working', proposal: undefined }]).shown.map((x) => x.id)).toEqual(['d'])
})

