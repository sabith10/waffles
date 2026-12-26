// Can this host link WhatsApp (and Slack)? If it has no bridge tool, the
// sidebar shows no connect buttons at all, rather than ones that fail.

// An error that means "this host has no bridge tool", not "linking failed".
export function bridgeUnavailable(e) {
  if (!e) return false
  const code = String(e.code ?? e.data?.code ?? '')
  const msg = String(e.message ?? e ?? '')
  return /^(not_allowed|unknown_method|unknown_tool|tool_not_found|-32601|-32602)$/.test(code) ||
    /unknown tool|tool .*not found|not found.*tool|no such tool|unknown method|not from here/i.test(msg)
}

// Ask once at start-up. Resolves true (show the buttons) or false (hide them).
// Anything else going wrong (offline, the Mac asleep) keeps them: the link
// card explains those errors itself.
export async function probeBridge(call) {
  try {
    await call('bridge', { op: 'status', network: 'whatsapp' })
    return true
  } catch (e) {
    return !bridgeUnavailable(e)
  }
}
