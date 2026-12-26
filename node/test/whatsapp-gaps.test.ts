// WhatsApp for Windows and ZapZap: a message that can't be read at the moment we
// look is read later, not lost. WhatsApp writes and tidies its files while we read
// them, most of all while a phone sends its old messages.
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { blobPath, makePrefix } from '../src/lib/indexeddb'
import { WhatsAppWindowsBridge } from '../src/bridges/whatsapp-windows'
import { fakeWhatsAppWindows, msg, MUM, takeKey } from './fake-wa-windows'
import { envelope, recordValue, stringKey, varint, writeLog } from './fixtures/idb-writer'

let home: string, wa: ReturnType<typeof fakeWhatsAppWindows>, level: string, bridge: WhatsAppWindowsBridge, batches: string[][], got: Map<string, string>
const make = () => {
  bridge = new WhatsAppWindowsBridge({ home: join(home, 'node'), dataDir: wa.dir, pollMs: 20, takeKey })
  bridge.onBatch((b) => { if (b.messages.length) batches.push(b.messages.map((m) => m.id)); for (const m of b.messages) got.set(m.id, `${m.fromMe ? 'me' : 'them'}: ${m.text}`); return true })
}
const until = async (fn: () => unknown, what: string, ms = 2500) => { for (const end = Date.now() + ms; !fn();) { if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await Bun.sleep(10) } }
beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'waffles-gaps-'))
  wa = fakeWhatsAppWindows(join(home, 'wa'))
  level = join(wa.dir, 'https_web.whatsapp.com_0.indexeddb.leveldb')
  batches = []; got = new Map(); make()
  await bridge.link()
  await until(() => got.has('wa:FAM1'), 'the first import')
})
afterEach(async () => { await bridge.stop(); rmSync(home, { recursive: true, force: true }) })

// One of WhatsApp's log files, whole. `blob`: the value is in a blob file of that number.
type Rec = { stanza: string; fromMe?: boolean; seq: number; words: string; blob?: number }
const record = (r: Rec) => msg({ chat: MUM, stanza: r.stanza, fromMe: r.fromMe, t: wa.now - 5000 + r.seq, words: r.words })
function log(name: string, recs: Rec[]) {
  writeLog(join(level, name), recs.flatMap((r) => {
    const v = record(r), key = [...stringKey(v.id)]
    const value = recordValue(r.blob ? Uint8Array.from([0xff, 0x11, 0x01, ...varint(envelope(v).length), ...varint(0)]) : envelope(v))
    const out = [[{ key: Uint8Array.from([...makePrefix(2, 1, 1), ...key]), value, seq: r.seq }]]
    if (r.blob) out.push([{ key: Uint8Array.from([...makePrefix(2, 1, 3), ...key]), value: blobList(r.blob, envelope(v).length), seq: r.seq }])
    return out
  }))
}
const blobList = (n: number, size: number) => Uint8Array.from([0, ...varint(n), 0, ...varint(size)])
function blob(n: number, r: Rec) {
  const path = blobPath(level.replace(/\.leveldb$/, '.blob'), 2, n)
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, envelope(record(r)))
}

const MINE: Rec = { stanza: 'MINE', fromMe: true, seq: 2001, words: 'yes, see you there' }
const THEIRS: Rec = { stanza: 'THEIRS', seq: 2002, words: 'bring a coat' }
const NEWER: Rec = { stanza: 'NEWER', seq: 2010, words: 'are you here?' }
const both = () => got.get('wa:MINE') === 'me: yes, see you there' && got.get('wa:THEIRS') === 'them: bring a coat'

test('a record whose value is not on disk yet comes in once it is', async () => {
  log('000020.log', [{ ...MINE, blob: 71 }, { ...THEIRS, blob: 72 }, NEWER])
  await until(() => got.has('wa:NEWER'), 'the newer message, not held up')
  expect(got.has('wa:MINE') || got.has('wa:THEIRS')).toBe(false)
  blob(71, MINE); blob(72, THEIRS)
  await until(both, 'the two that could not be read')
})

