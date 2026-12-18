import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { readFile } from 'node:fs/promises'
import { dirname, resolve, join } from 'node:path'
import { build } from 'esbuild'
import { artifactHandler, ResourceAccessError } from '@dsh-industry/analysis-runtime/runtime/routes'
import { roofMapsRoute } from '../../src/services/roof-water-warning/map-protocol.ts'
import { buildPlugin } from '../../scripts/build.mjs'
import { runtimeFixture } from '../fixtures/runtime.ts'
import { csvFixture, facesCsv } from '../fixtures/static-csv.ts'
import { staticFiles } from '../../src/services/roof-water-warning/config.ts'

const root = resolve(import.meta.dirname, '../..')
const cleanups: (() => Promise<void>)[] = []
await buildPlugin(root)
const entry = await build({
  absWorkingDir: root,
  entryPoints: ['test/browser/entry.tsx'],
  write: false,
  bundle: true,
  platform: 'browser',
  format: 'esm',
  jsx: 'automatic',
  target: 'es2022',
  define: { 'process.env.NODE_ENV': '"production"' },
})
const lifecycle = { after: (cleanup: () => Promise<void>) => cleanups.push(cleanup) }
const toolName = 'analyze_roof_water_warning'
const staticDataDir = await csvFixture(lifecycle)
const runtime = await runtimeFixture(lifecycle, [toolName], { staticDataDir }, 3600_000)
const regionalDataDir = await csvFixture(lifecycle, { [staticFiles.faces]: facesCsv('OTHER-1') })
const regional = await runtimeFixture(lifecycle, [toolName], { staticDataDir: regionalDataDir }, 3600_000)
const events: Record<string, any[]> = {}
const answers: Record<string, string> = {}
const signal = runtime.signal
let seq = 0
function event(meta: any) {
  return { type: 'tool/result', seq: ++seq, data: { turn: 1, message: { isError: false }, meta } }
}
async function query(fixture: typeof runtime, callId: string) {
  const tool = fixture.registry.get(toolName)
  const value = await tool.execute({ workface: 'I040206', static_only: true }, { name: toolName, agent: fixture.agent, callId, signal })
  return { value, event: event(tool.output.presentationMeta({}, value)) }
}
const roof = await query(runtime, 'roof')
if (!roof.value.roofMaps) throw new Error('顶板浏览器夹具缺少三图数据')
events.roof = [roof.event]
answers.roof = roof.value.answer
const roofArea = await query(regional, 'roof-area')
if (!roofArea.value.roofMaps) throw new Error('顶板浏览器夹具缺少区域分区图')
events.roof_area = [roofArea.event]
answers.roof_area = roofArea.value.answer
// 验收允许人工浏览一小时，不依赖真实用户或真实系统凭据。
const access = {
  authorize: async (req: any, session: string) => {
    if (session !== 'root-1' || !String(req.headers.cookie).includes('water-fixture=1')) {
      throw new ResourceAccessError(403, 'forbidden')
    }
  },
}
for (const fixture of [runtime, regional]) fixture.ctx.get = (name: string) => name === 'userAccess' ? access : undefined
const artifacts = artifactHandler(access, runtime.artifacts)
const regionalArtifacts = artifactHandler(access, regional.artifacts)
const analysisRoot = dirname(
  createRequire(import.meta.url).resolve('@dsh-industry/analysis-runtime/package.json'),
)
const server = createServer(async (req, res) => {
  const url = new URL(req.url!, 'http://fixture')
  const id = url.pathname.slice(roofMapsRoute.length + 1)
  const isRegional = id === roofArea.value.roofMaps
  if (url.pathname.startsWith(roofMapsRoute + '/')) {
    return (isRegional ? regional : runtime).routes.get(roofMapsRoute)!(req, res)
  }
  if (url.pathname.startsWith('/api/analysis/artifacts/')) {
    return (roofArea.value.downloads.some((entry: { id: string }) => url.pathname.includes(entry.id)) ? regionalArtifacts : artifacts)(req, res)
  }
  if (url.pathname === '/fixture.json') {
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ cases: events, answers }))
    return
  }
  if (url.pathname === '/entry.js') {
    res.setHeader('content-type', 'application/javascript')
    res.end(entry.outputFiles[0].contents)
    return
  }
  const files: Record<string, string> = {
    '/water-client.js': join(root, 'dist/client.js'),
    '/analysis-client.js': join(analysisRoot, 'dist/client.js'),
  }
  if (files[url.pathname]) {
    res.setHeader('content-type', 'application/javascript')
    res.end(await readFile(files[url.pathname]))
    return
  }
  if (url.pathname !== '/') {
    res.writeHead(404)
    res.end()
    return
  }
  res.setHeader('Set-Cookie', 'water-fixture=1; Path=/; HttpOnly; SameSite=Lax')
  res.setHeader('content-type', 'text/html; charset=utf-8')
  res.end(
    '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>水害插件验收</title><link rel="icon" href="data:,"><div id="root"></div><script type="module" src="/entry.js"></script></html>',
  )
})
await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
console.log(
  JSON.stringify({
    browserFixture: 'http://127.0.0.1:' + (server.address() as any).port,
    pid: process.pid,
    cases: Object.keys(events),
    syntheticCsv: true,
  }),
)
let closing = false
async function close() {
  if (closing) {
    return
  }
  closing = true
  server.closeAllConnections()
  await new Promise<void>(resolve => server.close(() => resolve()))
  for (const cleanup of cleanups) {
    await cleanup()
  }
}
process.on('SIGINT', () => void close())
process.on('SIGTERM', () => void close())
