import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { snapshotJsonValue } from '@deepseek-ai/dsh-util-values'
import { roofWaterWarningTool as tool } from '../src/tools/analyze-roof-water-warning.ts'
import { createRoofMapsStore } from '../src/host.ts'
import { visibleViews } from '../src/client.ts'
import { DAY_MS, formatPlatformCalendarTime, resolveAssessmentTime } from '../src/services/roof-water-warning/dynamic-assessment.ts'
import { getCurrentTime, STATIC_DATA_SOURCE_DIR } from '../src/contracts.ts'
import type { RoofWarningArgs, RoofWarningToolResult } from '../src/contracts.ts'

const workface = 'I040206'
const source = 'mcp__control-platform__geology'
const owner = { appId: 'demo', sessionId: 'root', userId: 'u1', tools: [source,tool.capability.name] }
const config = {
  appId: owner.appId, pluginRoot: process.cwd(), staticDataDir: resolve(STATIC_DATA_SOURCE_DIR), mineCatalogFile: resolve('mines.yaml'),
}
const args = { workface, assessment_time: '2025-06-15 14:35:00' }
const point = { UnitId: 10001, SubSysId: 1025, PointId: 18415640, Code: '64018101860205MN050226000004WaterLevel',
  Name: 'Z6 监测孔', ValueTypeId: 12001, Unit: 'm' }

function assertLossless(value: any) {
  const snapshot = snapshotJsonValue(value)
  assert.notEqual(snapshot, undefined)
  assert.deepEqual(JSON.parse(JSON.stringify(snapshot)), snapshot)
}

async function configured(t: TestContext, customize = (yaml: string) => yaml) {
  const root = await mkdtemp(resolve(tmpdir(),'roof-monitor-'))
  t.after(() => rm(root, { recursive:true, force:true }))
  const mineCatalogFile = resolve(root,'mines.yaml')
  const yaml = await readFile(config.mineCatalogFile,'utf8')
  await writeFile(mineCatalogFile,customize(yaml))
  return { ...config, mineCatalogFile }
}

function fixture() {
  const store = createRoofMapsStore()
  const saved: { value: RoofWarningToolResult; meta: unknown }[] = []
  const calls: string[] = []
  const revoked = new Set<string>()
  const controller = new AbortController()
  const exec = { callId: 'one', agent: { session: { seq: 12 }, ctx: { tools: { get: () => true } } }, signal: controller.signal }
  const ctx = {
    shellRuntime: {
      rootOf: () => owner,
      authorize: async (_s: string, _kind: string, name: string) => {
        if (revoked.has(name)) throw new Error('已撤权')
      },
    },
    analysis: {
      taskIdentity: () => ({ session: 'root', run: 'r', task: 't' }),
      taskResults: { list: () => saved, save: (r: typeof saved[number]) => saved.push(r) },
    },
    coalWaterHazard: { roofMaps: store },
    coalApplication: { services: { forPlugin: () => ({
      call: async (service: string, version: number, op: string, query: any): Promise<{ source: { complete: boolean }; rows: Record<string,unknown>[] }> => {
        assert.deepEqual([service,version,op,query.tool], ['control-platform-access.v1',1,'execute','geology'])
        const { action, params } = query.arguments
        calls.push(action)
        assert.notEqual(action, 'water-point-definitions')
        if (params.pointIds !== String(point.PointId)) return { source: { complete: true }, rows: [] }
        assert.equal(action, 'water-raw-history')
        const rows = ['2025-06-14 14:35:00', '2025-06-15 14:35:00'].map((ValueTime,i) =>
          ({ PointId: point.PointId, ValueTime, ValueValid: 1, Value: 1000 - i*0.5 }))
        return { source: { complete: true }, rows: rows.filter(r => r.ValueTime >= params.startTime && r.ValueTime < params.endTime) }
      },
    }) } },
  }
  const run = async (input: RoofWarningArgs, settings = config) => {
    const result = await tool.execute(ctx, settings, tool.validate(input), exec)
    // 与 DSH 工具管线一致：结果、正文和元数据都必须能无损 JSON 往返。
    for (const value of [result, tool.render({}, result), tool.presentationMeta(input, result)]) assertLossless(value)
    return result
  }
  return { run, ctx, store, calls, saved, revoked, controller, exec }
}

