import { expect, test } from 'bun:test'
import { grouped } from '../src/grouped.js'

function clock(cost = 0) {
  const c = { t: 0, queue: [], waits: [], drawn: [] }
  c.soon = grouped((force) => { c.t += cost; c.drawn.push(force) }, { now: () => c.t, after: (fn, ms) => { c.queue.push(fn); c.waits.push(ms) } })
  c.run = () => c.queue.splice(0).forEach((fn) => fn())
  return c
}

test('a burst of events is drawn once, and the next event is drawn again', () => {
  const c = clock()
  for (let i = 0; i < 500; i++) c.soon()
  expect(c.drawn).toEqual([])
  c.run()
  expect(c.drawn).toEqual([false])
  c.soon()
  c.run()
  expect(c.drawn).toHaveLength(2)
})

test('one forced call in the group forces the drawing, and only that one', () => {
  const c = clock()
  c.soon(); c.soon(true); c.soon()
  c.run()
  c.soon()
  c.run()
  expect(c.drawn).toEqual([true, false])
})

test('slow drawing leaves more time between drawings, up to a limit', () => {
  const c = clock(60)
  c.soon(); c.run(); c.soon()
  expect(c.waits).toEqual([16, 180])
  const slow = clock(1000)
  slow.soon(); slow.run(); slow.soon()
  expect(slow.waits[1]).toBe(500)
})

test('a drawing that fails does not stop later ones', () => {
  const queue = []
  let n = 0
  const soon = grouped(() => { if (++n === 1) throw new Error('once') }, { after: (fn) => queue.push(fn) })
  soon()
  expect(() => queue.shift()()).toThrow('once')
  soon()
  queue.shift()()
  expect(n).toBe(2)
})

test('drawing waits while a button is held down, but not for ever', () => {
  let held = true
  let drawn = 0
  const queue = []
  const soon = grouped(() => drawn++, { after: (fn) => queue.push(fn), held: () => held })
  soon()
  for (let i = 0; i < 5; i++) queue.shift()()
  expect(drawn).toBe(0)
  held = false
  queue.shift()()
  expect(drawn).toBe(1)
  held = true
  soon()
  for (let i = 0; i < 100 && queue.length; i++) queue.shift()()
  expect(drawn).toBe(2)
})
