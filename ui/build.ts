// Builds the sidebar into single self-contained HTML files (MCP App resources
// must be one document): inlines the bundled JS and the CSS.
//   dist/sidebar.html  what people get (src/main.js): window.__WAFFLES__ → local, in a frame → mcp-app
//   dist/setup.html    the Windows app's first-run screens (src/setup.js), built into WafflesApp.exe
//   dist/dev.html      for development (src/dev.js): the demo, a made-up world from shared/sim.js
// The demo is in dev.html only; this fails if any of it reaches sidebar.html.
import { mkdir } from 'node:fs/promises'
import { DEMO_MARKS, demoIn } from './demo-marks'

const dir = import.meta.dir
async function bundle(entry: string) {
  const out = await Bun.build({
    entrypoints: [`${dir}/src/${entry}`],
    target: 'browser',
    format: 'esm',
    minify: true,
    splitting: false,
  })
  if (!out.success) {
    for (const l of out.logs) console.error(l)
    process.exit(1)
  }
  return (await out.outputs[0].text()).replace(/<\/script/gi, '<\\/script')
}
const js = await bundle('main.js')
const devJs = await bundle('dev.js')
if (demoIn(js).length) {
  console.error(`the demo is in the panel people get (found: ${demoIn(js).join(', ')}); it belongs in dev.js only`)
  process.exit(1)
}
if (demoIn(devJs).length !== DEMO_MARKS.length) {
  console.error(`DEMO_MARKS is out of date: dev.html has only ${demoIn(devJs).join(', ')}`)
  process.exit(1)
}
// The display serif (Letter White): Georgia where the system has it (Mac,
// Windows, iPhone); elsewhere (Android, Linux) a bundled open serif, Source
// Serif 4 (SIL OFL, src/fonts/OFL.txt), inlined as data: URIs because the
// hosts' CSP blocks font fetches. Files are unmodified.
const font = async (f: string) => `url(data:font/woff2;base64,${Buffer.from(await Bun.file(`${dir}/src/fonts/${f}`).arrayBuffer()).toString('base64')}) format("woff2")`
const fonts = `@font-face{font-family:"Waffles Serif";font-style:normal;font-weight:400;font-display:swap;src:${await font('serif-regular.woff2')}}
@font-face{font-family:"Waffles Serif";font-style:italic;font-weight:400;font-display:swap;src:${await font('serif-italic.woff2')}}
`
const css = fonts + (await Bun.file(`${dir}/src/style.css`).text())
const tpl = await Bun.file(`${dir}/src/index.html`).text()
const page = (js: string) =>
  tpl
    .replace('<!--WAFFLES_HEAD-->', '')
    .replace('/*WAFFLES_CSS*/', () => css)
    .replace('/*WAFFLES_JS*/', () => js)

// Setup has its own small stylesheet and no font files: Windows has Georgia. Nothing in it may
// load from anywhere, and it talks only to the app (its CSP).
const setup = (await Bun.file(`${dir}/src/setup.html`).text())
  .replace('/*SETUP_CSS*/', await Bun.file(`${dir}/src/setup.css`).text())
  .replace('/*SETUP_JS*/', await bundle('setup-page.js').then((js) => js.replaceAll('$', '$$$$')))

await mkdir(`${dir}/dist`, { recursive: true })
await Bun.write(`${dir}/dist/setup.html`, setup)
await Bun.write(`${dir}/dist/sidebar.html`, page(js))
await Bun.write(`${dir}/dist/dev.html`, page(devJs))
const kb = (s: string) => `${(new TextEncoder().encode(s).length / 1024).toFixed(0)} KB`
console.log(`dist/sidebar.html ${kb(page(js))}  dist/dev.html ${kb(page(devJs))}`)
