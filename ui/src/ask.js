// The Ask tab: the person asks an AI of theirs about their chats, in place
// of the conversation. Only in the Waffles window (the local node): inside
// Claude or ChatGPT the person is already talking to one.
// The node (node/src/ask) runs the AI; this draws it.
import { chibi } from '../../shared/chibi.js'
import { I } from './icons.js'

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
const MARK = { claude: 'claude', chatgpt: 'codex', opencode: 'opencode' }
const IDEAS = ['What did I miss today?', 'Who is waiting for a reply from me?', 'What plans have I made for this week?']

// The little formatting the AI is asked to keep to. Escaped first, so nothing it (or a message it quotes) says is markup.
export function answerHTML(text) {
  const inline = (s) => esc(s).replace(/`([^`\n]+)`/g, '<code>$1</code>').replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>')
  const out = []
  let list = null
  let para = []
  const flush = () => { if (para.length) out.push(`<p>${para.join('<br>')}</p>`); para = []; if (list) out.push(`<${list.t}>${list.items.map((i) => `<li>${i}</li>`).join('')}</${list.t}>`); list = null }
  for (const line of String(text || '').split('\n')) {
    const li = line.match(/^\s*(?:([-*•])|\d+[.)])\s+(.*)$/)
    const h = line.match(/^#{1,6}\s+(.*)$/)
    if (li) {
      const t = li[1] ? 'ul' : 'ol'
      if (para.length || (list && list.t !== t)) flush()
      ;(list ||= { t, items: [] }).items.push(inline(li[2]))
    } else if (h) { flush(); out.push(`<p><b>${inline(h[1])}</b></p>`) } else if (!line.trim()) flush()
    else { if (list) flush(); para.push(inline(line)) }
  }
  flush()
  return out.join('')
}

export function mountAsk(root, conn, { openChat, onOpen }) {
  const el = root.querySelector('.ask')
  const can = conn.kind === 'local' || conn.askDemo
  const read = (k) => { try { return localStorage.getItem(k) || '' } catch { return '' } }
  const keep = (k, v) => { try { localStorage.setItem(k, v) } catch {} }
  const s = { open: false, engines: null, messages: [], engine: read('ask.engine'), error: '', checking: false, setup: false }

  const engine = () => s.engines?.find((e) => e.id === s.engine)
  const model = () => { const e = engine(); const m = read(`ask.model.${s.engine}`); return e?.models.some((x) => x.id === m) ? m : e?.models.some((x) => x.id === '') ? '' : null }
  const running = () => s.messages.at(-1)?.state === 'running'
  const nameOf = (id) => s.engines?.find((e) => e.id === id)?.name || 'AI'

  async function load(again = false) {
    s.checking = true; s.error = ''; draw()
    try {
      const r = await conn.call('ask', { op: 'status', again })
      s.engines = r.engines; s.messages = r.messages
      if (engine()?.state !== 'ready' && !s.messages.length) s.engine = (s.engines.find((e) => e.state === 'ready') || s.engines.find((e) => e.id === s.engine) || s.engines[0]).id
    } catch (e) { s.error = e.message }
    s.checking = false
    draw()
  }

  function setupHTML(e) {
    if (!e) return ''
    const head = `<h2>${e.state === 'missing' ? `Set up ${esc(e.name)}` : e.state === 'signin' ? `Connect ${esc(e.name)}` : `${esc(e.name)} needs an update`}</h2><p>${esc(e.says)}</p>`
    const again = `<button class="btn-line" data-ask="check" ${s.checking ? 'disabled' : ''}>${s.checking ? 'Checking…' : 'Check again'}</button>`
    if (e.state === 'missing') return `<div class="ask-setup">${head}<p>Paste this into ${/irm /.test(e.install) || navigator.userAgent.includes('Windows') ? 'PowerShell' : 'Terminal'}, then check again.</p><span class="invite-url"><code>${esc(e.install)}</code><button class="btn-dark" data-copy="${esc(e.install)}">Copy</button></span>${again}</div>`
    return `<div class="ask-setup">${head}<div class="ask-row">${e.state === 'signin' ? '<button class="btn-dark" data-ask="signin">Sign in</button>' : ''}${again}</div>${s.setup ? '<p class="dim">Finish signing in in the window that opened, then check again.</p>' : ''}</div>`
  }
  function messageHTML(m) {
    if (m.role === 'user') return `<div class="ask-q"><p>${esc(m.text)}</p></div>`
    const live = m.state === 'running'
    const step = m.steps?.at(-1)
    const steps = live && step ? `<p class="ask-step">${esc(step)}<span class="ell"><i></i><i></i><i></i></span></p>`
      : live && !m.text ? `<p class="ask-step">Thinking<span class="ell"><i></i><i></i><i></i></span></p>`
        : m.steps?.length ? `<details class="ask-steps"><summary>${m.steps.length === 1 ? esc(m.steps[0]) : `${m.steps.length} steps`}</summary>${m.steps.map((x) => `<span>${esc(x)}</span>`).join('')}</details>` : ''
    const drafts = (m.drafts || []).map((d) => `<div class="ask-draft"><small>Draft to ${esc(d.title)}</small><p>${esc(d.text)}</p><button class="btn-dark" data-ask-chat="${esc(d.chat)}">Review in chat</button></div>`).join('')
    const end = m.state === 'failed' ? `<p class="ask-err" role="alert">${esc(m.error || 'That didn’t work. Try again.')}</p>` : m.state === 'stopped' ? '<p class="ask-step">Stopped</p>' : ''
    const copy = m.state === 'done' && m.text ? `<button class="btn-text" data-copy="${esc(m.text)}">Copy</button>` : ''
    return `<div class="ask-a"><span class="ask-who">${chibi(MARK[m.engine], { state: live ? 'reading' : 'idle', size: 18 })}<b>${esc(nameOf(m.engine))}</b></span>${steps}<div class="ask-text">${answerHTML(m.text)}</div>${drafts}${end}${copy}</div>`
  }

  function draw() {
    root.classList.toggle('asking', s.open)
    el.hidden = !s.open
    for (const t of root.querySelectorAll('.tabs [data-tab]')) t.setAttribute('aria-pressed', String((t.dataset.tab === 'ask') === s.open))
    if (!s.open) return
    const e = engine()
    const head = el.querySelector('.ask-h')
    // The pickers keep their focus: they are redrawn only when what they show changes.
    const pick = JSON.stringify([s.engines, s.engine, model(), running(), !!s.messages.length])
    if (head.dataset.for !== pick) {
      head.dataset.for = pick
      const f = document.activeElement?.dataset?.askPick
      const opts = (list, cur) => list.map((x) => `<option value="${esc(x.id)}" ${x.id === cur ? 'selected' : ''}>${esc(x.name)}</option>`).join('')
      head.innerHTML = `<button class="ib back" data-ask="close" title="All chats" aria-label="All chats">${I.back}</button><b class="ask-t">Ask</b>
        ${s.engines ? `<select data-ask-pick="engine" aria-label="AI" ${running() ? 'disabled' : ''}>${opts(s.engines, s.engine)}</select>` : ''}
        ${e?.state === 'ready' && (e.models.length > 1 || model() === null) ? `<select data-ask-pick="model" aria-label="Model" ${running() ? 'disabled' : ''}>${model() === null ? '<option value="" disabled selected>Choose a model</option>' : ''}${opts(e.models, model())}</select>` : ''}
        ${s.messages.length ? '<button class="btn-text" data-ask="clear">New chat</button>' : ''}`
      if (f) head.querySelector(`[data-ask-pick="${f}"]`)?.focus()
    }
    const body = el.querySelector('.ask-b')
    const atEnd = body.scrollHeight - body.scrollTop - body.clientHeight < 60
    const ready = e?.state === 'ready'
    const intro = !s.engines ? (s.error ? `<div class="ask-setup"><p class="ask-err" role="alert">${esc(s.error)}</p><button class="btn-line" data-ask="check">Try again</button></div>` : '<p class="empty">Looking for your AI apps…</p>')
      : !ready ? setupHTML(e)
        : s.messages.length ? '' : `<div class="ask-setup"><h2>Ask about your chats</h2><p>${esc(e.says)}</p><div class="ask-ideas">${IDEAS.map((q) => `<button class="btn-line" data-ask-idea="${esc(q)}">${esc(q)}</button>`).join('')}</div></div>`
    body.innerHTML = `<div class="ask-in">${s.messages.map(messageHTML).join('')}${intro}${s.engines && s.error ? `<p class="ask-err" role="alert">${esc(s.error)}</p>` : ''}</div>`
    if (atEnd || s.jump) body.scrollTop = body.scrollHeight
    s.jump = false
    const go = el.querySelector('.send')
    go.innerHTML = running() ? '<i class="ask-stop" aria-hidden="true"></i>' : I.send
    go.title = running() ? 'Stop' : 'Ask'
    go.setAttribute('aria-label', go.title)
    el.querySelector('.composer').hidden = !ready && !running()
  }

  async function send(text) {
    text = text.trim()
    if (!text || running()) return
    if (model() === null) { s.error = 'Choose a model at the top first.'; return draw() }
    const box = el.querySelector('textarea')
    s.error = ''
    try {
      const r = await conn.call('ask', { op: 'send', engine: s.engine, model: model(), text })
      s.messages = r.messages; s.jump = true
      box.value = ''; box.style.height = ''
    } catch (e) { s.error = e.message; s.jump = true }
    draw()
  }

  function setOpen(on) {
    if (!can || s.open === on) return
    s.open = on
    if (on) { onOpen?.(); s.jump = true; if (!s.engines) load(); else { draw(); conn.call('ask', { op: 'messages' }).then((r) => { s.messages = r.messages; draw() }, () => {}) } } else draw()
    if (on && matchMedia('(hover: hover)').matches) el.querySelector('textarea').focus({ preventScroll: true })
  }

  root.querySelector('.tabs').hidden = !can
  conn.subscribe((_state, ev) => {
    if (ev?.type !== 'ask') return
    const i = s.messages.findIndex((m) => m.id === ev.message.id)
    if (i >= 0) { s.messages[i] = ev.message; draw() }
  })
  // The app was away (the node restarted, the computer slept): the conversation as it is now.
  conn.subscribe((_state, ev) => { if (ev?.type === 'snapshot' && s.open && s.engines) conn.call('ask', { op: 'messages' }).then((r) => { s.messages = r.messages; draw() }, () => {}) })

  const box = el.querySelector('textarea')
  el.querySelector('form').addEventListener('submit', (e) => { e.preventDefault(); running() ? conn.call('ask', { op: 'stop' }).catch(() => {}) : send(box.value) })
  box.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(box.value) } })
  box.addEventListener('input', () => { box.style.height = 'auto'; box.style.height = `${Math.min(box.scrollHeight, 120)}px` })
  el.addEventListener('change', (e) => {
    const k = e.target.dataset.askPick
    if (k === 'engine') { s.engine = e.target.value; s.setup = false; keep('ask.engine', s.engine) }
    if (k === 'model') keep(`ask.model.${s.engine}`, e.target.value)
    if (k) { s.error = ''; draw() }
  })
  root.addEventListener('click', (e) => {
    const d = e.target.closest('button')?.dataset
    if (!d) return
    if (d.tab) return setOpen(d.tab === 'ask')
    if (d.askIdea) return send(d.askIdea)
    if (d.askChat) { setOpen(false); return openChat(d.askChat) }
    if (d.ask === 'close') return setOpen(false)
    if (d.ask === 'check') { s.setup = false; return load(true) }
    if (d.ask === 'clear') return conn.call('ask', { op: 'clear' }).then((r) => { s.messages = r.messages; s.error = ''; draw(); box.focus() }, (x) => { s.error = x.message; draw() })
    if (d.ask === 'signin') return conn.call('ask', { op: 'sign_in', engine: s.engine }).then(() => { s.setup = true; draw() }, (x) => { s.error = x.message; draw() })
  })
  draw()
  return { setOpen, get open() { return s.open } }
}

export const ASK_TABS = '<div class="tabs" role="toolbar" aria-label="Waffles" hidden><button data-tab="chats" aria-pressed="true">Chats</button><button data-tab="ask" aria-pressed="false">Ask</button></div>'
export const ASK_SKELETON = `<section class="ask" aria-label="Ask" hidden>
  <header class="ask-h"></header>
  <div class="ask-b"></div>
  <div class="foot"><form class="composer" autocomplete="off"><textarea rows="1" placeholder="Ask about your chats" aria-label="Ask about your chats"></textarea><button type="submit" class="send"></button></form></div>
</section>`
