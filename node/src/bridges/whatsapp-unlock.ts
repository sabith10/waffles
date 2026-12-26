// `waffles whatsapp unlock`: get message text for the WhatsApp app on this
// computer (WhatsApp for Windows; ZapZap on Linux).
//
// The app is restarted once with a debugging port on this computer only, the
// key is read as WhatsApp starts (../lib/wa-capture.ts), and the app is
// restarted again without the port. The key goes to the node in a file only
// this account can read; the node keeps the one that decrypts the store and
// removes the file. The app is always asked to close, never killed: it keeps its
// sign-in in browser storage that reaches the disk a little late, and killing it
// can sign the person out. If it won't close, they are asked to quit it.
// Run by the person, in their own session: it opens and
// closes their WhatsApp.
//
//   Windows  the port is asked for through WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS
//            in the person's own environment (no administrator), which every
//            WebView2 app started meanwhile would also see: it is set for the
//            seconds this takes and put back as it was, whatever happens.
//   Linux    ZapZap is started with QTWEBENGINE_REMOTE_DEBUGGING for that one
//            run only.

import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync } from 'node:fs'
import { createServer } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { captureKeys, CaptureError } from '../lib/wa-capture'
import type { Capture } from '../lib/wa-key'
import { writePrivate } from '../paths'
import { WHATSAPP_PACKAGE } from './whatsapp-windows'

const LEVELDB = 'https_web.whatsapp.com_0.indexeddb.leveldb'
export const ZAPZAP_FLATPAK = 'com.rtosta.zapzap'
const WEBVIEW_ARGS = 'WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS'

// ZapZap's IndexedDB folder for WhatsApp (Flatpak first, then a plain install),
// or null. WAFFLES_ZAPZAP_DIR overrides (tests point it nowhere).
export function defaultZapZapStoreDir(env = process.env): string | null {
  if (env.WAFFLES_ZAPZAP_DIR) return existsSync(join(env.WAFFLES_ZAPZAP_DIR, LEVELDB)) ? env.WAFFLES_ZAPZAP_DIR : null
  const home = env.HOME || homedir()
  for (const root of [join(home, '.var', 'app', ZAPZAP_FLATPAK, 'data', 'ZapZap', 'QtWebEngine'), join(env.XDG_DATA_HOME || join(home, '.local', 'share'), 'ZapZap', 'QtWebEngine')]) {
    let profiles: string[]
    try { profiles = readdirSync(root).sort((a, b) => Number(b === 'storage-whats') - Number(a === 'storage-whats')) } catch { continue }
    for (const p of profiles) if (existsSync(join(root, p, 'IndexedDB', LEVELDB))) return join(root, p, 'IndexedDB')
  }
  return null
}
export const zapzapIsFlatpak = (env = process.env) => existsSync(join(env.HOME || homedir(), '.var', 'app', ZAPZAP_FLATPAK))

const freePort = () => new Promise<number>((res, rej) => { const s = createServer(); s.once('error', rej); s.listen(0, '127.0.0.1', () => { const p = (s.address() as { port: number }).port; s.close(() => res(p)) }) })
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
const run = (cmd: string, args: string[]) => spawnSync(cmd, args, { encoding: 'utf8', windowsHide: true })
const detached = (cmd: string, args: string[], env?: NodeJS.ProcessEnv) => { spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true, ...(env ? { env } : {}) }).unref() }

export type UnlockSteps = {
  running: () => boolean
  stop: () => void | Promise<unknown> // close it the way its own Exit does
  saving?: () => boolean // closed, but its browser part is still writing its files
  start: (port: number | null, show?: boolean) => void | Promise<void> // null: the ordinary way, no port. `show`: in front, where it would otherwise come back quietly
  ask?: () => void // still running: ask as Windows' own close button does
  show?: () => void // running with no window: bring its window up
  before?: (port: number) => void // set what makes the app open the port
  after?: () => void // put it back
}

