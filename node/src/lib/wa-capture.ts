// Taking the key that decrypts WhatsApp's stored message text (./wa-key.ts)
// from the person's own WhatsApp app, as it starts.
//
// WhatsApp for Windows and ZapZap both show web.whatsapp.com in a Chromium
// view. Started with a debugging port, the view lets this computer add one
// small script to the page: it wraps `SubtleCrypto.deriveKey`, and when
// WhatsApp derives an AES-CBC key (as it does on every start) the same
// derivation is run once more with an exportable result. Nothing else is
// touched: the page is never reloaded or paused, no worker is attached, and
// nothing is sent anywhere. The port is only open while the app runs with it
// (../bridges/whatsapp-unlock.ts starts the app that way, then without it).
//
// The script has to be in before WhatsApp derives its key, so the caller
// starts this first and the app second, and every page the app opens gets the
// script the moment it exists (an app may open an empty page and only then go
// to WhatsApp). If a page was already past that point there are no keys, and
// the answer says so.

import type { Capture } from './wa-key'

export const HOOK = `(()=>{if(self.__wk)return;self.__wk=[];const S=SubtleCrypto.prototype,dk=S.deriveKey,ex=S.exportKey;S.deriveKey=function(a,b,o,x,u){const p=dk.call(this,a,b,o,x,u);try{if(o&&o.name==='AES-CBC')dk.call(this,a,b,o,true,u).then(k=>ex.call(this,'raw',k)).then(r=>self.__wk.push(btoa(String.fromCharCode(...new Uint8Array(r))))).catch(()=>{})}catch(e){}return p}})()`
// Signed out is the QR code, or (WhatsApp for Windows) a "Welcome to WhatsApp" page with a Log in
// button and no account in its storage.
export const LOOK = `JSON.stringify({href:location.href,keys:self.__wk||[],chats:!!document.querySelector('#pane-side'),signIn:!document.querySelector('#pane-side')&&(!!document.querySelector('canvas')||(!localStorage.getItem('last-wid-md')&&!!document.querySelector('#app button')))})`
const WHATSAPP = 'https://web.whatsapp.com'

export class CaptureError extends Error { constructor(public code: string, message: string) { super(message) } }

export type CaptureOptions = {
  port: number
  timeoutMs?: number // how long to wait for the app's page, and then for its keys (default 90 s each)
  log?: (...a: unknown[]) => void
  sleep?: (ms: number) => Promise<void>
}

type Target = { type: string; url: string; webSocketDebuggerUrl?: string }
type Seen = { keys?: string[]; chats?: boolean; signIn?: boolean; href?: string }
type Tab = { look: () => Promise<Seen>; close: () => void }

// One page of the app: the script goes in for this document and for every one after it.
function hook(url: string): Tab {
  const ws = new WebSocket(url)
  let id = 0, closed = false
  const waiting = new Map<number, (m: any) => void>()
  const send = (method: string, params: object = {}) => new Promise<any>((res) => { if (closed) return res({}); waiting.set(++id, res); ws.send(JSON.stringify({ id, method, params })) })
  const ready = new Promise<void>((res) => {
    ws.onopen = () => { void send('Page.enable'); void send('Page.addScriptToEvaluateOnNewDocument', { source: HOOK }); void send('Runtime.evaluate', { expression: HOOK }).then(() => res()) }
    ws.onerror = () => { closed = true; res() }
  })
  ws.onmessage = (e) => { const m = JSON.parse(String(e.data)); if (m.id) { waiting.get(m.id)?.(m); waiting.delete(m.id) } }
  ws.onclose = () => { closed = true; for (const w of waiting.values()) w({}); waiting.clear() }
  return {
    look: async () => { await ready; try { return JSON.parse((await send('Runtime.evaluate', { expression: LOOK, returnByValue: true }))?.result?.result?.value || '{}') as Seen } catch { return {} } },
    close: () => { try { ws.close() } catch {} },
  }
}

export async function captureKeys(opts: CaptureOptions): Promise<Capture> {
  const base = `http://127.0.0.1:${opts.port}`
  const sleep = opts.sleep || ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const limit = opts.timeoutMs ?? 90_000
  const log = opts.log || (() => {})
  const tabs = new Map<string, Tab>()
  const t0 = Date.now()
  let firstAt = 0
  // Every page the app has, hooked as soon as it is listed.
  const sweep = async () => {
    let list: Target[] = []
    try { list = (await (await fetch(`${base}/json/list`)).json()) as Target[] } catch { return }
    for (const t of list) {
      if (t.type !== 'page' || !t.webSocketDebuggerUrl || /^devtools:/.test(t.url) || tabs.has(t.webSocketDebuggerUrl)) continue
      tabs.set(t.webSocketDebuggerUrl, hook(t.webSocketDebuggerUrl.replace(/^ws:\/\/[^/]+/, `ws://127.0.0.1:${opts.port}`)))
      firstAt ||= Date.now() - t0
    }
  }
  try {
    while (!tabs.size) {
      await sweep()
      if (tabs.size) break
      if (Date.now() - t0 > limit) throw new CaptureError('wa_capture_no_app', "WhatsApp didn't start in time.")
      await sleep(20)
    }
    let keys: string[] = [], steady = 0, chatsFor = 0, signInFor = 0, onWhatsApp = false
    for (const t1 = Date.now(); Date.now() - t1 < limit; ) {
      // Quickly while pages may still be opening, then once a second.
      for (let i = 0; i < 10; i++) { await sweep(); await sleep(100) }
      const seen = (await Promise.all([...tabs.values()].map((t) => t.look()))).filter((s) => s.href?.startsWith(WHATSAPP))
      onWhatsApp ||= seen.length > 0
      const now = [...new Set(seen.flatMap((s) => s.keys || []))]
      steady = now.length === keys.length ? steady + 1 : 0
      keys = now
      chatsFor = seen.some((s) => s.chats) ? chatsFor + 1 : 0
      signInFor = seen.length && seen.every((s) => s.signIn) ? signInFor + 1 : 0
      if (keys.length && chatsFor >= 2 && steady >= 3) break
      if (signInFor >= 8) throw new CaptureError('wa_capture_signed_out', "WhatsApp isn't signed in here. Sign in on it, then try again.")
      if (!keys.length && chatsFor >= 15) break
    }
    log(`whatsapp: capture: ${keys.length} candidate key(s) from ${tabs.size} page(s), the first hooked after ${firstAt} ms`)
    if (!keys.length) throw new CaptureError(onWhatsApp ? 'wa_capture_missed' : 'wa_capture_no_app', onWhatsApp ? 'WhatsApp had already loaded its key before Waffles could look. Try again.' : "WhatsApp's page didn't open in time.")
    return { derivedAesCbc: keys.map((key) => ({ key })) }
  } finally {
    for (const t of tabs.values()) t.close()
  }
}
