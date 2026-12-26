// The Waffles sidebar: people text people; your agent shows up only as a
// chibi mark under a message it's handling. One render path for every host;
// the layout (compact card, panel, fullscreen) follows the space we're given.
import { grouped } from './grouped.js'
import { helpers } from '../../shared/shapes.js'
import { chibi } from '../../shared/chibi.js'
import { NETWORKS, netGlyph, I } from './icons.js'
import { WORDMARK } from './brand.js'
import { bridgeUnavailable, probeBridge } from './bridge-gate.js'
import { MORE_SOURCES, sourceRow, machineWord, onLinux } from './sources.js'
import { assistsUnder, loadChat, reduce } from './store.js'
import { photoIn, photoLoader } from './photos.js'
import { chatsPicker } from './chats-picker.js'
import { connectDesktop, settingsHTML, updateBarHTML } from './desktop.js'
import { mountWrapped } from './wrapped.js'
import { ASK_SKELETON, ASK_TABS, mountAsk } from './ask.js'

const params = new URLSearchParams(location.search)
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
const NAMES = { claude: 'Claude', chatgpt: 'ChatGPT', codex: 'Codex', opencode: 'opencode', pi: 'pi', mobile: 'Waffles' }
const ACTIVE = ['reading', 'talking', 'working', 'waiting']
const CHIBI_STATE = { reading: 'reading', waiting: 'idle', talking: 'talking', working: 'idle', ready: 'ready', done: 'done', dismissed: 'done' }

// Product variants still being compared (the A/B page). Read from the URL,
// and changeable at runtime by the page that frames this one:
//   ?filter=select|chips   the provider filter: a select in the header, or a row of chips under it
//   ?cues=quiet|two|full   agent steps under a message: one line, the last two, or all of them
// The shipping default is chips (picked on the A/B page) / two.
export const VARIANTS = { filter: ['chips', 'select'], cues: ['two', 'quiet', 'full'] }
export function readVariants(p = params, base = {}) {
  const v = { filter: 'chips', cues: 'two', ...base }
  for (const k of Object.keys(VARIANTS)) if (VARIANTS[k].includes(p.get?.(k) ?? p[k])) v[k] = p.get?.(k) ?? p[k]
  return v
}

