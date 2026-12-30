import test from 'node:test'
import assert from 'node:assert/strict'
import { join, resolve } from 'node:path'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { findMatchingTaskReceipt } from '../src/client/workspace-api.ts'
import { loadMineOverview, loadMineDataContext, loadPlatformStationCodes, loadStaticDataTable } from '../src/services/roof-water-warning/mine-data.ts'
import { queryMonitoring, validateMonitoringQuery } from '../src/services/roof-water-warning/dynamic-assessment.ts'
import { createSnapshots, workspaceHandler } from '../src/host.ts'
import { ASSESSMENT_TOOL_NAME, MONITORING_TOOL_NAME, GEOLOGY_TOOL_NAME, WORKSPACE_ROUTE } from '../src/contracts.ts'
import { STATIC_DATA_SOURCE_DIR } from '../src/contracts.ts'
import { createServer } from 'node:http'
import { once } from 'node:events'

const signal = new AbortController().signal
const config = {
  appId: 'coal',
  pluginRoot: process.cwd(),
  staticDataDir: resolve(STATIC_DATA_SOURCE_DIR),
  mineCatalogFile: resolve('mines.yaml'),
}
const owner = { appId: 'coal', userId: 'a', sessionId: 'one', tools: [MONITORING_TOOL_NAME, ASSESSMENT_TOOL_NAME, GEOLOGY_TOOL_NAME] }
const job = {
  mode: 'history',
  interval: 'raw',
  code: 'code',
  start: '2025-06-01 00:00:00',
  end: '2025-06-09 00:00:00',
} as const

test('地图含图纸测点，实时台账只含有点号测点', async () => {
  const source = await loadMineDataContext(config, signal)
  const c = await loadMineOverview(source, null)
  assert.deepEqual(Object.keys(c).sort(), [
    'mineName', 'selectedWorkfaceCode', 'registeredWorkfaceCodes', 'workfacesWithInvalidBoundaries', 'fractureMiningRatio', 'protectionFactor', 'warnings',
    'mineBoundary', 'roadwayPolylines', 'workfaceBoundaries', 'waterloggedAreaBoundaries', 'boreholeMarkers',
    'monitoringStations', 'unboundMonitoringStations', 'primaryMonitoringStations', 'coalThicknessSamples',
  ].sort())
  const stations = await loadPlatformStationCodes(source)
  assert.equal(c.monitoringStations.length, stations.length)
  assert.deepEqual(stations, c.monitoringStations.map(station => station.code))
  assert.equal(c.unboundMonitoringStations.length, 44)
  assert.ok(c.unboundMonitoringStations.every(station => station.xy && station.code === null))
  assert.equal(c.roadwayPolylines.length, 540)
  assert.equal(c.roadwayPolylines.flat().length, 3946)
  assert.equal((await loadStaticDataTable(source, 'stations')).length, 73)
  assert.ok(c.monitoringStations.every(point => !('unit' in point)))
  assert.deepEqual(
    [
      c.monitoringStations.length,
      c.monitoringStations.filter((p) => p.xy).length,
      new Set(c.monitoringStations.flatMap((p) => (p.xy ? [p.xy.join()] : []))).size,
    ],
    [29, 19, 11],
  )
  assert.equal(c.fractureMiningRatio, source.mine.workfaces[c.selectedWorkfaceCode].fractureMiningRatio)
  assert.equal(c.protectionFactor, source.mine.workfaces[c.selectedWorkfaceCode].protectionFactor)
  assert.deepEqual(c.primaryMonitoringStations, [
    { metric: 'rainfall', code: (source.mine.rainfall as { code: string }).code },
    { metric: 'inflow', code: (source.mine.inflow as { code: string }).code },
    { metric: 'drainage', code: (source.mine.drainage as { code: string }).code },
    { metric: 'borehole', code: (source.mine.boreholes as Record<string, { code: string }>).Z6.code },
  ])
  assert.equal(Object.keys(c.workfaceBoundaries).length, 6)
  assert.deepEqual(c.workfacesWithInvalidBoundaries.sort(), [])
  await assert.rejects(loadMineDataContext({ ...config, allowedMineIds: [] }, signal))
  await assert.rejects(loadStaticDataTable(source, '../../mines.yaml'))
})

