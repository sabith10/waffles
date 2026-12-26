// Waffles Wrapped: the year on WhatsApp, one card at a time, filling the
// Waffles window. The node counts and draws the cards (node/src/wrapped.ts);
// this plays them and hands a picture over: to the clipboard, or to a file.
//
// A banner over the chat list opens it, in December and January; so does the apps' menu,
// with window.wafflesWrapped(). Only the node's own
// page has it: the panel in an AI app has no such method to call.
//
//   → ← space, or a click on either side    move
//   Esc                                     leave
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
const W = 1080, H = 1350
const X = '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><path d="M3.5 3.5l9 9M12.5 3.5l-9 9"/></svg>'
const ICON = (d) => `<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`
const SAVE = ICON('<path d="M12 4v11M7.5 10.5L12 15l4.5-4.5M5 19.5h14"/>')
const COPY = ICON('<rect x="8.5" y="8.5" width="11" height="11" rx="2.5"/><path d="M15.5 8.5V7A2.5 2.5 0 0 0 13 4.5H7A2.5 2.5 0 0 0 4.5 7v6A2.5 2.5 0 0 0 7 15.5h1.5"/>')
const SEND = ICON('<path d="M20 4L10.5 13.5M20 4l-6 16-3.5-6.5L4 10z"/>')
const ARROW = (d) => `<svg viewBox="0 0 16 16" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${d}"/></svg>`

// The card's serif, out of this page's own styles, so a picture carries it.
const face = () => {
  for (const sheet of document.styleSheets) for (const r of sheet.cssRules) if (r instanceof CSSFontFaceRule && /Waffles Serif/.test(r.cssText) && !/italic/.test(r.style.getPropertyValue('font-style'))) return r.cssText
  return ''
}
async function png(svgText) {
  const img = new Image()
  img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svgText.replace(/(<svg[^>]*>)/, (m) => `${m}<style>${face().replace(/&/g, '&amp;').replace(/</g, '&lt;')}</style>`))
  await img.decode()
  const c = document.createElement('canvas')
  c.width = W; c.height = H
  const x = c.getContext('2d')
  x.drawImage(img, 0, 0)
  // WebKit can paint once before the font inside the image is ready.
  await new Promise((r) => setTimeout(r, 120))
  x.drawImage(img, 0, 0)
  return c.toDataURL('image/png').split(',')[1]
}

