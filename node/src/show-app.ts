// Bring the Waffles app's window to the front, starting the app if need be.
// Every desktop app keeps one copy per home, and opening it again shows that
// copy's window (Waffles.app through `open`, WafflesApp.exe and waffles-app by
// asking the copy that runs). False when there is no app here, or it couldn't
// start: the caller opens the browser instead.
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { showMacApp } from './mac'
import { winAppExecutable } from './service'

// The app installed for this home on Windows or Linux, or null.
export function installedApp(home: string, o: { platform?: string; env?: Record<string, string | undefined>; execPath?: string } = {}): string | null {
  const platform = o.platform ?? process.platform
  const env = o.env ?? process.env
  if (platform === 'win32') return winAppExecutable(o.execPath ?? process.execPath) || winAppExecutable(join(home, 'bin', 'waffles.exe'))
  if (platform !== 'linux' || !(env.DISPLAY || env.WAYLAND_DISPLAY)) return null // over SSH there is no window to show
  const app = join(home, 'bin', 'waffles-app')
  return existsSync(app) ? app : null
}

export async function showApp(home: string, app: string | null = installedApp(home), waitMs = 2000): Promise<boolean> {
  if (process.platform === 'darwin') return showMacApp(home)
  if (!app) return false
  // What an AI app set for its own `waffles mcp` isn't for the app.
  const { WAFFLES_AGENT, WAFFLES_KEEP_RUNNING, ...env } = process.env
  try {
    const p = Bun.spawn([app], { env: { ...env, WAFFLES_HOME: resolve(home) }, stdio: ['ignore', 'ignore', 'ignore'], detached: true })
    p.unref()
    // It stays (the first copy) or leaves with 0 (it asked the running copy). An early
    // failure, such as GTK missing on Linux, means no window.
    const code = await Promise.race([p.exited, Bun.sleep(waitMs).then(() => 0)])
    return code === 0
  } catch { return false }
}
