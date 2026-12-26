// The Windows app's first-run screens: Welcome, then (once signed in) Connect
// your apps and Connect your AI. Built into WafflesApp.exe as one page, because
// Welcome comes before the node runs and before anyone has agreed to anything.
//
// It holds no token and calls nothing itself. It asks the app, which does it:
//   page → app   chrome.webview.postMessage:
//                {op: 'hello'}                          send me the state
//                {op: 'continue', share}                Welcome is done; share usage data or not
//                {op: 'source', network, link}          look at a chat app, or connect it
//                {op: 'ai', app?}                       look at the AI apps, or connect one
//                {op: 'overlay', app?, on}              the overlay, or one app's part of it
//                {op: 'open', page: 'privacy'|'terms'}  in the browser
//                {op: 'done'}                           on to the chats
//   app → page   window.wafflesSetup(message):
//                {type: 'state', page: 'welcome'|'apps', share, overlay: {on, apps}}
//                {type: 'source', network, link, result | error}
//                {type: 'ai', app?, apps | error}
//                {type: 'failed', message}              Welcome's choice couldn't be saved
import { WORDMARK } from './brand.js'
import { aiLogos, logos } from './provider-logos.js'

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
export const SOURCES = [['whatsapp', 'WhatsApp'], ['slack', 'Slack'], ['discord', 'Discord'], ['teams', 'Microsoft Teams']]
export const AIS = [['claude-desktop', 'Claude Desktop', 'claude'], ['claude-code', 'Claude Code', 'claude'], ['codex', 'Codex', 'openai']]
// Where the overlay is drawn on Windows so far (win-app/WinOverlay.cs).
export const OVERLAY_HERE = ['whatsapp']

const CHECK = '<svg width="13" height="13" viewBox="0 0 16 16" aria-hidden="true"><path d="m3 8.5 3 3 7-7" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>'
const sw = (id, on, label) => `<button class="sw" role="switch" aria-checked="${!!on}" aria-label="${esc(label)}" data-switch="${esc(id)}"><i></i></button>`
const ok = `<span class="ok">${CHECK}Connected</span>`
const row = (logo, name, note, action, { tag = '', bad = false } = {}) => `<li class="row"><img class="ic" src="${logo}" alt=""><div class="tx"><b>${esc(name)}${tag ? `<span class="tag">${esc(tag)}</span>` : ''}</b><span${bad ? ' class="bad"' : ''} role="status">${esc(note)}</span></div>${action}</li>`
const button = (kind, id, text, name, busy = false) => `<button class="line" data-${kind}="${esc(id)}" aria-label="${esc(`${text}: ${name}`)}"${busy ? ' disabled' : ''}>${esc(text)}</button>`

// What a chat app's row says: `s` is {busy: 'look'|'link'} or the node's own status, or {error}.
export function sourceRow([id, name], s = { busy: 'look' }) {
  const short = id === 'teams' ? 'Teams' : name
  const opts = { tag: id === 'teams' ? 'Experimental' : '' }
  if (s.busy === 'link') return row(logos[id], name, id === 'whatsapp' ? 'Restarting WhatsApp to get your messages. This takes about half a minute…' : `Connecting ${short}…`, button('source', id, 'Connecting…', name, true), opts)
  if (s.busy) return row(logos[id], name, `Looking for ${short}…`, button('source', id, 'Connect', name, true), opts)
  if (s.status === 'linked') return row(logos[id], name, 'Getting your messages', ok, opts)
  if (s.error) return row(logos[id], name, s.error, button(s.available === false ? 'look' : 'source', id, 'Try again', name), { ...opts, bad: true })
  if (s.available) return row(logos[id], name, id === 'whatsapp' ? 'Restarts WhatsApp once' : `From the ${short} app`, button('source', id, 'Connect', name), opts)
  return row(logos[id], name, `Not found. Install ${short} and sign in to it.`, button('look', id, 'Check again', name), opts)
}

export function overlayHTML({ on, apps = {} } = {}) {
  return `<section class="ov"><div class="ovh"><div class="tx"><b>Overlay</b><span>Shows what your agents are doing, next to the chat you have open</span></div>${sw('overlay', on, 'Overlay')}</div>
    ${on ? SOURCES.map(([id, name]) => { const here = OVERLAY_HERE.includes(id); return `<div class="ova${here ? '' : ' off'}"><img src="${logos[id]}" alt=""><span>${esc(name)}</span>${here ? sw(`overlay:${id}`, apps[id] !== false, `Overlay on ${name}`) : '<small>Not on Windows yet</small>'}</div>` }).join('') : ''}</section>`
}

export function aiRow([id, name, logo], s = { busy: 'look' }) {
  if (s.busy === 'link') return row(aiLogos[logo], name, 'Connecting…', button('ai', id, 'Connecting…', name, true))
  if (s.busy) return row(aiLogos[logo], name, `Looking for ${name}…`, button('ai', id, 'Connect', name, true))
  if (s.error) return row(aiLogos[logo], name, s.error, button('ai', id, 'Try again', name), { bad: true })
  if (s.connected) return row(aiLogos[logo], name, s.fresh ? (id === 'claude-desktop' ? 'Quit Claude and open it again to finish' : 'Start a new session, then ask “Open my chats”') : 'Try asking “Open my chats”', ok)
  if (s.found) return row(aiLogos[logo], name, 'On this PC', button('ai', id, 'Connect', name))
  return row(aiLogos[logo], name, 'Not found on this PC', button('look-ai', id, 'Check again', name))
}