export function mountWrapped(root, conn, win = window) {
  if (conn.kind !== 'local') return null
  const mac = win.webkit?.messageHandlers?.desktop // the Mac app copies and saves with macOS's own clipboard and dialog
  const canCopy = !!mac || !!(win.ClipboardItem && win.navigator.clipboard?.write)
  let el = null, slides = [], note = '', i = 0, back = null, said = 0
  const $ = (q) => el?.querySelector(q)

  function close() {
    if (!el) return
    document.removeEventListener('keydown', key, true)
    el.remove(); el = null
    for (const n of root.children) n.inert = false
    back?.focus?.()
  }
  function message(title, text) {
    el.innerHTML = `<button class="wr-x" data-w="close" aria-label="Close">${X}</button><div class="wr-msg" role="status"><p>${esc(title)}</p>${text ? `<small>${esc(text)}</small>` : ''}</div>`
  }
  function frame() {
    el.innerHTML = `<div class="wr-bar" aria-hidden="true">${slides.map(() => '<i></i>').join('')}</div>
      <button class="wr-x" data-w="close" aria-label="Close">${X}</button>
      <button class="wr-go wr-prev" data-w="prev" aria-label="Previous card">${ARROW('M10 3L5 8l5 5')}</button>
      <div class="wr-card" aria-live="polite"></div>
      <button class="wr-go wr-next" data-w="next" aria-label="Next card">${ARROW('M6 3l5 5-5 5')}</button>
      <div class="wr-foot"></div>`
  }
  function foot() {
    const s = slides[i], last = i === slides.length - 1
    $('.wr-foot').innerHTML = s.private ? '' // nothing to share it with
      : `${note && i === 0 ? `<span class="wr-note">${esc(note)}</span>` : ''}
        <button class="wr-ic" data-w="save" aria-label="Save picture" title="Save picture">${SAVE}</button>
        ${canCopy ? `<button class="wr-ic" data-w="copy" aria-label="Copy picture" title="Copy picture">${COPY}</button><button class="wr-ic" data-w="send" aria-label="Send on WhatsApp" title="Send on WhatsApp">${SEND}</button>` : ''}
        ${last ? '<button class="wr-done" data-w="close">Done</button>' : ''}<span class="wr-said" role="status"></span>`
  }
  function show(n) {
    i = Math.max(0, Math.min(slides.length - 1, n))
    const s = slides[i]
    el.style.setProperty('--wr-bg', s.bg)
    el.style.setProperty('--wr-ink', s.ink)
    const card = $('.wr-card')
    card.innerHTML = slides[i].svg
    ;[...$('.wr-bar').children].forEach((b, k) => b.classList.toggle('on', k <= i))
    $('.wr-prev').disabled = i === 0
    $('.wr-next').disabled = i === slides.length - 1
    foot()
  }
  function tell(text) {
    const at = $('.wr-said')
    if (!at) return
    clearTimeout(said)
    at.textContent = text
    said = setTimeout(() => { at.textContent = '' }, 4000)
  }
  const paste = `Copied. Paste it into a chat${mac ? ' with ⌘V' : ' with Ctrl V'}.`
  // Send: WhatsApp's link takes words, not pictures. So the picture is copied, and WhatsApp opened to paste it in.
  async function hand(op) {
    const name = `waffles-wrapped-${slides[i].id}`, svg = slides[i].svg
    try {
      if (op !== 'save' && !mac) {
        // The promise goes in whole: the click must still count as the person's when it settles.
        const blob = png(svg).then((d) => new Blob([Uint8Array.from(atob(d), (c) => c.charCodeAt(0))], { type: 'image/png' }))
        await win.navigator.clipboard.write([new win.ClipboardItem({ 'image/png': blob })])
        if (op === 'send') await conn.call('wrapped', { op: 'send' })
        return tell(op === 'send' ? paste : 'Copied')
      }
      const data = await png(svg)
      if (mac) { mac.postMessage({ op: 'picture', id: op, name, data }); if (op !== 'save') tell(op === 'send' ? paste : 'Copied'); return }
      await conn.call('wrapped', { op: 'save', name, data })
      tell('Saved to Downloads')
    } catch { tell(op === 'save' ? 'Couldn’t save it' : 'Couldn’t copy it') }
  }
  function act(op) {
    if (op === 'close') return close()
    if (op === 'prev') return show(i - 1)
    if (op === 'next') return show(i + 1)
    return hand(op)
  }
  function key(e) {
    const k = e.key
    if (k === 'Escape') { e.preventDefault(); e.stopPropagation(); return close() }
    if (!slides.length || e.metaKey || e.ctrlKey || e.altKey) return
    // Space presses a focused button; anywhere else it is "next".
    const go = k === 'ArrowRight' ? 1 : k === 'ArrowLeft' ? -1 : k === ' ' && !e.target.closest?.('button') ? 1 : 0
    if (!go) return
    e.preventDefault()
    if (i + go >= 0 && i + go < slides.length) show(i + go)
  }

  async function open() {
    if (el) return
    back = document.activeElement
    slides = []; i = 0
    el = document.createElement('div')
    el.className = 'wrapped'
    el.setAttribute('role', 'dialog')
    el.setAttribute('aria-modal', 'true')
    el.setAttribute('aria-label', 'Your year on WhatsApp')
    el.tabIndex = -1
    for (const n of root.children) n.inert = true
    root.append(el)
    const mine = el
    el.addEventListener('click', (e) => {
      const b = e.target.closest('[data-w]')
      if (b) return act(b.dataset.w)
      if (!slides.length || e.target.closest('.wr-foot')) return
      const r = el.getBoundingClientRect()
      const go = e.clientX - r.left < r.width / 3 ? -1 : 1
      if (i + go >= 0 && i + go < slides.length) show(i + go)
    })
    document.addEventListener('keydown', key, true)
    message('Counting your year…')
    el.focus()
    try {
      const r = await conn.call('wrapped', {})
      if (el !== mine) return
      slides = r.slides
      note = r.note || ''
      frame()
      show(0)
    } catch (e) {
      if (el === mine) message(e.code === 'importing' ? 'Still bringing in your messages' : 'No year to show yet', e.message)
    }
  }
  // The banner over the chat list (`.year`): the node says when (`offer`).
  let asking = null
  function offer() {
    clearTimeout(asking)
    asking = setTimeout(async () => {
      const box = root.querySelector('.year')
      const r = await conn.call('wrapped', { op: 'offer' }).catch(() => null)
      if (!box) return
      box.hidden = !r?.show
      box.innerHTML = r?.show ? `<button class="yr-go" data-year="open"><b>Your ${esc(r.year)} on WhatsApp</b><small>See how your year went</small></button><button class="yr-x" data-year="hide" aria-label="Hide" title="Hide. It stays in the Waffles menu until the end of January.">${X}</button>` : ''
    }, 300)
  }
  function dismiss() {
    root.querySelector('.year').hidden = true
    return conn.call('wrapped', { op: 'hide' }).catch(() => {})
  }
  win.wafflesWrapped = open
  if (root.querySelector) offer()
  return { open, close, offer, hide: dismiss }
}
