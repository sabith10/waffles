// What the desktop app offers inside its own window: the update button and the
// settings people reach for, so they needn't find the menu-bar icon.
//
// The app talks to the page two ways, and only its own window has either:
//   app → page   window.wafflesDesktop(state), whenever something changes
//   page → app   the script message handler named "desktop" (Mac), or WebView2's postMessage (Windows):
//                {op: 'hello'}                 send me the state
//                {op: 'set', id, on}           a switch
//                {op: 'do', id}                a button (install, check, pause, resume, connect, permissions)
//                {op: 'picture', id, name, data}  a PNG to copy or save (wrapped.js).
// The same page elsewhere (Claude's panel, a browser) has no handler: nothing is drawn.
//
// state: { version, build, update: { phase, version?, message?, updated? },
//          paused?, switches: [{ id, label, note?, on, sub?, soon? }], buttons: [{ id, label }] }
//   soon: this computer's app can't do it yet; its row says so and has no switch
//   phase: idle | checking | current | downloading | ready | failed
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])

export function connectDesktop(win, onChange) {
  const host = win.webkit?.messageHandlers?.desktop ?? win.chrome?.webview
  const d = { state: null, set: (id, on) => host?.postMessage({ op: 'set', id, on }), do: (id) => host?.postMessage({ op: 'do', id }) }
  if (!host) return d
  win.wafflesDesktop = (state) => { d.state = state; onChange(state) }
  host.postMessage({ op: 'hello' })
  return d
}

// The bar over the chat list: only when there is an update to press.
export function updateBarHTML(state) {
  const u = state?.update
  if (u?.phase === 'ready') return `<span class="ub-t"><b>Update ready</b><small>Takes a few seconds</small></span><button class="btn-dark" data-desktop="install">Restart to update</button>`
  return ''
}

function updateLine(u = {}) {
  switch (u.phase) {
    case 'checking': return 'Looking for updates…'
    case 'downloading': return `Downloading Waffles ${u.version}…`
    case 'ready': return `Waffles ${u.version} is ready`
    case 'failed': return u.message || 'Couldn’t look for updates.'
    case 'current': return 'Up to date'
    default: return u.updated || ''
  }
}

export function settingsHTML(state) {
  const u = state.update || {}
  const busy = u.phase === 'checking' || u.phase === 'downloading'
  const line = updateLine(u)
  const sw = (s) => s.soon ? `<div class="ds-row ds-soon${s.sub ? ' ds-sub' : ''}"><span class="mn-b"><b>${esc(s.label)}</b></span><small>${esc(s.soon)}</small></div>` : `<button class="ds-row${s.sub ? ' ds-sub' : ''}" role="switch" aria-checked="${!!s.on}" data-desktop-set="${esc(s.id)}" data-on="${s.on ? '' : '1'}"><span class="mn-b"><b>${esc(s.label)}</b>${s.note ? `<small>${esc(s.note)}</small>` : ''}</span><i class="ds-sw" aria-hidden="true"></i></button>`
  return `<div class="mn-k">Settings</div>
    ${(state.switches || []).map(sw).join('')}
    ${(state.buttons || []).map((b, i) => `<button class="ds-row${i ? '' : ' ds-first'}" data-desktop="${esc(b.id)}"><span class="mn-b"><b>${esc(b.label)}</b></span></button>`).join('')}
    <div class="ds-up"><span class="mn-b"><b>Waffles ${esc(state.version)}</b><small>Build ${esc(state.build)}</small>${line ? `<small role="status">${esc(line)}</small>` : ''}</span>${u.phase === 'ready'
      ? '<button class="btn-dark" data-desktop="install">Restart to update</button>'
      : `<button class="btn-line" data-desktop="check" ${busy ? 'disabled' : ''}>Check for updates</button>`}</div>`
}
