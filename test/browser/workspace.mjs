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
import { DEPLOYED_STATIC_DATA_DIR, GEOLOGY_TOOL_NAME, ROOF_MAPS_VERSION, WORKSPACE_ROUTE, formatWarningGrade } from '../../src/contracts.ts'

import {
  DRAINAGE_WARNING_RULE, WARNING_LEVELS,
} from '../../src/services/roof-water-warning/assessment-rules.ts'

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
let partialRain = false
let drainageAmount = 30000
let historyGate
const historyJobs = []
let historyInFlight = 0
let maxHistoryInFlight = 0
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
  if (partialRain && id === mine.rainfall.pointId) {
    const start = Date.parse(params.startTime.replace(' ', 'T') + 'Z')
    const end = Date.parse(params.endTime.replace(' ', 'T') + 'Z')
    return [current - 6 * 3600000, current - 3 * 3600000].filter(t => start <= t && t < end)
      .map(t => sample(id, t, 0.3))
  }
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
          id === mine.rainfall.pointId ? 0 : id === mine.drainage.pointId ? drainageAmount
            : id === mine.inflow.pointId ? 12 : 928 + Math.sin(t / 1e7),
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
      '<meta name="viewport" content="width=device-width, initial-scale=1"><style>body{margin:0;display:grid;grid-template:48px minmax(0,1fr)/min(17vw,220px) minmax(0,1fr);height:100vh;font:14px system-ui}#host-nav{grid-column:1/-1;border-bottom:1px solid #e0e4e9;padding:14px}#host-sessions{border-right:1px solid #e0e4e9;padding:14px}#mount{min-width:0;min-height:0}</style><header id="host-nav">DSH 导航</header><aside id="host-sessions">历史会话</aside><div id="mount"></div><script src="/h.js"></script><script src="/client.js"></script>',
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
        if (method === 'stroke' && args.length && this.strokeStyle === '#587789') {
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
    if (args.mode === 'history') {
      historyJobs.push(args)
      maxHistoryInFlight = Math.max(maxHistoryInFlight, ++historyInFlight)
    }
    let value
    try {
      if (args.mode === 'history' && historyGate) await historyGate
      value = await tool.execute(ctx, assessmentConfig, args, exec)
    } finally {
      if (args.mode === 'history') historyInFlight--
    }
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
        assert.equal(snapshot.unit, points.find(point => point.Code === args.code).Unit)
        assert.ok(snapshot.readings.every(row => Object.keys(row).sort().join(',') === 'status,time,value'))
      }
    }
    return { meta: tool.presentationMeta(args, value), run: turn, toolName: tool.capability.name, args }
  })
  const shot = async (name) => {
    if (process.env.WH_PREVIEW) await page.screenshot({ path: join(process.env.WH_PREVIEW, name + '.png') })
  }
  const click = (name) => page.getByRole('button', { name, exact: true }).click()
  const home = page.locator('.workspaceHome')
  const overview = page.locator('.overview')
  const report = page.locator('article.paper')
  const dialog = page.locator('dialog[open]')
  const historyCharts = home.locator('.historyChart')
  const tableHeadings = container => container.locator('.gradeTable thead tr').evaluateAll(rows =>
    rows.map(row => [...row.cells].map(cell => cell.textContent)))
  const assessmentTables = container => container.locator('.gradeTable tbody tr').evaluateAll(rows =>
    rows.map(row => [...row.cells].map(cell => cell.textContent.trim().replace(/›$/, ''))))
  const overviewMeasures = () => overview.locator('.responseColumns dd').allTextContents()
  const reportMeasures = container => container.locator(':scope > h3:last-of-type + p').innerText()
  async function checkReportBody(container, measures) {
    assert.deepEqual(await container.locator(':scope > h3').allTextContents(), ['一、综合预警', '二、静态评估', '三、动态评估', '四、处置措施'])
    assert.match(await container.locator('.reportMeta').innerText(), /模型研判$/)
    assert.equal(await reportMeasures(container), measures)
    assert.equal(await container.locator('.responseColumns').count(), 0)
    assert.doesNotMatch(await container.innerText(), /数据来源|矿井配置版本|长观孔水位标高为.*矿井涌水量为|确定最近积水区为|富水性按井田分区/)
    assert.doesNotMatch(await container.textContent(), /钻孔控制范围外的预测属于空间外推|代表单位涌水量|代表保护层余量|本次未执行乘积矩阵|本次不再执行乘积矩阵计算|静态试算及危险性矩阵需经专业核定/)
  }
  const fixedHeight = locator => locator.evaluate(element => Math.abs(element.scrollHeight - element.clientHeight) <= 1)
  async function downloadHtml() {
    const event = page.waitForEvent('download')
    await click('下载 HTML')
    return readFile(await (await event).path(), 'utf8')
  }

  await page.goto(origin)
  await home.getByText('积水区', { exact: true }).filter({ visible: true }).first().waitFor()
  assert.equal(monitoringRequestCount, 0)
  const homeStationStats = () => home.evaluate(root => {
    const singles = [...root.querySelectorAll('[data-point]')]
    const clusters = [...root.querySelectorAll('[data-cluster]')]
    const groups = singles.length + clusters.reduce((sum, el) => sum + Number(el.getAttribute('data-group-count') || 0), 0)
    const stations = [...singles, ...clusters].reduce((sum, el) => sum + Number(el.getAttribute('data-station-count') || 0), 0)
    return { singles: singles.length, clusters: clusters.length, groups, stations }
  })
  const fullStats = await homeStationStats()
  assert.equal(fullStats.groups, 55)
  assert.equal(fullStats.stations, 63)
  assert.ok(fullStats.clusters > 0, '全图小比例尺下应对密集测点进行视觉聚合')
  // 点击聚合点可查看全部实际成员，不丢失测点
  const firstCluster = home.locator('[data-cluster]').first()
  const expectedClusterMembers = Number(await firstCluster.getAttribute('data-station-count'))
  await firstCluster.click()
  await dialog.waitFor()
  assert.equal(await dialog.locator('.stationChoices button').count(), expectedClusterMembers)
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'hidden' })
  // 切换图层、方向与标注控制
  await home.locator('.legendToggle', { hasText: '巷道' }).click()
  assert.equal(await home.locator('[data-map-layer="roadways"]').count(), 0)
  await home.locator('.legendToggle', { hasText: '巷道' }).click()
  assert.equal(await home.locator('[data-face]').count(), 6)
  const roads = home.locator('[data-map-layer="roadways"] polyline')
  assert.equal(await roads.count(), 540)
  assert.equal(await roads.evaluateAll(lines => lines.reduce((count, line) => count + line.points.length, 0)), 3946)
  await home.getByRole('button', { name: '标注', exact: true }).click()
  assert.equal(await home.getByRole('button', { name: '标注', exact: true }).getAttribute('aria-pressed'), 'true')
  await home.getByRole('button', { name: '标注', exact: true }).click()
  await home.getByRole('button', { name: '正北', exact: true }).click()
  await home.getByRole('button', { name: '版面适配', exact: true }).click()
  assert.deepEqual(await home.locator('.staticColumn h3').allTextContents(), ['积水区', '钻孔涌水量', '工作面信息'])
  await home.getByRole('columnheader', { name: '煤厚/m', exact: true }).waitFor()
  assert.deepEqual(await home.locator('.staticColumn th').allTextContents(),
    ['积水区编号', '积水量/m³', '水位标高/m', '钻孔编号', '涌水量[L/(s·m)]', '回采进尺/m', '煤厚/m'])
  assert.ok(await home.getByRole('columnheader').evaluateAll(cells => cells.every(cell => getComputedStyle(cell).fontWeight === '400')))
  const firstArea = home.getByRole('row').filter({ hasText: 'JSH-001' })
  assert.match(await firstArea.innerText(), /746.*912～914\.4/s)
  await firstArea.getByRole('button').click()
  await dialog.getByText('积水量746m³，水位标高912～914.4m，形成时间2022.5。').waitFor()
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'hidden' })
  assert.match(await home.locator('.parameters').textContent(), /裂采比 19\.04.*保护层系数 7/)
  await page.getByLabel('选择工作面').selectOption('I040205')
  await home.getByText('暂未登记研判参数').waitFor()
  assert.ok(await home.getByRole('button', { name: '开始研判' }).isDisabled())
  assert.match(await home.locator('.parameters').textContent(), /裂采比 —.*保护层系数 —/)
  await page.getByLabel('选择工作面').selectOption('I040206')
  await home.getByRole('button', { name: '开始研判' }).waitFor()
  await click('定位工作面')
  const zoomedStats = await homeStationStats()
  assert.ok(zoomedStats.clusters < fullStats.clusters, '放大定位工作面后聚合应自动展开')
  await click('全图')
  assert.deepEqual(await historyCharts.locator('h4').allTextContents(), ['降雨量', '长观孔水位标高', '矿井涌水量', '矿井排水量'])
  assert.equal(await historyCharts.getByText('尚未获取', { exact: true }).count(), 4)
  await click('刷新')
  await home.getByRole('row').filter({ hasText: '928.52' }).getByText('有效').waitFor()
  assert.ok(await fixedHeight(home))
  assert.ok(await fixedHeight(page.locator('.homeGrid')))
  const requestsBeforeHistory = monitoringRequestCount
  await click('读取历史')
  await historyCharts.last().getByRole('img', { name: '原始历史读数' }).waitFor()
  assert.deepEqual(historyJobs.map(({ code }) => code), [mine.rainfall.code, mine.boreholes.Z6.code, mine.inflow.code, mine.drainage.code])
  assert.ok(historyJobs.every(job => job.interval === 'raw' && job.start === historyJobs[0].start && job.end === historyJobs[0].end))
  assert.equal(maxHistoryInFlight, 1)
  assert.equal(monitoringRequestCount - requestsBeforeHistory, 8)
  assert.equal(await historyCharts.getByRole('img', { name: '原始历史读数' }).count(), 4)
  assert.match(await historyCharts.nth(1).innerText(), /单位 m/)
  assert.match(await historyCharts.nth(3).innerText(), /单位 m³/)
  await historyCharts.first().locator('svg').hover()
  assert.match(await historyCharts.first().locator('.chartTooltip').innerText(), /0 mm\/min · 有效/)
  await page.mouse.move(3, 3)
  await shot('home')
  await historyCharts.nth(1).getByRole('button', { name: '明细' }).click()
  await dialog.getByRole('columnheader', { name: '读数/m', exact: true }).waitFor()
  assert.equal(historyJobs.length, 4)
  await click('关闭')

  const requestsBeforeUnbound = monitoringRequestCount
  const z7Coord = '36389130.97,4201181.609'
  await home.locator(`[data-point="${z7Coord}"], [data-cluster*="${z7Coord}"]`).first().click()
  await dialog.waitFor()
  const unbound = dialog.getByRole('button', { name: /Z7.*仅图纸测点/ })
  if (await unbound.count()) await unbound.click()
  await dialog.getByText('该测点仅有图纸坐标，未绑定平台点号。').waitFor()
  assert.equal(await dialog.getByRole('button', { name: '查询历史' }).count(), 0)
  assert.equal(monitoringRequestCount, requestsBeforeUnbound)
  await click('关闭')

  const rangeSelect = page.getByLabel('原始历史时间范围')
  await rangeSelect.selectOption('7')
  assert.equal(await historyCharts.getByText('尚未获取', { exact: true }).count(), 4)
  let release
  historyGate = new Promise(resolve => { release = resolve })
  await click('读取历史')
  await historyCharts.first().getByText('正在获取…').waitFor()
  await rangeSelect.selectOption('1')
  assert.equal(await historyCharts.getByRole('img', { name: '原始历史读数' }).count(), 4)
  release()
  historyGate = undefined
  await home.getByRole('status').waitFor({ state: 'hidden' })
  assert.equal(historyJobs.length, 8)
  assert.equal(await historyCharts.getByRole('img', { name: '原始历史读数' }).count(), 4)

  await rangeSelect.selectOption('0')
  await page.getByLabel('查询开始（北京时间）').fill('2025-06-01T00:00')
  await page.getByLabel('查询结束（北京时间）').fill('2025-09-01T00:00')
  await historyCharts.nth(1).getByRole('button', { name: '明细' }).click()
  const offsetsBefore = monitoringOffsets.length
  await click('查询历史')
  await dialog.getByText('1 / 23').waitFor()
  assert.deepEqual(monitoringOffsets.slice(offsetsBefore), ['0', '2000'])
  assert.equal(historyJobs.at(-1).interval, 'raw')
  await click('关闭')

  await click('开始研判')
  await overview.waitFor()
  const emergency = assessmentDelivery.assessment
  const requestCountAfterAssessment = monitoringRequestCount
  const turnsAfterAssessment = turn
  assert.equal(emergency.comprehensiveAssessment.method, 'emergency')
  const resultPath = WORKSPACE_ROUTE + '/results/' + assessmentDelivery.receipt.id
  const { sources, ...fullAssessment } = emergency
  const pageResult = await (await page.request.get(origin + resultPath + '?session=root')).json()
  assert.ok(sources.spatialFiles.every(file => file.sha256.length === 64))
  assert.deepEqual(pageResult.assessment, {
    ...fullAssessment,
    sources: {
      configurationRevision: sources.configurationRevision,
      spatialFileNames: sources.spatialFiles.map(({ file }) => file.split(/[\\/]/).at(-1)),
      monitoringSystem: 'control-platform',
      hasMonitoringRequests: true,
    },
  })
  const overviewConclusion = await overview.locator('.summary').innerText()
  assert.match(overviewConclusion, /红色预警（I级）/)
  const warningLabels = ['无预警', '蓝色预警（IV级）', '黄色预警（III级）', '橙色预警（II级）', '红色预警（I级）']
  assert.match(overviewConclusion, /紧急规则 R1/)
  assert.deepEqual(await overview.locator('.summary small').allTextContents(), ['综合预警', '判定方式', '监测复合预警', '积水区距离'])
  assert.match(await page.locator('.pageBar small').innerText(), /模型研判$/)
  assert.equal(await overview.locator('.summary strong.risk4').innerText(), WARNING_LEVELS.red.name)
  assert.deepEqual(await tableHeadings(overview), [['静态指标', '判定等级'], ['动态指标', '判定等级']])
  const overviewResponse = overview.locator('.responseMeasures')
  const emergencyMeasures = Object.values(emergency.comprehensiveAssessment.responseMeasures)
  const basis = '《煤矿防治水细则》、《矿山安全风险监测预警处置工作管理办法（试行）》、《煤矿水害防治第6部分:水害风险监测预警系统》、《矿井水害应急预案》'
  const redSentence = `I040206 工作面顶板水害综合预警等级为红色预警（I级），依据${basis}，停产撤人，启动应急预案，立即启动抗灾强排(2×1100 m³/h)，停止无关作业。`
  assert.deepEqual(await overviewMeasures(), emergencyMeasures)
  assert.deepEqual(await overviewResponse.locator('dt').allTextContents(), ['处置措施', '排水/现场动作'])
  assert.equal(await overviewResponse.locator('p').count(), 0)
  const overviewGrades = await assessmentTables(overview)
  assert.deepEqual(overviewGrades.map(row => row[0]), ['富水性等级', '保护层厚度等级', '危险性等级', '降雨量', '长观孔水位标高', '矿井涌水量', '矿井排水量'])
  assert.ok(await fixedHeight(overview))
  assert.equal(await overview.locator('canvas').getAttribute('data-roof-map'), 'hazard')

  const resultGrid = overview.locator('.resultGrid')
  const overviewRowHeight = await resultGrid.locator('.gradeTable tbody tr').first().evaluate(row => row.getBoundingClientRect().height)
  try {
    for (const zoom of [1, 0.8, 1.5]) {
      await page.locator('html').evaluate((element, zoom) => { element.style.zoom = zoom }, zoom)
      const { widths, rowHeights, bottoms, gridBottom, contentBottom } = await resultGrid.evaluate((grid, zoom) => {
        const tables = [...grid.querySelectorAll('.gradeTable')]
        const right = grid.querySelector('.resultTables')
        right.scrollTop = right.scrollHeight
        return {
          widths: tables.map(table => table.getBoundingClientRect().width),
          rowHeights: tables.map(table => table.tBodies[0].rows[0].getBoundingClientRect().height),
          bottoms: [
            grid.querySelector('.resultMap').getBoundingClientRect().bottom,
            tables[1].closest('.panel').getBoundingClientRect().bottom,
          ],
          gridBottom: grid.getBoundingClientRect().bottom,
          contentBottom: grid.parentElement.getBoundingClientRect().bottom - parseFloat(getComputedStyle(grid.parentElement).paddingBottom) * zoom,
        }
      }, zoom)
      for (const [left, right] of [widths, rowHeights, bottoms]) assert.ok(Math.abs(left - right) <= 1, `缩放比例 ${zoom}：${left} / ${right}`)
      assert.ok(Math.abs(gridBottom - contentBottom) <= 1, `缩放比例 ${zoom} 时概览应填满可用高度`)
      assert.ok(Math.abs(rowHeights[0] - overviewRowHeight * zoom) <= 2, `缩放比例 ${zoom} 时表格行高应随内容缩放`)
    }
  } finally {
    await page.locator('html').evaluate(element => { element.style.removeProperty('zoom') })
    await resultGrid.locator('.resultTables').evaluate(element => { element.scrollTop = 0 })
  }

  const sampleCanvasHexColors = (locator) => locator.evaluate(canvas => {
    const ctx = canvas.getContext('2d')
    const { data, width, height } = ctx.getImageData(0, 0, canvas.width, canvas.height)
    const counts = new Map()
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] < 240) continue
      const hex = '#' + [data[i], data[i + 1], data[i + 2]].map(v => v.toString(16).padStart(2, '0')).join('').toUpperCase()
      counts.set(hex, (counts.get(hex) || 0) + 1)
    }
    return { width, height, counts: Object.fromEntries(counts) }
  })
  const mapSnaps = {}
  for (const [name, kind] of [['富水性分区图', 'richness'], ['导水通道分区图', 'channel'], ['危险性分区图', 'hazard']]) {
    await click(name)
    const canvas = overview.locator('canvas[data-roof-map="' + kind + '"]')
    await page.waitForFunction(kind => window.mapPaints.get(document.querySelector('canvas[data-roof-map="' + kind + '"]')), kind)
    const paint = await canvas.evaluate(element => window.mapPaints.get(element))
    assert.equal(paint.roadways.starts.length, 540)
    assert.equal(paint.roadways.lines, 3946 - 540)
    assert.equal(paint.roadways.closes, 0)
    assert.equal(paint.mineOutline, kind === 'richness')
    const palette = await sampleCanvasHexColors(canvas)
    assert.ok((palette.counts['#CB4D52'] || 0) > 100, `${kind} 应使用新版五级红色 #CB4D52`)
    assert.ok((palette.counts['#174B89'] || 0) > 20, `${kind} 目标工作面应使用深蓝轮廓 #174B89`)
    assert.equal(palette.counts['#ED1F24'] || 0, 0, `${kind} 不应残留旧纯红填充`)
    if (kind === 'richness') {
      assert.ok((palette.counts['#489C76'] || 0) > 50, '富水性分区图应包含一级绿色 #489C76')
      assert.ok((palette.counts['#E59960'] || 0) > 500, '富水性分区图应包含四级橙色 #E59960')
      const beforeLabels = await canvas.evaluate(el => el.toDataURL())
      await overview.getByRole('button', { name: '标注', exact: true }).click()
      assert.notEqual(await canvas.evaluate(el => el.toDataURL()), beforeLabels)
      await overview.getByRole('button', { name: '标注', exact: true }).click()
      assert.equal(await canvas.evaluate(el => el.toDataURL()), beforeLabels)
    } else {
      assert.ok((palette.counts['#E5E9EE'] || 0) > 40, `${kind} 东端未参与分级区域应保留斜线底色 #E5E9EE`)
      assert.equal(await overview.getByRole('button', { name: '标注', exact: true }).count(), 0)
    }
    mapSnaps[kind] = await canvas.evaluate(el => el.toDataURL())
    await shot('map-' + kind)
  }
  assert.equal(mapSnaps.channel, mapSnaps.hazard, '同分布结果下导水通道与危险性分区图应保持完全一致的默认视角与着色')
  const hazardCanvas = overview.locator('canvas')
  const initial = await hazardCanvas.evaluate(element => element.toDataURL())
  await overview.getByRole('button', { name: '正北', exact: true }).click()
  const northImage = await hazardCanvas.evaluate(element => element.toDataURL())
  assert.notEqual(northImage, initial)
  const northPalette = await sampleCanvasHexColors(hazardCanvas)
  assert.ok((northPalette.counts['#E5E9EE'] || 0) > 40, '正北方向下未分级区域仍应正确裁剪显示')
  await overview.getByRole('button', { name: '版面适配', exact: true }).click()
  assert.equal(await hazardCanvas.evaluate(element => element.toDataURL()), initial)
  await click('全图')
  assert.notEqual(await hazardCanvas.evaluate(element => element.toDataURL()), initial)
  await click('定位工作面')
  assert.equal(await hazardCanvas.evaluate(element => element.toDataURL()), initial)
  await click('放大')
  const zoomed = await hazardCanvas.evaluate(element => element.toDataURL())
  const box = await hazardCanvas.boundingBox()
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await page.mouse.down()
  await page.mouse.move(box.x + box.width / 2 + 45, box.y + box.height / 2 + 25)
  await page.mouse.up()
  assert.notEqual(await hazardCanvas.evaluate(element => element.toDataURL()), zoomed)
  const panned = await hazardCanvas.evaluate(element => element.toDataURL())
  for (const [name, expected] of [
    ['富水性等级', '判定区间[L/(s·m)]'], ['保护层厚度等级', '判定区间/m'], ['危险性等级', '两个分项代表等级查表'],
    ['降雨量', '累计雨量/mm'], ['长观孔水位标高', '历史最大变幅'], ['矿井涌水量', '涌水量增幅/%'],
    ['矿井排水量', '96390'], ['监测复合预警', '水位 / 涌水'], ['积水区距离', '最短距离/m'], ['判定方式', '紧急预警规则 R1'],
  ]) {
    await overview.getByRole('button', { name, exact: !['监测复合预警', '积水区距离', '判定方式'].includes(name) }).click()
    assert.ok((await dialog.innerText()).includes(expected))
    if (name === '保护层厚度等级') assert.match(await dialog.innerText(), /1～10 m.*19\.04/s)
    if (name === '危险性等级') {
      assert.equal(await dialog.locator('.ruleMatrix tbody tr td').count(), 25)
      assert.match(await dialog.locator('.ruleMatrix .matchedCell').innerText(), /5 级.*危险区/s)
      assert.equal(await dialog.locator('.matchedRow').count(), 0)
    }
    if (name === '矿井排水量') {
      assert.deepEqual(await dialog.locator('.ruleTable tbody td:last-child').allTextContents(), warningLabels)
    }
    if (name === '积水区距离') assert.match(await dialog.innerText(), /JSH-001.*1362\.95 m/)
    if (name === '监测复合预警') {
      assert.equal(await dialog.locator('.matchedCell').innerText(), WARNING_LEVELS.none.name)
      assert.equal(await dialog.locator('.matchedAxis').evaluateAll(cells =>
        cells.every(cell => getComputedStyle(cell).fontWeight === '650')), true)
    }
    if (['降雨量', '长观孔水位标高', '矿井涌水量', '矿井排水量'].includes(name)) {
      const explanation = await dialog.innerText()
      assert.match(explanation, /专业文档判据/)
      assert.match(explanation, /当前程序执行口径/)
      const documentTerms = {
        '降雨量': ['且可能持续', 'KA 27.6-2025'],
        '长观孔水位标高': ['近30天最大变幅的0.7倍', '当前绝对偏差 > 0.7', '根据矿井实际长期观测情况进行计算、设定'],
        '矿井涌水量': ['增加幅度≥30%', '矿安〔2025〕100号'],
        '矿井排水量': ['22584m³ ＜ Q ≤ 47186m³', '[22584, 47186)', '《矿井水文地质类型报告》'],
      }
      for (const term of documentTerms[name]) assert.ok(explanation.includes(term), term)
    }
    if (name === '判定方式') {
      assert.match(await dialog.locator('.matchedRow').innerText(), /R1/)
      assert.equal(await dialog.locator('.ruleMatrix .matchedCell').count(), 0)
      assert.doesNotMatch(await dialog.innerText(), /本次未执行乘积矩阵|JSH-001/)
      await page.mouse.click(3, 3)
    } else await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden' })
  }
  assert.equal(await hazardCanvas.evaluate(element => element.toDataURL()), panned)
  await click('定位工作面')
  await shot('overview')

  await click('分析报告')
  await report.locator('canvas').first().waitFor()
  assert.deepEqual(await report.locator('canvas').evaluateAll(elements => elements.map(element => element.dataset.roofMap)), ['richness', 'channel', 'hazard'])
  assert.equal(await report.locator('.summary').innerText(), overviewConclusion)
  assert.deepEqual(await assessmentTables(report), overviewGrades)
  assert.match(await report.locator('.comprehensiveConclusion').innerText(), /满足紧急预警规则 R1/)
  await checkReportBody(report, redSentence)
  const headerTop = (await page.locator('.resultPage > header').boundingBox()).y
  await page.locator('.reportScroll').evaluate(element => { element.scrollTop = 450 })
  assert.ok(await page.locator('.reportScroll').evaluate(element => element.scrollTop > 0))
  assert.equal((await page.locator('.resultPage > header').boundingBox()).y, headerTop)
  await shot('report')
  if (process.env.WH_VERIFY_DELAY) {
    await new Promise(resolveDelay => setTimeout(resolveDelay, 61000))
    assert.equal(ctx.coalWaterHazard.roofMaps.take(owner, assessmentDelivery.roofMaps), undefined)
  }
  const offline = await browser.newPage({ offline: true })
  const html = await downloadHtml()
  assert.equal((html.match(/data:image\/png/g) ?? []).length, 3)
  assert.ok(!html.includes('session='))
  assert.ok(!html.includes(sources.configurationRevision))
  for (const name of warningLabels) assert.ok(html.includes(name), name)
  await offline.setContent(html)
  assert.ok(await offline.evaluate(() => Array.from(document.images).every(image => image.naturalWidth > 0)))
  const offlineImageColors = await offline.evaluate(() => Array.from(document.images).map(img => {
    const c = document.createElement('canvas')
    c.width = img.naturalWidth
    c.height = img.naturalHeight
    const ctx = c.getContext('2d')
    ctx.drawImage(img, 0, 0)
    const { data } = ctx.getImageData(0, 0, c.width, c.height)
    const counts = new Map()
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] < 240) continue
      const hex = '#' + [data[i], data[i + 1], data[i + 2]].map(v => v.toString(16).padStart(2, '0')).join('').toUpperCase()
      counts.set(hex, (counts.get(hex) || 0) + 1)
    }
    return { alt: img.alt, width: img.naturalWidth, height: img.naturalHeight, counts: Object.fromEntries(counts) }
  }))
  assert.equal(offlineImageColors.length, 3)
  for (const img of offlineImageColors) {
    assert.ok(img.width >= 960 && img.height >= 540, `${img.alt} 离线 PNG 应具备高分辨率`)
    assert.ok((img.counts['#CB4D52'] || 0) > 200, `${img.alt} 离线 PNG 应包含新版五级色 #CB4D52`)
    assert.ok((img.counts['#174B89'] || 0) > 40, `${img.alt} 离线 PNG 应包含深蓝工作面轮廓 #174B89`)
  }
  assert.ok((offlineImageColors[1].counts['#E5E9EE'] || 0) > 80, '离线导水通道图应包含未分级斜线底色')
  assert.ok((offlineImageColors[2].counts['#E5E9EE'] || 0) > 80, '离线危险性图应包含未分级斜线底色')
  if (process.env.WH_PREVIEW) {
    await offline.setViewportSize({ width: 1100, height: 900 })
    await offline.screenshot({ path: join(process.env.WH_PREVIEW, 'offline-report.png'), fullPage: true })
  }
  assert.equal(await offline.locator('article .summary').innerText(), overviewConclusion)
  assert.deepEqual(await assessmentTables(offline.locator('article')), overviewGrades)
  await checkReportBody(offline.locator('article'), redSentence)
  const offlineRule = offline.getByRole('button', { name: '危险性等级', exact: true })
  await offlineRule.click()
  await offline.getByRole('dialog', { name: '危险性等级判定规则' }).waitFor()
  assert.equal(await offline.locator('dialog .ruleMatrix td').count(), 25)
  assert.match(await offline.locator('dialog .matchedCell').innerText(), /5 级.*危险区/s)
  await offline.keyboard.press('Escape')
  assert.ok(await offlineRule.evaluate(element => element === document.activeElement))
  const pdf = await offline.pdf({ format: 'A4', printBackground: true })
  assert.ok(pdf.length > 10000)
  if (process.env.WH_PREVIEW)
    await offline.pdf({ path: join(process.env.WH_PREVIEW, 'report.pdf'), format: 'A4', printBackground: true })
  const printIframe = 'iframe[title="研判报告打印"]'
  const printFrame = page.frameLocator(printIframe)
  async function checkPrint() {
    await click('打印 / 保存 PDF')
    await printFrame.locator('html[data-test-print-invoked]').waitFor({ state: 'attached' })
    assert.equal(await printFrame.locator('figure img').count(), 3)
    await checkReportBody(printFrame.locator('article'), await reportMeasures(report))
    assert.deepEqual(await tableHeadings(printFrame.locator('article')), [['静态指标', '判定等级'], ['动态指标', '判定等级']])
    await page.locator(printIframe).evaluate(frame => frame.contentWindow.dispatchEvent(new Event('afterprint')))
  }
  await checkPrint()
  geologyDenied = true
  for (const path of [resultPath, resultPath + '/maps']) {
    assert.equal((await page.request.get(origin + path + '?session=root')).status(), 404)
  }
  await click('下载 HTML')
  await page.getByRole('alert').filter({ hasText: '导出失败' }).waitFor()
  geologyDenied = false
  await page.reload()
  await overview.waitFor()
  await click('返回首页')
  await click('查看本次结果')
  await overview.waitFor()
  assert.equal(turn, turnsAfterAssessment)
  assert.equal(monitoringRequestCount, requestCountAfterAssessment)
  assert.equal(await page.locator('#host-nav').innerText(), 'DSH 导航')
  assert.equal(await page.locator('#host-sessions').innerText(), '历史会话')
  for (const width of [1200, 1024, 390]) {
    await page.setViewportSize({ width, height: 850 })
    assert.ok(await fixedHeight(overview))
    assert.ok(await page.locator('.wh').evaluate(element => element.scrollWidth <= element.clientWidth))
    await click('分析报告')
    assert.ok(await page.locator('.reportScroll').evaluate(element => element.scrollWidth <= element.clientWidth))
    await click('研判概览')
  }
  await page.setViewportSize({ width: 1410, height: 850 })

  // 用独立资料覆盖蓝色、橙色矩阵结论及无法判定分支。
  const fixtureDir = await mkdtemp(join(tmpdir(), 'roof-comprehensive-browser-'))
  const mineCatalogFile = join(fixtureDir, 'mines.yaml')
  try {
    const original = await readFile(join(root, 'dist/mines.yaml'), 'utf8')
    const spatialFile = String(mine.spatialDataFile)
    const orangeSpatial = JSON.parse(await readFile(join(root, DEPLOYED_STATIC_DATA_DIR, spatialFile), 'utf8'))
    for (const hole of orangeSpatial.钻孔涌水量列表) hole.单位涌水量q *= 0.75
    orangeSpatial.积水区列表[0].顶点坐标列表 = orangeSpatial.工作面列表
      .find(face => face.工作面编号 === emergency.workfaceCode).顶点坐标列表
    await writeFile(join(fixtureDir, spatialFile), JSON.stringify(orangeSpatial), 'utf8')
    for (const [method, grade, spacingM] of [
      ['matrix', WARNING_LEVELS.blue.grade, 300],
      ['matrix', WARNING_LEVELS.orange.grade, 120],
      ['unavailable', null, 300],
    ]) {
      const fixture = original.replace('spacingM: 4.93', 'spacingM: ' + spacingM)
      assert.notEqual(fixture, original)
      await writeFile(mineCatalogFile, fixture, 'utf8')
      assessmentConfig = grade === WARNING_LEVELS.orange.grade
        ? { ...config, mineCatalogFile, staticDataDir: fixtureDir } : { ...config, mineCatalogFile }
      omitBoreholeHistory = method === 'unavailable'
      partialRain = method === 'unavailable'
      drainageAmount = method === 'matrix' ? 96390 : 30000
      await click('返回首页')
      await click('开始研判')
      await overview.waitFor()
      const assessment = assessmentDelivery.assessment
      const result = assessment.comprehensiveAssessment
      assert.equal(result.method, method)
      assert.equal(result.warningGrade, grade)
      if (method === 'matrix') {
        assert.ok(result.responseMeasures)
        assert.match(await overview.locator('.responseAlert').innerText(), /矿井排水量：红色预警（I级）/)
        assert.deepEqual(await overviewMeasures(), Object.values(result.responseMeasures))
      } else {
        assert.equal(result.responseMeasures, null)
        assert.match(await overviewResponse.innerText(), /处置措施未判定/)
      }
      const summary = await overview.locator('.summary').innerText()
      assert.match(summary, method === 'matrix' ? /乘积矩阵/ : /无法判定/)
      if (method === 'unavailable') {
        const dynamic = overview.locator('.gradeTable').last()
        assert.match(await dynamic.innerText(), /长观孔水位标高.*未判定/s)
        const rain = assessment.dynamicAssessment
        assert.equal(rain.rainfall12h.rainfallCondition, null)
        const highest = Math.max(rain.rainfall3h.rainfallCondition, rain.rainfall6h.rainfallCondition)
        assert.ok(highest > 0)
        const rainfallRow = await dynamic.getByRole('row').filter({ hasText: '降雨量' }).innerText()
        assert.ok(rainfallRow.includes(`${formatWarningGrade(highest)} · 部分已判定`))
        await dynamic.getByRole('button', { name: '降雨量', exact: true }).click()
        assert.equal(await dialog.locator('.matchedRow').count(), 2)
        await page.keyboard.press('Escape')
        await overview.getByRole('button', { name: /监测复合预警/ }).click()
        assert.match(await dialog.innerText(), /长观孔水位标高：.+/)
        assert.match(await dialog.innerText(), /监测复合预警：未判定/)
        assert.equal(await dialog.locator('.matchedCell').count(), 0)
        await page.keyboard.press('Escape')
      }
      await overview.getByRole('button', { name: /判定方式/ }).click()
      const matches = dialog.locator('.matchedCell')
      assert.equal(await matches.count(), method === 'matrix' ? 1 : 0)
      if (result.matrixResult) assert.match(await matches.innerText(), new RegExp(result.matrixResult.comprehensiveRiskScore + ' 分'))
      await page.keyboard.press('Escape')
      await click('分析报告')
      assert.equal(await report.locator('.summary').innerText(), summary)
      assert.equal(await report.locator('.comprehensiveConclusion').innerText(), result.description)
      const sentence = result.responseMeasures
        ? `${assessment.workfaceCode} 工作面顶板水害综合预警等级为${formatWarningGrade(grade)}，依据${basis}，${Object.values(result.responseMeasures).join('，')}。`
        : '综合预警等级未确定，处置措施未判定。'
      await checkReportBody(report, sentence)
      if (method === 'unavailable') assert.match(await report.innerText(), /未完整核查.*综合判定缺项/s)
      assert.equal(await report.locator('.ruleTable:visible').count(), method === 'matrix' ? 1 : 0)
      await offline.goto('about:blank')
      await offline.setContent(await downloadHtml())
      assert.equal(await offline.locator('article .summary').innerText(), summary)
      await checkReportBody(offline.locator('article'), sentence)
      assert.ok((await offline.pdf({ format: 'A4', printBackground: true })).length > 10000)
      await checkPrint()
    }
  } finally {
    await rm(join(fixtureDir, String(mine.spatialDataFile)), { force: true })
    await rm(mineCatalogFile, { force: true })
    await rmdir(fixtureDir)
  }

  // 模拟没有保存处置措施的旧快照，验证页面和离线报告对该情况的处理。
  assessmentConfig = config
  omitBoreholeHistory = false
  partialRain = false
  await click('返回首页')
  await click('开始研判')
  await overview.waitFor()
  assert.equal(assessmentDelivery.assessment.comprehensiveAssessment.warningGrade, 4)
  const historicalPath = url => url.pathname === WORKSPACE_ROUTE + '/results/' + assessmentDelivery.receipt.id
  const historicResponse = async route => {
    const response = await route.fetch()
    const body = await response.json()
    delete body.assessment.comprehensiveAssessment.responseMeasures
    await route.fulfill({ response, json: body })
  }
  await page.route(historicalPath, historicResponse)
  try {
    await page.reload()
    await overview.waitFor()
    assert.match(await overviewResponse.innerText(), /本次快照未保存处置措施/)
    await overview.getByRole('button', { name: '矿井排水量', exact: true }).click()
    assert.match(await dialog.innerText(), /当日累计排水量为 30000 m³/)
    assert.equal(await dialog.locator('.ruleTable').count(), 1)
    await page.keyboard.press('Escape')
    await click('分析报告')
    await offline.goto('about:blank')
    await offline.setContent(await downloadHtml())
    await checkReportBody(report, '本次快照未保存处置措施。')
    await checkReportBody(offline.locator('article'), '本次快照未保存处置措施。')
    await offline.getByRole('button', { name: '矿井排水量', exact: true }).click()
    assert.equal(await offline.locator('dialog .ruleTable').count(), 1)
  } finally {
    await page.unroute(historicalPath, historicResponse)
  }

  // 在测试进程和内存客户端中修改同一条规则，真实取数入口与报告共用新值。
  const yellow = WARNING_LEVELS.yellow
  const yellowDrainage = DRAINAGE_WARNING_RULE.levels.find(level => level.grade === yellow.grade)
  const updatedName = '测试黄档'
  const updatedThreshold = 28000
  const originalName = yellow.name
  const originalThreshold = yellowDrainage.minInclusive
  const changedClient = await build({
    absWorkingDir: root, entryPoints: ['src/client.ts'], bundle: true, platform: 'browser',
    format: 'cjs', write: false, external: ['react', 'react-dom'],
    tsconfigRaw: { compilerOptions: { jsx: 'react' } },
    define: { 'process.env.NODE_ENV': '"production"' },
    plugins: [{
      name: 'test-assessment-rule-change',
      setup({ onLoad }) {
        onLoad({ filter: /assessment-rules\.ts$/ }, async ({ path }) => ({
          loader: 'ts',
          contents: (await readFile(path, 'utf8')) +
            `\nReflect.set(WARNING_LEVELS.yellow, 'name', '${updatedName}');` +
            `\nReflect.set(DRAINAGE_WARNING_RULE.levels.find(level => level.grade === WARNING_LEVELS.yellow.grade), 'minInclusive', ${updatedThreshold});`,
        }))
      },
    }],
  })
  const changedClientRoute = route => route.fulfill({
    contentType: 'application/javascript',
    body: `window.__ModuleLoader__.load({factory(require){var module={exports:{}};var exports=module.exports;\n${changedClient.outputFiles[0].text}\nreturn module.exports;}})`,
  })
  await page.route('**/client.js', changedClientRoute)
  try {
    Reflect.set(yellow, 'name', updatedName)
    Reflect.set(yellowDrainage, 'minInclusive', updatedThreshold)
    assessmentConfig = config
    omitBoreholeHistory = false
    partialRain = false
    await page.reload()
    await overview.waitFor()
    await click('返回首页')
    await click('开始研判')
    await overview.waitFor()
    const drainage = assessmentDelivery.assessment.dynamicAssessment.drainage
    assert.equal(drainage.dailyDrainageM3, 30000)
    assert.equal(drainage.warningGrade, yellow.grade)
    assert.ok(drainage.description.includes(updatedName))
    assert.ok(assessmentDelivery.answer.includes(updatedName))
    await overview.getByRole('button', { name: '矿井排水量', exact: true }).click()
    assert.match(await dialog.locator('.matchedRow').innerText(), /28000.*测试黄档/s)
    await page.keyboard.press('Escape')
    await click('分析报告')
    assert.match(await report.innerText(), /30000 m³.*测试黄档/s)
    await offline.goto('about:blank')
    await offline.setContent(await downloadHtml())
    await offline.getByRole('button', { name: '矿井排水量', exact: true }).click()
    assert.match(await offline.locator('dialog .matchedRow').innerText(), /28000.*测试黄档/s)
  } finally {
    Reflect.set(yellow, 'name', originalName)
    Reflect.set(yellowDrainage, 'minInclusive', originalThreshold)
    await page.unroute('**/client.js', changedClientRoute)
  }

  await page.evaluate(() => window.switchSession())
  await historyCharts.getByText('尚未获取', { exact: true }).first().waitFor()
  assert.equal(await overview.count(), 0)
  denied = true
  await page.reload()
  await page.getByText('资料未加载', { exact: false }).waitFor()
  assert.deepEqual(errors, [])
  console.log('水害首页、四类原始历史、十类规则、三条研判分支、处置参考、离线报告、A4 打印、判据变动同步、刷新、撤权及会话隔离通过')
} finally {
  await browser.close()
  server.closeAllConnections()
  server.close()
}