test('工具只接受一个工作面和单时刻，旧参数以及模型传入的身份、路径、任意 scope 均被拒绝', () => {
  assert.equal(tool.validate({ workface: ' i040206 ' }).workface, workface)
  for (const invalid of [{}, { workface: ' ' }, { workface: '../x' }, { workface, scope: 'all' }, { workface, userId:'u' },
    { workface, static_only:true }, { workface, start_time:'2025-06-14' }, { workface, staticDataDir:'x' },
    { workface, assessment_time:'2025-06-13/2025-06-15' }]) assert.throws(() => tool.validate(invalid))
})

test('默认全评估，红柳静态 5 级触发 R1，保留分项和缺项，跳过矩阵', async t => {
  const f = fixture()
  const result = await f.run(args,await configured(t))
  assert.match(result.assessment.sources.configurationRevision ?? '', /^[a-f0-9]{64}$/)
  assert.equal(result.assessment.assessmentScope,'full')
  assert.ok(result.assessment.assessmentTime)
  assert.equal(result.assessment.assessmentStatus,'部分完成')
  assert.equal(Object.keys(result.assessment.staticAssessment?.partitionResults ?? {}).length,3)
  assert.ok(result.assessment.dynamicAssessment?.rainfall12h)
  assert.ok(result.assessment.dynamicAssessment?.drainage)
  assert.equal(result.assessment.sources.hasMonitoringRequests, true)
  assert.ok(!result.assessment.sources.monitoringSources?.requests.some(request => request.path === '/Monitor/MPoint/GetPointInfo'))
  assert.equal(result.assessment.dynamicAssessment?.boreholeWaterLevel.waterLevelDropM,0.5)
  assert.deepEqual(Object.keys(result.assessment.staticAssessment!).sort(), ['descriptions', 'partitionResults', 'ruleParameters'])
  const comprehensive = result.assessment.comprehensiveAssessment!
  assert.equal(comprehensive.method,'emergency')
  assert.equal(comprehensive.emergencyRuleId,'R1')
  assert.equal(comprehensive.matrixResult,null)
  assert.match(comprehensive.description,/静态危险性 5 级换算后的顶板预警达到红色/)
  assert.equal(result.answer.split(comprehensive.description).length,2)
  assert.match(result.answer,/红色预警（I级） · R1/)
  assert.match(result.answer,/模型研判 ·/)
  assert.match(comprehensive.description,/满足紧急预警规则 R1，判定该工作面顶板水害综合预警等级为红色预警（I级）。$/)
  assert.doesNotMatch(result.answer,/不再执行乘积矩阵|评分项|CSV|分析阶段状态|artifact|18415640|下载/)
  assert.deepEqual(tool.render({},result),[{ type:'text',text:result.answer }])
  assert.deepEqual(f.saved[0].value, result)
  assert.equal(result.assessment.sources.spatialFiles.length, 1)
  assert.ok(result.assessment.sources.spatialFiles.every(file => /^[a-f0-9]{64}$/.test(file.sha256)))
  assert.deepEqual(f.saved[0].meta,{ coalWaterHazard: { session:'root', roofMaps:result.roofMaps } })
})

