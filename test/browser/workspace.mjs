// 从正式客户端包启动 Chromium。仅模拟 DSH 会话、上游读数和权限，走真实工具、资源路由及研判计算。
import { createServer } from 'node:http'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { resolve, join } from 'node:path'
import { mkdtemp, readFile, rm, rmdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { build } from 'esbuild'
import assert from 'node:assert/strict'
import { tools } from '../../src/index.ts'
import { createRoofMapsStore } from '../../src/host.ts'
import { createSnapshots, workspaceHandler } from '../../src/host.ts'
import { loadMineConfig } from '../../src/services/roof-water-warning/mine-data.ts'
import {
  formatPlatformCalendarTime as stamp,
  resolveAssessmentTime,
} from '../../src/services/roof-water-warning/dynamic-assessment.ts'
import { GEOLOGY_TOOL_NAME, ROOF_MAPS_VERSION, WARNING_NAMES, WORKSPACE_ROUTE } from '../../src/contracts.ts'

const root = resolve(import.meta.dirname, '../..')
const require = createRequire(
  resolve(process.env.DSH_PLATFORM_ROOT || resolve(root, '../../../..'), 'apps/web/package.json'),
)
const { chromium } = require('@playwright/test')
const owner = {
  appId: 'test',
  userId: 'demo',
  sessionId: 'root',
  tools: [GEOLOGY_TOOL_NAME, ...Object.values(tools).map((t) => t.capability.name)],
}
const config = { appId: owner.appId, pluginRoot: root }
let assessmentConfig = config
let omitBoreholeHistory = false
const mine = await loadMineConfig(join(root, 'dist/mines.yaml'))
const points = [mine.rainfall, mine.inflow, mine.drainage, mine.boreholes.Z6].map((p, i) => ({
  PointId: p.pointId,
  Code: p.code,
  UnitId: mine.platformUnitId,
  SubSysId: mine.subSysId,
  Unit: ['mm/min', 'm³/min', 'm³', 'm'][i],
  Name: ['雨量', '涌水', '排水', 'Z6'][i],
  ValueTypeId: [18532, 10501, 10501, 12001][i],
  IsSum: i === 2,
}))
function mock({ action, params }) {
  if (action === 'water-point-definitions') return points
  const current = resolveAssessmentTime(undefined)
  const sample = (PointId, t, Value) => ({
    PointId,
    ValueTime: stamp(t),
    Value,
    ValueValid: 1,
    DevStatusId: 110,
    ValueStatusId: 1,
  })
  if (action === 'water-point-realtime')
    return points
      .filter((p) => params.pointIds.split(',').includes(String(p.PointId)))
      .map((p) => sample(p.PointId, current, [0, 12, 30000, 928.52][points.indexOf(p)]))
  const id = Number(params.pointIds)
  if (omitBoreholeHistory && id === mine.boreholes.Z6.pointId) return []
  const start = Date.parse(params.startTime.replace(' ', 'T') + 'Z'),
    end = Date.parse(params.endTime.replace(' ', 'T') + 'Z')
  const rows = []
  for (let t = start; t < end; t += 3600000) {
    if (action === 'water-hourly-history') rows.push({ PointId: id, StaTime: stamp(t), StatusId: 1, AvgValue: 12 })
    else
      rows.push(
        sample(
          id,
          t,
          id === mine.rainfall.pointId ? 0 : id === mine.drainage.pointId ? 30000 : 928 + Math.sin(t / 1e7),
        ),
      )
  }
  return rows
}
let assessmentDelivery
const savedResults = []
let geologyDenied = false
let monitoringRequestCount = 0
let turn = 0,
  denied = false
const snapshots = createSnapshots()
const runtime = {
  binding: async (id) => ({ ...owner, sessionId: id }),
  rootOf: () => owner,
  authorize: async (_session, _kind, tool) => {
    if (denied || (geologyDenied && tool === 'mcp__control-platform__geology')) throw Error('已撤权')
  },
}
const ctx = {
  shellRuntime: runtime,
  coalWaterHazard: { snapshots, roofMaps: createRoofMapsStore() },
  analysis: {
    taskIdentity: () => ({ session: 'root', task: 'root', run: String(turn) }),
    taskResults: { list: async () => savedResults, save: async record => savedResults.push(record) },
  },
  coalApplication: {
    services: {
      forPlugin: () => ({
        call: async (_id, _v, _op, q) => {
          monitoringRequestCount++
          return { source: { complete: true }, rows: mock(q.arguments) }
        },
      }),
    },
  },
}
const handler = workspaceHandler({ authorize: async () => {} }, runtime, config, snapshots)
const client = await readFile(join(root, 'dist/client.js'))
const harness = await build({
  bundle: true,
  platform: 'browser',
  write: false,
  define: { 'process.env.NODE_ENV': '"production"' },
  stdin: {
    resolveDir: root,
    contents: `
import React from 'react'
import {createRoot} from 'react-dom/client'
const list={ids:['root','other'],byId:{root:{displayTitle:'当前会话',retainedBy:{mainView:1}},other:{displayTitle:'其他会话',retainedBy:{}}}}
let view,side
const events={entries:[]}
const binding={sessionId:'root',eventSource:{subscribe:()=>()=>{},getSnapshot:()=>events},session:{
  sessionId:'root',beginSubmission:()=>({requestId:crypto.randomUUID()}),
  async prompt(content,mode,signal,rpcId){
    const {meta,run,toolName,args}=await window.executeJob(content[0].text)
    const push=(type,data)=>events.entries.push({type:'event',event:{type,data,seq:run}})
    push('turn/start',{turn:run})
    push('user/message',{source:{kind:'user',rpcId}})
    push('tool/call',{turn:run,name:toolName,callId:String(run),arguments:JSON.stringify(args)})
    push('tool/result',{turn:run,message:{role:'tool',toolCallId:String(run)},meta})
    push('turn/end',{turn:run,reason:{kind:'completed'}})
    return {ok:true,value:{accepted:true}}
  }
}}
const subs=new Set()
window.switchSession=()=>{list.byId.root.retainedBy={};list.byId.other.retainedBy={mainView:1};for(const f of subs)f()}
let state=list
window.__ModuleLoader__={load({factory}){
 const plugin=factory(name=>{if(name!=='react') throw Error(name);return React})
 plugin.apply({uiConversation:{events:{register(){}}},slots:{inject:(name,fn)=>fn(),register:(spec,c)=>{
 if(spec.name==='main')view=c
 if(spec.name==='sidebar.panellist')side=spec
 }},sessions:{list:{subscribe:f=>{const h=()=>{state={...list};f()};subs.add(h);return()=>subs.delete(h)},getSnapshot:()=>state},retain:()=>({ready:Promise.resolve(binding),release(){}})}})
 if(!view||side?.label!=='水害研判')throw Error('插槽未注册')
 createRoot(document.getElementById('mount')).render(React.createElement(view))
}}
`,
  },
})
const server = createServer((req, res) => {
  if (req.url.startsWith(WORKSPACE_ROUTE)) return handler(req, res)
  if (req.url === '/client.js') return res.writeHead(200, { 'content-type': 'application/javascript' }).end(client)
  if (req.url === '/h.js')
    return res.writeHead(200, { 'content-type': 'application/javascript' }).end(harness.outputFiles[0].contents)
  res
    .writeHead(200, { 'content-type': 'text/html;charset=utf-8' })
    .end(
      '<meta name="viewport" content="width=device-width, initial-scale=1"><style>body{margin:0}#mount{height:100vh}</style><div id="mount"></div><script src="/h.js"></script><script src="/client.js"></script>',
    )
})
const browser = await chromium.launch({ headless: true })
try {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = 'http://127.0.0.1:' + server.address().port
  const page = await browser.newPage({ viewport: { width: 1410, height: 850 } })
  await page.addInitScript(() => {
    // 固定打印视图留待核对。PDF 由同一份离线 HTML 的 Chromium 打印生成。
    window.print = () => { document.documentElement.dataset.testPrintInvoked = 'true' }
    const paths = new WeakMap()
    window.mapPaints = new WeakMap()
    for (const method of ['beginPath', 'moveTo', 'lineTo', 'closePath', 'stroke']) {
      const original = CanvasRenderingContext2D.prototype[method]
      CanvasRenderingContext2D.prototype[method] = function (...args) {
        if (method === 'beginPath') paths.set(this, { starts: [], lines: 0, closes: 0 })
        const path = paths.get(this)
        if (path && method === 'moveTo') path.starts.push(args)
        if (path && method === 'lineTo') path.lines++
        if (path && method === 'closePath') path.closes++
        if (method === 'stroke' && !args.length && path?.starts.length > 1) {
          window.mapPaints.set(this.canvas, { roadways: path, mineOutline: false })
        }
        if (method === 'stroke' && args.length && this.strokeStyle === '#344353') {
          const paint = window.mapPaints.get(this.canvas)
          if (paint) paint.mineOutline = true
        }
        return original.apply(this, args)
      }
    }
  })
  const errors = []
  const monitoringOffsets = []
  page.on('request', request => {
    const url = new URL(request.url())
    if (url.pathname.startsWith(WORKSPACE_ROUTE + '/monitoring/')) monitoringOffsets.push(url.searchParams.get('offset'))
  })
  page.on('pageerror', (e) => {
    console.error(e)
    errors.push(e.message)
  })
  page.setDefaultTimeout(8000)
  await page.exposeFunction('executeJob', async (text) => {
    const tool = Object.values(tools).find((t) => text.includes(t.capability.name))
    assert.ok(tool)
    const args = tool.validate(JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)))
    const exec = {
      name: tool.capability.name,
      callId: String(++turn),
      signal: new AbortController().signal,
      agent: { session: { seq: turn }, ctx: { tools: { get: () => true } } },
    }
    const value = await tool.execute(ctx, assessmentConfig, args, exec)
    assert.deepEqual(savedResults.at(-1).value, value)
    if (value.roofMaps) {
      assessmentDelivery = value
      const snapshot = snapshots.get(owner, value.receipt.id)
      assert.deepEqual(Object.keys(snapshot).sort(), ['assessment', 'job', 'maps', 'session'])
      assert.deepEqual(snapshot.assessment, value.assessment)
      assert.equal(snapshot.maps.version, ROOF_MAPS_VERSION)
      assert.equal(snapshot.maps.roadwayPolylines.length, 540)
    } else {
      assert.ok(value.source.requests.length)
      assert.equal('readings' in value, false)
      const snapshot = snapshots.get(owner, value.receipt.id)
      assert.deepEqual(snapshot.job, args)
      if (args.mode === 'current') {
        assert.deepEqual(Object.keys(snapshot).sort(), ['fetchedAt', 'job', 'readings'])
        assert.deepEqual(Object.keys(snapshot.readings[0]).sort(), ['code', 'status', 'time', 'unit', 'value'])
      } else {
        assert.equal(snapshot.unit, 'm')
        assert.deepEqual(Object.keys(snapshot.readings[0]).sort(), ['status', 'time', 'value'])
      }
    }
    return { meta: tool.presentationMeta(args, value), run: turn, toolName: tool.capability.name, args }
  })
  const shot = async (name) => {
    if (process.env.WH_PREVIEW) await page.screenshot({ path: join(process.env.WH_PREVIEW, name + '.png') })
  }
  const click = (name) => page.getByRole('button', { name, exact: true }).click()
  await page.goto(origin)
  await page.locator('.sensor').first().waitFor()
  assert.equal(await page.locator('.sensor').count(), 4)
  assert.equal(await page.locator('[data-point]').count(), 55)
  assert.equal(await page.locator('[data-face]').count(), 6)
  const homeRoads = page.locator('[data-map-layer="roadways"] polyline')
  assert.equal(await homeRoads.count(), 540)
  assert.equal(await homeRoads.evaluateAll(lines => lines.reduce((count, line) => count + line.points.length, 0)), 3946)
  await page.getByLabel('选择工作面').selectOption('I040205')
  await page.getByText('暂未登记研判参数', { exact: false }).waitFor()
  assert.ok(await page.getByRole('button', { name: '开始研判' }).isDisabled())
  await page.getByLabel('选择工作面').selectOption('I040206')
  await page.getByText('保护对象', { exact: false }).waitFor()
  await page.locator('.coal svg').waitFor()
  await page.locator('.coal').click()
  await page.locator('dialog').getByRole('columnheader', { name: '回采进尺' }).waitFor()
  await click('关闭')
  await click('刷新')
  await page.getByText('查询于', { exact: false }).waitFor()
  assert.ok(await page.locator('.coal').evaluate((e) => e.scrollHeight <= e.clientHeight + 1))
  assert.ok(await page.locator('.workspaceHome').evaluate(element => element.scrollHeight <= element.clientHeight + 1))
  await shot('home')
  await page.locator('.sensor').last().click()
  await click('查询历史')
  await page.locator('dialog table').waitFor()
  await shot('history')
  for (const label of ['近7天', '近30天', '自定义']) {
    await click(label)
    if (label === '自定义') {
      await page.getByLabel('查询开始').fill('2025-06-01T00:00')
      await page.getByLabel('查询结束').fill('2025-09-01T00:00')
      await page.getByLabel('采样类型').selectOption('hourly')
    }
    const previousPages = monitoringOffsets.length
    await click('查询历史')
    await page.locator('dialog table').waitFor()
    const count = label === '近7天' ? 168 : label === '近30天' ? 720 : 2208
    await page.getByText('共 ' + count + ' 条', { exact: true }).waitFor()
    await page.locator('dialog').getByRole('columnheader', { name: '读数（m）' }).waitFor()
    assert.deepEqual(monitoringOffsets.slice(previousPages), label === '自定义' ? ['0', '2000'] : ['0'])
  }
  await click('关闭')
  const requestCountBeforeStaticMarker = monitoringRequestCount
  await page.locator('[data-point="36389130.97,4201181.609"]').click()
  await page.locator('dialog[open]').waitFor()
  const unboundMarker = page.locator('dialog').getByRole('button', { name: /Z7.*仅图纸测点/ })
  if (await unboundMarker.count()) await unboundMarker.click()
  await page.locator('dialog').getByText('该测点仅有图纸坐标，未绑定平台点号。').waitFor()
  assert.equal(await page.locator('dialog').getByRole('button', { name: '查询历史' }).count(), 0)
  assert.equal(monitoringRequestCount, requestCountBeforeStaticMarker)
  await click('关闭')
  await page.getByText('工作面边界', { exact: true }).click()
  await page.locator('dialog table').waitFor()
  assert.equal(await page.locator('dialog table tbody tr').count(), 6)
  await click('关闭')
  await click('开始研判')
  await page.locator('.overview').waitFor()
  const requestCountAfterAssessment = monitoringRequestCount
  const resultPath = WORKSPACE_ROUTE + '/results/' + assessmentDelivery.receipt.id + '?session=root'
  const pageResult = await (await page.request.get(origin + resultPath)).json()
  const { sources, ...fullAssessment } = assessmentDelivery.assessment
  assert.ok(sources.spatialFiles.every(file => file.sha256.length === 64))
  assert.ok(sources.monitoringSources.requests.length)
  assert.equal(sources.hasMonitoringRequests, true)
  assert.deepEqual(pageResult.assessment, {
    ...fullAssessment,
    sources: {
      configurationRevision: sources.configurationRevision,
      spatialFileNames: sources.spatialFiles.map(({ file }) => file.split(/[\\/]/).at(-1)),
      hasMonitoringRequests: true,
    },
  })
  assert.ok(assessmentDelivery.answer.includes(fullAssessment.waterloggedAreaAssessment.description))
  const staticDescriptions = Object.values(assessmentDelivery.assessment.staticAssessment.descriptions)
  const staticMarkdownRows = assessmentDelivery.answer.split('### 静态试算')[1].split('### 动态评估')[0]
    .split('\n').filter(line => line.startsWith('|')).slice(2)
    .map(line => line.split('|').slice(1, 4).map(cell => cell.trim()))
  const areaStatistics = /工作面总?面积|分区面积|占工作面比例|m²/
  async function checkStaticPresentation(container) {
    const analysis = container.locator('details[open]').filter({ hasText: '静态研判分析' })
    await analysis.waitFor()
    assert.deepEqual(await analysis.locator('p').allTextContents(), staticDescriptions)
    const rows = container.getByRole('table').filter({ hasText: '静态指标' }).locator('tbody tr')
    assert.deepEqual(await rows.evaluateAll(items => items.map(row => Array.from(row.cells, cell => cell.textContent))), staticMarkdownRows)
    assert.doesNotMatch(await container.innerText(), areaStatistics)
  }
  const overviewConclusion = await page.locator('.overview .summary').innerText()
  async function checkComprehensivePresentation(container, assessment) {
    const result = assessment.comprehensiveAssessment
    const summary = container.locator('.summary')
    assert.equal(await container.locator('.comprehensiveConclusion').innerText(), result.description)
    assert.match(await summary.innerText(), result.warningGrade === null ? /等级未确定/ : new RegExp(WARNING_NAMES[result.warningGrade] + '预警'))
    assert.ok((await summary.innerText()).includes(assessment.assessmentStatus))
    if (result.warningGrade === null) assert.equal(await summary.locator('b[class^="risk"]').count(), 0)
    const evidence = container.locator('details').filter({ hasText: '综合预警依据' })
    const evidenceText = await evidence.textContent()
    assert.match(evidenceText, /监测复合预警/)
    const distanceM = assessment.waterloggedAreaAssessment.distanceM
    assert.ok(evidenceText.includes(distanceM.toFixed(2) + ' m'))
    assert.ok(evidenceText.includes(assessment.waterloggedAreaAssessment.description))
    for (const rule of result.uncheckedRules) assert.ok(evidenceText.includes(rule))
    for (const indicator of result.missingIndicators) assert.ok((await container.textContent()).includes(indicator.unavailableReason))
    const scores = evidence.locator('table')
    if (!result.matrixResult) {
      assert.equal(await scores.count(), 0)
      assert.doesNotMatch(await summary.innerText(), /综合风险评分/)
      return
    }
    assert.match(await summary.innerText(), /乘积矩阵.*综合风险评分/s)
    assert.ok((await summary.innerText()).includes(result.matrixResult.comprehensiveRiskScore + ' 分'))
    const rows = await scores.locator('tbody tr').evaluateAll(items => items.map(row => Array.from(row.cells, cell => cell.textContent)))
    assert.deepEqual(rows.map(row => row[0].split(' ')[0]), ['C1', 'C3', 'C4', 'C5', 'C6'])
    const { waterRichness, staticHazard, waterConductingChannel } = assessment.staticAssessment.partitionResults
    assert.deepEqual(rows.map(row => row[1]), [waterRichness.grade + ' 级', staticHazard.grade + ' 级',
      WARNING_NAMES[assessment.dynamicAssessment.boreholeWaterLevel.warningGrade],
      WARNING_NAMES[assessment.waterloggedAreaAssessment.warningGrade], waterConductingChannel.grade + ' 级'])
    assert.deepEqual(rows.map(row => row[2]), Object.values(result.matrixResult.scores).map(String))
    assert.deepEqual(rows.map(row => row[3]), ['S1 权重 0.067', 'S1 权重 0.144', 'S1 权重 0.067', 'S1 权重 0.144', '通道档位'])
  }
  const emergency = assessmentDelivery.assessment
  assert.equal(await page.locator('.overview .summary > div').count(), 3)
  assert.match(overviewConclusion, /红色预警/)
  assert.match(overviewConclusion, /紧急规则 R1/)
  assert.match(assessmentDelivery.answer, /红色预警 · R1/)
  assert.ok(assessmentDelivery.answer.includes(emergency.comprehensiveAssessment.description))
  await checkComprehensivePresentation(page.locator('.resultPage'), emergency)
  assert.doesNotMatch(assessmentDelivery.answer, areaStatistics)
  for (const description of staticDescriptions) assert.ok(description && assessmentDelivery.answer.includes(description))
  assert.ok(overviewConclusion.includes(assessmentDelivery.assessment.assessmentStatus))
  await checkStaticPresentation(page.locator('.resultPage'))
  const dynamicIndicators = Object.values(assessmentDelivery.assessment.dynamicAssessment)
  const overviewDynamicTable = page.getByRole('table').filter({ hasText: '动态指标' })
  const overviewDynamicRows = await overviewDynamicTable.locator('tbody tr').allTextContents()
  assert.equal(overviewDynamicRows.length, 6)
  const dynamicMarkdownRows = assessmentDelivery.answer.split('### 动态评估')[1].split('#### 动态研判分析')[0]
    .split('\n').filter(line => line.startsWith('|')).slice(2)
    .map(line => {
      const [, title, , value, grade] = line.split('|')
      return [title.trim(), value.trim(), grade.trim()]
    })
  assert.deepEqual(await overviewDynamicTable.locator('tbody tr').evaluateAll(items => items.map(row =>
    Array.from(row.cells, cell => cell.textContent))), dynamicMarkdownRows)
  async function checkDynamicPresentation(container) {
    const table = container.getByRole('table').filter({ hasText: '动态指标' })
    assert.deepEqual(await table.getByRole('columnheader').allTextContents(), ['动态指标', '代表值', '判定等级'])
    assert.deepEqual(await table.locator('tbody tr').allTextContents(), overviewDynamicRows)
    const analysis = container.locator('details[open]').filter({ hasText: '动态研判分析' })
    const texts = await analysis.locator('p').allTextContents()
    assert.equal(texts.length, 6)
    for (const [index, { description, unavailableReason }] of dynamicIndicators.entries()) {
      if (description) assert.ok(texts[index].includes(description))
      if (unavailableReason) assert.ok(texts[index].includes(unavailableReason))
    }
  }
  const chatAnalysis = assessmentDelivery.answer.split('#### 动态研判分析')[1]
  for (const { description, unavailableReason } of dynamicIndicators) {
    if (description) assert.ok(chatAnalysis.includes(description))
    if (unavailableReason) assert.ok(chatAnalysis.includes(unavailableReason))
  }
  await page.getByText('动态研判分析', { exact: true }).click()
  await checkDynamicPresentation(page.locator('.resultPage'))
  const overviewPaints = new Map()
  for (const [kind, name] of [['richness', '富水性'], ['channel', '导水通道'], ['hazard', '静态危险性']]) {
    await click(name + '分区图')
    const selector = `canvas[data-roof-map="${kind}"]`
    const canvas = page.locator(selector)
    await canvas.waitFor()
    await page.waitForFunction(target => window.mapPaints.has(document.querySelector(target)), selector)
    const paint = await canvas.evaluate(element => window.mapPaints.get(element))
    assert.equal(paint.roadways.starts.length, 540)
    assert.equal(paint.roadways.lines, 3946 - 540)
    assert.equal(paint.roadways.closes, 0)
    assert.equal(paint.mineOutline, kind === 'richness')
    overviewPaints.set(kind, paint)
    await shot(kind)
  }
  assert.deepEqual(overviewPaints.get('channel'), overviewPaints.get('hazard'))
  await shot('overview')
  await click('分析报告')
  await page.locator('article canvas').first().waitFor()
  assert.equal(await page.locator('article canvas').count(), 3)
  await page.locator('article').getByText('本次已发起监测请求。观测结果及缺项详见动态评估。', { exact: true }).waitFor()
  assert.equal(await page.locator('article .summary').innerText(), overviewConclusion)
  await checkComprehensivePresentation(page.locator('article'), emergency)
  await checkStaticPresentation(page.locator('article'))
  await checkDynamicPresentation(page.locator('article'))
  const headerTop = (await page.locator('.resultPage header').boundingBox()).y
  await page.locator('.reportScroll').evaluate(element => { element.scrollTop = 450 })
  assert.ok(await page.locator('.reportScroll').evaluate(element => element.scrollTop > 0))
  assert.equal((await page.locator('.resultPage header').boundingBox()).y, headerTop)
  if (process.env.WH_VERIFY_DELAY) {
    await new Promise(resolveDelay => setTimeout(resolveDelay, 61000))
    assert.equal(ctx.coalWaterHazard.roofMaps.take(owner, assessmentDelivery.roofMaps), undefined)
    console.log('聊天图件票据已过期，继续验证独立报告导出')
  }
  await page.locator('article summary').first().click()
  const event = page.waitForEvent('download')
  await click('下载 HTML')
  const download = await event
  const html = await readFile(await download.path(), 'utf8')
  assert.equal((html.match(/data:image\/png/g) ?? []).length, 3)
  assert.ok(!html.includes('session='))
  assert.equal((html.match(/<details open/g) ?? []).length, 3)
  const offline = await browser.newPage()
  await offline.context().setOffline(true)
  await offline.setContent(html)
  assert.ok(await offline.evaluate(() => Array.from(document.images).every((i) => i.naturalWidth > 0)))
  assert.equal(await offline.locator('article .summary').innerText(), overviewConclusion)
  await checkComprehensivePresentation(offline.locator('article'), emergency)
  await checkStaticPresentation(offline.locator('article'))
  await checkDynamicPresentation(offline.locator('article'))
  const pdf = await offline.pdf({ format: 'A4', printBackground: true })
  assert.ok(pdf.length > 10000)
  if (process.env.WH_PREVIEW)
    await offline.pdf({ path: join(process.env.WH_PREVIEW, 'report.pdf'), format: 'A4', printBackground: true })
  await click('打印 / 保存 PDF')
  const printIframe = 'iframe[title="研判报告打印"]'
  const printFrame = page.frameLocator(printIframe)
  const closePrint = () => page.locator(printIframe).evaluate(frame => frame.contentWindow.dispatchEvent(new Event('afterprint')))
  await printFrame.locator('html[data-test-print-invoked]').waitFor({ state: 'attached' })
  assert.equal(await printFrame.locator('article .summary').innerText(), overviewConclusion)
  assert.equal(await printFrame.locator('figure img').count(), 3)
  assert.equal(await printFrame.locator('details[open]').count(), 3)
  await checkComprehensivePresentation(printFrame.locator('article'), emergency)
  await checkStaticPresentation(printFrame.locator('article'))
  await checkDynamicPresentation(printFrame.locator('article'))
  await closePrint()
  geologyDenied = true
  const snapshotPath = WORKSPACE_ROUTE + '/results/' + assessmentDelivery.receipt.id
  for (const path of [snapshotPath, snapshotPath + '/maps']) {
    const response = await page.request.get(origin + path + '?session=root')
    assert.equal(response.status(), 404)
  }
  await click('下载 HTML')
  await page.getByRole('alert').filter({ hasText: '导出失败' }).waitFor()
  geologyDenied = false
  assert.equal(turn, 6)
  await page.reload()
  await page.locator('.overview').waitFor()
  await click('返回首页')
  await click('查看本次结果')
  await page.locator('.overview').waitFor()
  await click('返回首页')
  assert.equal(turn, 6)
  assert.equal(monitoringRequestCount, requestCountAfterAssessment)
  await page.setViewportSize({ width: 390, height: 850 })
  await page.locator('.geo').waitFor()
  await shot('mobile')
  assert.ok(await page.locator('.wh').evaluate((e) => e.scrollWidth <= e.clientWidth))
  await click('查看本次结果')
  await checkStaticPresentation(page.locator('.resultPage'))
  assert.ok(await page.locator('.overview .summary').evaluate(element => element.scrollWidth <= element.clientWidth))
  await click('分析报告')
  assert.ok(await page.locator('.wh').evaluate(element => element.scrollWidth <= element.clientWidth))
  assert.ok(await page.locator('.reportScroll').evaluate(element => element.scrollWidth <= element.clientWidth))

  // 用独立试算配置降低 C3 和 C6，分别验收矩阵与 C4 缺项路径。
  const fixtureDir = await mkdtemp(join(tmpdir(), 'roof-comprehensive-browser-'))
  const mineCatalogFile = join(fixtureDir, 'mines.yaml')
  try {
    const original = await readFile(join(root, 'dist/mines.yaml'), 'utf8')
    const fixture = original.replace('spacingM: 4.93', 'spacingM: 300')
    assert.notEqual(fixture, original)
    await writeFile(mineCatalogFile, fixture, 'utf8')
    assessmentConfig = { ...config, mineCatalogFile }
    for (const method of ['matrix', 'unavailable']) {
      omitBoreholeHistory = method === 'unavailable'
      await click('返回首页')
      await click('开始研判')
      await page.locator('.overview').waitFor()
      const assessment = assessmentDelivery.assessment
      assert.equal(assessment.comprehensiveAssessment.method, method)
      assert.ok(assessmentDelivery.answer.includes(assessment.comprehensiveAssessment.description))
      assert.equal(/\| 评分项 \|/.test(assessmentDelivery.answer), method === 'matrix')
      await page.getByText('综合预警依据', { exact: true }).click()
      await checkComprehensivePresentation(page.locator('.resultPage'), assessment)
      assert.ok(await page.locator('.overview .summary').evaluate(element => element.scrollWidth <= element.clientWidth))
      await click('分析报告')
      await checkComprehensivePresentation(page.locator('article'), assessment)
      const downloaded = page.waitForEvent('download')
      await click('下载 HTML')
      await offline.setContent(await readFile(await (await downloaded).path(), 'utf8'))
      await checkComprehensivePresentation(offline.locator('article'), assessment)
      assert.ok((await offline.pdf({ format: 'A4', printBackground: true })).length > 10000)
      await click('打印 / 保存 PDF')
      await printFrame.locator('html[data-test-print-invoked]').waitFor({ state: 'attached' })
      await checkComprehensivePresentation(printFrame.locator('article'), assessment)
      await closePrint()
    }
  } finally {
    await rm(mineCatalogFile, { force: true })
    await rmdir(fixtureDir)
  }

  await page.evaluate(() => window.switchSession())
  await page.getByText('尚未获取', { exact: false }).waitFor()
  assert.equal(await page.locator('.overview').count(), 0)
  denied = true
  await page.reload()
  await page.getByText('资料未加载', { exact: false }).waitFor()
  assert.deepEqual(errors, [])
  console.log('水害首页、会话任务、报告导出、刷新、窄屏和会话隔离验证通过')
} finally {
  await browser.close()
  server.closeAllConnections()
  server.close()
}