export function mount(root, conn) {
  let S = conn.state
  const ui = {
    cur: params.get('chat') || null, // open chat
    view: params.get('chat') || params.get('view') === 'chat' ? 'chat' : 'list', // panel navigation
    expanded: params.get('expand') === '1', // compact card opened a chat in place
    query: '',
    searching: false,
    provider: '',
    replyTo: null,
    observe: null, // assist id shown in "what it did"
    observeFollow: params.get('observe') === '1',
    menu: params.get('menu') === '1' ? '1' : false,
    canBridge: false, // can this host link WhatsApp/Slack? (bridge-gate.js; hidden until known)
    link: null, // { network, phase: 'loading'|'qr'|'linked'|'error', qr, error, expiresAt }
    notice: null,
    firstPaint: true,
    digest: { items: [], open: false }, // what the always-on agent picked up (node `digest`)
    variant: readVariants(), // see VARIANTS
    cueOpen: new Set(), // quiet cues the person opened
  }
  const seen = new Set()
  const settledAt = {}

  // ───────────── who's who ─────────────
  const ME = () => S.me
  const HOST = () => conn.host.agent || 'claude'
  const HOST_NAME = () => NAMES[HOST()] || 'Claude'
  const markOf = (h) => (h === 'chatgpt' ? 'codex' : h || markOf(HOST()))
  const agentLabel = (h) => (!h || markOf(h) === markOf(HOST()) ? HOST_NAME() : NAMES[h] || S.harnesses?.[h]?.name || h)
  const mark = (h, o) => chibi(markOf(h), o)
  const chat = (id = ui.cur) => S.chats.find((c) => c.id === id)
  const title = (c) => helpers.chatTitle(S, c)
  const other = (c) => helpers.otherPerson(S, c)
  const sees = (c) => !!c?.sees?.[ME()]
  const net = (c) => (c && c.transport && c.transport !== 'waffles' ? c.transport : null)
  const netName = (n) => NETWORKS[n]?.name || S.bridges?.[n]?.name || n
  const chatOpen = (id) => ui.cur === id && (layout() === 'full' || ui.view === 'chat' || ui.expanded)
  const unread = (c) => (chatOpen(c.id) ? 0 : c.unread?.[ME()] || 0)
  // What counts toward "N unread": not muted or archived chats (they keep their own badge), and a chat
  // only marked unread adds no messages (node/src/unread.ts has the rule).
  const totalOf = (c) => (c.archived || c.muted || c.markedUnread ? 0 : unread(c))
  const pending = (c) => (sees(c) ? helpers.pending(S, c.id).filter((a) => a.proposal) : [])
  const lastTs = (c) => helpers.lastMessage(S, c.id)?.ts || 0
  const ordered = () => [...S.chats].sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || lastTs(b) - lastTs(a))
  // A list from an RPC that may answer with a bare array or an object around one.
  const asList = (r) => (Array.isArray(r) ? r : Array.isArray(r?.contacts) ? r.contacts : Array.isArray(r?.items) ? r.items : [])
  // How many chat rows the list draws before "Show more": an account can hold hundreds.
  const LIST_PAGE = 60
  // Which computer this is, in words: 'Mac' in the Mac app's web view, else 'computer' (Windows, Linux).
  const MAC = machineWord()
  const THIS = `this ${MAC}`
  const count = (n) => Number(n || 0).toLocaleString()
  // Which groups come in (groups.js): a step of its own, or a list in the + menu.
  const gp = chatsPicker({ conn, getS: () => S, esc, when: (ts) => timeLabel(ts), flash: (m) => flash(m), note: (n) => bridgeNote(n), rerender: () => renderAll() })
  // The full step lives in the dialog; the inline list in the menu.
  const gpFull = () => !!gp.open
  // A personal source (the bridge says: WhatsApp, Discord, iMessage) shows what is coming in as it connects; a professional one connects silently.
  function afterLinked(network, account) {
    if (S.bridges?.[network]?.chats?.source === 'personal') {
      ui.link = null
      gp.openFor(network, { connecting: true })
      return true
    }
    ui.link = { network, phase: 'linked', account }
    return false
  }
  // What a linked bridge wants the person to know: history still coming in,
  // or nothing arriving (the WhatsApp app isn't open on the Mac), or an error.
  function bridgeNote(n) {
    const b = S.bridges?.[n]
    if (!b || b.status !== 'linked') return ''
    // WhatsApp's first import is all of it (a big account is ~190,000 messages): say what is happening.
    if (b.importing && n === 'whatsapp') return `Bringing in all your WhatsApp history, newest chats first: ${count(b.importing.done)} of ${count(b.importing.total)} messages. Use Waffles meanwhile; it carries on by itself.`
    if (b.importing) return `Bringing in your ${netName(n)} history: ${count(b.importing.done)} of ${count(b.importing.total)} ${n === 'slack' ? 'conversations' : n === 'telegram' ? 'chats' : 'messages'}`
    return b.stalled?.message || b.error?.message || ''
  }
  // People you can message on Waffles: not you, not someone who only exists
  // on a bridge (WhatsApp, Slack…), and (for the menu) no DM with them yet.
  const isBridged = (u) => !!(u?.bridge || u?.status === 'bridged')
  const dmWith = (id) => S.chats.find((c) => c.kind === 'dm' && (c.transport || 'waffles') === 'waffles' && !c.draft && c.members.includes(id))
  const people = ({ all = false } = {}) => Object.values(S.users || {})
    .filter((u) => u?.id && u.id !== ME() && !isBridged(u) && (all || !dmWith(u.id)))
    .sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')))
  const agentOf = (u) => NAMES[u?.harness || u?.agent] || S.harnesses?.[u?.harness || u?.agent]?.name || 'agent'
  // What a mark under a message means, for its tooltip and screen readers.
  const markTip = (a) => {
    const who = agentLabel(a.agents?.[0]?.harness)
    if (a.state === 'ready') return `${who} has something ready for you. Tap to see what it did`
    if (a.state === 'dismissed') return `You chose Not now on ${who}’s suggestion. Tap to see what it did`
    if (a.state === 'done') return `${who} helped with this message. Tap to see what it did`
    return `${who} is handling this message. Tap to see what it’s doing`
  }
  const lineOf = (a) => (a.state === 'dismissed' ? 'You chose Not now' : a.state === 'reading' ? `${agentLabel(a.agents?.[0]?.harness)} is reading` : a.line || '')
  const peerAgent = (a) => {
    const p = a.agents?.[1]
    return p ? `${S.users[p.owner]?.name || 'Their'}’s ${NAMES[p.harness] || 'agent'}` : ''
  }

  // ───────────── layout ─────────────
  function layout() {
    const forced = params.get('layout')
    if (forced) return forced === 'inline' ? (ui.expanded ? 'panel' : 'compact') : forced
    const mode = conn.host.displayMode
    const w = window.innerWidth
    const h = window.innerHeight
    if (mode === 'inline') return ui.expanded ? 'panel' : 'compact'
    if (mode) return w >= 760 ? 'full' : 'panel'
    if (h < 500 && !ui.expanded) return 'compact'
    return w >= 760 ? 'full' : 'panel'
  }

  // Room for what the host draws over us. Phone apps (Claude on Android,
  // iOS) float a close button and title at the top and their own composer at
  // the bottom over a fullscreen app; they should report it as safeAreaInsets.
  // If a phone host reports nothing, leave room for those controls anyway.
  const PHONE_CHROME = { top: 120, bottom: 145 }
  function applyInsets() {
    const de = document.documentElement
    const sa = conn.host.safeAreaInsets || {}
    const phone = conn.host.platform === 'mobile' || matchMedia('(pointer: coarse)').matches
    const overlaid = conn.kind === 'mcp-app' && conn.host.displayMode === 'fullscreen' && phone
    const told = (sa.top || 0) + (sa.bottom || 0) > 0
    const top = told ? sa.top || 0 : overlaid ? PHONE_CHROME.top : 0
    const bottom = told ? sa.bottom || 0 : overlaid ? PHONE_CHROME.bottom : 0
    de.style.setProperty('--sa-t', `${top}px`)
    de.style.setProperty('--sa-b', `${bottom}px`)
    de.style.setProperty('--sa-l', `${sa.left || 0}px`)
    de.style.setProperty('--sa-r', `${sa.right || 0}px`)
  }

  function applyTheme() {
    applyInsets()
    const de = document.documentElement
    // Waffles is light only, in every host.
    de.dataset.theme = 'light'
    de.style.colorScheme = 'light'
    de.dataset.flavor = 'waffles'
    de.dataset.host = conn.kind
    if (conn.host.hostVars) de.dataset.hostvars = '1'
  }

  // ───────────── bits ─────────────
  function av(u, size = 36) {
    if (!u) return `<span class="av" style="--s:${size}px;--c:#888">?</span>`
    const initials = String(u.name || '?').split(/\s+/).map((w) => w[0]).join('').slice(0, 2)
    return `<span class="av" style="--s:${size}px;--c:${esc(u.color || '#8A8880')}">${esc(initials)}</span>`
  }
  function chatAv(c, size = 36) {
    if (c.kind === 'group') {
      const [a, b] = c.members.filter((id) => id !== ME()).map((id) => S.users[id])
      return `<span class="av-pair" style="--s:${size}px">${av(a, Math.round(size * 0.68))}${av(b, Math.round(size * 0.68))}</span>`
    }
    return av(other(c), size)
  }
  const chip = (n, label = netName(n)) => (n ? `<span class="net net-${esc(n)}" title="On ${esc(netName(n))}">${netGlyph(n, 13)}<span>${esc(label)}</span></span>` : '')
  function preview(c) {
    const m = helpers.lastMessage(S, c.id)
    if (!m) return ''
    if (m.kind === 'system') return esc(m.text)
    const who = m.from === ME() ? 'You: ' : c.kind === 'group' ? `${S.users[m.from]?.name || ''}: ` : ''
    return `${esc(who)}${esc(m.deleted ? 'Message deleted' : m.text || m.attachment?.title || '')}`
  }
  function timeLabel(ts) {
    if (!ts) return ''
    const d = new Date(ts)
    const days = Math.round((new Date(new Date().toDateString()) - new Date(d.toDateString())) / 86400000)
    if (days === 0) return helpers.time(ts)
    if (days === 1) return 'Yesterday'
    if (days < 7) return d.toLocaleDateString(undefined, { weekday: 'short' })
    return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' })
  }

  // ───────────── chat list ─────────────
  // As WhatsApp shows it: the number (999+ past that), a dot for "marked as unread", grey when muted.
  const unreadBadge = (c, n) => `<em class="un${c.muted ? ' mu' : ''}${c.markedUnread ? ' dot' : ''}"${c.markedUnread ? ' aria-label="Marked as unread"' : ''}>${c.markedUnread ? '' : n > 999 ? '999+' : n}</em>`
  function rowHTML(c, { compact = false } = {}) {
    const n = unread(c)
    const p = pending(c)[0]
    const busy = sees(c) && helpers.busy(S, c.id)[0]
    const on = c.id === ui.cur && layout() === 'full'
    const nm = c.kind === 'group' ? c.title : title(c)
    return `<button class="li ${on ? 'on' : ''} ${n ? 'has-un' : ''}" data-chat="${esc(c.id)}">
      ${chatAv(c, compact ? 34 : 40)}
      <span class="li-main">
        <span class="li-top"><b class="li-n">${esc(nm)}</b>${chip(net(c) || 'waffles')}${c.pinned && !compact ? `<span class="pin" title="Pinned">${I.pin}</span>` : ''}<time>${timeLabel(lastTs(c))}</time></span>
        <span class="li-sub"><span class="li-pv">${preview(c)}</span>${p ? `<span class="li-cb" title="${esc(HOST_NAME())} has something ready for you" aria-label="${esc(HOST_NAME())} has something ready for you" role="img">${mark(p.agents?.[0]?.harness, { state: 'ready', size: 16 })}</span>` : busy ? `<span class="li-cb" title="${esc(HOST_NAME())} is handling a message here" aria-label="${esc(HOST_NAME())} is handling a message here" role="img">${mark(busy.agents?.[0]?.harness, { state: CHIBI_STATE[busy.state], size: 16 })}</span>` : ''}${n ? unreadBadge(c, n) : ''}</span>
      </span>
    </button>`
  }
  function personRow(u, sub = 'Start a chat') {
    return `<button class="li person" data-dm="${esc(u.id)}">${av(u, 40)}<span class="li-main"><span class="li-top"><b class="li-n">${esc(u.name || u.email || 'Someone')}</b></span><span class="li-sub"><span class="li-pv">${esc(sub)}</span></span></span><span class="li-go">${I.chev}</span></button>`
  }
  // Seed from the chats people already have: the invite, ready to send on WhatsApp.
  const waLink = (url) => `https://wa.me/?text=${encodeURIComponent(`Join me on Waffles, so our AIs can talk too: ${url}`)}`
  function inviteHTML() {
    const v = ui.invite
    if (!v) return `<button class="btn-ghost invite-btn" data-invite="1">${I.link}<span>Invite someone to Waffles</span></button>`
    if (v.phase === 'choose') return `<div class="invite-box"><span class="dim">How do you know them? This is what your AIs will share, both ways.</span><div class="pc-tiers">${TIER_COPY.map(([t, name, , line, who]) => `<button class="pc-t" data-invite-tier="${t}"><b>${name}</b><small>${who}. ${line}</small></button>`).join('')}</div></div>`
    if (v.phase === 'loading') return `<p class="invite-box dim">Making a link<span class="ell"><i></i><i></i><i></i></span></p>`
    if (v.phase === 'ready') return `<div class="invite-box"><span class="dim">Send them this link. You’ll be on each other’s list as <b>${esc((TIER_COPY.find(([t]) => t === v.tier) || [])[1] || 'Team')}</b>, and they’ll see that before they accept.</span><span class="invite-url"><code>${esc(v.url)}</code><button class="btn-dark" data-copy="${esc(v.url)}">Copy</button></span><button class="btn-dark wa-btn" data-url="${esc(waLink(v.url))}">Send on WhatsApp</button></div>`
    return `<p class="invite-box dim">Run <code>waffles invite team</code> (or close, group, acquaintance) in Terminal to get a link to send someone.</p>`
  }
  // The always-on agent's digest: one quiet line above the chats, opened on a tap. Never a notification.
  let digestAt = 0
  let digestLater = 0
  function loadDigest(force = false) {
    if (!force && Date.now() - digestAt < 3000) return
    digestAt = Date.now()
    conn.call('digest').then((r) => { ui.digest.items = Array.isArray(r?.items) ? r.items : []; renderList() }).catch(() => {})
  }
  function digestHTML() {
    const items = ui.digest.items
    if (!items.length) return ''
    const head = `<button class="dg-head" data-digest="1" aria-expanded="${ui.digest.open}">${mark(HOST(), { state: 'idle', size: 13 })}<span>Your agent picked up ${items.length === 1 ? 'one thing' : `${items.length} things`}</span>${I.chev}</button>`
    if (!ui.digest.open) return `<div class="digest">${head}</div>`
    const rows = items.map((d) => `<li><p>${esc(d.text)}</p>${d.why ? `<small>${esc(d.why)}</small>` : ''}<time>${helpers.ago ? esc(helpers.ago(d.at)) : ''}</time></li>`).join('')
    return `<div class="digest open">${head}<ol class="dg-list">${rows}</ol><div class="dg-foot"><span>From other people's agents, within what you share with each. Only you see this.</span><button class="btn-text" data-digest-seen="1">Mark read</button></div></div>`
  }

  function renderList() {
    const q = ui.query.toLowerCase().trim()
    const chats = ordered()
    const transport = (c) => net(c) || 'waffles'
    const providers = [...new Set(chats.map(transport))].sort((a, b) => netName(a).localeCompare(netName(b)))
    if (!providers.includes(ui.provider) || providers.length < 2) ui.provider = ''
    const picker = $('.provider')
    const pickerWrap = $('.provider-w')
    const chipsEl = $('.prov-chips')
    pickerWrap.hidden = providers.length < 2 || ui.variant.filter !== 'select'
    chipsEl.hidden = !providers.length || ui.variant.filter !== 'chips'
    const options = '<option value="">All</option>' + providers.map(n => `<option value="${esc(n)}">${esc(netName(n))}</option>`).join('')
    if (picker.innerHTML !== options) picker.innerHTML = options
    if (picker.value !== ui.provider) picker.value = ui.provider
    // Variant B: one row of chips that scrolls sideways, never wraps.
    const chipHTML = (n, label) => `<button class="pchip ${n ? `net-ink-${esc(n)}` : ''}" data-prov="${esc(n)}" aria-pressed="${providers.length === 1 || ui.provider === n}">${n ? netGlyph(n, 16) : ''}<span>${esc(label)}</span></button>`
    // Redrawn only when the providers change, so focus and the scroll position stay put.
    const key = [ui.canBridge, ...providers].join(',')
    if (chipsEl.dataset.key !== key) {
      chipsEl.dataset.key = key
      const add = ui.canBridge ? `<button class="pchip pchip-add" data-menu="providers" title="Add provider" aria-label="Add provider">${I.plus}</button>` : ''
      chipsEl.innerHTML = (providers.length > 1 ? chipHTML('', 'All') : '') + providers.map((n) => chipHTML(n)).join('') + add
    } else {
      // A lone provider represents all chats, so a second source appears unfiltered.
      for (const el of chipsEl.querySelectorAll('[data-prov]')) el.setAttribute('aria-pressed', String(providers.length === 1 || el.dataset.prov === ui.provider))
    }
    const scoped = ui.provider ? chats.filter(c => transport(c) === ui.provider) : chats
    const all = scoped.filter((c) => !q || `${title(c)} ${c.title || ''} ${netName(transport(c))}`.toLowerCase().includes(q))
    // Chats archived in WhatsApp stay out of the way, as they do there, unless searched for or asked for.
    const archived = q ? [] : all.filter((c) => c.archived && c.id !== ui.cur)
    const rows = q || ui.showArchived ? all : all.filter((c) => !c.archived || c.id === ui.cur)
    const cap = q ? 200 : ui.listCap || LIST_PAGE
    const note = q ? '' : (ui.provider ? [ui.provider] : ['whatsapp', 'slack', 'teams', 'email', 'discord', 'imessage', 'telegram']).map(bridgeNote).filter(Boolean)[0]
    let html = (q || ui.provider ? '' : digestHTML()) + (note ? `<div class="rows-k rows-note">${esc(note)}</div>` : '') + rows.slice(0, cap).map((c) => rowHTML(c)).join('')
    if (rows.length > cap) html += `<button class="cp-more" data-more-chats="1">Show more (${count(rows.length - cap)} more chats)</button>`
    if (archived.length) html += `<button class="cp-more" data-archived="1">${ui.showArchived ? 'Hide archived' : `${count(archived.length)} archived`}</button>`
    if (q) {
      // Search covers people too: anyone you could message who has no chat yet.
      const ppl = ui.provider && ui.provider !== 'waffles' ? [] : people().filter((u) => `${u.name || ''} ${u.email || ''} ${u.handle || ''}`.toLowerCase().includes(q))
      if (ppl.length) html += `<div class="rows-k">Start a chat</div>${ppl.map((u) => personRow(u, `Start a chat with ${String(u.name || 'them').split(/\s+/)[0]}`)).join('')}`
      if (!html) html = `<p class="empty">No chats or people match “${esc(ui.query.trim())}”.</p>`
    } else if (!rows.length && !archived.length) {
      html = welcomeHTML()
    }
    $('.rows').innerHTML = html
    const total = scoped.reduce((a, c) => a + totalOf(c), 0)
    $('.l-title').innerHTML = `Chats${total ? `<span class="l-count">${total}</span>` : ''}`
    $('.list').classList.toggle('searching', ui.searching)
  }

  // No chats at all: the next step (someone to say hi to, or an invite link).
  // The same in the inline card as in the panel, so a new account sees it at once.
  function welcomeHTML(max = Infinity) {
    const ppl = people()
    return ppl.length
      ? `<div class="welcome"><p class="wl-t">No chats <em>yet</em></p><p class="wl-s">Say hi to someone you know on Waffles.</p></div>${ppl.slice(0, max).map((u) => personRow(u)).join('')}<div class="wl-inv">${inviteHTML()}</div>`
      : `<div class="welcome"><p class="wl-t">No chats <em>yet</em></p><p class="wl-s">Nobody you know is on Waffles yet. ${ui.canBridge ? 'Invite someone, or bring in your WhatsApp or Slack chats with +.' : 'Invite someone to start.'}</p></div><div class="wl-inv">${inviteHTML()}</div>`
  }

  // ───────────── header ─────────────
  function presence(c) {
    const n = net(c)
    if (n) {
      const o = other(c)
      return `<span class="on-net net-ink-${esc(n)}">on ${esc(netName(n))}</span>${o?.handle && c.kind === 'dm' ? `<span class="dim"> · ${esc(o.handle)}</span>` : ''}`
    }
    if (c.kind === 'group') return `${c.members.length} people`
    const o = other(c)
    if (!o) return ''
    const on = o.status === 'online'
    const h = NAMES[o.harness] || S.harnesses?.[o.harness]?.name
    return `<i class="st ${on ? 'on' : ''}"></i>${on ? (h ? `in ${esc(h)}` : 'online') : h ? `away · works in ${esc(h)}` : 'away'}`
  }
  function renderHead() {
    const c = chat()
    if (!c) return
    const L = layout()
    const back = L === 'panel' ? `<button class="ib back" data-back="1" title="All chats">${I.back}</button>` : ''
    const full = L === 'panel' && ui.expanded && conn.supports('fullscreen') ? `<button class="ib" data-fullscreen="1" title="Open full screen">${I.expand}</button>` : ''
    $('.ch').innerHTML = `${back}
      ${(() => {
        const inner = `${chatAv(c, 34)}<span class="ch-t"><span class="ch-n"><b>${esc(c.kind === 'group' ? c.title : title(c))}</b>${chip(net(c) || 'waffles')}</span><small>${presence(c)}</small></span>`
        const o = c.kind === 'dm' && !net(c) && !c.draft ? other(c) : null
        return o?.id && conn.supports('tiers') ? `<button class="ch-who ch-who-b" data-person="${esc(o.id)}" title="About ${esc(o.name || 'them')}">${inner}</button>` : `<div class="ch-who">${inner}</div>`
      })()}
      ${full}`
  }

  // ───────────── messages ─────────────
  const RBAR = ['👍', '❤️', '😂', '🙌']
  // Beside the bubble, never over its text: a react button (its emoji row
  // opens above it) and reply.
  const hoverBar = (m) => `<div class="hover"><span class="hv-pick"><button class="hv-rx" title="React" aria-label="React">${I.smile}</button><span class="rxpick">${RBAR.map((e) => `<button data-rx="${e}" data-id="${esc(m.id)}" title="React ${e}" aria-label="React ${e}">${e}</button>`).join('')}</span></span><button class="hv-reply" data-reply="${esc(m.id)}" title="Reply" aria-label="Reply">${I.reply}</button></div>`
  function reactions(m) {
    const r = Object.entries(m.reactions || {}).filter(([, who]) => who?.length)
    if (!r.length) return ''
    return `<div class="rxs">${r.map(([e, who]) => `<button class="rx ${who.includes(ME()) ? 'mine' : ''}" data-rx="${esc(e)}" data-id="${esc(m.id)}" title="${esc(who.map((id) => (id === ME() ? 'You' : S.users[id]?.name || 'Someone')).join(', '))}">${esc(e)}${who.length > 1 ? `<span>${who.length}</span>` : ''}</button>`).join('')}</div>`
  }
  function quote(m) {
    if (!m.replyTo) return ''
    const q = (S.messages[m.chatId] || []).find((x) => x.id === m.replyTo)
    if (!q) return ''
    return `<div class="quote"><b>${esc(q.from === ME() ? 'You' : S.users[q.from]?.name)}</b>${esc(q.text || q.attachment?.title || '')}</div>`
  }
  function attachmentHTML(m) {
    const a = m.attachment || {}
    let icon
    if (a.type === 'event') {
      const [d] = String(a.subtitle || '').split(' ')
      icon = `<span class="at-date"><small>${esc(d)}</small><b>${esc((String(a.subtitle).match(/\d{1,2}:\d{2}/) || [''])[0])}</b></span>`
    } else if (a.type === 'file') {
      // A real file (Waffles send_file): a thumbnail for pictures and videos, else its type.
      const th = typeof a.thumb === 'string' && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(a.thumb) ? a.thumb : ''
      icon = th ? `<img class="at-th" src="${th}" alt="">` : `<span class="at-ic file">${esc((String(a.title).split('.').pop() || 'FILE').slice(0, 4).toUpperCase())}</span>`
    } else icon = `<span class="at-ic link">${I.link}</span>`
    const cta = a.type === 'event' ? 'Add to calendar' : a.type === 'file' ? 'Open' : 'Open link'
    const btn = a.file ? `<button class="at-cta" data-file="${esc(m.id)}">${cta}</button>` : a.url ? `<button class="at-cta" data-url="${esc(a.url)}">${cta}</button>` : `<span class="at-cta">${cta}</span>`
    const cap = a.file && m.text ? `<div class="at-cap">${esc(m.text)}</div>` : ''
    return `<div class="attach ${esc(a.type)}${a.thumb ? ' has-th' : ''}">${icon}<span class="at-b"><b>${esc(a.title)}</b><small>${esc(a.subtitle)}</small></span>${btn}</div>${cap}`
  }
  // A photo from another app: a tile of one size, so the chat doesn't jump when the picture arrives.
  function photoHTML(m, { caption, sticker }) {
    const p = photos.get(m.id)
    if (p?.missing) return ''
    const cap = caption ? `<div class="at-cap">${esc(caption)}</div>` : ''
    return `<div class="bubble att">${quote(m)}<button type="button" class="ph${p?.preview ? ' small' : ''}${sticker ? ' stk' : ''}" data-photo="${esc(m.id)}" aria-label="${esc(caption ? `Photo: ${caption}` : sticker ? 'Sticker' : 'Photo')}">${p ? `<img src="${esc(p.url)}" alt="">` : ''}</button>${cap}</div>`
  }
  const photos = photoLoader({
    fetch: (msgId) => conn.call('fetch_file', { msgId }),
    url: (r) => URL.createObjectURL(blobOf(r)),
    revoke: (u) => URL.revokeObjectURL(u),
    changed: (id) => drawPhoto(id),
  })
  const textBubble = (m) => `<div class="bubble">${quote(m)}${esc(m.text)}</div>`
  // A photo arrived (or isn't on this computer: back to its words). Only its own
  // bubble changes, and what the person is looking at stays where it is.
  function drawPhoto(id) {
    const box = $('.msgs')
    const el = box?.querySelector(`.ph[data-photo="${CSS.escape(id)}"]`)
    const m = el && (S.messages[ui.cur] || []).find((x) => x.id === id)
    if (!m) return
    const bubble = el.closest('.bubble')
    const above = bubble.getBoundingClientRect().bottom < box.getBoundingClientRect().top
    const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 90
    const fromEnd = box.scrollHeight - box.scrollTop
    bubble.outerHTML = photoHTML(m, photoIn(m, S.bridges) || {}) || textBubble(m)
    if (atBottom) box.scrollTop = box.scrollHeight
    else if (above) box.scrollTop = box.scrollHeight - fromEnd
  }
  // Photos load as they come near the screen, not a whole chat's at once.
  let photoWatch
  function watchPhotos(box, list) {
    photoWatch?.disconnect()
    const waiting = [...box.querySelectorAll('.ph:empty')]
    if (!waiting.length) return
    const byId = new Map(list.map((m) => [m.id, m]))
    photoWatch = new IntersectionObserver((seenNow) => {
      for (const e of seenNow) if (e.isIntersecting) { photoWatch.unobserve(e.target); photos.want(byId.get(e.target.dataset.photo)) }
    }, { root: box, rootMargin: '300px 0px' })
    for (const el of waiting) photoWatch.observe(el)
  }
  // Exactly what will be sent if you say yes. Everything here came from an
  // agent: escaped, and a URL is a link only when it's https.
  function payloadHTML(pl) {
    if (!pl || typeof pl !== 'object') return ''
    const sub = pl.subtitle ? `<small>${esc(pl.subtitle)}</small>` : ''
    if (pl.kind === 'text') return pl.text ? `<blockquote class="prop-pl pl-text" aria-label="Message that will be sent">${esc(pl.text)}</blockquote>` : ''
    if (pl.kind === 'link') {
      const url = String(pl.url || '')
      const link = !url ? '' : /^https:\/\//i.test(url) ? `<a class="pl-url" href="${esc(url)}" data-url="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(url)}</a>` : `<small class="pl-url">${esc(url)}</small>`
      return `<div class="prop-pl pl-card"><span class="at-ic link">${I.link}</span><span class="at-b"><b>${esc(pl.title)}</b>${sub}${link}</span></div>`
    }
    if (pl.kind === 'file') return `<div class="prop-pl pl-card"><span class="at-ic file">${esc((String(pl.title || '').split('.').pop() || 'FILE').slice(0, 4).toUpperCase())}</span><span class="at-b"><b>${esc(pl.title)}</b>${sub}</span></div>`
    if (pl.kind === 'event') return `<div class="prop-pl pl-card"><span class="at-ic ev">${I.cal}</span><span class="at-b"><b>${esc(pl.title)}</b>${sub}</span></div>`
    return ''
  }
  function proposalHTML(a, extra = '') {
    return `<div class="prop">
      <div class="prop-t"><b>${esc(a.proposal.label)}</b>${a.proposal.detail ? `<small>${esc(a.proposal.detail)}</small>` : ''}</div>
      ${payloadHTML(a.proposal.payload)}
      <div class="prop-a"><button class="btn-dark" data-approve="${esc(a.id)}">${esc(a.proposal.action || 'Send')}</button><button class="btn-text" data-dismiss="${esc(a.id)}">Not now</button>${extra}</div>
    </div>`
  }
  // Older assists identify files only in quoted log text. Keep the full
  // sentence and escape both the filename and surrounding text.
  function stepText(text) {
    const match = /["“]([^"”\n]+\.[a-z0-9]{2,6})["”]/i.exec(text)
    if (!match) return esc(text)
    return esc(text.slice(0, match.index)) + '<span class="step-file">' + esc(match[1]) + '</span>' + esc(text.slice(match.index + match[0].length))
  }
  function assistHTML(a) {
    const st = a.state
    const h = a.agents?.[0]?.harness
    const who = agentLabel(h)
    // Which of the owner's agents made it: their AI in a session, or the always-on agent.
    const whoFull = a.by === 'always-on' ? `${who} (always-on)` : who
    // "Your agents sorted: …" stays under its message (the detail is a tap away); other settled assists fade to a mark.
    const settled = !a.sorted && (st === 'done' || st === 'dismissed') && settledAt[a.id] && Date.now() - settledAt[a.id] > 6000
    if (settled) return `<div class="as settled"><button class="cb" data-observe="${esc(a.id)}" title="${esc(markTip(a))}" aria-label="${esc(markTip(a))}">${mark(h, { state: 'idle', size: 14 })}</button></div>`
    const mine = mark(h, { state: CHIBI_STATE[st] || 'idle', size: 17 })
    const cues = ui.variant.cues
    // Quiet: one line, who is talking to whom; tapping it lists every step.
    const quiet = cues === 'quiet' && !ui.cueOpen.has(a.id)
    const shown = quiet || ui.observe === a.id ? [] : cues === 'two' ? (a.log || []).slice(-2) : a.log || []
    const steps = shown.map(l => {
      const peer = l.who === 'them'
      return `<span class="agent-step"><b>${peer ? '↙ ' + esc(peerAgent(a) || 'Their agent') : a.agents?.[1] ? '↗ ' + esc(who) : /^Found /.test(l.text) ? I.search : '•'}</b> ${stepText(l.text)}</span>`
    }).join('')
    if (cues === 'quiet') {
      const theirsQ = a.agents?.[1] ? chibi(markOf(a.agents[1].harness), { state: st === 'talking' ? 'talking' : 'idle', size: 17, turn: 1 }) : ''
      const open = ui.cueOpen.has(a.id)
      const n = (a.log || []).length
      const head = `<button class="cb cue-q" data-cue="${esc(a.id)}" aria-expanded="${open}" ${n ? '' : 'disabled'} title="${esc(markTip(a))}">${mine}<b>${esc(whoFull)}</b>${theirsQ ? `<span class="cue-to">→ ${theirsQ}${esc(peerAgent(a))}</span>` : `<span class="as-line">${esc(lineOf(a))}</span>`}${ACTIVE.includes(st) && st !== 'waiting' ? '<span class="ell"><i></i><i></i><i></i></span>' : ''}${n ? `<span class="cue-chev">${I.chev}</span>` : ''}</button>`
      const prop = st === 'ready' && a.proposal ? proposalHTML(a, `<button class="btn-text quiet" data-observe="${esc(a.id)}">What ${esc(who)} did</button>`) : ''
      return `<div class="as activity cues-quiet s-${esc(st)}">${head}${steps}${prop}</div>`
    }
    if (st === 'ready' && a.proposal) {
      return `<div class="as activity s-ready"><button class="cb" data-observe="${esc(a.id)}" title="${esc(markTip(a))}" aria-label="${esc(markTip(a))}">${mine}<b>${esc(whoFull)}</b></button>${steps}${proposalHTML(a, `<button class="btn-text quiet" data-observe="${esc(a.id)}">What ${esc(who)} did</button>`)}</div>`
    }
    if (a.sorted) return `<div class="as s-done sorted"><button class="cb" data-observe="${esc(a.id)}" title="${esc('What your agents said to each other')}" aria-label="${esc('What your agents said to each other')}">${mark(h, { state: 'idle', size: 14 })}</button><button class="as-line as-sorted" data-observe="${esc(a.id)}">${esc(lineOf(a))}</button></div>`
    const theirs = st === 'talking' && a.agents?.[1] ? chibi(markOf(a.agents[1].harness), { state: 'talking', size: 17, turn: 1 }) : ''
    const line = lineOf(a)
    return `<div class="as activity s-${esc(st)}">
      <button class="cb" data-observe="${esc(a.id)}" title="${esc(markTip(a))}" aria-label="${esc(markTip(a))}">${mine}<b>${esc(who)}</b>${theirs ? ` → ${theirs}${esc(peerAgent(a))}` : ''}</button>
      <span class="as-line">${esc(line)}${ACTIVE.includes(st) && st !== 'waiting' ? '<span class="ell"><i></i><i></i><i></i></span>' : ''}</span>${steps}</div>`
  }
  function dayLabel(ts) {
    const d = new Date(ts)
    const days = Math.round((new Date(new Date().toDateString()) - new Date(d.toDateString())) / 86400000)
    return days === 0 ? 'Today' : days === 1 ? 'Yesterday' : d.toLocaleDateString(undefined, { weekday: 'long', day: days > 6 ? 'numeric' : undefined, month: days > 6 ? 'short' : undefined })
  }
  function renderMsgs(force) {
    const box = $('.msgs')
    const c = chat()
    if (!c || !box) return
    const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 90
    const list = S.messages[c.id] || []
    const group = c.kind === 'group'
    const canSee = sees(c)
    let html = ''
    let prev = null
    let lastDay = ''
    list.forEach((m, i) => {
      const day = dayLabel(m.ts)
      if (day !== lastDay) { html += `<div class="day"><span>${esc(day)}</span></div>`; lastDay = day; prev = null }
      const fresh = !seen.has(m.id) && !ui.firstPaint
      seen.add(m.id)
      if (m.kind === 'system' || m.from === 'system') { html += `<div class="sysline ${fresh ? 'enter' : ''}">${esc(m.text)}</div>`; prev = null; return }
      const mine = m.from === ME()
      const u = S.users[m.from]
      const cont = prev && prev.from === m.from && m.ts - prev.ts < 5 * 60000
      const photo = photoIn(m, S.bridges)
      const body = (photo && photoHTML(m, photo)) || (m.deleted ? `<div class="bubble"><i class="dim">This message was deleted</i></div>` : m.kind === 'attachment' ? `<div class="bubble att">${quote(m)}${attachmentHTML(m)}</div>` : textBubble(m))
      html += `<div class="row ${mine ? 'mine' : 'them'} ${cont ? 'cont' : ''} ${fresh ? 'enter' : ''}" data-mid="${esc(m.id)}">
        ${!mine && group ? `<span class="row-av">${cont ? '' : av(u, 26)}</span>` : ''}
        <div class="bw">${!mine && group && !cont ? `<span class="who" style="--c:${esc(u?.color || '#888')}">${esc(u?.name)}</span>` : ''}${body}${reactions(m)}${net(c) ? '' : hoverBar(m)}</div></div>`
      // Every waiting suggestion under its message, each on its own; "your agents sorted" stays beside them.
      const forMsg = canSee ? Object.values(S.assists).filter((x) => x.msgId === m.id) : []
      const { sorted: sortedA, shown: under } = assistsUnder(forMsg)
      const a = under.length ? under : sortedA ? [sortedA] : []
      const next = list[i + 1]
      if (!next || next.from !== m.from || next.ts - m.ts > 5 * 60000 || m.assistedBy || a.length) {
        const via = m.via && m.via !== 'waffles' && !mine && c.transport === 'waffles' ? ` · ${esc(netName(m.via))}` : ''
        html += `<div class="metarow ${mine ? 'mine' : ''} ${group && !mine ? 'ind' : ''}">${m.assistedBy ? `<button class="with" data-observe-msg="${esc(m.id)}" title="${esc(`Sent with ${agentLabel(m.assistedBy)}’s help. Tap to see what it did`)}">${mark(m.assistedBy, { state: 'idle', size: 11 })}${m.approved ? 'drafted with' : 'via'} ${esc(agentLabel(m.assistedBy))}</button> · ` : ''}<time>${helpers.time(m.ts)}</time>${m.edited && !m.deleted ? ' · edited' : ''}${via}</div>`
      }
      if (sortedA && !a.includes(sortedA)) html += `<div class="under ${mine ? 'mine' : ''} ${group && !mine ? 'ind' : ''}">${assistHTML(sortedA)}</div>`
      for (const x of a) {
        html += `<div class="under ${mine ? 'mine' : ''} ${group && !mine ? 'ind' : ''}">${assistHTML(x)}</div>`
        // "What it did" opens in the flow, right under its card, so it pushes
        // the newer messages down instead of covering them.
        if (ui.observe === x.id) html += `<div class="under-sh ${mine ? 'mine' : ''} ${group && !mine ? 'ind' : ''}">${sheetHTML(x, { inline: true })}</div>`
      }
      prev = m
    })
    for (const id of helpers.isTyping(S, c.id)) {
      html += `<div class="row them typing">${group ? `<span class="row-av">${av(S.users[id], 26)}</span>` : ''}<div class="bw"><div class="bubble dots"><i></i><i></i><i></i></div></div></div>`
    }
    if (!list.length) html += S.partial?.[c.id] ? `<p class="empty">Loading…</p>` : `<p class="empty">Say hello to ${esc(title(c))}${net(c) ? ` on ${esc(netName(net(c)))}` : ''}.</p>`
    // Earlier messages are a click away, not all loaded up front.
    const earlier = S.older?.[c.id] ? `<button class="cp-more older" data-older="1">Earlier messages</button>` : ''
    const before = box.scrollHeight - box.scrollTop
    box.innerHTML = `<div class="msgs-in">${earlier}${html}</div>`
    if (ui.keepPlace) { box.scrollTop = box.scrollHeight - before; ui.keepPlace = false }
    else if (force || atBottom || ui.firstPaint) box.scrollTop = box.scrollHeight
    watchPhotos(box, list)
  }

  // ───────────── composer ─────────────
  function renderFoot() {
    const c = chat()
    if (!c) return
    const n = net(c)
    // People keep talking where they already do. What Waffles adds is their
    // agents talking, and that needs the other side on Waffles too.
    const first = String(title(c) || '').split(' ')[0]
    const nudge = c.kind === 'group' ? 'Get this group on Waffles so your agents can talk to each other.'
      : `Get ${first || 'them'} on Waffles so your agents can talk to each other.`
    // Chats from other apps are read-only copies: reply in that app.
    const readOnly = !!n
    $('.bridge-line').innerHTML = n ? `<span class="net-ink-${esc(n)}">${netGlyph(n, 13)}</span><span>${esc((readOnly ? `Reply in ${netName(n)}. ` : '') + nudge)}</span>` : ''
    $('.bridge-line').hidden = !n
    $('.composer').hidden = readOnly
    const r = ui.replyTo && (S.messages[c.id] || []).find((m) => m.id === ui.replyTo)
    $('.replying').innerHTML = r ? `<div class="rp"><span>Replying to <b>${esc(r.from === ME() ? 'yourself' : S.users[r.from]?.name)}</b> ${esc(r.text || r.attachment?.title || '')}</span><button type="button" data-cancel-reply="1" title="Cancel">${I.close}</button></div>` : ''
    const input = $('.composer textarea')
    input.placeholder = `Message ${c.kind === 'group' ? c.title : title(c)}${n ? ` on ${netName(n)}` : ''}`
    $('.composer').className = `composer ${n ? `bridged net-c-${n}` : ''}`
  }

  // ───────────── what it did ─────────────
  function sheetHTML(a, { inline = false } = {}) {
    const h = a.agents?.[0]?.harness
    const who = agentLabel(h)
    const live = ACTIVE.includes(a.state)
    const chibis = (a.agents?.length ? a.agents : [{ harness: h }]).map((g, i) => `<span class="sh-cb">${chibi(markOf(g.harness), { state: a.state === 'talking' ? 'talking' : i ? 'idle' : CHIBI_STATE[a.state], size: 26, turn: i })}<small>${i ? esc(peerAgent(a)) : esc(who)}</small></span>`).join('')
    const msg = (S.messages[a.chatId] || []).find((m) => m.id === a.msgId)
    const c = chat(a.chatId)
    const rows = (a.log || []).map((l) => `<li class="${esc(l.who)}"><span class="step-mark">${mark(l.who === 'them' ? a.agents?.[1]?.harness : h, { state: 'idle', size: 15 })}</span><div><span class="tl-who">${l.who === 'them' ? esc(peerAgent(a) || 'Their agent') : esc(who)}</span><p>${stepText(l.text)}</p></div><time>${l.at ? helpers.time(l.at) : ''}</time></li>`).join('')
    return `<div class="sh ${inline ? 'inline' : ''}" role="${inline ? 'region' : 'dialog'}" aria-label="What ${esc(who)} ${live ? 'is doing' : 'did'}">
      <div class="sh-head"><div><span class="sh-k">What ${esc(who)} ${live ? 'is doing' : 'did'}${c && layout() === 'compact' ? ` · ${esc(title(c))}` : ''}</span><b>${esc(a.state === 'reading' ? 'Reading' : lineOf(a))}</b></div><button class="ib sh-x" data-close-sheet="1" title="Close">${I.close}</button></div>
      ${rows ? '' : `<div class="sh-cbs">${chibis}</div>`}
      ${msg ? `<div class="sh-re">About ${msg.from === ME() ? 'your' : `<b>${esc(S.users[msg.from]?.name)}</b>’s`} message: “${esc(msg.text || msg.attachment?.title)}”</div>` : ''}
      <ol class="tl">${rows || `<li class="mine"><span class="tl-dot"></span><div><span class="tl-who">${esc(who)}</span><p>${esc(a.state === 'waiting' || a.state === 'done' || a.state === 'dismissed' ? lineOf(a) : 'Reading the message')}</p></div><time></time></li>`}
        ${live ? '<li class="live"><span class="tl-dot"></span><div><p><span class="ell"><i></i><i></i><i></i></span></p></div><time></time></li>' : ''}</ol>
      ${a.state === 'ready' && a.proposal && !inline ? `<div class="sh-prop">${proposalHTML(a)}</div>` : ''}
      <p class="sh-foot">Only you see this. Agents talk here, never in the chat.</p>
    </div>`
  }
  // Inline under its message when that message is on screen; otherwise (no
  // message, or its chat isn't open) the bottom sheet as before.
  function renderSheet({ msgs = true } = {}) {
    const el = $('.sheet')
    const a = ui.observe && S.assists[ui.observe]
    const was = !!$('.msgs .sh.inline')
    if (msgs && layout() !== 'compact') renderMsgs()
    const inline = !!(a && $('.msgs .sh.inline'))
    const overlay = !!a && !inline
    el.classList.toggle('open', overlay)
    el.setAttribute('aria-hidden', String(!overlay))
    $('.scrim').classList.toggle('open', overlay || !!ui.link)
    el.innerHTML = overlay ? sheetHTML(a) : ''
    if (inline && !was) $('.msgs .sh.inline').scrollIntoView({ block: 'nearest', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' })
  }

  // ───────────── + menu and bridge linking ─────────────
  function bridgeStatus(n) {
    const b = S.bridges?.[n] || {}
    const st = b.status || (b.linked ? 'linked' : 'unlinked')
    return { st, account: b.account }
  }
  // A 'local' bridge uses the WhatsApp app already on this Mac: nothing to
  // scan or type, no linked device. Connecting just checks access.
  const isLocal = (n) => S.bridges?.[n]?.mode === 'local'
  // Ask again each time the menu opens: an app installed or first opened since (Discord, Slack)
  // changes what a row can offer, and that isn't an event the node sends.
  function refreshBridges() {
    if (!ui.canBridge) return
    for (const n of ['whatsapp', 'slack', ...MORE_SOURCES]) {
      if (S.bridges?.[n]?.status === 'linked') continue
      conn.call('bridge', { op: 'status', network: n }).then((r) => {
        if (!r || r.network !== n || !S.bridges) return
        if (n === 'whatsapp') ui.noWhatsApp = r.code === 'not_set_up'
        S.bridges[n] = { ...(S.bridges[n] || {}), ...r }
        if (ui.menu) renderMenu()
      }).catch((e) => {
        if (n === 'whatsapp' && /not_set_up/.test(String(e?.code ?? e?.data?.code ?? '') + ' ' + String(e?.message ?? ''))) { ui.noWhatsApp = true; if (ui.menu) renderMenu() }
      })
    }
  }
  // The desktop app's update button and settings (desktop.js); nothing anywhere else.
  function renderDesktop() {
    const st = desktop.state
    $('.l-head [data-menu="settings"]').hidden = !st
    const bar = $('.upd'), html = updateBarHTML(st)
    bar.hidden = !html
    if (bar.innerHTML !== html) bar.innerHTML = html
    if (ui.menu === 'settings') renderMenu()
  }
  function renderMenu() {
    const el = $('.menu')
    el.hidden = !ui.menu
    $('.l-head [data-menu="settings"]').setAttribute('aria-expanded', String(ui.menu === 'settings'))
    if (!ui.menu) return
    if (ui.menu === 'settings') {
      if (!desktop.state) { ui.menu = false; el.hidden = true; return }
      // Drawn again on every change: keep the keyboard where it was.
      const f = el.contains(document.activeElement) ? document.activeElement.dataset : null
      el.innerHTML = settingsHTML(desktop.state)
      if (f) [...el.querySelectorAll('button')].find((b) => (f.desktopSet && b.dataset.desktopSet === f.desktopSet) || (f.desktop && b.dataset.desktop === f.desktop))?.focus()
      return
    }
    const wa = bridgeStatus('whatsapp')
    const sl = bridgeStatus('slack')
    // Linux has no WhatsApp app, and its node says so (not_set_up): no row, rather than one that can't work.
    const waHere = wa.st === 'linked' || !(ui.noWhatsApp && onLinux())
    const providers = ui.canBridge ? `<div class="mn-k">Bring in your other chats</div>
      ${waHere ? `<button class="mn-row" data-link="whatsapp"><span class="mn-ic net-bg-whatsapp">${netGlyph('whatsapp', 15)}</span><span class="mn-b"><b>${wa.st === 'linked' ? 'WhatsApp' : 'Connect WhatsApp'}</b><small>${wa.st === 'linked' ? esc(bridgeNote('whatsapp')) || `Connected${wa.account ? ` · ${esc(wa.account)}` : ''}` : S.bridges?.whatsapp?.via === 'firefox' ? 'Uses WhatsApp Web in Firefox' : MAC === 'Mac' ? `Uses WhatsApp on ${THIS}` : `Uses WhatsApp on ${THIS}. Restarts it once to connect.`}</small></span>${wa.st === 'linked' ? `<span class="mn-ok">${I.check}</span>` : I.chev}</button>` : ''}
      ${gp.menuLine('whatsapp')}
      <button class="mn-row" data-link="slack"><span class="mn-ic net-bg-slack">${netGlyph('slack', 14)}</span><span class="mn-b"><b>${sl.st === 'linked' ? 'Slack' : 'Connect Slack'}</b><small>${sl.st === 'linked' ? esc(bridgeNote('slack')) || `Getting messages · ${esc(sl.account || 'your workspace')}` : S.bridges?.slack?.available ? `Uses Slack on ${THIS}` : 'Read-only, through a small app you add'}</small></span>${sl.st === 'linked' ? `<span class="mn-ok">${I.check}</span>` : I.chev}</button>
      ${gp.menuLine('slack')}
      ${MORE_SOURCES.map((n) => { const r = sourceRow(n, S.bridges?.[n], { THIS, note: bridgeNote(n) }); return r ? `<button class="mn-row" data-link="${n}"><span class="mn-ic net-bg-${n}">${netGlyph(n, 14)}</span><span class="mn-b"><b>${esc(r.title)}</b><small>${esc(r.note)}</small></span>${r.linked ? `<span class="mn-ok">${I.check}</span>` : I.chev}</button>${gp.menuLine(n)}` : '' }).join('')}` : ''
    if (ui.menu === 'providers') {
      el.innerHTML = providers
      return
    }
    const ppl = people()
    el.innerHTML = `${providers}
      ${ppl.length ? `<div class="mn-k${ui.canBridge ? ' mn-sep' : ''}">Message someone</div><div class="mn-people">${ppl.map((u) => `<button class="mn-row" data-dm="${esc(u.id)}">${av(u, 30)}<span class="mn-b"><b>${esc(u.name || u.email || 'Someone')}</b><small>Start a chat</small></span>${I.chev}</button>`).join('')}</div>` : ''}
      <button class="mn-row" data-invite="1"><span class="mn-ic mn-inv">${I.link}</span><span class="mn-b"><b>Invite someone</b><small>Get a link for a friend to join you</small></span>${I.chev}</button>
      ${ui.invite ? `<div class="mn-invite">${inviteHTML()}</div>` : ''}`
  }
  function renderLink() {
    const el = $('.linkv')
    const L = ui.link
    if (gpFull() && !L) {
      el.hidden = false
      $('.scrim').classList.add('open')
      gp.draw(el, netGlyph, I.close)
      return
    }
    el.hidden = !L
    $('.scrim').classList.toggle('open', !!L || $('.sheet').classList.contains('open'))
    if (!L) { el.innerHTML = ''; return }
    if (L.person) { el.innerHTML = personHTML(L); return }
    const n = L.network
    const nm = netName(n)
    let body = ''
    if (L.phase === 'loading') body = `<div class="lk-wait"><span class="ell"><i></i><i></i><i></i></span><p>${n === 'slack' ? 'Checking with Slack…' : n === 'whatsapp' && MAC !== 'Mac' && isLocal(n) && S.bridges?.whatsapp?.via !== 'firefox' ? 'Restarting WhatsApp once to get your messages. This takes about half a minute…' : isLocal(n) && !L.browser ? `Checking ${esc(nm)} on your ${MAC}…` : 'Opening the sign-in page…'}</p></div>`
    else if (L.phase === 'slack') body = slackHTML(L)
    else if (L.phase === 'qr') body = telegramHTML(L)
    else if (L.phase === 'needs-app') body = `<div class="lk-done"><p><b>Connect ${esc(nm)} with ${MAC === 'Mac' ? 'Waffles for Mac' : 'the Waffles app'}</b></p><p class="dim">${esc(S.bridges?.[n]?.error?.message || `Open the Waffles app on ${THIS} and connect ${nm} there.`)}</p><button class="btn-text" data-close-link="1">Close</button></div>`
    // Signing in happens in the browser; this card waits for it.
    else if (L.phase === 'browser') body = `<div class="lk-done"><p><b>Finish signing in in your browser</b></p><p class="dim">${n === 'email' ? 'Google asks' : 'Microsoft asks'} whether Waffles may read your ${n === 'email' ? 'mail' : 'Teams chats'}. It is read-only, and what it reads stays on ${THIS}. This card closes by itself when you are done.</p><div class="lk-a"><button class="btn-dark" data-url="${esc(L.url)}">Open the sign-in page again</button><button class="btn-text" data-close-link="1">Close</button></div></div>`
    else if (L.phase === 'slack-elsewhere') body = `<div class="lk-done"><p><b>Connect Slack in the Waffles window</b></p><p class="dim">Open the Waffles window on your ${MAC} and press <b>+</b> › <b>Slack</b> there. You paste a key from Slack to connect it, and that key stays on your ${MAC}, so it doesn't go through this chat.</p><button class="btn-text" data-close-link="1">Close</button></div>`
    else if (L.phase === 'linked') {
      body = `<div class="lk-done"><span class="lk-ok net-bg-${esc(n)}">${I.check}</span><p><b>${esc(nm)} is connected</b>${L.account ? `<small>${esc(L.account)}</small>` : ''}</p><p class="dim">Your ${esc(nm)} chats will appear in the list, labelled ${esc(nm)}.</p>${n === 'slack' ? (L.local ? `<p class="dim">Waffles gets what the Slack app on ${THIS} has saved: your recent conversations, as they come in while Slack is open. Reply in Slack itself.</p>${conn.kind === 'local' ? `<button class="btn-text lk-alt" data-slack-more="1">Want older history, and messages the instant they arrive? Add a small Slack app</button>` : ''}` : `<p class="dim">Waffles only reads Slack: reply in Slack itself. Your direct messages come in first, then the channels you take part in.${L.realtime ? '' : ' New messages come in every so often; add an app-level token for real time.'}</p>`) : ''}${n === 'whatsapp' ? `<p class="dim">Waffles gets your chats from ${S.bridges?.whatsapp?.via === 'firefox' ? 'WhatsApp Web in Firefox' : `WhatsApp on ${THIS}`}. Reply in WhatsApp itself.</p>` : ''}<button class="btn-dark" data-close-link="1">Done</button></div>`
    } else if (L.phase === 'error') {
      // A local bridge's errors (wa_…) say what to switch on: show them as they are.
      const local = isLocal(n) || /^wa_/.test(String(L.code || ''))
      const notYet = !local && /not_set_up|not_implemented|unknown|not set up/i.test(`${L.code} ${L.error}`)
      body = `<div class="lk-done"><p><b>${notYet ? `${esc(nm)} linking isn’t set up yet` : `Couldn’t connect ${esc(nm)}`}</b></p><p class="dim">${notYet ? `Your Waffles app on ${THIS} doesn’t do ${esc(nm)} yet. It’s coming in the next update; nothing to do for now.` : esc(L.error || 'Something went wrong.')}</p><div class="lk-a">${notYet ? '' : `<button class="btn-dark" data-link="${esc(n)}">Try again</button>`}<button class="btn-text" data-close-link="1">Close</button></div></div>`
    }
    el.innerHTML = `<div class="lk" role="dialog" aria-label="Connect ${esc(nm)}">
      <div class="lk-head"><span class="mn-ic net-bg-${esc(n)}">${netGlyph(n, 15)}</span><b>Connect ${esc(nm)}</b><button class="ib" data-close-link="1" title="Close">${I.close}</button></div>
      ${body}
    </div>`
  }
  // A person's card: who they are, and what your AI shares with theirs (a
  // private tier, docs/permissions.md).
  // tier, name, what your AI shares with theirs, what both share (an invite), who it is for (node: policy.ts TIER_PEOPLE).
  const TIER_COPY = [
    ['close', 'Close', 'Shares freely: what you’re working on, when you’re free, files.', 'Shares freely, files included.', 'Co-founder, partner, best friend'],
    ['team', 'Team', 'Shares work context and files. Nothing personal without asking you.', 'Shares work context. Nothing personal without asking.', 'People you work or build with'],
    ['group', 'Group', 'Shares only what you’ve already said in the group. Asks you first.', 'Shares only what’s already been said there.', 'People you know from a group'],
    ['acquaintance', 'Acquaintance', 'Only answers their AI, briefly. Never starts a conversation.', 'Only brief answers.', 'People you barely know'],
  ]
  function personHTML(L) {
    const u = S.users[L.person] || { id: L.person, name: 'Someone' }
    const first = esc(String(u.name || 'them').split(/\s+/)[0])
    return `<div class="lk" role="dialog" aria-label="About ${esc(u.name || 'them')}">
      <div class="lk-head person-head">${av(u, 34)}<b>${esc(u.name || 'Someone')}${u.email ? `<small class="pc-mail">${esc(u.email)}</small>` : ''}</b><button class="ib" data-close-link="1" title="Close">${I.close}</button></div>
      <p class="pc-k">What your AI shares with ${first}’s AI</p>
      <div class="pc-tiers" role="radiogroup">${TIER_COPY.map(([t, name, line]) => `<button class="pc-t ${L.tier === t ? 'on' : ''}" role="radio" aria-checked="${L.tier === t}" data-tier="${t}" ${L.saving ? 'disabled' : ''}><b>${name}</b><small>${line}</small></button>`).join('')}</div>
      ${agentHTML(L, first)}
      ${L.error ? `<p class="pc-err">${esc(L.error)}</p>` : ''}
      <p class="pc-note">Only you see this. ${first} never sees which one you picked.</p>
    </div>`
  }
  // The always-on agent with this person (node: agent_audit / agent_share): the dial,
  // what it may pass on, and the latest of what went each way. Only when the node has one.
  const SHARE_COPY = [['auto', 'As the tier says'], ['answers', 'Only answer'], ['off', 'Nothing']]
  // One line each, as the buttons' tooltips: what the choice means for this person.
  const SHARE_TIP = {
    auto: (first) => `Offers ${first}'s agent what their tier allows, and answers it`,
    answers: (first) => `Never volunteers anything; only answers when ${first}'s agent asks`,
    off: (first) => `Doesn't talk to ${first}'s agent at all; what it sends is kept unread`,
  }
  function agentHTML(L, first) {
    const a = L.audit
    if (!a) return ''
    const row = (r) => `<li><span>${mark(r.direction === 'shared' ? HOST() : S.users[L.person]?.harness, { state: 'idle', size: 14 })} ${esc(r.direction === 'shared' ? (r.by === 'your always-on agent' ? 'Your agent' : 'Your agent (in a session)') : `${first}’s agent`)}${r.intent ? ` · ${esc(r.intent)}` : ''}</span><p>${esc(String(r.text).replace(/\s+/g, ' ').slice(0, 220))}</p><time>${helpers.time(r.at)}</time></li>`
    const latest = [...a.shared, ...a.received].sort((x, y) => y.at - x.at).slice(0, 6)
    return `<div class="pc-agent">
      <p class="pc-k">Your always-on agent with ${first}</p>
      <p class="pc-note pc-explain">While you're away it answers ${first}'s agent and adds context after you talk, on your own Claude or ChatGPT plan. It never messages ${first}.</p>
      <div class="pc-share" role="radiogroup">${SHARE_COPY.map(([v, name]) => `<button class="pc-s ${a.sharing === v ? 'on' : ''}" role="radio" aria-checked="${a.sharing === v}" data-agent-share="${v}" title="${SHARE_TIP[v](first)}">${name}</button>`).join('')}</div>
      <p class="pc-note">${a.mayShare.length ? `May pass on: ${a.mayShare.map(esc).join(' · ')}` : 'Passes on nothing from your list.'}</p>
      ${latest.length ? `<ol class="pc-audit">${latest.map(row).join('')}</ol><p class="pc-note">${a.shared.length} shared, ${a.received.length} received in all.</p>` : `<p class="pc-note">Your agents haven’t talked yet.</p>`}
    </div>`
  }
  function loadAudit(userId) {
    conn.call('agent_audit', { user: userId }).then((a) => { if (ui.link?.person === userId && a?.user) { ui.link = { ...ui.link, audit: a }; renderLink() } }).catch(() => {})
  }
  async function setShare(level) {
    const L = ui.link
    if (!L?.person) return
    try { const a = await conn.call('agent_share', { user: L.person, level }); if (ui.link?.person === L.person) ui.link = { ...ui.link, audit: a } }
    catch (e) { if (ui.link?.person === L.person) ui.link = { ...ui.link, error: e.message || 'Couldn’t save that.' } }
    renderLink()
  }

  async function openPerson(userId) {
    ui.link = { person: userId, tier: null }
    renderLink()
    loadAudit(userId)
    try {
      const list = asList(await conn.call('contacts'))
      const me = list.find((x) => x.id === userId)
      if (ui.link?.person === userId) { ui.link = { ...ui.link, tier: me?.tier || 'team' }; renderLink() }
    } catch (e) { if (ui.link?.person === userId) { ui.link = { ...ui.link, error: e.message }; renderLink() } }
  }
  async function setTier(tier) {
    const L = ui.link
    if (!L?.person || L.saving) return
    const was = L.tier
    ui.link = { ...L, tier, saving: true, error: null }
    renderLink()
    try { await conn.call('set_tier', { user: L.person, tier }); if (ui.link?.person === L.person) ui.link = { ...ui.link, saving: false }; loadAudit(L.person) }
    catch (e) { if (ui.link?.person === L.person) ui.link = { ...ui.link, tier: was, saving: false, error: e.message || 'Couldn’t save that.' } }
    renderLink()
  }

  // ── Slack: an app the person creates in their own workspace ──
  // The tokens go from this form straight to the node on this Mac and are
  // never kept in the page. Inside a chat host (an MCP app) there is no form:
  // a key pasted there would pass through the host.
  // Signing in to Telegram: the code the phone scans (it changes every half minute), then the two-step password if the account has one.
  function telegramHTML(L) {
    const b = S.bridges?.telegram || {}
    L.shown = `${b.qr?.url || ''}|${b.needsPassword ? 1 : 0}|${b.error?.code || ''}`
    if (b.needsPassword) return `<form class="lk-tg">
        <p class="lk-help">Scanned. Your Telegram account has a two-step password: type it to finish. It goes to Telegram from ${THIS} and isn’t kept.</p>
        ${b.error?.code === 'telegram_wrong_password' ? `<p class="lk-err">${esc(b.error.message)}</p>` : ''}
        <input class="lk-in" name="password" type="password" autocomplete="off" spellcheck="false" aria-label="Telegram two-step password" required>
        <div class="lk-a"><button class="btn-dark" type="submit">Finish</button></div>
      </form>`
    const code = b.qr?.svg ? `<img class="lk-qr" alt="Code to scan with Telegram on your phone" src="data:image/svg+xml,${encodeURIComponent(b.qr.svg)}">` : '<div class="lk-wait"><span class="ell"><i></i><i></i><i></i></span></div>'
    return `<div class="lk-done">${code}
      <p><b>Scan this with Telegram on your phone</b></p>
      <p class="dim">In Telegram: Settings › Devices › Link Desktop Device. Waffles signs in as one more device, to read only the chats you then switch on. It never sends and never marks anything read.</p>
    </div>`
  }
  function slackHTML(L) {
    const ws = S.bridges?.slack?.workspaces || []
    const linked = ws.length ? `<div class="lk-ws">${ws.map((w) => `<div class="lk-w"><span><b>${esc(w.name)}</b><small>${w.error ? esc(w.error.message) : `${count(w.conversations)} conversations · ${w.source === 'desktop' ? `from the Slack app on ${THIS}` : w.realtime ? (w.live ? 'live' : 'reconnecting') : 'checked every so often'}`}</small></span><button class="btn-text" data-slack-unlink="${esc(w.team)}" title="Stop reading ${esc(w.name)}">Disconnect</button></div>`).join('')}</div><p class="lk-k">${ws.some((w) => w.source === 'desktop') ? 'Add full history and instant messages, or another workspace' : 'Add another workspace'}</p>` : ''
    return `${linked}<ol class="lk-steps">
        <li><button class="btn-dark lk-make" data-url="${esc(L.manifestUrl || '')}">Create the app in Slack</button><br>Pick the workspace, then <b>Next</b> and <b>Create</b>. It's a small app only you use, and it can only read.</li>
        <li>Click <b>Install to Workspace</b>, then <b>Allow</b>. If it says <b>Request to Install</b>, your workspace's admins approve apps first: request it, and come back once it's approved.</li>
        <li>Open <b>OAuth &amp; Permissions</b>, copy the <b>User OAuth Token</b>, and paste it here.</li>
      </ol>
      <form class="lk-sf">
        <label class="lk-lbl" for="lk-tok">User OAuth Token</label>
        <input id="lk-tok" class="lk-in lk-tok" name="token" type="password" autocomplete="off" spellcheck="false" placeholder="xoxp-…" required>
        <details class="lk-more"><summary>Messages the moment they arrive (optional)</summary>
          <p class="lk-help">In the app's <b>Basic Information</b> › <b>App-Level Tokens</b>, click <b>Generate Token and Scopes</b>, add <b>connections:write</b>, generate, and paste it here. Without it, Waffles checks for new messages every so often.</p>
          <input class="lk-in lk-tok" name="appToken" type="password" autocomplete="off" spellcheck="false" placeholder="xapp-…" aria-label="App-level token">
        </details>
        <p class="lk-help">${L.error ? `<span class="lk-err">${esc(L.error)}</span>` : `The tokens stay on ${THIS}. Messages go from Slack to ${THIS} only, never through Waffles’s servers.`}</p>
        <button class="btn-dark lk-go" type="submit" ${L.busy ? 'disabled' : ''}>${L.busy ? 'Checking with Slack…' : 'Connect'}</button>
      </form>
      <p class="lk-help">Read-only: Waffles can’t post, react or mark anything read in Slack.</p>`
  }
  // Local first: with the Slack app on this Mac, connecting needs no token
  // (the node reads the app's own cache). The token form is the second way:
  // full history and instant messages, or for Slack in a browser.
  async function startSlack(form = false) {
    ui.menu = false
    clearInterval(linkPoll)
    const wasLinked = bridgeStatus('slack').st === 'linked'
    ui.link = { network: 'slack', phase: 'loading' }
    renderMenu(); renderLink()
    try {
      const r = await conn.call('bridge', { op: 'link', network: 'slack' })
      if (!ui.link) return
      const url = r?.manifestUrl || 'https://api.slack.com/apps?new_app=1'
      if (r?.status === 'linked' && !wasLinked && !form) ui.link = { network: 'slack', phase: 'linked', account: r.account, local: r.mode === 'local', manifestUrl: url }
      else if (conn.kind !== 'local') ui.link = { network: 'slack', phase: 'slack-elsewhere' }
      // Already reading: the card lists the workspaces and adds another.
      else ui.link = { network: 'slack', phase: 'slack', manifestUrl: url }
    } catch (e) {
      if (bridgeUnavailable(e)) { ui.canBridge = false; ui.link = null; renderLink(); renderMenu(); return }
      if (ui.link) ui.link = { network: 'slack', phase: 'error', error: e.message, code: e.code }
    }
    renderLink()
    setTimeout(() => $('.lk-tok')?.focus(), 50)
  }
  async function connectSlack(f) {
    const token = f.querySelector('[name=token]').value.trim()
    const appToken = f.querySelector('[name=appToken]').value.trim()
    if (!token || ui.link?.busy) return
    ui.link = { ...ui.link, busy: true, error: '' }
    renderLink()
    try {
      const r = await conn.call('bridge', { op: 'link', network: 'slack', token, ...(appToken ? { appToken } : {}) })
      if (ui.link?.network === 'slack') ui.link = { network: 'slack', phase: 'linked', account: r?.account, realtime: !!r?.realtime }
    } catch (e) {
      if (ui.link?.network === 'slack') ui.link = { ...ui.link, busy: false, error: e.message || 'Slack didn’t accept that.' }
    }
    renderLink()
  }
  async function unlinkSlack(team) {
    try { await conn.call('bridge', { op: 'unlink', network: 'slack', team }) } catch (e) { if (ui.link) ui.link = { ...ui.link, error: e.message } }
    if (ui.link?.network === 'slack') renderLink()
    renderMenu()
  }

  let linkPoll
  async function startLink(network) {
    if (network === 'slack') return startSlack()
    const more = MORE_SOURCES.includes(network) && sourceRow(network, S.bridges?.[network], { THIS })
    // On a Mac only the desktop app reads other apps: the card says so.
    if (more && !more.here) { ui.menu = false; ui.link = { network, phase: 'needs-app' }; renderMenu(); renderLink(); return }
    // An app on this computer has no code to scan or type: ask and it is on (or the node says
    // what to fix). Teams through Microsoft and Gmail answer with a sign-in page for the browser.
    const browser = !!more?.browser
    const gmail = browser && network === 'email'
    ui.menu = false
    ui.link = { network, phase: 'loading', browser }
    renderMenu(); renderLink()
    clearInterval(linkPoll)
    try {
      const had = gmail ? new Set((S.bridges?.email?.accounts || []).map((a) => a.id)) : null
      const r = await conn.call('bridge', gmail ? { op: 'connect', network, provider: 'gmail' } : { op: 'link', network })
      if (!ui.link) return
      if (r?.url) {
        ui.link = { network, phase: 'browser', url: r.url }
        conn.openLink ? conn.openLink(r.url) : window.open(r.url, '_blank', 'noopener')
        let started = false
        linkPoll = setInterval(async () => {
          const s = await conn.call('bridge', { op: 'status', network }).catch(() => null)
          if (!s || ui.link?.network !== network || ui.link.phase !== 'browser') return
          const added = had && (s.accounts || []).find((a) => !had.has(a.id))
          if (had ? added : s.status === 'linked') return linkDone(network, added ? added.address : s.account)
          if (s.status === 'linking') started = true
          // Teams goes back to unlinked when the sign-in was refused or ran out.
          else if (!had && s.status === 'unlinked' && (started || s.error)) {
            clearInterval(linkPoll)
            ui.link = { network, phase: 'error', error: s.error?.message || `${netName(network)} didn’t connect.`, code: s.error?.code }
            renderLink()
          }
        }, 2000)
      } else if (r?.status === 'linked') afterLinked(network, r.account)
      // Telegram: a code for the phone to scan; the node says when it changes and when it is done.
      else if (r?.status === 'linking' && network === 'telegram') { S.bridges[network] = { ...(S.bridges[network] || {}), status: 'linking', qr: r.qr || null, needsPassword: !!r.needsPassword }; ui.link = { network, phase: 'qr' } }
      else throw Object.assign(new Error(r?.message || 'not set up'), { code: r?.code || 'not_set_up' })
    } catch (e) {
      if (bridgeUnavailable(e)) { ui.canBridge = false; ui.link = null; renderLink(); renderMenu(); return }
      if (ui.link) ui.link = { network, phase: 'error', error: e.message, code: e.code }
    }
    renderLink()
  }
  function linkDone(network, account) {
    if (ui.link?.network !== network || ui.link.phase === 'linked') return
    clearInterval(linkPoll)
    afterLinked(network, account)
    renderAll()
  }

  // ───────────── compact card (inline) ─────────────
  function renderCompact() {
    const el = $('.compact')
    const props = S.chats.flatMap((c) => pending(c).map((a) => ({ a, c })))
    const unreadChats = ordered().filter((c) => unread(c) > 0 && !c.archived && !c.muted)
    const total = unreadChats.reduce((n, c) => n + totalOf(c), 0)
    const bits = [total ? `${total} unread` : 'No unread', props.length ? `${props.length} waiting for you` : ''].filter(Boolean)
    const shown = unreadChats.slice(0, 4)
    const rest = unreadChats.length - shown.length
    const recent = !unreadChats.length ? ordered().slice(0, 3) : []
    const a = ui.observe && S.assists[ui.observe]
    if (a) { el.innerHTML = sheetHTML(a); return }
    el.innerHTML = `<header class="cp-h"><span class="cp-t"><b>Chats</b><small>${esc(bits.join(' · '))}</small></span><button class="ib" data-open-all="1" title="${conn.supports('fullscreen') ? 'Open full screen' : 'Open'}">${I.expand}</button></header>
      ${props.map(({ a, c }) => `<div class="cp-prop">
        <button class="cb" data-observe="${esc(a.id)}" title="What ${esc(agentLabel(a.agents?.[0]?.harness))} did">${mark(a.agents?.[0]?.harness, { state: 'ready', size: 24 })}</button>
        <div class="cp-pb"><button class="cp-who" data-chat="${esc(c.id)}">${esc(c.kind === 'group' ? c.title : title(c))}${chip(net(c) || 'waffles')}</button>${proposalHTML(a)}</div></div>`).join('')}
      ${shown.length ? `<div class="cp-rows">${shown.map((c) => rowHTML(c, { compact: true })).join('')}${rest > 0 ? `<button class="cp-more" data-open-all="1">${rest} more</button>` : ''}</div>` : ''}
      ${recent.length ? `<p class="cp-k">You’re all caught up</p><div class="cp-rows">${recent.map((c) => rowHTML(c, { compact: true })).join('')}</div>` : ''}
      ${!ordered().length && !props.length ? `<div class="cp-welcome">${welcomeHTML(3)}</div>` : ''}`
  }

  // ───────────── render ─────────────
  function $(s) { return root.querySelector(s) }
  function renderAll(force) {
    applyTheme()
    const L = layout()
    root.dataset.layout = L
    root.dataset.view = L === 'full' ? 'both' : L === 'compact' ? 'compact' : ui.view
    // A chat opened in place inside an inline card: give it a fixed height
    // (within the host's limit) so the card grows instead of the page.
    const inplace = ui.expanded && conn.host.displayMode === 'inline'
    const cap = conn.host.containerDimensions?.maxHeight || conn.host.containerDimensions?.height
    root.classList.toggle('inplace', inplace)
    root.style.height = inplace ? `${Math.min(560, cap || 560)}px` : ''
    if (L === 'compact') { renderCompact(); return }
    if (!ui.cur || !chat()) {
      // A draft DM became a real one (first message sent): stay on it.
      const real = ui.draftWith && dmWith(ui.draftWith)
      if (real) { ui.cur = real.id; ui.draftWith = null } else ui.cur = (ordered()[0] || {}).id
    }
    renderList()
    const has = !!chat()
    // The open chat's messages may not be here yet (an account with hundreds
    // of chats sends the recent ones; the rest load when opened).
    if (has && S.partial?.[ui.cur]) loadChat(conn.store, conn.call, ui.cur)
    root.classList.toggle('nochat', !has)
    if (has) { renderHead(); renderMsgs(force); renderFoot() } else {
      $('.ch').innerHTML = ''
      $('.msgs').innerHTML = `<div class="msgs-in"><p class="empty">${S.chats.length ? 'Pick a chat.' : people().length ? 'Pick someone on the left to start a chat.' : 'No chats yet.'}</p></div>`
      if (ui.view === 'chat') ui.view = 'list'
    }
    renderSheet({ msgs: false }); renderMenu(); renderLink()
  }

  async function open(id, { expand = true } = {}) {
    if (!chat(id)) return
    const changed = id !== ui.cur
    ui.cur = id
    photos.opened((S.messages[id] || []).map((m) => m.id))
    ui.view = 'chat'
    if (changed) { ui.replyTo = null; ui.observe = null }
    if (layout() === 'compact' && expand) {
      const got = await conn.requestDisplayMode('fullscreen')
      if (got !== 'fullscreen') ui.expanded = true
    }
    const c = chat(id)
    // A WhatsApp chat's count clears when it is read in WhatsApp (readThereOnly), not by opening it here.
    if (!c.draft && !c.readThereOnly && c.unread?.[ME()]) { c.unread = { ...c.unread, [ME()]: 0 }; conn.call('mark_read', { chat: id }).catch(() => {}) }
    renderAll(true)
    if (layout() !== 'compact' && matchMedia('(hover: hover)').matches) $('.composer textarea')?.focus({ preventScroll: true })
  }

  // ───────────── events from the backend ─────────────
  // A history import sends hundreds of events at once: drawing for each one
  // held up clicks and resizing for seconds. One drawing covers them all.
  // Not between a press and its click, though: the click would land on a button that is gone.
  let pressed = false
  const release = () => setTimeout(() => { pressed = false }) // after the click itself
  addEventListener('pointerdown', () => { pressed = true }, true)
  for (const e of ['pointerup', 'pointercancel', 'blur']) addEventListener(e, release, true)
  const renderSoon = grouped((force) => renderAll(force), { held: () => pressed })
  let readTimer
  // ?chat= names a chat that may not be here yet (a group just joined, its
  // chat still on its way from the server): open it when it shows up.
  let wanted = params.get('chat') && !chat(params.get('chat')) ? params.get('chat') : null
  if (wanted) setTimeout(() => { wanted = null }, 20_000)
  conn.subscribe((state, ev) => {
    S = state
    if (!ev) return
    if (wanted && chat(wanted)) { const id = wanted; wanted = null; open(id, { expand: false }); return }
    if (ev.type === 'snapshot') return renderAll()
    if (ev.type === 'loaded') { if (ev.chatId === ui.cur) renderMsgs(!ui.keepPlace); return renderList() }
    if (ev.type === 'message' && ev.message.chatId === ui.cur && ev.message.from !== ME() && chatOpen(ui.cur)) {
      clearTimeout(readTimer)
      readTimer = setTimeout(() => conn.call('mark_read', { chat: ui.cur }).catch(() => {}), 400)
    }
    if (ev.type === 'assist') {
      const a = ev.assist
      if ((a.state === 'done' || a.state === 'dismissed') && !settledAt[a.id]) settledAt[a.id] = Date.now()
      if (ui.observeFollow && a.chatId === ui.cur) ui.observe = a.id
      if (a.state === 'ready' && params.get('approve') === '1') setTimeout(() => conn.call('approve', { id: a.id }), 1200)
    }
    if (ev.type === 'resync' || ev.type === 'bridge') wrapped?.offer()
    if (ev.type === 'digest' || ev.type === 'agent') loadDigest(ev.type === 'digest')
    // Agents talking (their messages, a suggestion or a sorted line) is when the digest changes; a panel fed by sync sees no digest event.
    if ((ev.type === 'message' && ev.message.author === 'agent') || ev.type === 'assist') { loadDigest(); clearTimeout(digestLater); digestLater = setTimeout(() => loadDigest(true), 20_000) }
    if (ev.type === 'bridge' && ev.status === 'linked') linkDone(ev.network, ev.account)
    if (ev.type === 'bridge' && ui.link?.phase === 'qr' && ui.link.network === ev.network) {
      const b = S.bridges?.[ev.network] || {}
      if (b.status === 'unlinked') { ui.link = { network: ev.network, phase: 'error', error: b.error?.message || 'Signing in was cancelled.', code: b.error?.code }; renderLink() }
      else if (ui.link.shown !== `${b.qr?.url || ''}|${b.needsPassword ? 1 : 0}|${b.error?.code || ''}`) renderLink()
    }
    if (ev.type === 'offline' || ev.type === 'online') { ui.notice = ev.type === 'offline' ? ev.message : null; renderNotice() }
    renderSoon(ev.type === 'message' && ev.message.from === ME())
  })
  conn.onHost(() => renderAll())
  addEventListener('resize', () => renderSoon())
  matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', () => renderAll())

  function renderNotice() {
    const el = $('.notice')
    el.hidden = !ui.notice
    el.textContent = ui.notice || ''
  }
  // ───────────── files ─────────────
  const MAX_UPLOAD = 25 * 1024 * 1024
  const b64 = (buf) => { let s = ''; const u = new Uint8Array(buf); for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000)); return btoa(s) }
  const blobOf = (r) => new Blob([Uint8Array.from(atob(r.data), (c) => c.charCodeAt(0))], { type: r.mime || 'application/octet-stream' })
  async function openFile(msgId) {
    flash('Opening…')
    const r = await conn.call('fetch_file', { msgId })
    if (!r?.data) throw new Error('That file is too big to open here.')
    const url = URL.createObjectURL(blobOf(r))
    if (/^image\//.test(r.mime || '')) {
      const v = document.createElement('div')
      v.className = 'viewer'
      v.innerHTML = `<img alt="${esc(r.name)}"><div class="viewer-bar"><a download="${esc(r.name)}">Save</a><button type="button" data-close-view="1">Close</button></div>`
      v.querySelector('img').src = url
      v.querySelector('a').href = url
      root.append(v)
    } else {
      const a = document.createElement('a')
      a.href = url; a.download = r.name || 'file'
      document.body.append(a); a.click(); a.remove()
      setTimeout(() => URL.revokeObjectURL(url), 60_000)
    }
  }
  function closeView() { root.querySelectorAll('.viewer').forEach((v) => { const i = v.querySelector('img'); if (i?.src) URL.revokeObjectURL(i.src); v.remove() }) }
  // A small JPEG preview drawn on this device, so the chat shows what a picture or video is.
  async function thumbOf(file) {
    try {
      let src, w, h, el
      if (file.type.startsWith('image/')) {
        el = new Image(); src = URL.createObjectURL(file); el.src = src; await el.decode(); w = el.naturalWidth; h = el.naturalHeight
      } else if (file.type.startsWith('video/')) {
        el = document.createElement('video'); el.muted = true; el.playsInline = true; el.preload = 'auto'; src = URL.createObjectURL(file); el.src = src
        await new Promise((ok, no) => { el.onloadeddata = ok; el.onerror = no; setTimeout(no, 5000) })
        el.currentTime = Math.min(0.5, (el.duration || 1) / 2); await new Promise((ok) => { el.onseeked = ok; setTimeout(ok, 1500) })
        w = el.videoWidth; h = el.videoHeight
      } else return undefined
      const k = Math.min(1, 240 / Math.max(w, h)); const c = document.createElement('canvas')
      c.width = Math.max(1, Math.round(w * k)); c.height = Math.max(1, Math.round(h * k))
      c.getContext('2d').drawImage(el, 0, 0, c.width, c.height)
      URL.revokeObjectURL(src)
      for (const q of [0.7, 0.5, 0.35]) { const d = c.toDataURL('image/jpeg', q); if (d.length <= 80_000) return d }
    } catch {}
    return undefined
  }
  async function sendFiles(files) {
    const c = chat()
    if (!c) return
    for (const f of files) {
      if (f.size > MAX_UPLOAD) { flash(`${f.name} is over 25 MB`); continue }
      flash(`Sending ${f.name}…`)
      const [data, thumb] = await Promise.all([f.arrayBuffer().then(b64), thumbOf(f)])
      await act(conn.call('send_file', { chat: c.draft ? c.draftWith : ui.cur, data, name: f.name || 'file', mime: f.type || undefined, ...(thumb ? { thumb } : {}) }))
    }
  }

  function flash(msg) {
    ui.notice = msg
    renderNotice()
    setTimeout(() => { if (ui.notice === msg) { ui.notice = null; renderNotice() } }, 5000)
  }
  const act = (p) => p.catch((e) => flash(e.message))

  // ───────────── starting a chat ─────────────
  // Contacts the node knows about land in state.users; ask for a fresh list
  // when it matters (hosts without waffles_contacts just keep what state has).
  let contactsAt = 0
  function refreshContacts() {
    if (Date.now() - contactsAt < 15000) return
    contactsAt = Date.now()
    conn.call('contacts').then((list) => {
      const arr = asList(list)
      let changed = false
      for (const u of arr) {
        const v = u?.user?.id ? u.user : u
        if (!v?.id) continue
        if (!S.users[v.id]) changed = true
        S.users[v.id] = { ...(S.users[v.id] || {}), ...v }
      }
      if (changed) { renderList(); renderMenu() }
    }).catch(() => {})
  }
  async function startDM(id) {
    ui.menu = false
    ui.searching = false; ui.query = ''; $('.l-search').value = ''
    renderMenu()
    const have = dmWith(id)
    if (have) return open(have.id)
    try {
      const r = await conn.call('create_chat', { members: [id] })
      const c = r?.chat || r
      if (!c?.id) throw new Error('No chat came back')
      if (!chat(c.id)) reduce(S, { type: 'chat_update', chatId: c.id, chat: c })
      return open(c.id)
    } catch (e) {
      // Chat hosts without waffles_create_chat: open a draft; the first message
      // (send to the person's id) makes the real DM.
      if (conn.kind !== 'mcp-app') return flash(e.message)
      const u = S.users[id]
      const draft = { id: `draft:${id}`, kind: 'dm', title: u?.name || 'Chat', transport: 'waffles', members: [ME(), id], draft: true, draftWith: id, sees: {}, unread: {} }
      if (!chat(draft.id)) reduce(S, { type: 'chat_update', chatId: draft.id, chat: draft })
      return open(draft.id)
    }
  }
  const showInvite = () => { renderList(); renderMenu(); if (layout() === 'compact') renderCompact() }
  // First how they know each other, then the link.
  async function makeInvite(tier) {
    if (!tier) { ui.invite = { phase: 'choose' }; return showInvite() }
    ui.invite = { phase: 'loading' }
    showInvite()
    try {
      const r = await conn.call('invite', { tier })
      if (!r?.url) throw new Error('No link came back')
      ui.invite = { phase: 'ready', url: r.url, tier }
    } catch (e) {
      ui.invite = { phase: 'error', error: e.message }
    }
    showInvite()
  }

  // Assists already settled when we arrived show as quiet marks.
  for (const a of Object.values(S.assists)) if (a.state === 'done' || a.state === 'dismissed') settledAt[a.id] = 1
  if (ui.observeFollow) {
    const latest = Object.values(S.assists).filter((a) => !ui.cur || a.chatId === ui.cur).sort((a, b) => b.startedAt - a.startedAt)[0]
    if (latest) ui.observe = latest.id
  }
  renderAll(true)
  ui.firstPaint = false
  if (!S.chats.length) refreshContacts()
  loadDigest(true)
  if (params.get('person')) openPerson(params.get('person')) // debug: ?person=<user id> opens their card
  setInterval(() => loadDigest(), 60_000)
  // Show the connect buttons only where the host has the bridge tool.
  probeBridge((m, p) => conn.call(m, p)).then((ok) => {
    ui.canBridge = ok
    renderAll()
    if (ok && params.get('link')) startLink(params.get('link'), { phone: params.get('phone') || undefined, qr: params.get('qr') === '1' })
  })
  setInterval(() => {
    const settling = Object.values(S.assists).some((a) => settledAt[a.id] > 1 && Date.now() - settledAt[a.id] < 7500)
    if ((Object.keys(S.typing || {}).length || settling) && layout() !== 'compact') renderMsgs()
  }, 1000)

  // ───────────── interactions ─────────────
  const form = $('.composer')
  const input = $('.composer textarea')
  const autosize = () => { input.style.height = 'auto'; input.style.height = Math.min(input.scrollHeight, 120) + 'px' }
  form.addEventListener('submit', (e) => {
    e.preventDefault()
    const text = input.value
    if (!text.trim() || !ui.cur) return
    input.value = ''
    autosize()
    const replyTo = ui.replyTo || undefined
    ui.replyTo = null
    renderFoot()
    const c = chat()
    if (c?.draft) {
      // Sending to the person starts the DM; the chat_update swaps the draft out.
      ui.draftWith = c.draftWith
      return act(conn.call('send', { chat: c.draftWith, text }))
    }
    act(conn.call('send', { chat: ui.cur, text, replyTo }))
  })
  $('.composer input[type=file]').addEventListener('change', (e) => { const fs = [...e.target.files]; e.target.value = ''; sendFiles(fs) })
  let lastTyping = 0
  input.addEventListener('input', () => {
    autosize()
    if (conn.supports('typing') && !chat()?.draft && Date.now() - lastTyping > 2500) { lastTyping = Date.now(); conn.call('typing', { chat: ui.cur }).catch(() => {}) }
  })
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); form.requestSubmit() }
  })
  function setProvider(n) {
    ui.provider = n
    ui.listCap = LIST_PAGE
    $('.rows').scrollTop = 0
    renderList()
  }
  $('.provider').addEventListener('change', (e) => setProvider(e.target.value))
  // The A/B page flips variants without a reload: { type: 'waffles:variant', filter?, cues? } from the parent frame.
  function setVariant(v = {}) {
    ui.variant = readVariants(v, ui.variant)
    root.dataset.filter = ui.variant.filter
    root.dataset.cues = ui.variant.cues
    renderAll()
  }
  addEventListener('message', (e) => {
    if (e.source !== window.parent || e.source === window || e.data?.type !== 'waffles:variant') return
    setVariant(e.data)
  })
  root.dataset.filter = ui.variant.filter
  root.dataset.cues = ui.variant.cues
  $('.l-search').addEventListener('input', (e) => { ui.query = e.target.value; renderList() })
  root.addEventListener('input', (e) => {
    if (e.target.classList?.contains('gp-q')) gp.search(e.target.value)
  })
  // The Connect Slack card: tokens from the form to the node, nowhere else.
  root.addEventListener('submit', (e) => {
    // Telegram's two-step password: to the node, which hands it to Telegram; nowhere else.
    const tgf = e.target.closest?.('.lk-tg')
    if (tgf) {
      e.preventDefault()
      const password = tgf.elements.password.value
      tgf.elements.password.value = ''
      conn.call('bridge', { op: 'link', network: 'telegram', password }).catch((err) => flash(err.message))
      return
    }
    const f = e.target.closest?.('.lk-sf')
    if (!f) return
    e.preventDefault()
    connectSlack(f)
  })
  $('.l-search').addEventListener('keydown', (e) => { if (e.key === 'Escape') { ui.searching = false; ui.query = ''; e.target.value = ''; renderList() } })

  root.addEventListener('click', (e) => {
    const t = e.target.closest('button, a[data-url], [data-chat]')
    if (!t) {
      if (ui.menu && !e.target.closest('.menu')) { ui.menu = false; renderMenu() }
      return
    }
    const d = t.dataset
    if (ui.menu && !t.closest('.menu') && !d.menu) { ui.menu = false; renderMenu() }
    if (d.chats) ui.menu = false
    if (gp.click(d)) return
    if (d.chat) { ask.setOpen(false); return open(d.chat) }
    if ('prov' in d) { setProvider(d.prov); const row = t.parentElement; if (row && (t.offsetLeft < row.scrollLeft || t.offsetLeft + t.offsetWidth > row.scrollLeft + row.clientWidth - 22)) row.scrollTo({ left: t.offsetLeft - 16, behavior: 'smooth' }); return }
    if (d.cue) { ui.cueOpen.has(d.cue) ? ui.cueOpen.delete(d.cue) : ui.cueOpen.add(d.cue); return renderMsgs() }
    if (d.moreChats) { ui.listCap = (ui.listCap || LIST_PAGE) + 100; return renderList() }
    if (d.archived) { ui.showArchived = !ui.showArchived; return renderList() }
    if (d.older) { ui.keepPlace = true; t.textContent = 'Loading…'; return loadChat(conn.store, conn.call, ui.cur, { older: true }).then((ok) => { if (!ok) { ui.keepPlace = false; renderMsgs() } }) }
    if (d.dm) { ask.setOpen(false); return startDM(d.dm) }
    if (d.inviteTier) return makeInvite(d.inviteTier)
    if (d.invite) return makeInvite()
    if (d.copy) {
      navigator.clipboard?.writeText(d.copy).then(() => { t.textContent = 'Copied' }, () => {
        const code = t.parentElement?.querySelector('code')
        if (code) getSelection()?.selectAllChildren(code)
      })
      return
    }
    if (d.back) { ui.view = 'list'; ui.observe = null; if (ui.expanded && conn.host.displayMode === 'inline') ui.expanded = false; return renderAll() }
    if (d.openAll) {
      return conn.requestDisplayMode('fullscreen').then((m) => {
        if (m !== 'fullscreen') { ui.expanded = true; ui.view = 'list' }
        renderAll()
      })
    }
    if (d.fullscreen) return conn.requestDisplayMode('fullscreen').then(() => renderAll())
    if (d.rx) return act(conn.call('react', { chat: ui.cur, msgId: d.id, emoji: d.rx }))
    if (d.reply) { ui.replyTo = d.reply; renderFoot(); input.focus(); return }
    if (d.cancelReply) { ui.replyTo = null; return renderFoot() }
    if (d.sees) return act(conn.call('set_sees', { chat: ui.cur, on: d.sees === '1' }))
    if (d.file) return act(openFile(d.file))
    if (d.photo) return photos.get(d.photo)?.url ? act(openFile(d.photo)) : undefined
    if (d.attach) return $('.composer input[type=file]').click()
    if (d.closeView) return closeView()
    if (d.digest) { ui.digest.open = !ui.digest.open; return renderList() }
    if (d.digestSeen) return act(conn.call('digest', { op: 'seen' }).then(() => { ui.digest = { items: [], open: false }; renderList() }))
    if (d.approve) return act(conn.call('approve', { id: d.approve }))
    if (d.dismiss) return act(conn.call('dismiss', { id: d.dismiss }))
    if (d.observe) { ui.observeFollow = false; ui.observe = ui.observe === d.observe ? null : d.observe; return layout() === 'compact' ? renderCompact() : renderSheet() }
    if (d.observeMsg) {
      const a = Object.values(S.assists).find((x) => (S.messages[x.chatId] || []).some((m) => m.id === d.observeMsg) && x.state === 'done')
      const near = a || Object.values(S.assists).filter((x) => x.chatId === ui.cur && x.state === 'done').sort((x, y) => y.startedAt - x.startedAt)[0]
      if (near) { ui.observe = near.id; renderSheet() }
      return
    }
    if (d.closeSheet) { ui.observeFollow = false; ui.observe = null; return layout() === 'compact' ? renderCompact() : renderSheet() }
    if (d.menu) {
      ui.menu = ui.menu === d.menu ? false : d.menu
      renderMenu()
      if (ui.menu) {
        $('.menu').scrollTop = 0
        if (ui.menu === 'settings') return
        if (ui.menu !== 'providers') refreshContacts()
        refreshBridges()
      }
      return
    }
    if (d.desktopSet) return desktop.set(d.desktopSet, d.on === '1')
    if (d.year) return d.year === 'hide' ? wrapped?.hide() : wrapped?.open()
    if (d.desktop) {
      // These open a window of the app's own, over the menu.
      if (d.desktop === 'connect' || d.desktop === 'permissions') { ui.menu = false; renderMenu() }
      return desktop.do(d.desktop)
    }
    if (d.search) { ui.searching = !ui.searching; if (ui.searching) refreshContacts(); renderList(); if (ui.searching) $('.l-search').focus(); else { ui.query = ''; $('.l-search').value = ''; renderList() } return }
    if (d.link) return startLink(d.link)
    if (d.slackUnlink) return unlinkSlack(d.slackUnlink)
    if (d.slackMore) return startSlack(true)
    if (d.person) return openPerson(d.person)
    if (d.tier) return setTier(d.tier)
    if (d.agentShare) return setShare(d.agentShare)
    if (d.closeLink) {
      // Closing the code before it was scanned cancels the sign-in.
      if (ui.link?.phase === 'qr') conn.call('bridge', { op: 'unlink', network: ui.link.network }).catch(() => {})
      clearInterval(linkPoll); ui.link = null; return renderLink()
    }

    if (d.url) { e.preventDefault(); return conn.openLink ? conn.openLink(d.url) : window.open(d.url, '_blank', 'noopener') }
  })
  root.querySelector('.scrim').addEventListener('click', () => {
    if (gpFull()) { gp.close(); return }
    ui.observe = null; ui.observeFollow = false
    if (ui.link && !['qr', 'code', 'phone', 'slack'].includes(ui.link.phase)) { clearInterval(linkPoll); ui.link = null }
    renderSheet(); renderLink()
  })
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return
    if (gp.open) { gp.close(); ui.menu = false; return renderMenu() }
    if (ui.link) { clearInterval(linkPoll); ui.link = null; renderLink() } else if (ui.observe) { ui.observe = null; ui.observeFollow = false; layout() === 'compact' ? renderCompact() : renderSheet() } else if (ui.menu) { ui.menu = false; renderMenu() }
  })

  const wrapped = mountWrapped(root, conn)
  const ask = mountAsk(root, conn, { openChat: (id) => open(id), onOpen: () => { ui.observe = null; ui.menu = false; renderSheet({ msgs: false }); renderMenu() } })
  const desktop = connectDesktop(window, renderDesktop)

  return { ui, renderAll, open, setVariant }
}