// ── Windows ─────────────────────────────────────────────────────────────
const ps = (script: string) => run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script])
function windowsPackage(env = process.env): string | null {
  try { return readdirSync(join(env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'Packages')).find((n) => n.startsWith(WHATSAPP_PACKAGE)) || null } catch { return null }
}
// Start the app, wait for its window, and minimise it (7: SW_SHOWMINNOACTIVE); once more a
// moment later, in case it showed itself again when it finished loading.
const QUIETLY = `Start-Process 'shell:AppsFolder\\PKG!App'
Add-Type -Namespace Wf -Name Win -MemberDefinition '[DllImport("user32.dll")] public static extern bool ShowWindowAsync(System.IntPtr h, int c); [DllImport("user32.dll")] public static extern bool IsIconic(System.IntPtr h);'
$n = 0
for ($i = 0; $i -lt 100 -and $n -lt 2; $i++) {
  Start-Sleep -Milliseconds 300
  $p = Get-Process WhatsApp.Root -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
  if ($p -and -not [Wf.Win]::IsIconic($p.MainWindowHandle)) { [Wf.Win]::ShowWindowAsync($p.MainWindowHandle, 7) | Out-Null; $n++; Start-Sleep -Seconds 3 }
  elseif ($p -and $n -gt 0) { $n++ }
}`
// WhatsApp's own Exit, in the menu of its icon by the clock. Once signed in, WhatsApp only hides when its
// window is closed, and refuses Windows' shutdown request (after which its icon is gone for good, so that
// one isn't used). Exit makes it save and end within a second, and stay signed in; ending it by force can
// sign the person out. So: tell the icon's hidden window it was right-clicked, and in the menu that opens
// press Up, Enter: the last item. Found by its place, not its words, which are in the person's language; so
// only a menu with exactly the two items we know (show or hide the window, exit) is touched.
// Leaves with: 0 pressed, 2 no icon, 3 no menu, 4 another menu.
const EXIT = `Add-Type -Namespace Wf -Name Tray -MemberDefinition '
public delegate bool Each(System.IntPtr h, System.IntPtr l);
[DllImport("user32.dll")] public static extern bool EnumWindows(Each e, System.IntPtr l);
[DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern System.IntPtr FindWindowEx(System.IntPtr p, System.IntPtr a, string c, string t);
[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(System.IntPtr h, out uint p);
[DllImport("user32.dll")] public static extern bool IsWindowVisible(System.IntPtr h);
[DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(System.IntPtr h, System.Text.StringBuilder s, int n);
[DllImport("user32.dll")] public static extern bool PostMessage(System.IntPtr h, uint m, System.IntPtr w, System.IntPtr l);
[DllImport("user32.dll")] public static extern System.IntPtr SendMessageTimeout(System.IntPtr h, uint m, System.IntPtr w, System.IntPtr l, uint f, uint ms, out System.IntPtr r);
[DllImport("user32.dll")] public static extern int GetMenuItemCount(System.IntPtr m);'
$none = [IntPtr]::Zero
$id = (Get-Process WhatsApp.Root -ErrorAction SilentlyContinue | Select-Object -First 1).Id
if (-not $id) { exit 0 }
$script:icon = $none
[Wf.Tray]::EnumWindows({ param($h, $l) $p = 0; [Wf.Tray]::GetWindowThreadProcessId($h, [ref]$p) | Out-Null
  if ($p -eq $id) { $s = New-Object Text.StringBuilder 200; [Wf.Tray]::GetClassName($h, $s, 200) | Out-Null; if ("$s" -like 'H.NotifyIcon_*') { $script:icon = $h } }
  $true }, $none) | Out-Null
if ($script:icon -eq $none) { exit 2 }
function Menu { $a = $none; while (($a = [Wf.Tray]::FindWindowEx($none, $a, '#32768', $null)) -ne $none) { $p = 0; [Wf.Tray]::GetWindowThreadProcessId($a, [ref]$p) | Out-Null; if ($p -eq $id -and [Wf.Tray]::IsWindowVisible($a)) { return $a } }; $none }
[Wf.Tray]::PostMessage($script:icon, 0x400, $none, [IntPtr]0x205) | Out-Null
for ($i = 0; $i -lt 50 -and (Menu) -eq $none; $i++) { Start-Sleep -Milliseconds 100 }
$m = Menu
if ($m -eq $none) { exit 3 }
Start-Sleep -Milliseconds 300
$menu = $none
[Wf.Tray]::SendMessageTimeout($m, 0x1E1, $none, $none, 2, 2000, [ref]$menu) | Out-Null
if ([Wf.Tray]::GetMenuItemCount($menu) -ne 2) { [Wf.Tray]::PostMessage($m, 0x100, [IntPtr]0x1B, $none) | Out-Null; exit 4 }
foreach ($k in 0x26, 0x0D) { [Wf.Tray]::PostMessage($m, 0x100, [IntPtr]$k, $none) | Out-Null; Start-Sleep -Milliseconds 200 }
exit 0`
// Waited for, without holding up the rest of the node; never left running, so it can't act later.
const psNow = (script: string, ms: number) => new Promise<number | null>((done) => {
  const p = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { stdio: 'ignore', windowsHide: true })
  const late = setTimeout(() => p.kill(), ms)
  p.on('error', () => { clearTimeout(late); done(null) })
  p.on('exit', (code) => { clearTimeout(late); done(code) })
})
// Not waited for, and not detached: PowerShell exits at once with no console at all.
const psLater = (script: string) => void spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { stdio: 'ignore', windowsHide: true }).unref()
export function windowsSteps(env = process.env): UnlockSteps {
  const pkg = windowsPackage(env)
  if (!pkg) throw new CaptureError('wa_not_installed', "WhatsApp for Windows isn't on this computer.")
  let had: string | null = null
  // WebView2 holds this file for as long as it has the profile open, and Windows removes it after.
  const lock = join(env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'Packages', pkg, 'LocalCache', 'EBWebView', 'lockfile')
  const open = () => detached('explorer.exe', [`shell:AppsFolder\\${pkg}!App`])
  return {
    show: open,
    // No /F: that sends its windows a close message. Signed out, it exits on that; signed in, it only hides.
    ask: () => void run('taskkill.exe', ['/IM', 'WhatsApp.Root.exe']),
    running: () => /WhatsApp\.Root\.exe/i.test(run('tasklist.exe', ['/FI', 'IMAGENAME eq WhatsApp.Root.exe', '/NH']).stdout || ''),
    stop: () => psNow(EXIT, 25_000),
    saving: () => existsSync(lock),
    // With the port: as the person would open it. Without (the last start): minimised
    // and without taking the keyboard, so it doesn't land on top of what they are doing.
    start: (port, show) => port || show ? open() : psLater(QUIETLY.replace('PKG', pkg)),
    before: (port) => {
      had = (ps(`[Environment]::GetEnvironmentVariable('${WEBVIEW_ARGS}','User')`).stdout || '').replace(/--remote-debugging-port=\S+/g, '').trim() || null // one left by a connect that was cut short isn't theirs
      const next = [had, `--remote-debugging-port=${port}`].filter(Boolean).join(' ')
      ps(`[Environment]::SetEnvironmentVariable('${WEBVIEW_ARGS}','${next.replace(/'/g, "''")}','User')`)
    },
    after: () => void ps(`[Environment]::SetEnvironmentVariable('${WEBVIEW_ARGS}',${had ? `'${had.replace(/'/g, "''")}'` : '$null'},'User')`),
  }
}