test('煤厚明细保留原值，列表按进尺，未核实的边界仅供展示', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'water-hazard-overview-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  await writeFile(join(directory, 'mines.yaml'), [
    'mineId: fixture', 'name: 本地夹具', 'spatialDataFile: fixture.json', 'workfaces: { F1: {}, F2: {} }',
  ].join('\n'))
  await writeFile(join(directory, 'fixture.json'), JSON.stringify({
    矿井标识: 'fixture',
    矿井边界顶点列表: [[0, 0], [10, 0], [10, 10], [0, 10]],
    工作面列表: [
      { 工作面编号: 'F1', 煤厚样点列表: [
        { 东坐标: 70, 煤厚: 2, 回采进尺: 0, 备注: '进尺优先' },
        { 东坐标: 50, 煤厚: null, 回采进尺: 10 },
        { 东坐标: 40, 煤厚: 3 },
        { 东坐标: 30, 煤厚: '无效', 回采进尺: 20 },
      ] },
      { 工作面编号: 'F2', 顶点坐标列表: [[11, 11], [12, 11], [12, 12]],
        煤厚样点列表: [{ 东坐标: 40, 煤厚: 3 }, { 煤厚: 2 }] },
    ],
    钻孔涌水量列表: [{ 钻孔编号: 'A', 坐标: [1, 2], 单位涌水量q: 0.1 }, { 钻孔编号: 'B', 坐标: null }],
  }))
  const mineContext = await loadMineDataContext({
    ...config, mineCatalogFile: join(directory, 'mines.yaml'), staticDataDir: directory,
  }, signal)
  const rawCoal = await loadStaticDataTable(mineContext, 'coal', 'F1')
  assert.equal(rawCoal.length, 4)
  assert.equal(rawCoal[0].备注, '进尺优先')
  assert.equal(rawCoal[2].煤厚, '3')
  const overview = await loadMineOverview(mineContext, 'F1')
  assert.deepEqual(overview.registeredWorkfaceCodes, ['F1', 'F2'])
  assert.deepEqual(overview.workfacesWithInvalidBoundaries, ['F1', 'F2'])
  assert.equal(overview.workfaceBoundaries.F1, undefined)
  assert.equal(overview.workfaceBoundaries.F2.length, 3)
  assert.equal(overview.fractureMiningRatio, null)
  assert.equal(overview.protectionFactor, null)
  assert.equal((await loadStaticDataTable(mineContext, 'holes')).length, 2)
  assert.deepEqual(overview.boreholeMarkers, [{ name: 'A', xy: [1, 2] }])
  assert.deepEqual(overview.coalThicknessSamples, [
    { positionM: 0, thicknessM: 2 }, { positionM: 10, thicknessM: null }, { positionM: 20, thicknessM: null },
  ])
  const positionOverview = await loadMineOverview(mineContext, 'F2')
  assert.deepEqual(positionOverview.coalThicknessSamples, [])
})

