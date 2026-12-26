// Photos in chats copied from another app. The app keeps the picture; the node
// reads it (fetch_file) when its message comes into view, and nothing is saved.
const MARK = /^\[(Photo|Sticker)\]\s*/
const KEEP = 80 // pictures held in memory, beyond the open chat's

// Is this message a photo (or a sticker) that can be shown here? { caption, sticker? }, or null.
export function photoIn(m, bridges) {
  if (m.deleted || m.kind === 'attachment' || !MARK.test(m.text || '') || !bridges?.[m.via]?.photos) return null
  const caption = m.text.replace(MARK, '')
  return MARK.exec(m.text)[1] === 'Sticker' ? { caption, sticker: true } : { caption }
}

// Loads each photo once, a few at a time. `fetch(id)` gives { data (base64),
// mime, preview? }; `changed(id)` says there is something new to draw.
// A photo that has only just arrived may still be downloading in its app (no
// file yet, or only the preview): it is asked for again a few times.
export function photoLoader({ fetch, changed, url, revoke = () => {}, now = Date.now, wait = 5000, atOnce = 3 }) {
  const got = new Map() // id → { url, preview } | { missing: true }
  const asked = new Set() // queued, loading, or waiting to ask again
  const queue = []
  let running = 0
  function next() {
    while (running < atOnce && queue.length) {
      const job = queue.shift()
      running++
      load(job).finally(() => { running--; next() })
    }
  }
  async function load({ m, tries }) {
    let p
    try {
      const r = await fetch(m.id)
      p = r?.data ? { url: url(r), preview: !!r.preview } : { missing: true }
    } catch { p = { missing: true } }
    const had = got.get(m.id)
    if (had?.url && !p.url) p = had
    else if (had?.url) revoke(had.url)
    got.set(m.id, p)
    if ((p.missing || p.preview) && tries < 4 && now() - m.ts < 5 * 60_000) setTimeout(() => { queue.push({ m, tries: tries + 1 }); next() }, wait)
    else asked.delete(m.id)
    if (p !== had) changed(m.id)
  }
  return {
    get: (id) => got.get(id),
    want(m) {
      if (got.has(m.id) || asked.has(m.id)) return
      asked.add(m.id)
      queue.push({ m, tries: 0 })
      next()
    },
    // Another chat was opened: what was missing gets another chance, and old pictures go.
    opened(ids) {
      const here = new Set(ids)
      for (let i = queue.length; i--;) if (!here.has(queue[i].m.id)) asked.delete(queue.splice(i, 1)[0].m.id)
      for (const [id, p] of [...got]) {
        if (asked.has(id)) continue
        if (p.missing) got.delete(id)
        else if (got.size > KEEP && !here.has(id)) { revoke(p.url); got.delete(id) }
      }
    },
  }
}