// ── ZapZap (Linux) ──────────────────────────────────────────────────────
export function zapzapSteps(env = process.env): UnlockSteps {
  const flatpak = zapzapIsFlatpak(env)
  if (!flatpak && run('which', ['zapzap']).status !== 0) throw new CaptureError('wa_not_installed', "ZapZap isn't on this computer.")
  return {
    running: () => (flatpak ? (run('flatpak', ['ps', '--columns=application']).stdout || '').split('\n').some((l) => l.trim() === ZAPZAP_FLATPAK) : run('pgrep', ['-x', 'zapzap']).status === 0),
    // ZapZap quits properly on SIGTERM, saving as it goes. Its own process, by name, in a Flatpak too:
    // `flatpak kill` gives it no chance to save.
    stop: () => void run('pkill', ['-TERM', '-u', String(process.getuid?.() ?? ''), '-x', 'zapzap']),
    start: (port) => flatpak
      ? detached('flatpak', ['run', ...(port ? [`--env=QTWEBENGINE_REMOTE_DEBUGGING=127.0.0.1:${port}`] : []), ZAPZAP_FLATPAK])
      : detached('zapzap', [], port ? { ...env, QTWEBENGINE_REMOTE_DEBUGGING: `127.0.0.1:${port}` } : env),
  }
}

