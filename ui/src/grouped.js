// Many calls close together become one `draw`, soon after the first. The gap
// grows with how long drawing takes, so a slow computer keeps most of its time
// for clicks. `force` holds if any of the calls asked for it. While `held()`,
// drawing waits, for a second at most.
export function grouped(draw, { least = 16, most = 500, now = () => performance.now(), after = setTimeout, held = () => false } = {}) {
  let waiting = false
  let forced = false
  let cost = 0
  return (force = false) => {
    forced ||= !!force
    if (waiting) return
    waiting = true
    let waited = 0
    const go = () => {
      if (held() && waited < 1000) { waited += least; after(go, least); return }
      const f = forced
      waiting = forced = false
      const from = now()
      try { draw(f) } finally { cost = now() - from }
    }
    after(go, Math.min(most, Math.max(least, cost * 3)))
  }
}