test('仅静态不接入平台，图件按应用、用户、会话校验，领取一次，历史切换不串图', async () => {
  const f = fixture()
  const result = await f.run({ workface, scope:'static' })
  assert.equal(result.assessment.assessmentStatus,'完成')
  assert.equal(result.assessment.assessmentTime,null)
  assert.equal(result.assessment.dynamicAssessment,null)
  assert.equal(result.assessment.comprehensiveAssessment,null)
  assert.equal(f.calls.length,0)
  assert.equal(result.assessment.sources.hasMonitoringRequests, false)
  assert.match(result.answer,/\| 富水性 · 单位涌水量 \| 0\.159108 L\/\(s·m\) \| 5 级/)
  assert.match(result.answer,/\| 导水通道 · 保护层余量 \| -112\.3856 m \| 5 级/)
  assert.match(result.answer,/\| 静态危险性 \| — \| 5 级/)
  assert.doesNotMatch(result.answer,/工作面总?面积|分区面积|占工作面比例|m²/)
  assert.doesNotMatch(result.answer,/工作面综合预警|综合预警依据/)
  for (const description of Object.values(result.assessment.staticAssessment!.descriptions)) {
    assert.ok(description && result.answer.includes(description))
  }
  const id = result.roofMaps!
  for (const key of ['appId','sessionId','userId']) assert.equal(f.store.take({ ...owner, [key]:'other' }, id),undefined)
  assert.equal(f.store.take(owner,id)?.maps.length,3)
  assert.equal(f.store.take(owner,id),undefined)
  const view = { session:'root', roofMaps:id }
  const delivered = [{ seq:7, value:view }, { seq:8, value:view }]
  assert.deepEqual(visibleViews('other',delivered,9),[])
  assert.deepEqual(visibleViews('root',delivered,6),[])
  assert.deepEqual(visibleViews('root',delivered,9),[view])
})

test('图件发布失败保留文字，60 秒后不能再领图', async t => {
  const f = fixture()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const first = await f.run({ workface, scope:'static' })
  t.mock.timers.tick(60001)
  assert.equal(f.store.take(owner,first.roofMaps!),undefined)
  f.store.publish = () => { throw new Error('private') }
  f.exec.callId = 'two'
  const result = await f.run({ workface, scope:'static' })
  assert.match(result.answer,/图件交付失败/)
  assert.doesNotMatch(result.answer,/private/)
  assert.equal(result.roofMaps, null)
  assert.deepEqual(Object.keys(result).sort(), ['answer', 'assessment', 'receipt', 'roofMaps', 'session'])
  assert.deepEqual(f.saved.at(-1)?.value, result)
  assert.equal(result.assessment.staticAssessment?.partitionResults.waterRichness.grade,5)
})

test('仅动态从统一空间资料选孔，Z6 成果保留，同一任务调用只保存一次', async t => {
  const f = fixture()
  const input = { ...args, scope:'dynamic' } as const
  const settings = await configured(t)
  const result = await f.run(input,settings)
  assert.equal(result.assessment.staticAssessment,null)
  assert.equal(result.assessment.comprehensiveAssessment,null)
  assert.equal(result.assessment.dynamicAssessment?.boreholeWaterLevel.waterLevelDropM,0.5)
  assert.deepEqual(result.assessment.sources.spatialFiles.map(file => file.file), ['红柳煤矿水害研判基础空间数据.json'])
  assert.equal(result.assessment.assessmentStatus,'部分完成')
  assert.ok(!result.assessment.sources.monitoringSources?.requests.some(request => request.path === '/Monitor/MPoint/GetPointInfo'))
  assert.ok(result.assessment.sources.monitoringSources?.requests.every(r => r.complete))
  assert.match(result.answer,/64018101860205MN050226000004WaterLevel/)
  assert.match(result.answer,/无法评级/)
  f.exec.agent.session.seq++
  await f.run(input,settings)
  assert.equal(f.saved.length,1)
})

