// Text that is only in the demo (shared/sim.js, src/demo-chats.js, src/demo.js):
// how build.ts and the tests tell that none of it is in the panel people get.
export const DEMO_MARKS = ['dm-finn', 'demo day slot list', 'Northwind', 'The demo only does', 'staging.waffles.to']
export const demoIn = (text: string) => DEMO_MARKS.filter((m) => text.includes(m))
