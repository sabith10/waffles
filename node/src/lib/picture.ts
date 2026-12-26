// Reading a picture file another app keeps, by a path that app wrote down.

import { readFileSync, realpathSync, statSync } from 'node:fs'
import { resolve, sep } from 'node:path'

// What a picture is, from its first bytes; null for anything a browser
// wouldn't show as one (the file's name is not trusted).
export function pictureMime(b: Uint8Array): string | null {
  const at = (i: number, s: string) => b.length >= i + s.length && [...s].every((c, k) => b[i + k] === c.charCodeAt(0))
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg'
  if (b[0] === 0x89 && at(1, 'PNG')) return 'image/png'
  if (at(0, 'GIF8')) return 'image/gif'
  if (at(0, 'RIFF') && at(8, 'WEBP')) return 'image/webp'
  return null
}

// The picture at `path` inside `root`, or null: not there, not a picture, too
// big, or a path (or a link) that leads out of `root`.
export function readPicture(root: string, path: string, max: number): { data: Uint8Array; mime: string } | null {
  try {
    const base = realpathSync(root)
    const file = realpathSync(resolve(base, path))
    if (!file.startsWith(base + sep)) return null
    const st = statSync(file)
    if (!st.isFile() || st.size > max) return null
    const data = readFileSync(file)
    const mime = pictureMime(data)
    return mime ? { data, mime } : null
  } catch {
    return null
  }
}