export function setupHTML(st) {
  if (st.page === 'welcome') return `<div class="in"><div class="hero"><div class="wm">${WORDMARK}</div><h1>Your chats and your agents, <em>in one place</em></h1><p>Waffles brings WhatsApp, Slack, Discord and Teams together on this PC, so your AI can help with them.</p><button class="pri big" data-continue="1">Continue</button>${st.failed ? `<p class="bad" role="alert">${esc(st.failed)}</p>` : ''}</div></div>
    <footer><div class="use">${sw('share', st.share, 'Share usage data')}<span aria-hidden="true">Share usage data</span><span class="dim">Never your messages</span></div><nav><button class="a" data-open="privacy">Privacy policy</button><button class="a" data-open="terms">Terms</button></nav></footer>`
  if (st.page === 'ai') return `<div class="in"><div class="step"><small>Step 2 of 2</small><h1>Connect your <em>AI</em></h1><p>Let it search your chats and help you reply. You decide what it can see.</p><ul class="rows">${AIS.map((a) => aiRow(a, st.ai?.[a[0]])).join('')}</ul></div></div>
    <footer><button class="txt" data-page="apps">Back</button><button class="pri" data-done="1">Open Waffles</button></footer>`
  return `<div class="in"><div class="step"><small>Step 1 of 2</small><h1>Connect your <em>apps</em></h1><p>Waffles gets the messages from the apps already on this PC.</p><ul class="rows">${SOURCES.map((s) => sourceRow(s, st.sources?.[s[0]])).join('')}</ul>${overlayHTML(st.overlay)}</div></div>
    <footer><span class="dim">You can change this later in Waffles</span><button class="pri" data-page="ai">Continue</button></footer>`
}

export function mountSetup(root, win) {
  const app = win.chrome?.webview
  const send = (m) => app?.postMessage(m)
  const st = { page: null, share: false, overlay: { on: false, apps: {} }, sources: {}, ai: {} }

  function draw() {
    if (!st.page) return
    // Drawn again on every change: keep the keyboard and the scroll where they were.
    const f = root.contains(document.activeElement) ? JSON.stringify(document.activeElement.dataset) : null
    const top = root.querySelector('.in')?.scrollTop ?? 0
    root.innerHTML = setupHTML(st)
    root.querySelector('.in').scrollTop = top
    if (f && f !== '{}') [...root.querySelectorAll('button')].find((b) => JSON.stringify(b.dataset) === f)?.focus()
  }
  function look(ids = SOURCES.map(([id]) => id)) {
    for (const id of ids) if (st.sources[id]?.busy !== 'link' && st.sources[id]?.status !== 'linked') { st.sources[id] ??= { busy: 'look' }; send({ op: 'source', network: id, link: false }) }
  }
  function go(page) {
    st.page = page
    if (page === 'apps') look()
    if (page === 'ai') send({ op: 'ai' })
    draw()
    root.querySelector('.in').scrollTop = 0
  }

  win.wafflesSetup = (m) => {
    if (m.type === 'state') {
      st.share = m.share
      st.overlay = m.overlay ?? st.overlay
      if (!st.page) return go(m.page)
    } else if (m.type === 'source') {
      const was = st.sources[m.network]
      if (!m.link && was?.busy === 'link') return // a look that was already under way: the connect's answer is coming
      if (m.link) {
        const r = m.result
        st.sources[m.network] = r?.status === 'linked' ? r : { ...r, failed: true, error: m.error || r?.message || r?.error?.message || 'That didn’t connect. Open the app, sign in, then try again.' }
      } else if (!was?.failed || m.result?.status === 'linked') st.sources[m.network] = m.result ? { status: m.result.status, available: m.result.available } : { error: 'Waffles isn’t answering. Try again in a moment.', available: false }
    } else if (m.type === 'ai') {
      for (const [id] of AIS) if (!st.ai[id]?.busy || st.ai[id].busy === 'look' || id === m.app) {
        const a = m.apps?.find((x) => x.app === id)
        if (a) st.ai[id] = { ...a, fresh: a.connected && (m.app === id || !!st.ai[id]?.fresh) }
        else if (!m.app || m.app === id) st.ai[id] = { error: m.error || 'That didn’t connect. Try again.' }
      }
    } else if (m.type === 'failed') { st.failed = m.message }
    draw()
  }

  root.addEventListener('click', (e) => {
    const b = e.target.closest('button')
    if (!b || b.disabled) return
    const d = b.dataset
    if (d.continue) { b.disabled = true; st.failed = null; return send({ op: 'continue', share: !!st.share }) }
    if (d.open) return send({ op: 'open', page: d.open })
    if (d.page) return go(d.page)
    if (d.done) return send({ op: 'done' })
    if (d.switch === 'share') st.share = !st.share
    else if (d.switch === 'overlay') { st.overlay = { ...st.overlay, on: !st.overlay.on }; send({ op: 'overlay', on: st.overlay.on }) }
    else if (d.switch) {
      const id = d.switch.slice('overlay:'.length), on = st.overlay.apps?.[id] === false
      st.overlay = { ...st.overlay, apps: { ...st.overlay.apps, [id]: on } }
      send({ op: 'overlay', app: id, on })
    } else if (d.source) { st.sources[d.source] = { busy: 'link' }; send({ op: 'source', network: d.source, link: true }) }
    else if (d.look) { st.sources[d.look] = { busy: 'look' }; send({ op: 'source', network: d.look, link: false }) }
    else if (d.ai) { st.ai[d.ai] = { busy: 'link' }; send({ op: 'ai', app: d.ai }) }
    else if (d.lookAi) { st.ai[d.lookAi] = { busy: 'look' }; send({ op: 'ai' }) }
    draw()
  })
  // Back from installing or signing in to something: look again.
  win.addEventListener('focus', () => { if (st.page === 'apps') look(); if (st.page === 'ai') send({ op: 'ai' }) })
  send({ op: 'hello' })
  return st
}
