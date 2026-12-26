// One Wrapped card as an SVG: what the story in the window shows (ui/src/wrapped.js)
// and, drawn onto a canvas there, the picture people copy or save. Words on cards can
// come from contacts' names or an agent, so all of them are escaped.
// The classes and --i are for the story's entrance; a saved picture has no use for them.

import { WORDMARK } from '../../shared/brand.js'

// The wordmark, inside a card: its own ids (the page has one too), the ink of the card, and
// where its strokes cross, the card's colour.
const logo = (x: number, y: number, height: number, ink: string, bg: string) => {
  const inner = WORDMARK.replace(/^<svg[^>]*>|<\/svg>$/g, '').replaceAll('ff2', 'wr-ff').replaceAll('xlink:href', 'href').replaceAll('#000', ink).replaceAll('"white"', `"${bg}"`)
  return `<svg x="${x}" y="${y}" width="${(782 / 226) * height}" height="${height}" viewBox="0 -4 782 226">${inner}</svg>`
}

export type Card = {
  id: string
  tone: 'midnight' | 'oxblood' | 'cream'
  kicker: string
  big?: string
  line: string
  rows?: { label: string; value: number }[]
  bars?: number[]
  private?: boolean // can't be copied or saved
  byAgent?: boolean
}

const W = 1080
const H = 1350
const PAD = 96
export const TONES = {
  midnight: { bg: '#101d38', ink: '#fff3dc', soft: '#c9c6c4', knit: '#1b2c50', lit: '#fff3dc' },
  oxblood: { bg: '#731615', ink: '#fff3dc', soft: '#edc8b6', knit: '#8a2623', lit: '#fff3dc' },
  cream: { bg: '#fff3dc', ink: '#101d38', soft: '#6b5a50', knit: '#f0dfc0', lit: '#731615' },
}