test('当前值区分有效零、异常和缺测，不向平台查询无点号的静态测点', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'water-hazard-current-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const context = await loadMineDataContext({ ...config, staticDataDir: directory }, signal)
  await writeFile(join(directory, String(context.mine.spatialDataFile)), JSON.stringify({
    水文监测点列表: ['zero', 'invalid', 'missing', 'unknown', 'stale', ''].map(code => ({ 平台点号: code, 坐标: [1, 2] })),
  }))
  const { mine } = context
  const definitions = ['zero', 'invalid', 'missing', 'stale'].map((code, offset) => ({
    Code: code, PointId: offset + 1, UnitId: mine.platformUnitId, SubSysId: mine.subSysId,
    ValueTypeId: 1, Unit: 'm',
  }))
  const sample = { ValueTime: job.start, Value: 0, DevStatusId: 110, ValueStatusId: 1, ValueValid: 1 }
  const snapshot = await queryMonitoring(context, { mode: 'current' }, async ({ action, params }) => {
    if (action === 'water-point-definitions') return definitions
    assert.equal(params.pointIds, '1,2,3,4')
    return [{ ...sample, PointId: 1 }, { ...sample, PointId: 2, DevStatusId: 0 }, { ...sample, PointId: 4, ValueStatusName: '数据已过期' }]
  })
  assert.ok(!('unit' in snapshot))
  assert.deepEqual(Object.keys(snapshot).sort(), ['fetchedAt', 'job', 'readings'])
  assert.deepEqual(snapshot.readings[0], { code: 'zero', unit: 'm', time: job.start, status: '有效', value: 0 })
  assert.deepEqual(snapshot.readings.map(reading => [reading.code, reading.status, reading.value]), [
    ['zero', '有效', 0], ['invalid', '无效', 0], ['missing', '无数据', null], ['unknown', '未找到测点', null], ['stale', '数据已过期', 0],
  ])
})

test('历史按七天分段，保留合法重复采样与无效标记，校验查询参数并按点号取数', async () => {
  const context = await loadMineDataContext({ ...config, staticDataDir: join(config.staticDataDir, 'missing') }, signal)
  const { mine } = context
  const d = {
    UnitId: mine.platformUnitId,
    SubSysId: mine.subSysId,
    PointId: 12,
    ValueTypeId: 1,
    Unit: 'm',
    Code: 'code',
  }
  const sample = { PointId: 12, Value: 0, ValueTime: job.start + '.1234567', ValueValid: 1 }
  let n = 0
  const data = await queryMonitoring(
    context,
    validateMonitoringQuery(job),
    async (req) => {
      if (req.action === 'water-point-definitions') {
        assert.deepEqual(req.params, { subSysId: Number(mine.subSysId) })
        return [d, { ...d, Code: 'other', PointId: 13 }]
      }
      assert.equal(req.params.pointIds, '12')
      n++
      return n === 1 ? [sample, sample, { ...sample, ValueValid: false }, { ...sample, Value: '' }] : []
    },
  )
  assert.equal(n, 2)
  assert.ok('unit' in data)
  assert.equal(data.unit, 'm')
  assert.deepEqual(data.readings, [
    { time: sample.ValueTime, value: 0, status: '有效' }, { time: sample.ValueTime, value: 0, status: '有效' },
    { time: sample.ValueTime, value: 0, status: '无效' }, { time: sample.ValueTime, value: null, status: '无效' },
  ])
  assert.throws(() => validateMonitoringQuery({ ...job, userId: 'b' }))
  assert.throws(() => validateMonitoringQuery({ ...job, start: job.end }))
  await assert.rejects(queryMonitoring(context, job, async () => []), /未找到测点/)
  const empty = await queryMonitoring(context, job, async req => req.action === 'water-point-definitions' ? [d] : [])
  assert.ok('unit' in empty)
  assert.equal(empty.unit, 'm')
  assert.deepEqual(empty.readings, [])
  let crossRequests = 0
  const crossUnit = await queryMonitoring(
    context,
    job,
    async (req) => (req.action === 'water-point-definitions' ? [d] : ++crossRequests === 1 ? [{ ...sample, UnitId: 5 }] : []),
  )
  assert.equal(crossUnit.readings[0].value, 0)
})