test('请求未登记工作面、矿井不符或部署不允许均不得取数', async () => {
  for (const input of [{ workface:'I040205' }, { workface,mine:'其他矿' }, { workface }]) {
    const f = fixture()
    const settings = { ...config, allowedMineIds: input.mine || input.workface !== workface ? ['hongliu'] : ['other'] }
    const result = await f.run(input,settings)
    assert.equal(result.assessment.assessmentStatus,'无法评估')
    assert.equal(result.assessment.staticAssessment,null)
    assert.equal(f.calls.length,0)
  }
})

test('来源撤权剔除动态结果，保留独立静态成果，工具撤权、任务身份错配或取消均不得交付', async t => {
  const f = fixture()
  f.revoked.add(source)
  const result = await f.run(args,await configured(t))
  assert.equal(result.assessment.assessmentStatus,'部分完成')
  assert.equal(Object.keys(result.assessment.staticAssessment?.partitionResults ?? {}).length,3)
  assert.equal(result.assessment.sources.monitoringSources,null)
  assert.equal(result.assessment.sources.hasMonitoringRequests, true)
  const dynamic = result.assessment.dynamicAssessment!
  for (const indicator of Object.values(dynamic)) assert.match(indicator.unavailableReason!, /动态来源未获授权/)
  assert.equal(dynamic.boreholeWaterLevel.waterLevelDropM, null)
  assert.doesNotMatch(dynamic.boreholeWaterLevel.description ?? '', /参考水位为|最新水位为|平均水位为/)
  assert.match(result.assessment.comprehensiveAssessment?.missingIndicators.find(indicator => indicator.id === 'C4')?.unavailableReason ?? '', /未获授权/)
  assert.match(result.answer,/未获授权/)
  const revokedBeforeDelivery = fixture()
  let sourceChecks = 0
  revokedBeforeDelivery.ctx.shellRuntime.authorize = async (_session, _kind, name) => {
    if (name === source && ++sourceChecks > 1) throw Error('交付前已撤权')
  }
  revokedBeforeDelivery.ctx.coalWaterHazard.roofMaps.publish = () => assert.fail('撤权后不得发布图件')
  await assert.rejects(revokedBeforeDelivery.run(args), /交付前已撤权/)
  assert.equal(revokedBeforeDelivery.saved.length, 0)

  const denied = fixture()
  denied.revoked.add(tool.capability.name)
  await assert.rejects(denied.run(args), /撤权/)
  const bad = fixture()
  bad.ctx.analysis.taskIdentity = () => ({ session:'other', run:'r', task:'t' })
  await assert.rejects(bad.run(args),/根会话/)
  const cancelled = fixture()
  cancelled.controller.abort()
  await assert.rejects(cancelled.run(args), { name:'AbortError' })
  for (const item of [denied,bad,cancelled]) assert.equal(item.saved.length,0)
})

test('无原始资料时无法评估，默认按当前对话时间执行完整评估', async () => {
  const f = fixture()
  const start = getCurrentTime()
  f.revoked.add(source)
  const result = await f.run({ workface }, { ...config, staticDataDir:resolve('test/absent') })
  const end = getCurrentTime()
  const instant = Date.parse(result.assessment.assessmentTime!.replace(' ', 'T') + '+08:00')
  assert.ok(instant <= end && instant > start - 1000)
  assert.equal(result.assessment.assessmentStatus,'无法评估')
  assert.equal(result.assessment.assessmentScope,'full')
  assert.equal(result.assessment.comprehensiveAssessment?.method, 'unavailable')
  assert.match(result.answer, /综合等级无法确定/)
  assert.doesNotMatch(result.answer,/蓝色预警|\| 评分项 \|/)
  assert.match(result.answer,/动态指标均无法评估/)
  assert.doesNotMatch(result.answer,/划分为|导水通道代表等级为/)
})

