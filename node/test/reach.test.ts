// The local MCP's people tools: verified identities in waffles_contacts,
// waffles_contacts with `who`: how to reach someone on each channel, waffles_feedback
// to the server, and contacts answered without waiting on the server.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { login } from '../src/login'
import { startNode, type WafflesNode } from '../src/node'
import { saveConfig } from '../src/paths'
import { fakeServer, type FakeServer } from './fake-server'

delete process.env.WAFFLES_SERVER
delete process.env.WAFFLES_AGENT

let fake: FakeServer
let node: WafflesNode
const rpc = (m: string, p: Record<string, unknown> = {}) => node.call(m, p) as Promise<any>

beforeAll(async () => {
  fake = fakeServer()
  fake.identities.set('u_priya', [
    { channel: 'email', handle: 'priya@example.com', display: 'priya@example.com', assurance: 'signin', verifiedBy: 'clerk', verifiedAt: 1, how: 'the email they sign in with' },
    { channel: 'slack', handle: 'U123', display: '@priya', assurance: 'oauth', verifiedBy: 'clerk', verifiedAt: 1, how: 'they linked their Slack account', detail: { username: 'priya' } },
    { channel: 'whatsapp', handle: '447700900123', display: '+44 7700 900123', assurance: 'inviter_attested', verifiedBy: 'u_me', verifiedAt: 1, how: 'they sent a code from this number on WhatsApp' },
  ])
  // Priya signs in once (so the server knows her), then the Mac under test.
  const other = mkdtempSync(join(tmpdir(), 'waffles-reach-p-'))
  saveConfig(other, { server: fake.url, deviceName: 'p' })
  fake.expectLogin({ id: 'u_priya', name: 'Priya Shah', email: 'priya@example.com' })
  await login({ home: other, openUrl: () => {}, say: () => {}, intervalMs: 5 })
  const home = mkdtempSync(join(tmpdir(), 'waffles-reach-'))
  saveConfig(home, { server: fake.url, deviceName: 'me' })
  fake.expectLogin({ id: 'u_me', name: 'Me' })
  await login({ home, openUrl: () => {}, say: () => {}, intervalMs: 5 })
  node = await startNode({ home, log: () => {}, bridges: { whatsapp: false, slack: false, teams: false, email: false } as any, agentRuntime: { harness: () => null } })
  const end = Date.now() + 5000
  while (!(await rpc('contacts', {})).some?.((u: any) => u.id === 'u_priya') && Date.now() < end) await Bun.sleep(20)
})
afterAll(async () => { await node?.stop(); fake.stop() })

describe('people', () => {
  test('contacts carry compact verified identities and the connector hint, once', async () => {
    const r = await rpc('contacts', { summary: true })
    const p = r.items.find((u: any) => u.id === 'u_priya')
    expect(p.email).toBe('priya@example.com')
    expect(p.identities).toEqual([
      { channel: 'slack', value: '@priya', assurance: 'oauth', username: 'priya' },
      { channel: 'whatsapp', value: '+44 7700 900123', assurance: 'inviter_attested' },
    ])
    expect(p.chat).toBe('dm:u_me,u_priya')
    expect(r.channels).toContain('Gmail or Outlook')
    expect(JSON.stringify(r).split('Gmail or Outlook').length).toBe(2) // said once, not per person
  })

  test('person: how to reach them on each channel', async () => {
    const r = await rpc('person', { who: '@priya' })
    expect(r.found).toBe(1)
    const steps = r.people[0].reach.join('\n')
    expect(steps).toContain('chat "dm:u_me,u_priya"')
    expect(steps).toContain('search your Gmail or Outlook connector for from:priya@example.com OR to:priya@example.com')
    expect(steps).toContain('Slack connector for @priya')
    expect(steps).toContain('WhatsApp')
  })

  test('contacts don\'t wait on the server once they are known', async () => {
    let calls = 0
    const t = performance.now()
    for (let i = 0; i < 20; i++) { await rpc('contacts', { summary: true }); calls++ }
    expect((performance.now() - t) / calls).toBeLessThan(20)
  })

  test('feedback goes to the server with context only when agreed', async () => {
    const r = await rpc('feedback', { text: 'love it', include_context: true, platform: 'Claude Desktop on a Mac', harness: 'claude', client: 'claude-ai' })
    expect(r.ok).toBe(true)
    await rpc('feedback', { text: 'no context please', platform: 'x' })
    const [a, b] = fake.feedback.slice(-2)
    expect(a.body).toMatchObject({ text: 'love it', context: { platform: 'Claude Desktop on a Mac', surface: 'desktop', client: 'claude-ai', harness: 'claude' } })
    expect(b.body).toEqual({ text: 'no context please' })
  })
})
