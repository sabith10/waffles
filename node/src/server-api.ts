// The server's HTTP API, from the node's side (docs/protocol.md).
// Nodes authenticate with `Authorization: Bearer <deviceToken>`.

import type { User } from './paths'

export type ServerDevice = { deviceId: string; boxPub: string; signPub: string; name?: string; lastSeen?: number | string }
export type Contact = { user: User; relationship?: Record<string, unknown>; identities?: unknown[] }

export class ServerError extends Error {
  constructor(public status: number, message: string) {
    super(message)
  }
}

export function serverApi(base: string, token?: string) {
  async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await fetch(base + path, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    let data: any
    try { data = text ? JSON.parse(text) : {} } catch { data = { error: text } }
    if (!res.ok) throw Object.assign(new ServerError(res.status, data?.error?.message || data?.error || `${res.status} ${res.statusText}`), { data })
    return data as T
  }

  // Raw bytes, for blobs (encrypted file contents).
  async function bytes(method: 'GET' | 'POST', path: string, body?: Uint8Array): Promise<Response> {
    const res = await fetch(base + path, {
      method,
      headers: { ...(body ? { 'content-type': 'application/octet-stream' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body as BodyInit | undefined,
    })
    if (!res.ok) {
      const text = await res.text()
      let data: any
      try { data = JSON.parse(text) } catch { data = { error: text } }
      throw Object.assign(new ServerError(res.status, data?.error?.message || data?.message || data?.error || `${res.status} ${res.statusText}`), { data })
    }
    return res
  }

  return {
    putBlob: async (ciphertext: Uint8Array) => (await (await bytes('POST', '/api/blobs', ciphertext)).json()) as { id: string; size: number },
    getBlob: async (id: string) => new Uint8Array(await (await bytes('GET', `/api/blobs/${encodeURIComponent(id)}`)).arrayBuffer()),

    // Device-code sign-in (waffles login).
    deviceStart: (b: { name: string; boxPub: string; signPub: string }) =>
      call<{ deviceCode: string; userCode: string; verifyUrl: string; interval?: number; expiresIn?: number }>('POST', '/api/device/start', b),
    devicePoll: (deviceCode: string) =>
      call<{ deviceToken?: string; user?: User; deviceId?: string; pending?: boolean; error?: string }>('POST', '/api/device/poll', { deviceCode }),

    me: () => call<{ user: User; devices: ServerDevice[] }>('GET', '/api/me'),
    contacts: () => call<Contact[]>('GET', '/api/contacts'),
    feedback: (b: { text: string; context?: Record<string, unknown> }) => call<{ ok: boolean; id: string; delivered: string[]; note: string }>('POST', '/api/feedback', b),
    devices: (userId: string) => call<ServerDevice[]>('GET', `/api/users/${encodeURIComponent(userId)}/devices`),
    // kind 'group': one link for a group chat (many people, group tier).
    invite: (o: { kind?: 'person' | 'group'; tier?: string; label?: string; days?: number; maxUses?: number } = {}) =>
      call<{ code: string; url: string; kind?: string; tier?: string; label?: string | null; expiresAt?: number; maxUses?: number | null }>('POST', '/api/invites', o),
    // Who people are on each channel (contacts only), and WhatsApp's reverse OTP.
    whatsappSelf: (phone: string) => call<{ ok: boolean }>('POST', '/api/identities/whatsapp/self', { phone }),
    attestWhatsApp: (b: { code: string; phone?: string; hidden?: boolean }) =>
      call<{ user: User; phone: string }>('POST', '/api/whatsapp/attest', b),
    setTier: (userId: string, tier: string) => call<{ tier: string }>('PUT', `/api/relationships/${encodeURIComponent(userId)}`, { tier }),
    groups: () => call<{ id: string; chat: string; title: string; url: string; members: string[] }[]>('GET', '/api/groups'),
    acceptInvite: (code: string) => call<unknown>('POST', `/api/invites/${encodeURIComponent(code)}/accept`),
  }
}

export type ServerApi = ReturnType<typeof serverApi>

// http(s)://host → ws(s)://host/ws/node
export function wsUrl(base: string) {
  return base.replace(/^http/, 'ws') + '/ws/node'
}