test('已发起监测请求但响应均不完整时仍保留请求事实，动态代表值保持缺项', async () => {
  const f = fixture()
  f.ctx.coalApplication.services.forPlugin = () => ({ call: async () => ({ source: { complete: false }, rows: [] }) })
  const result = await f.run({ ...args, scope: 'dynamic' })
  const { hasMonitoringRequests, monitoringSources } = result.assessment.sources
  assert.equal(hasMonitoringRequests, true)
  assert.ok(monitoringSources?.requests.length)
  assert.ok(monitoringSources.requests.every(request => !request.complete))
  assert.equal(result.assessment.assessmentStatus, '无法评估')
  assert.match(result.answer,/\| 涌水量增幅 \| [^|]+ \| — \| — \|/)
})

test('动态交付六个数值，基线不足仅影响水位等级，缺一个雨量窗口则部分完成', async t => {
  const settings = await configured(t)
  const f = fixture()
  const api = f.ctx.coalApplication.services.forPlugin()
  const original = api.call
  f.ctx.coalApplication.services.forPlugin = () => api
  const mock = (PointId:number,Code:string,ValueTypeId:number,Unit:string) =>
    ({ ...point,PointId,Code,ValueTypeId,Unit,IsSum:1,Name:Unit })
  let gap = false
  let dry = false
  api.call = async (service,version,op,query) => {
    const { params,action } = query.arguments
    if (action === 'water-point-definitions') return { source:{ complete:true }, rows:[
      point,{ ...mock(18415652,'64018101860205LJ050100100002',18532,'mm/min'), IsSum:false },
      mock(18415659,'64018101860205MN050300400501',10501,'m³/min'),
      mock(18415654,'64018101860205LJ050400200302',10501,'m³'),
    ] }
    const PointId = Number(params.pointIds)
    if (PointId === point.PointId) {
      if (!dry) return original(service,version,op,query)
      const time = resolveAssessmentTime(undefined)
      const rows = [time - DAY_MS, time].map((sampleTime, index) => ({
        PointId, ValueTime: formatPlatformCalendarTime(sampleTime), ValueValid: 1, Value: 1000 - index * 0.5,
      }))
      return { source: { complete: true }, rows: rows.filter(row => row.ValueTime >= params.startTime && row.ValueTime < params.endTime) }
    }
    if (PointId === 18415652) {
      if (action === 'water-point-realtime') return { source:{ complete:true }, rows:dry ? [{
        PointId, ValueTime:formatPlatformCalendarTime(resolveAssessmentTime(undefined) - 30_000),
        Value:0, ValueValid:1, DevStatusId:110, ValueStatusId:1,
      }] : [] }
      if (dry) return { source:{ complete:true }, rows:[] }
      const rows = ['2025-06-15 02:35:00','2025-06-15 08:35:00','2025-06-15 11:35:00']
        .slice(gap ? 1 : 0)
        .filter(t => t >= params.startTime && t < params.endTime)
        .map(ValueTime => ({ PointId, ValueTime, Value:0.1, ValueValid:1 }))
      return { source:{ complete:true }, rows }
    }
    const start = Date.parse(params.startTime.replace(' ','T') + 'Z')
    const stamp = (minutes:number) => new Date(start+minutes*60000).toISOString().slice(0,19).replace('T',' ')
    const rows = PointId === 18415659
      ? Array.from({ length:192 }, (_,i) => ({ PointId, StaTime:stamp(i*60), AvgValue:1, StatusId:1 }))
      : [{ PointId, ValueTime:stamp(0), Value:1, ValueValid:1 }]
    return { source:{ complete:true }, rows }
  }
  const input = { ...args, scope:'dynamic' } as const
  const full = await f.run(input,settings)
  assert.equal(full.assessment.assessmentStatus,'完成')
  const dynamicAmounts = (delivery: RoofWarningToolResult) => {
    const dynamic = delivery.assessment.dynamicAssessment
    assert.ok(dynamic)
    return [dynamic.rainfall3h.cumulativeRainfallMm, dynamic.rainfall6h.cumulativeRainfallMm, dynamic.rainfall12h.cumulativeRainfallMm,
      dynamic.inflow.increasePercent, dynamic.drainage.dailyDrainageM3, dynamic.boreholeWaterLevel.waterLevelDropM]
  }
  assert.deepEqual(dynamicAmounts(full), [18,36,72,0,1,0.5])
  const result = full.assessment.dynamicAssessment!
  assert.deepEqual([
    result.rainfall3h.rainfallCondition, result.rainfall6h.rainfallCondition, result.rainfall12h.rainfallCondition,
    result.inflow.warningGrade, result.drainage.warningGrade, result.boreholeWaterLevel.warningGrade,
  ], [0, 0, 1, 0, 0, null]) // 98bc475 同一组模拟输入的分项等级。
  const fields = ['description', 'pointCode', 'unavailableReason']
  assert.deepEqual(Object.keys(result).sort(), ['boreholeWaterLevel', 'drainage', 'inflow', 'rainfall12h', 'rainfall3h', 'rainfall6h'])
  for (const rainfall of [result.rainfall3h, result.rainfall6h, result.rainfall12h]) {
    assert.deepEqual(Object.keys(rainfall).sort(), [...fields, 'cumulativeRainfallMm', 'rainfallCondition'].sort())
  }
  assert.deepEqual(Object.keys(result.inflow).sort(), [...fields, 'increasePercent', 'warningGrade'].sort())
  assert.deepEqual(Object.keys(result.drainage).sort(), [...fields, 'dailyDrainageM3', 'warningGrade'].sort())
  assert.deepEqual(Object.keys(result.boreholeWaterLevel).sort(), [...fields, 'boreholeId', 'waterLevelDropM', 'warningGrade'].sort())
  assert.equal(full.assessment.sources.monitoringSources?.requests.filter(r => r.action === 'water-hourly-history').length,1)
  assert.ok(full.assessment.sources.monitoringSources?.requests.some(request => request.action === 'water-point-realtime'))
  const [table, analysis] = full.answer.split('#### 动态研判分析')
  assert.match(table,/\| 指标 \| 测点 \| 代表值 \| 判定等级 \|/)
  assert.equal(table.split('\n').filter(line => line.startsWith('|')).length,8)
  assert.doesNotMatch(full.answer,/统计依据及缺项|分钟雨强积分|持续性需人工确认/)
  for (const { description, unavailableReason } of Object.values(result)) {
    assert.ok(description && analysis.includes(description))
    assert.ok(!table.includes(description))
    if (unavailableReason) assert.ok(analysis.includes(unavailableReason))
  }
  assert.equal(full.assessment.dynamicAssessment?.boreholeWaterLevel.warningGrade,null)
  gap = true
  f.exec.callId = 'missing'
  const partial = await f.run(input,settings)
  assert.equal(partial.assessment.assessmentStatus,'部分完成')
  assert.deepEqual(dynamicAmounts(partial),[18,36,null,0,1,0.5])
  t.mock.timers.enable({ apis:['Date'], now:new Date('2025-06-15T14:35:00+08:00') })
  dry = true
  f.exec.callId = 'dry'
  const clear = await f.run({ workface, scope:'dynamic' },settings)
  assert.equal(clear.assessment.assessmentStatus,'完成')
  assert.deepEqual(dynamicAmounts(clear), [0,0,0,0,1,0.5])
  const { rainfall3h, rainfall6h, rainfall12h } = clear.assessment.dynamicAssessment!
  assert.deepEqual([rainfall3h.rainfallCondition, rainfall6h.rainfallCondition, rainfall12h.rainfallCondition], [0,0,0])
})