const esc = (s: string) => s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
const graphemes = (s: string) => [...new Intl.Segmenter().segment(s)].map((x) => x.segment)
// SVG doesn't wrap text, so widths are estimated, on the generous side.
const widthOf = (s: string, size: number) => graphemes(s).reduce((w, g) => w + (/\p{RGI_Emoji}/v.test(g) ? 1.3 : /[\u1100-\uffff]/.test(g) && !/[‘’“”–—…]/.test(g) ? 1.05 : /[MWmw@%]/.test(g) ? 0.88 : /[A-Z0-9]/.test(g) ? 0.64 : /[iljtfr.,'’ ]/.test(g) ? 0.34 : 0.54), 0) * size
export function cut(s: string, size: number, max: number) {
  if (widthOf(s, size) <= max) return s
  const g = graphemes(s)
  while (g.length && widthOf(`${g.join('')}…`, size) > max) g.pop()
  return `${g.join('').trimEnd()}…`
}
export function wrap(s: string, size: number, max: number): string[] {
  const lines: string[] = []
  let line = ''
  for (const w of s.split(/\s+/).filter(Boolean)) {
    const next = line ? `${line} ${w}` : w
    if (line && widthOf(next, size) > max) { lines.push(line); line = w } else line = next
  }
  if (line) lines.push(line)
  return lines.map((l) => cut(l, size, max))
}
// The biggest size at which it fits on two lines without cutting a word.
function fit(s: string, max: number): { size: number; lines: string[] } {
  for (let size = 250; size > 84; size -= 6) {
    const lines = wrap(s, size, max)
    if (lines.length <= (size > 150 ? 1 : 2) && !s.split(/\s+/).some((w) => widthOf(w, size) > max)) return { size, lines }
  }
  return { size: 84, lines: wrap(s, 84, max).slice(0, 3) }
}

// One knitted stitch, a V of two slanted halves.
const stitch = (x: number, y: number, w: number, h: number) => {
  const a = w / 2 - 1
  return `M${x} ${y}l${a} ${h * 0.5}v${h * 0.85}l${-a} ${-h * 0.5}zM${x + w} ${y}l${-a} ${h * 0.5}v${h * 0.85}l${a} ${-h * 0.5}z`
}
const COL = 37
const ROW = 27

export function draw(c: Card, footer: string): string {
  const t = TONES[c.tone]
  const width = W - PAD * 2
  const text = (s: string, x: number, y: number, size: number, fill: string, extra = '') => `<text x="${x}" y="${y}" font-size="${size}" fill="${fill}" ${extra}>${esc(s)}</text>`
  const parts: string[] = []
  let y = 170
  for (const l of wrap(c.kicker, 50, width)) { parts.push(text(l, PAD, y, 50, t.soft, 'class="wk"')); y += 62 }

  if (c.big) {
    // No letter-spacing on emoji: with it, Safari draws ❤️ as a plain black heart.
    const { size, lines } = fit(c.big, width)
    y += size * 0.82 + 24
    for (const l of lines) { parts.push(text(l, PAD, y, size, t.ink, /\p{RGI_Emoji}/v.test(l) ? 'class="wb"' : 'class="wb" letter-spacing="-1"')); y += size * 1.02 }
    y += 104 - size * 0.8
  }
  if (c.rows) {
    const max = Math.max(...c.rows.map((r) => r.value))
    y += 40
    for (const [i, r] of c.rows.entries()) {
      const value = r.value.toLocaleString('en-GB')
      parts.push(`<g class="wr" style="--i:${i}">`, text(cut(r.label, 60, width - 240), PAD, y + 40, 60, t.ink), text(value, W - PAD, y + 40, 44, t.soft, 'text-anchor="end"'))
      const n = Math.max(1, Math.round((r.value / max) * 24))
      let d = ''
      for (let k = 0; k < 24 && k < n; k++) d += stitch(PAD + k * COL, y + 66, COL - 2, ROW)
      parts.push(`<path class="wn" style="--i:${i}" d="${d}" fill="${t.lit}"/></g>`)
      y += 156
    }
    y += 44
  }
  for (const l of wrap(c.line, 52, width).slice(0, 5)) { parts.push(text(l, PAD, y, 52, t.ink, 'class="wl"')); y += 70 }

  // The bottom is knitted, row by row from below. It runs past both edges of the card: a
  // picture crops it there, and in the window (overflow: visible) it goes from side to side.
  // On the hours card it is a chart instead: one column an hour, the lit stitches on top.
  if (!c.rows) {
    const rows = c.bars ? 9 : 5
    const base = c.bars ? 1150 : 1190
    const max = c.bars ? Math.max(...c.bars, 1) : 1
    const row = (r: number) => base - r * ROW - ROW * 1.35
    const [from, wide] = c.bars ? [PAD, 24 * COL] : [PAD - 70 * COL, 164 * COL]
    parts.push(`<pattern id="knit" x="${PAD}" width="${COL}" height="${ROW * 1.35}" patternUnits="userSpaceOnUse"><path d="${stitch(0, 0, COL - 2, ROW)}" fill="${t.knit}"/></pattern>`)
    for (let r = 0; r < rows; r++) parts.push(`<g transform="translate(0 ${row(r)})"><rect class="wn" style="--i:${r}" x="${from}" width="${wide}" height="${ROW * 1.35}" fill="url(#knit)"/></g>`)
    for (const [i, n] of (c.bars || []).entries()) {
      let d = ''
      for (let r = 0; n && r < Math.max(1, Math.round((n / max) * rows)); r++) d += stitch(PAD + i * COL, row(r), COL - 2, ROW)
      if (d) parts.push(`<path class="wc" style="--i:${i}" d="${d}" fill="${t.lit}"/>`)
    }
  }
  if (c.bars) for (const [h, l] of [[0, '12am'], [6, '6am'], [12, '12pm'], [18, '6pm']] as const) parts.push(text(l, PAD + h * COL, 1190, 28, t.soft))
  parts.push(text(footer, PAD, 1290, 34, t.soft), logo(W - PAD - (782 / 226) * 58, 1246, 58, t.ink, t.bg))
  const label = [c.kicker, c.big, ...(c.rows || []).map((r) => `${r.label} ${r.value}`), c.line].filter(Boolean).join('. ')
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${esc(label)}" font-family="'Waffles Serif', Georgia, serif"><rect width="${W}" height="${H}" fill="${t.bg}"/>${parts.join('')}</svg>`
}