// Before the sidebar can load: signed out, or Waffles isn't answering.
// main.js shows this while the adapter keeps retrying.
export function gateHTML(err = {}, { fatal = false } = {}) {
  // Which computer this is, in words (as in the main view: THIS there is local to it, so not in scope here).
  const MAC = machineWord()
  const THIS = `this ${MAC}`
  const msg = String(err.message || (typeof err === 'string' ? err : ''))
  const data = err.data || {}
  const signedOut = err.code === 'not_signed_in' || /not signed in/i.test(msg)
  const url = data.url || (msg.match(/https?:\/\/[^\s"'<>]+/) || [''])[0].replace(/[.,;:)]+$/, '')
  let code = data.userCode || ''
  if (!code && url) { try { code = new URL(url).searchParams.get('code') || '' } catch {} }
  const waiting = (t) => `<p class="gate-wait"><span class="ell"><i></i><i></i><i></i></span>${t}</p>`
  let body
  if (signedOut && url) {
    body = `<h2 class="gate-lede">Give your agents <em>an address</em></h2>
      <div class="gate-account">
        <p>Create a Waffles account so your agents can communicate with your teammates' agents, on your behalf.</p>
        <p>Don't clutter your conversations with prompts and slop - give your agents their own space to chat.</p>
      </div>
      <button class="btn-dark gate-btn" data-gate-open="${esc(url)}">Create account or sign in</button>
      ${code ? `<div class="gate-code"><small>Check the page shows this code</small><b>${esc(code)}</b></div>` : ''}
      <p class="gate-hint">In your browser, ${code ? 'check that the code matches, then ' : ''}click <b>Link ${THIS}</b>.</p>
      ${waiting(`Waiting for you to link ${THIS}`)}`
  } else if (signedOut) {
    body = `<h2 class="gate-h">Can’t reach the <em>Waffles server</em></h2><p class="gate-hint">${THIS[0].toUpperCase() + THIS.slice(1)} isn’t signed in yet, and signing in needs the internet. Check your connection.</p>${waiting('Trying again')}`
  } else if (!fatal) {
    body = `<h2 class="gate-h">Waffles isn’t running <em>on ${THIS}</em></h2>
      <p class="gate-hint">Start it in Terminal, and it will keep running whenever you log in:</p>
      <div class="gate-cmd"><code>waffles service install</code><button class="btn-text" data-gate-copy="waffles service install">Copy</button></div>
      <p class="gate-hint dim">${/asleep/i.test(msg) ? `If it is running, your ${MAC} may be asleep or offline.` : 'Already running? It may be starting up.'}</p>
      ${waiting('Trying again')}`
  } else {
    // Fatal: say what happened and the one thing to do next.
    const say = (h, what, next) => `<h2 class="gate-h">${h}</h2><p class="gate-hint">${what}</p><p class="gate-hint dim">${next}</p>`
    if (err.code === 'no_host') body = say('Waffles couldn’t <em>open here</em>', 'The app showing this panel didn’t connect to it. Your chats are safe; they just can’t be shown yet.', `Close this panel and ask for Waffles again. If it keeps happening, quit and reopen the app, and check Waffles is running on ${THIS}.`)
    else if (err.code === 'no_backend') body = say('Nothing to <em>show here</em>', 'This is the Waffles panel opened by itself, so it has no chats to load.', 'Open the Waffles app, or ask Claude, ChatGPT or Codex to open Waffles.')
    else if (err.code === 'panel_stale') body = say('This panel needs <em>a fresh start</em>', 'Waffles no longer accepts it as yours. That usually means it has been open for a long time.', 'Close this panel and ask for Waffles again.')
    else body = say('Waffles couldn’t <em>load your chats</em>', `Waffles on ${THIS} answered with an error${msg ? `: “${esc(msg.replace(/[.\s]+$/, ''))}”.` : '.'}`, 'Close this panel and ask for Waffles again. If it keeps happening, quit and reopen the Waffles app.')
  }
  return `<div class="gate"><div class="gate-in">
    <h1 class="gate-t" aria-label="Waffles">${WORDMARK}</h1>
    ${body}
  </div></div>`
}

// The static skeleton; render functions fill its parts.
export const SKELETON = `
<nav class="list" aria-label="Chats">
  <header class="l-head"><b class="l-title">Chats</b>
    <span class="provider-w" hidden><select class="provider" aria-label="Provider"></select></span>
    <button class="ib" data-search="1" title="Search chats and people" aria-label="Search chats and people">${I.search}</button>
    <button class="ib" data-menu="1" title="New chat" aria-label="New chat">${I.plus}</button>
    <button class="ib" data-menu="settings" title="Settings" aria-label="Settings" hidden>${I.gear}</button>
  </header>
  ${ASK_TABS}
  <div class="upd" role="status" hidden></div>
  <div class="year" hidden></div>
  <input class="l-search" placeholder="Search chats and people" autocomplete="off" aria-label="Search chats and people">
  <div class="prov-chips" role="toolbar" aria-label="Provider" hidden></div>
  <div class="rows"></div>
  <div class="menu" hidden></div>
</nav>
<section class="chat" aria-label="Conversation">
  <header class="ch"></header>
  <div class="msgs"></div>
  <div class="foot">
    <div class="bridge-line" hidden></div>
    <div class="replying"></div>
    <form class="composer" autocomplete="off">
      <button type="button" class="attach-btn" data-attach="1" title="Send a file" aria-label="Send a file">${I.clip}</button>
      <input type="file" multiple hidden>
      <textarea rows="1" placeholder="Message" aria-label="Message"></textarea>
      <button type="submit" class="send" title="Send">${I.send}</button>
    </form>
  </div>
</section>
${ASK_SKELETON}
<div class="compact"></div>
<div class="scrim"></div>
<aside class="sheet" aria-hidden="true"></aside>
<div class="linkv" hidden></div>
<div class="notice" role="status" hidden></div>
`
