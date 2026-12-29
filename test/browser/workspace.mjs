// 从正式客户端包启动 Chromium。仅模拟 DSH 会话、上游读数和权限，走真实工具、资源路由及研判计算。
import { createServer } from 'node:http'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { resolve, join } from 'node:path'
import { readFile } from 'node:fs/promises'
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
import { GEOLOGY_TOOL_NAME, WORKSPACE_ROUTE } from '../../src/contracts.ts'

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
  })
  const errors = []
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
    const value = await tool.execute(ctx, config, args, exec)
    assert.deepEqual(savedResults.at(-1).value, value)
    if (value.roofMaps) {
      assessmentDelivery = value
      const snapshot = snapshots.get(owner, value.receipt.id)
      assert.deepEqual(Object.keys(snapshot).sort(), ['assessment', 'job', 'maps', 'session'])
      assert.deepEqual(snapshot.assessment, value.assessment)
    } else {
      assert.ok(value.source.requests.length)
      assert.equal('readings' in value, false)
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
  assert.equal(await page.locator('[data-point]').count(), 11)
  await page.getByLabel('选择工作面').selectOption('I040201')
  await page.getByText('边界未通过校验', { exact: false }).waitFor()
  assert.ok(await page.getByRole('button', { name: '开始研判' }).isDisabled())
  await page.getByLabel('选择工作面').selectOption('I040206')
  await page.getByText('保护对象', { exact: false }).waitFor()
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
      await page.getByLabel('查询结束').fill('2025-06-02T00:00')
      await page.getByLabel('采样类型').selectOption('hourly')
    }
    await click('查询历史')
    await page.locator('dialog table').waitFor()
    const count = label === '近7天' ? 168 : label === '近30天' ? 720 : 24
    await page.getByText('共 ' + count + ' 条', { exact: true }).waitFor()
  }
  await click('关闭')
  await page.locator('[data-point]').filter({ hasText: 'J3' }).click()
  await page.locator('dialog[open]').waitFor()
  await page.locator('dialog').getByText('03采区明渠流量水流量', { exact: false }).waitFor()
  assert.equal(await page.locator('dialog .item').count(), 3)
  await click('关闭')
  await page.getByText('工作面边界', { exact: true }).click()
  await page.locator('dialog table').waitFor()
  await click('下一页')
  await click('关闭')
  await click('开始研判')
  await page.locator('.overview').waitFor()
  const requestCountAfterAssessment = monitoringRequestCount
  const overviewConclusion = await page.locator('.overview .summary').innerText()
  assert.match(overviewConclusion, /红色预警/)
  assert.match(overviewConclusion, /紧急规则 R1/)
  assert.match(assessmentDelivery.answer, /红色预警 · R1/)
  assert.ok(overviewConclusion.includes(assessmentDelivery.assessment.assessmentStatus))
  await shot('overview')
  await click('分析报告')
  await page.locator('article canvas').first().waitFor()
  assert.equal(await page.locator('article canvas').count(), 3)
  assert.equal(await page.locator('article .summary').innerText(), overviewConclusion)
  const headerTop = (await page.locator('.resultPage header').boundingBox()).y
  await page.locator('.reportScroll').evaluate(element => { element.scrollTop = 450 })
  assert.ok(await page.locator('.reportScroll').evaluate(element => element.scrollTop > 0))
  assert.equal((await page.locator('.resultPage header').boundingBox()).y, headerTop)
  if (process.env.WH_VERIFY_DELAY) {
    await new Promise(resolveDelay => setTimeout(resolveDelay, 61000))
    assert.equal(ctx.coalWaterHazard.roofMaps.take(owner, assessmentDelivery.roofMaps), undefined)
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
  const pdf = await offline.pdf({ format: 'A4', printBackground: true })
  assert.ok(pdf.length > 10000)
  if (process.env.WH_PREVIEW)
    await offline.pdf({ path: join(process.env.WH_PREVIEW, 'report.pdf'), format: 'A4', printBackground: true })
  await click('打印 / 保存 PDF')
  const printFrame = page.frameLocator('iframe[title="研判报告打印"]')
  await printFrame.locator('html[data-test-print-invoked]').waitFor({ state: 'attached' })
  assert.equal(await printFrame.locator('article .summary').innerText(), overviewConclusion)
  assert.equal(await printFrame.locator('figure img').count(), 3)
  assert.equal(await printFrame.locator('details[open]').count(), 3)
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
  await click('分析报告')
  assert.ok(await page.locator('.wh').evaluate(element => element.scrollWidth <= element.clientWidth))
  assert.ok(await page.locator('.reportScroll').evaluate(element => element.scrollWidth <= element.clientWidth))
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
