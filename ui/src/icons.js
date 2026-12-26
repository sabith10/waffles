import { logos } from './provider-logos.js'
import { machineWord } from './sources.js'
const svg = (size, body, extra = '') => `<svg width="${size}" height="${size}" viewBox="0 0 16 16" aria-hidden="true" ${extra}>${body}</svg>`

export const NETWORKS = {
  waffles: { name: 'Waffles', color: 'var(--accent)' },
  whatsapp: { name: 'WhatsApp', color: '#25D366', ink: '#0B7A3B', inkDark: '#4BDB83', tint: 'rgba(37,211,102,.13)' },
  slack: { name: 'Slack', color: '#4A154B', ink: '#611f69', inkDark: '#E3A6E5', tint: 'rgba(97,31,105,.10)' },
  imessage: { name: 'iMessage', color: '#0A84FF', ink: '#0062CC', inkDark: '#5AB0FF', tint: 'rgba(10,132,255,.11)' },
  telegram: { name: 'Telegram', color: '#2AABEE', ink: '#1A7FB5', inkDark: '#6CC6F5', tint: 'rgba(42,171,238,.12)' },
  teams: { name: 'Teams', color: '#5B5FC7', ink: '#4B53BC', inkDark: '#A8ACF0', tint: 'rgba(91,95,199,.11)' },
  email: { name: 'Email', color: '#5F6B7A', ink: '#47505C', inkDark: '#B4BEC9', tint: 'rgba(95,107,122,.12)' },
  discord: { name: 'Discord', color: '#5865F2', ink: '#4752C4', inkDark: '#A5ADF8', tint: 'rgba(88,101,242,.11)' },
}

export function netGlyph(net, size = 12) {
  const key = net === 'email' ? (machineWord() === 'Mac' ? 'mail' : 'gmail') : net
  if (!Object.hasOwn(logos, key)) return ''
  return `<img class="provider-logo" src="${logos[key]}" width="${size}" height="${size}" alt="">`
}

export const I = {
  clip: svg(16, '<path d="M13 7.5 8.2 12.3a3.2 3.2 0 0 1-4.5-4.5l5-5a2.1 2.1 0 0 1 3 3l-5 5a1 1 0 0 1-1.5-1.5L9.7 4.8" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>'),
  back: svg(16, '<path d="M10 3 5 8l5 5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>'),
  plus: svg(15, '<path d="M8 3v10M3 8h10" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>'),
  gear: svg(16, '<circle cx="8" cy="8" r="2.1" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M6.9 1.9h2.2l.4 1.7 1.2.7 1.7-.5 1.1 1.9-1.3 1.2v1.4l1.3 1.2-1.1 1.9-1.7-.5-1.2.7-.4 1.7H6.9l-.4-1.7-1.2-.7-1.7.5-1.1-1.9 1.3-1.2V6.9L2.5 5.7l1.1-1.9 1.7.5 1.2-.7Z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/>'),
  search: svg(15, '<circle cx="7" cy="7" r="4.6" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="m10.5 10.5 3 3" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>'),
  expand: svg(14, '<path d="M9.5 2.5h4v4M13.5 2.5 9 7M6.5 13.5h-4v-4M2.5 13.5 7 9" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>'),
  close: svg(14, '<path d="m4 4 8 8M12 4l-8 8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>'),
  send: svg(13, '<path d="M8 13V3M3.5 7.5 8 3l4.5 4.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>'),
  reply: svg(13, '<path d="M6.5 4 2.5 8l4 4M3 8h6.5a4 4 0 0 1 4 4v.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>'),
  pin: svg(9, '<path fill="currentColor" d="M10 1.5 14.5 6l-2 .6-2.8 2.8.3 3.1-1.5 1.5L5.6 11 2 14.6 1.4 14 5 10.4 2 7.5 3.5 6l3.1.3L9.4 3.5Z"/>'),
  link: svg(16, '<path d="M6.8 9.2a2.6 2.6 0 0 0 3.7 0l2.2-2.2a2.6 2.6 0 0 0-3.7-3.7l-.9.9M9.2 6.8a2.6 2.6 0 0 0-3.7 0L3.3 9a2.6 2.6 0 0 0 3.7 3.7l.9-.9" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>'),
  chev: svg(12, '<path d="m6 3.5 4.5 4.5L6 12.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>'),
  warn: svg(13, '<path d="M8 1.8 15 14H1Z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/><path d="M8 6.2v3.6" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/><circle cx="8" cy="11.8" r=".9" fill="currentColor"/>'),
  smile: svg(15, '<circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" stroke-width="1.4"/><circle cx="6" cy="6.8" r=".9" fill="currentColor"/><circle cx="10" cy="6.8" r=".9" fill="currentColor"/><path d="M5.6 9.6a2.8 2.8 0 0 0 4.8 0" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>'),
  cal: svg(16, '<rect x="2.5" y="3.5" width="11" height="10" rx="2" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M2.5 6.8h11M5.5 2v3M10.5 2v3" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>'),
  check: svg(13, '<path d="m3 8.5 3 3 7-7" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>'),
}