test('the same after Waffles was restarted in between', async () => {
  log('000020.log', [{ ...MINE, blob: 71 }, { ...THEIRS, blob: 72 }, NEWER])
  await until(() => got.has('wa:NEWER'), 'the newer message')
  await Bun.sleep(60)
  await bridge.stop()
  blob(71, MINE); blob(72, THEIRS)
  make(); bridge.start()
  await until(both, 'the two that could not be read')
})

test('a file WhatsApp replaced while we looked: what was in it is read from the new one', async () => {
  symlinkSync(join(home, 'gone'), join(level, '000020.log')) // in the folder's list, but not there to read
  log('000021.log', [NEWER])
  await until(() => got.has('wa:NEWER'), 'the newer message, not held up')
  rmSync(join(level, '000020.log'))
  log('000022.log', [MINE, THEIRS]) // older than what has been read, in a new file
  await until(both, 'the two from the replaced file')
})

test('a half-written file is read again when it is whole', async () => {
  log('000020.log', [MINE, THEIRS])
  const whole = readFileSync(join(level, '000020.log'))
  truncateSync(join(level, '000020.log'), 40)
  log('000021.log', [NEWER])
  await until(() => got.has('wa:NEWER'), 'the newer message, not held up')
  writeFileSync(join(level, '000020.log'), whole)
  await until(both, 'the two from the half-written file')
})

test('a computer that already has gaps gets the messages by itself after updating, once', async () => {
  await bridge.stop()
  const file = join(home, 'node', 'bridges', 'whatsapp-windows', 'state.json')
  log('000020.log', [MINE, THEIRS])
  const { checked, ...old } = JSON.parse(readFileSync(file, 'utf8')) // as an older version left it: past them
  writeFileSync(file, JSON.stringify({ ...old, cursor: 5000 }))
  make(); bridge.start()
  await until(both, 'the missing messages')
  await until(() => JSON.parse(readFileSync(file, 'utf8')).pending === null, 'the end of it')
  await bridge.stop()
  batches = []
  make(); bridge.start()
  await Bun.sleep(150)
  expect(batches).toEqual([])
})

test('a record that never can be read holds nothing up, and nothing is read over and over', async () => {
  log('000020.log', [{ ...MINE, blob: 71 }, NEWER])
  await until(() => got.has('wa:NEWER'), 'the newer message')
  const n = batches.length
  await Bun.sleep(200)
  expect(batches.length).toBe(n)
  log('000021.log', [{ ...NEWER, stanza: 'LATER', seq: 2020 }])
  await until(() => got.has('wa:LATER'), 'a later message')
  expect(batches.slice(n)).toEqual([['wa:LATER']])
})

// A big account takes many seconds to read, and the node also answers the window and the AI apps.
const many = (n: number, from = 3000): Rec[] => Array.from({ length: n }, (_, i) => ({ stanza: `BIG${i}`, fromMe: i % 2 === 0, seq: from + i, words: `message ${i}` }))
const have = (n: number) => () => got.has('wa:BIG0') && [...got.keys()].filter((k) => k.startsWith('wa:BIG')).length === n

test('reading a lot leaves room for everything else in between', async () => {
  await bridge.stop()
  for (let f = 0; f < 3; f++) log(`00003${f}.log`, many(3000).slice(f * 1000, f * 1000 + 1000))
  for (const full of [false, true]) { // what is new after a start, then everything once more
    got.clear()
    if (full) { const file = join(home, 'node', 'bridges', 'whatsapp-windows', 'state.json'); const { checked, ...old } = JSON.parse(readFileSync(file, 'utf8')); writeFileSync(file, JSON.stringify(old)) }
    make()
    let turns = 0
    const other = setInterval(() => turns++, 1)
    const from = performance.now()
    bridge.start()
    await until(have(3000), 'all of them', 8000)
    clearInterval(other)
    // One go would leave a turn or two; short ones leave many, however slow the computer.
    expect(turns).toBeGreaterThan((performance.now() - from) / 100 + 3)
    await bridge.stop()
  }
})

test('stopped in the middle of reading, it starts again from the same place', async () => {
  await bridge.stop()
  log('000030.log', many(3000))
  got.clear()
  make()
  bridge.start()
  await Bun.sleep(25)
  await bridge.stop()
  expect(have(3000)()).toBe(false)
  make()
  bridge.start()
  await until(have(3000), 'all of them', 8000)
})
