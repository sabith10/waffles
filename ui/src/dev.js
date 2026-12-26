// The dev page (dist/dev.html): the panel on the demo backend.
import { connectDemo } from './demo.js'
import { run } from './run.js'

const { conn, view, params } = await run(connectDemo)

// ?demo= drivers, as in the mockups: [chat, message to send]
const DEMOS = {
  demo: ['dm-finn', 'hey can you take a look at my demo?'],
  schedule: ['dm-finn', 'can we grab 30 min thursday?'],
  theo: ['br-theo', null],
  mum: ['br-mum', null],
}
const demo = DEMOS[params.get('demo')]
if (demo) {
  const [chatId, text] = demo
  if (!params.get('chat') && params.get('layout') !== 'inline') view.open(chatId, { expand: false })
  if (text) setTimeout(() => conn.call('send', { chat: chatId, text }), Number(params.get('at')) || 600)
}
