import { expect, test } from 'bun:test'

const original = globalThis.location
globalThis.location ??= { search: '' }
const { gateHTML } = await import('../src/ui.js')
if (!original) delete globalThis.location

test('one required account action keeps the device link and verification code', () => {
  const url = 'https://example.org/link?code=DEMO-1234'
  const html = gateHTML({ code: 'not_signed_in', data: { url } })
  expect(html.replace(/<[^>]*>/g, '')).toContain('Give your agents an address')
  expect(html).toContain(`data-gate-open="${url}">Create account or sign in`)
  expect(html).toContain('<b>DEMO-1234</b>')
  expect(html).toContain('check that the code matches')
  expect(html.match(/<button /g)).toHaveLength(1)
})

test('no missing code or unreachable login link is presented as actionable', () => {
  const html = gateHTML({ code: 'not_signed_in', data: { url: 'https://example.org/link' } })
  expect(html).not.toContain('check that the code matches')
  const offline = gateHTML({ code: 'not_signed_in' })
  expect(offline).not.toContain('data-gate-open')
  expect(offline).toContain('Trying again')
})

test('a panel that cannot start says what happened and what to do, per cause', () => {
  const fatal = (e) => gateHTML(e, { fatal: true }).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')
  expect(fatal({ code: 'no_host' })).toContain('didn’t connect to it')
  expect(fatal({ code: 'no_host' })).toContain('ask for Waffles again')
  expect(fatal({ code: 'no_backend' })).toContain('Open the Waffles app')
  expect(fatal({ code: 'panel_stale', message: 'x' })).toContain('fresh start')
  const other = fatal({ code: 'internal', message: 'disk full <b>.' })
  expect(other).toContain('answered with an error: “disk full &lt;b&gt;”.')
  expect(fatal({})).toContain('answered with an error.')
})