export function stepsFor(platform: string = process.platform, env = process.env): UnlockSteps {
  if (platform === 'win32') return windowsSteps(env)
  if (platform === 'linux') return zapzapSteps(env)
  throw new CaptureError('not_supported', 'On a Mac, Waffles already reads message text from the WhatsApp app.')
}

// Close the app and wait until it has gone, files and all. False: it is still open. Its own Exit
// first; if it is still there after `nudgeMs`, ask as its close button does (enough when it is signed
// out); and if that does nothing either (started with Windows, it has no window or icon yet), bring its
// window up and begin again. Never by force.
async function close(steps: UnlockSteps, ms: number, nudgeMs: number) {
  const t0 = Date.now()
  for (let step = 0; ; step++) {
    if (step % 3 === 0) await steps.stop()
    else if (step % 3 === 1) steps.ask?.()
    else steps.show?.()
    for (const asked = Date.now(); steps.running(); ) {
      if (Date.now() - t0 > ms) return false
      if (Date.now() - asked > nudgeMs) break
      await sleep(Math.min(300, nudgeMs))
    }
    if (!steps.running()) break
  }
  // A lock left by a crash would never go, so this wait only has a limit, no verdict.
  for (const t0 = Date.now(); steps.saving?.() && Date.now() - t0 < 10_000; ) await sleep(100)
  return true
}

// Start the app and see that it did: a start can come to nothing (asked too soon after it
// closed, or the quiet way stopped by an antivirus), and it must never be left closed.
async function open(steps: UnlockSteps, port: number | null, ms: number, show = false) {
  for (let tries = 0; tries < 3; tries++) {
    await steps.start(port, show || tries > 0)
    for (const t0 = Date.now(); Date.now() - t0 < ms; ) { if (steps.running()) return true; await sleep(Math.min(300, ms)) }
  }
  return steps.running()
}

// Open WhatsApp for the person to see (to sign in on it). False: it isn't on this computer.
export async function openWhatsApp(steps?: UnlockSteps): Promise<boolean> {
  try {
    const s = steps || stepsFor()
    if (s.running()) { s.show?.(); return true }
    return await open(s, null, 8_000, true)
  } catch { return false }
}

// Does a browser's debugging port answer here? Slow counts as yes; refused, or something else there, as no.
export async function portAnswers(port: number): Promise<boolean> {
  try { return /webSocketDebuggerUrl|"Browser"/.test(await (await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(3_000) })).text()) } catch (e) { return (e as Error).name === 'TimeoutError' }
}

// Chromium's own clean shutdown, over its debugging port.
async function endBrowser(port: number): Promise<void> {
  try {
    const { webSocketDebuggerUrl: url } = await (await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(3_000) })).json() as { webSocketDebuggerUrl: string }
    const ws = new WebSocket(url.replace(/^ws:\/\/[^/]+/, `ws://127.0.0.1:${port}`))
    await new Promise<void>((done) => { ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'Browser.close' })); ws.onclose = ws.onerror = () => done(); setTimeout(done, 5_000) })
  } catch {}
}