test('矩阵路径正文展示 C1、C3～C6，保留橙色与未核查的紧急条件', async t => {
  const settings = await configured(t)
  const files = resolve(settings.mineCatalogFile,'../data')
  await cp(config.staticDataDir,files,{ recursive:true })
  const file = resolve(files, '红柳煤矿水害研判基础空间数据.json')
  const spatial = JSON.parse(await readFile(file, 'utf8'))
  spatial.钻孔涌水量列表.forEach((sample: { 单位涌水量q: number }, index: number) => { sample.单位涌水量q = 0.060 + 0.001 * index })
  const target = spatial.工作面列表.find((row: { 工作面编号: string }) => row.工作面编号 === workface)
  spatial.积水区列表 = [{ 积水区编号: '模拟积水区', 顶点坐标列表: target.顶点坐标列表 }]
  await writeFile(file, JSON.stringify(spatial))
  const f = fixture()
  const api = f.ctx.coalApplication.services.forPlugin()
  f.ctx.coalApplication.services.forPlugin = () => api
  const time = Date.UTC(2025,5,15,14,35)
  const stamp = (offset: number) => new Date(time-offset*86400000).toISOString().slice(0,19).replace('T',' ')
  const rain = { ...point, PointId:18415652, Code:'64018101860205LJ050100100002', ValueTypeId:18532, Unit:'mm/min', IsSum:false }
  const inflow = { ...point, PointId:18415659, Code:'64018101860205MN050300400501', ValueTypeId:10501, Unit:'m³/min' }
  const drainage = { ...point, PointId:18415654, Code:'64018101860205LJ050400200302', ValueTypeId:10501, Unit:'m³', IsSum:true }
  let includeRain = false
  let includeDrainage = false
  let inflowStatus: number | undefined
  api.call = async (_svc,_ver,_op,{ arguments:{ action, params } }) => {
    if (action === 'water-point-definitions') return {
      source:{ complete:true },rows:[
        point,...(includeRain ? [rain] : []),...(includeDrainage ? [drainage] : []),
        ...(inflowStatus === undefined ? [] : [inflow]),
      ],
    }
    const id = Number(params.pointIds)
    if (id === rain.PointId) {
      const rows = action === 'water-point-realtime' ? [] : ['2025-06-15 02:35:00','2025-06-15 11:35:00']
        .filter(t => t >= params.startTime && t < params.endTime)
        .map(ValueTime => ({ PointId:id, ValueTime, Value:0.7, ValueValid:1 }))
      return { source:{ complete:true }, rows }
    }
    if (id === inflow.PointId) {
      assert.equal(action,'water-hourly-history')
      assert.equal(params.startTime,'2025-06-07 14:00:00')
      assert.equal(params.endTime,'2025-06-15 14:00:00')
      const start = Date.UTC(2025,5,7,14)
      const rows = Array.from({ length:192 }, (_,i) => ({
        PointId:id, StaTime:new Date(start+i*3600000).toISOString().slice(0,19).replace('T',' '),
        AvgValue:i < 168 ? 1 : 2, StatusId:i === 191 ? inflowStatus : 1,
      }))
      return { source:{ complete:true }, rows }
    }
    if (id === drainage.PointId) {
      assert.equal(action,'water-raw-history')
      assert.equal(params.startTime,'2025-06-15 00:00:00')
      assert.equal(params.endTime,'2025-06-15 14:35:01')
      return { source:{ complete:true }, rows:[{ PointId:id, ValueTime:stamp(0), Value:96390, ValueValid:1 }] }
    }
    assert.equal(id,point.PointId)
    const rows = [0,1,2,15,31].map(i => ({
      PointId:id,ValueTime:stamp(i),ValueValid:1,Value:1000,
    })).filter(r => r.ValueTime >= params.startTime && r.ValueTime < params.endTime)
    return { source:{ complete:true },rows }
  }
  const result = await f.run(args,{ ...settings,staticDataDir:files })
  assert.equal(result.assessment.comprehensiveAssessment?.method,'matrix')
  const comprehensive = result.assessment.comprehensiveAssessment!
  assert.equal(comprehensive.emergencyRuleId,null)
  assert.equal(comprehensive.warningGrade,3)
  assert.deepEqual(comprehensive.matrixResult, {
    scores:{ C1:1, C3:2, C4:0, C5:4, C6:4 }, waterSourceIndex:.931, waterSourceLevel:2, comprehensiveRiskScore:8,
  })
  assert.ok(comprehensive.uncheckedRules.includes('R1'))
  assert.ok(result.answer.includes(comprehensive.description))
  for (const row of [
    '| C1 富水性 | 1 级 | 1 | S1 权重 0.067 |',
    '| C3 静态危险性 | 3 级 | 2 | S1 权重 0.144 |',
    '| C4 长观孔水位 | 无预警 | 0 | S1 权重 0.067 |',
    '| C5 积水区距离 | 红色预警（I级） | 4 | S1 权重 0.144 |',
    '| C6 导水通道 | 5 级 | 4 | 通道档位 |',
  ]) assert.ok(result.answer.includes(row),row)
  assert.match(result.answer,/橙色预警（II级） · 乘积矩阵/)
  assert.ok(result.answer.includes(comprehensive.responseMeasures!.disposalMeasures))
  assert.ok(result.answer.includes(comprehensive.responseMeasures!.fieldActions))
  assert.match(result.answer,/C1 富水性/)
  assert.match(result.answer,/C6 导水通道/)
  assert.match(result.answer,/S1 = 0\.067×C1 \+ 0\.144×C3 \+ 0\.067×C4 \+ 0\.144×C5/)
  assert.doesNotMatch(result.answer,/C2|水压/)
  assert.doesNotMatch(await readFile(resolve('mines.yaml'), 'utf8'), /C2|水压|waterPressure/)
  assert.match(result.answer,/涌水量增幅/)
  assert.equal(result.assessment.waterloggedAreaAssessment?.distanceM,0)
  assert.ok(result.answer.includes(result.assessment.waterloggedAreaAssessment!.description!))
  includeRain = true
  f.exec.callId = 'with-rain'
  const withRain = await f.run(args,{ ...settings,staticDataDir:files })
  assert.equal(withRain.assessment.dynamicAssessment?.rainfall3h.rainfallCondition,4)
  assert.match(withRain.answer, /^\| 3 h 累计降雨量 \|[^|]+\|[^|]+\| 红色预警（I级） \|$/m)
  assert.deepEqual(withRain.assessment.comprehensiveAssessment,result.assessment.comprehensiveAssessment)
  includeDrainage = true
  f.exec.callId = 'with-drainage'
  const withDrainage = await f.run(args,{ ...settings,staticDataDir:files })
  assert.equal(withDrainage.assessment.dynamicAssessment?.drainage.warningGrade,4)
  assert.match(withDrainage.answer,/截至北京时间2025-06-15 14:35:00，当日累计排水量为 96390 m³。.*达到红色预警（I级）条件/)
  assert.deepEqual(withDrainage.assessment.comprehensiveAssessment,result.assessment.comprehensiveAssessment)
  inflowStatus = 1
  f.exec.callId = 'red-inflow'
  const redInflow = await f.run(args,{ ...settings,staticDataDir:files })
  assert.equal(redInflow.assessment.dynamicAssessment?.inflow.increasePercent,100)
  assert.equal(redInflow.assessment.comprehensiveAssessment?.method,'emergency')
  assert.equal(redInflow.assessment.comprehensiveAssessment.emergencyRuleId,'R1')
  inflowStatus = 2
  f.exec.callId = 'invalid-inflow-hour'
  const missingInflow = await f.run(args,{ ...settings,staticDataDir:files })
  assert.equal(missingInflow.assessment.dynamicAssessment?.inflow.warningGrade,null)
  assert.equal(missingInflow.assessment.comprehensiveAssessment?.method,'matrix')
  assert.ok(missingInflow.assessment.comprehensiveAssessment?.uncheckedRules.includes('R1'))
})
