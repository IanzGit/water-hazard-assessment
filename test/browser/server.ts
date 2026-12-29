import { createServer } from 'node:http'
import { resolve } from 'node:path'
import { build } from 'esbuild'
import { createRoofMapsStore, roofMapsHandler } from '../../src/host.ts'
import { ROOF_MAPS_ROUTE, STATIC_DATA_SOURCE_DIR } from '../../src/contracts.ts'
import { loadMineDataContext, loadAssessmentSpatialData } from '../../src/services/roof-water-warning/mine-data.ts'
import { analyzeStaticWaterHazard } from '../../src/services/roof-water-warning/static-assessment.ts'

// 只在回环地址提供本地夹具。服务端模拟可信会话，图件计算、领取和渲染使用插件实现。
const owner = { appId: 'local', userId: 'local-user', sessionId: 'demo' }
const store = createRoofMapsStore()
const handler = roofMapsHandler({
  async authorize(_, session) { if (session !== owner.sessionId) throw new Error('其他会话') },
}, { async binding() { return owner } }, owner.appId, store)
const signal = new AbortController().signal
const mineContext = await loadMineDataContext({
  appId: 'local', pluginRoot: process.cwd(), mineCatalogFile: resolve('mines.yaml'), staticDataDir: resolve(STATIC_DATA_SOURCE_DIR),
}, signal)
const spatial = await loadAssessmentSpatialData(mineContext, 'I040206')
const result = await analyzeStaticWaterHazard(mineContext.mine, 'I040206', spatial, signal)
if (result.mapData?.maps.length !== 3) throw new Error('请检查本地静态资料')

const bundle = await build({
  bundle: true, platform: 'browser', write: false, define: { 'process.env.NODE_ENV': '"production"' },
  stdin: { resolveDir: process.cwd(), contents: `
    import { createElement as h } from 'react'
    import { createRoot } from 'react-dom/client'
    import { RoofMaps, visibleViews } from './src/client.ts'
    const root = createRoot(document.getElementById('root'))
    const view = { session: 'demo', roofMaps: location.pathname.split('/').pop() }
    const select = document.querySelector('select')
    function render() {
      const views = visibleViews(select.value, [{ seq: 1, value: view }], 1)
      root.render(views.map(value => h(RoofMaps, { ...value, key: value.roofMaps })))
    }
    select.onchange = render
    render()
  ` },
})
const server = createServer((req,res) => {
  const path = new URL(req.url!, 'http://localhost').pathname
  if (path.startsWith(ROOF_MAPS_ROUTE + '/')) return handler(req,res)
  res.setHeader('cache-control','no-store')
  if (path === '/') {
    res.writeHead(302,{ location: '/view/' + store.publish(owner,result.mapData!) }).end()
  } else if (path === '/client.js') {
    res.writeHead(200,{ 'content-type':'text/javascript' }).end(bundle.outputFiles[0].contents)
  } else if (/^\/view\/[a-f0-9-]+$/.test(path)) {
    res.writeHead(200,{ 'content-type':'text/html; charset=utf-8' }).end(`<!doctype html>
      <meta name="viewport" content="width=device-width, initial-scale=1">
      <title>顶板水害图件本地验收</title><style>body{font:14px system-ui;margin:16px;color:#243449}</style>
      <a href="/">新研判</a>　<select aria-label="会话"><option>demo</option><option>other</option></select>
      <main id="root"></main><script src="/client.js"></script>`)
  } else res.writeHead(404).end()
})
server.listen(0,'127.0.0.1', () => {
  const address = server.address()
  if (typeof address === 'object' && address) console.log('http://127.0.0.1:' + address.port)
})