// Restart the app with the port, read the key, restart it without. Returns the capture.
export async function unlock(o: { steps?: UnlockSteps; port?: number; timeoutMs?: number; closeMs?: number; settleMs?: number; nudgeMs?: number; startMs?: number; lookMs?: number; answers?: (port: number) => Promise<boolean>; endBrowser?: (port: number) => Promise<void>; left?: (port: number) => void; say?: (line: string) => void; log?: (...a: unknown[]) => void; capture?: typeof captureKeys } = {}): Promise<Capture> {
  const steps = o.steps || stepsFor()
  const say = o.say || (() => {})
  const closeMs = o.closeMs ?? 60_000 // starting PowerShell alone can take half of it on a slow computer
  const nudgeMs = o.nudgeMs ?? 4_000
  const startMs = o.startMs ?? 8_000
  const lookMs = o.lookMs ?? 8_000
  const port = o.port ?? (await freePort())
  let opened = false
  let signedOut = false
  let stuck = false
  let set = false
  // Close the copy with the port and open it without, and look rather than assume: the port belongs to
  // the app's browser part, which can outlive it on a slow computer and be joined by the next copy, and
  // Windows can hand a copy started at once the old setting.
  const answers = o.answers || portAnswers
  const reopen = async () => {
    for (let tries = 0; tries < 3; tries++) {
      // A slow computer gets longer to close it.
      if (!(await close(steps, closeMs, nudgeMs))) {
        // This copy is ours and has the port, so its browser part can be told to shut down properly through it.
        await (o.endBrowser || endBrowser)(port)
        if (!(await close(steps, closeMs, nudgeMs)) && await answers(port)) return false
      }
      for (const t0 = Date.now(); Date.now() - t0 < closeMs && await answers(port); ) await sleep(300)
      if (!(await open(steps, null, startMs, signedOut))) o.log?.('whatsapp: it did not start again after its key was read')
      let there = false
      for (const t0 = Date.now(); !(there = await answers(port)) && Date.now() - t0 < lookMs; ) await sleep(300)
      if (!there) return true
      o.log?.('whatsapp: it came back with the debugging port; once more')
    }
    return false
  }
  try {
    if (steps.running()) { say('Closing WhatsApp…'); if (!(await close(steps, closeMs, nudgeMs))) { stuck = true; throw new CaptureError('wa_capture_still_running', "WhatsApp didn't close. Quit it yourself (also from its icon by the clock, if it has one), then try again.") } }
    say('Starting WhatsApp to read its key…')
    const reading = (o.capture || captureKeys)({ port, timeoutMs: o.timeoutMs, log: o.log })
    reading.catch(() => {})
    opened = true
    // Only now that it has closed: any copy started while the port is set has it open, and closing can start one (`show`).
    set = true
    steps.before?.(port)
    if (!(await open(steps, port, startMs))) throw new CaptureError('wa_capture_no_app', "WhatsApp didn't start. Open it yourself, then try again.")
    const capture = await reading
    await sleep(o.settleMs ?? 5_000) // it has only just loaded: let it finish what it does first
    return capture
  } catch (e) {
    signedOut = (e as { code?: string }).code === 'wa_capture_signed_out'
    throw e
  } finally {
    if (set) try { steps.after?.() } catch {}
    // It didn't close when asked, but it may since: never leave it closed.
    if (stuck) { await sleep(Math.min(nudgeMs, 2_000)); if (steps.running()) steps.show?.(); else await open(steps, null, startMs, true) }
    // The port stays open for as long as that run of the app does: start it again the ordinary way.
    if (opened) {
      say('Restarting WhatsApp the ordinary way…')
      // Signed out, the person has to sign in on it next: in front, not minimised.
      if (!(await reopen())) {
        say('WhatsApp stayed open. Quit it and open it again now: until then, other programs on this computer could control it.')
        o.log?.('whatsapp: it still has the debugging port after its key was read')
        o.left?.(port)
      }
    }
  }
}

// Where the capture goes for the node to pick up (it removes the file).
export function saveCapture(home: string, capture: Capture): string {
  const dir = join(home, 'bridges', 'whatsapp-windows')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const path = join(dir, 'capture.json')
  writePrivate(path, JSON.stringify(capture))
  return path
}
