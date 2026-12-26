import { expect, test } from 'bun:test'
import { photoIn, photoLoader } from '../src/photos.js'

const bridges = { whatsapp: { photos: true }, slack: {} }
const settle = () => Bun.sleep(5)

test('a photo is a [Photo] message from an app whose pictures can be opened here', () => {
  const m = { id: '1', via: 'whatsapp', kind: 'text', text: '[Photo] the garden' }
  expect(photoIn(m, bridges)).toEqual({ caption: 'the garden' })
  expect(photoIn({ ...m, text: '[Photo]' }, bridges)).toEqual({ caption: '' })
  expect(photoIn({ ...m, text: '[Sticker]' }, bridges)).toEqual({ caption: '', sticker: true })
  expect(photoIn({ ...m, text: 'see [Photo]' }, bridges)).toBe(null)
  expect(photoIn({ ...m, deleted: true }, bridges)).toBe(null)
  expect(photoIn({ ...m, via: 'slack' }, bridges)).toBe(null)
  expect(photoIn({ ...m, via: 'waffles' }, bridges)).toBe(null)
})

function rig(answers, o = {}) {
  const asked = [], changed = [], revoked = []
  let n = 0
  const l = photoLoader({
    fetch: async (id) => { asked.push(id); const a = answers(id, asked.filter((x) => x === id).length); if (!a) throw new Error('no_photo'); return a },
    changed: (id) => changed.push(id), url: (r) => `u${++n}:${r.data}`, revoke: (u) => revoked.push(u), wait: 1, ...o,
  })
  return { l, asked, changed, revoked }
}

test('each photo is fetched once, a few at a time', async () => {
  let open = 0, most = 0
  const l = photoLoader({ fetch: async () => { most = Math.max(most, ++open); await Bun.sleep(2); open--; return { data: 'x' } }, changed() {}, url: () => 'u' })
  for (let i = 0; i < 10; i++) { l.want({ id: String(i), ts: 0 }); l.want({ id: String(i), ts: 0 }) }
  await Bun.sleep(60)
  expect(most).toBe(3)
  expect(l.get('9')).toEqual({ url: 'u', preview: false })
})

test('a photo still downloading: the preview first, then the whole one', async () => {
  const { l, asked, revoked } = rig((_id, n) => (n === 1 ? null : n === 2 ? { data: 'small', preview: true } : { data: 'full' }))
  l.want({ id: 'a', ts: Date.now() })
  await Bun.sleep(40)
  expect(asked.length).toBe(3)
  expect(l.get('a')).toEqual({ url: 'u2:full', preview: false })
  expect(revoked).toEqual(['u1:small'])
})

test('an old photo that is not here is asked for once, and again when a chat is opened', async () => {
  const { l, asked } = rig(() => null)
  l.want({ id: 'a', ts: 0 })
  await settle()
  l.want({ id: 'a', ts: 0 })
  await settle()
  expect(asked).toEqual(['a'])
  expect(l.get('a')).toEqual({ missing: true })
  l.opened(['a'])
  l.want({ id: 'a', ts: 0 })
  await settle()
  expect(asked).toEqual(['a', 'a'])
})

test('opening another chat lets old pictures go, never the ones on screen', async () => {
  const { l, revoked } = rig((id) => ({ data: id }))
  for (let i = 0; i < 90; i++) l.want({ id: String(i), ts: 0 })
  await Bun.sleep(30)
  l.opened(['0'])
  expect(l.get('0')?.url).toBeTruthy()
  expect(revoked.length).toBe(10)
})