test('结果必须来自匹配 rpcId 的轮次，同一回执去重，多次执行、工作面错配和模型文本不能冒充结果', () => {
  const receipt = { id: crypto.randomUUID(), job, session: 'one', run: '101' }
  const e = (type: string, data: any) => ({ type: 'event', event: { type, data, seq: 101 } })
  const start = e('turn/start', { turn: 5 }),
    end = e('turn/end', { turn: 5, reason: { kind: 'completed' } })
  const message = e('user/message', { source: { kind: 'user', rpcId: 'r' } })
  const call = (args: unknown = job, name = MONITORING_TOOL_NAME, callId = 'call') =>
    e('tool/call', { turn: 5, name, callId, arguments: JSON.stringify(args) })
  const result = (r: any, toolCallId = 'call') =>
    e('tool/result', { turn: 5, message: { role: 'tool', toolCallId }, meta: { waterWorkspace: r } })
  const check = (...events: any[]) => findMatchingTaskReceipt([start, message, call(), ...events, end], 'one', 'r', job)
  assert.equal(check(result(receipt), result(receipt)), receipt)
  assert.throws(() => check(result(receipt), result({ ...receipt, id: crypto.randomUUID() })))
  assert.throws(() => check(result({ ...receipt, session: 'other' })))
  assert.throws(() => check(result({ ...receipt, run: '99' })))
  assert.throws(() => check(result({ ...receipt, job: { ...job, code: 'another' } })))
  assert.throws(() => check(result(receipt, 'different-call')))
  assert.throws(() => check(call(job, MONITORING_TOOL_NAME, 'second-call'), result(receipt)))
  assert.throws(() => findMatchingTaskReceipt(
    [start, message, call(job, ASSESSMENT_TOOL_NAME), result(receipt), end], 'one', 'r', job,
  ))
  assert.throws(() => findMatchingTaskReceipt(
    [start, message, call({ ...job, code: 'another' }), result(receipt), end], 'one', 'r', job,
  ))
  assert.throws(() => check(e('assistant/message', { text: '完成' })))
  assert.equal(typeof findMatchingTaskReceipt([start, message, end], 'one', 'other', job), 'string')
})

test('页面快照复读复核来源、用户和根会话，拒绝撤权、过期及重复 session', async (t) => {
  const store = createSnapshots()
  const reading = { time: '2025-06-01 00:00:00', value: 0, status: '有效' }
  const data = { job, readings: Array.from({ length: 2001 }, () => reading), fetchedAt: '2025-06-09 00:00:00', unit: 'm' }
  const receipt = store.publish(owner, '1', data)
  assert.equal(createSnapshots().get(owner, receipt.id), undefined)
  const expired = createSnapshots(0)
  assert.equal(expired.get(owner, expired.publish(owner, '1', data).id), undefined)
  let deny = '',
    userId = 'a'
  const server = createServer(
    workspaceHandler(
      { async authorize() {} },
      {
        binding: async (sessionId: string) => ({ ...owner, sessionId, userId }),
        async authorize(_s: string, _k: string, tool: string) {
          if (tool === deny) throw Error()
        },
      },
      config,
      store,
    ),
  )
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const url = 'http://127.0.0.1:' + address.port + WORKSPACE_ROUTE + '/monitoring/' + receipt.id
  const read = async (s = 'one') => (await fetch(url + '?session=' + s)).status
  assert.equal(await read(), 200)
  const firstPage = await (await fetch(url + '?session=one')).json()
  assert.deepEqual(firstPage, { ...data, total: 2001, offset: 0, readings: data.readings.slice(0, 2000) })
  const lastPage = await (await fetch(url + '?session=one&offset=2000')).json()
  assert.deepEqual(lastPage, { ...data, total: 2001, offset: 2000, readings: [reading] })
  assert.equal((await fetch(url + '?session=one&offset=2002')).status, 404)
  assert.equal(await read('two'), 404)
  assert.equal(await read('one&session=one'), 404)
  userId = 'b'
  assert.equal(await read(), 404)
  userId = 'a'
  deny = GEOLOGY_TOOL_NAME
  assert.equal(await read(), 404)
  deny = MONITORING_TOOL_NAME
  assert.equal(await read(), 404)
})
