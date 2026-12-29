import test from 'node:test'
import assert from 'node:assert/strict'
import { join, resolve } from 'node:path'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { findMatchingTaskReceipt } from '../src/client/workspace-api.ts'
import { loadMineOverview, loadMineDataContext, loadMonitoringStationRows, loadStaticDataTable } from '../src/services/roof-water-warning/mine-data.ts'
import { queryMonitoring, validateMonitoringQuery } from '../src/services/roof-water-warning/dynamic-assessment.ts'
import { createSnapshots, workspaceHandler } from '../src/host.ts'
import { ASSESSMENT_TOOL_NAME, MONITORING_TOOL_NAME, GEOLOGY_TOOL_NAME, WORKSPACE_ROUTE } from '../src/contracts.ts'
import { STATIC_CSV_SOURCE_DIR } from '../src/contracts.ts'
import { createServer } from 'node:http'
import { once } from 'node:events'

const signal = new AbortController().signal
const config = {
  appId: 'coal',
  pluginRoot: process.cwd(),
  staticDataDir: resolve(STATIC_CSV_SOURCE_DIR),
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

test('资料页排除空点号，保留无坐标点和所有工作面，异常边界只展示折线', async () => {
  const source = await loadMineDataContext(config, signal)
  const c = await loadMineOverview(source, null)
  assert.ok('stations' in c)
  const stations = await loadMonitoringStationRows(source)
  assert.equal(c.stations.length, stations.length)
  assert.ok(stations.every((row) => row.fields.平台点号))
  assert.deepEqual(
    [
      c.stations.length,
      c.stations.filter((p) => p.xy).length,
      new Set(c.stations.flatMap((p) => (p.xy ? [p.xy.join()] : []))).size,
    ],
    [29, 19, 11],
  )
  assert.equal(c.focus.length, 4)
  assert.equal(c.counts.faces, 50)
  assert.deepEqual(c.unverified.sort(), ['I040201', 'I040202'])
  await assert.rejects(loadMineDataContext({ ...config, allowedMineIds: [] }, signal))
  await assert.rejects(loadStaticDataTable(source, '../../mines.yaml'))
})

test('煤厚明细只读取对应 CSV，登记无边界及井田外边界均不能研判', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'water-hazard-overview-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  await writeFile(join(directory, 'mines.yaml'), [
    'mineId: fixture', 'name: 本地夹具', 'mineBoundaryFile: mine.csv', 'workfaceBoundaryFile: face.csv',
    'workfaces:', '  F1: {thicknessFile: coal.csv}', '  F2: {thicknessFile: coal.csv}',
  ].join('\n'))
  await writeFile(join(directory, 'coal.csv'), '位置横坐标Y,煤厚/采高(m)\n0,2\n1,3')
  const mineContext = await loadMineDataContext({
    ...config, mineCatalogFile: join(directory, 'mines.yaml'), staticDataDir: directory,
  }, signal)
  const readLabels: string[] = []
  const trackReads = {
    ...mineContext,
    readCsv: async (...args: Parameters<typeof mineContext.readCsv>) => {
      readLabels.push(args[1])
      return mineContext.readCsv(...args)
    },
  }
  assert.equal((await loadStaticDataTable(trackReads, 'coal', 'F1')).length, 2)
  assert.deepEqual(readLabels, ['煤厚'])
  await writeFile(join(directory, 'mine.csv'), '点号,X,Y\n1,0,0\n2,10,0\n3,10,10\n4,0,10')
  await writeFile(join(directory, 'face.csv'), '工作面编号,顶点序号,X,Y\nF2,1,11,11\nF2,2,12,11\nF2,3,12,12')
  const overview = await loadMineOverview(mineContext, 'F1')
  assert.deepEqual(overview.registered, ['F1', 'F2'])
  assert.deepEqual(overview.unverified, ['F1', 'F2'])
  assert.equal(overview.faces.F1, undefined)
  assert.equal(overview.faces.F2.length, 3)
})

test('当前值区分有效零、异常、无数据与未找到测点', async () => {
  const { mine } = await loadMineDataContext(config, signal)
  const definitions = ['zero', 'invalid', 'missing'].map((code, offset) => ({
    Code: code, PointId: offset + 1, UnitId: mine.platformUnitId, SubSysId: mine.subSysId,
    ValueTypeId: 1, Unit: 'm',
  }))
  const sample = { ValueTime: job.start, Value: 0, DevStatusId: 110, ValueStatusId: 1, ValueValid: 1 }
  const snapshot = await queryMonitoring(
    mine, ['zero', 'invalid', 'missing', 'unknown'], { mode: 'current' },
    async ({ action }) => action === 'water-point-definitions' ? definitions
      : [{ ...sample, PointId: 1 }, { ...sample, PointId: 2, DevStatusId: 0 }],
    signal,
  )
  assert.deepEqual(snapshot.readings.map(reading => [reading.code, reading.status, reading.value]), [
    ['zero', '有效', 0], ['invalid', '无效', 0], ['missing', '无数据', null], ['unknown', '未找到测点', null],
  ])
})

test('历史按七天分段，保留合法重复采样与无效标记，校验查询参数并按点号取数', async () => {
  const { mine } = await loadMineDataContext(config, signal)
  const d = {
    UnitId: mine.platformUnitId,
    SubSysId: mine.subSysId,
    PointId: 12,
    ValueTypeId: 1,
    Unit: 'm',
    Code: 'code',
  }
  const sample = { PointId: 12, Value: 0, ValueTime: job.start, ValueValid: 1 }
  let n = 0
  const data = await queryMonitoring(
    mine,
    ['code'],
    validateMonitoringQuery(job),
    async (req) => {
      if (req.action === 'water-point-definitions') return [d]
      n++
      return n === 1 ? [sample, sample, { ...sample, ValueValid: false }] : []
    },
    signal,
  )
  assert.equal(n, 2)
  assert.deepEqual(
    data.readings.map((r) => r.status),
    ['有效', '有效', '无效'],
  )
  assert.equal(data.readings[0].value, 0)
  assert.throws(() => validateMonitoringQuery({ ...job, userId: 'b' }))
  assert.throws(() => validateMonitoringQuery({ ...job, start: job.end }))
  await assert.rejects(queryMonitoring(mine, ['other'], job, async () => [], signal))
  let crossRequests = 0
  const crossUnit = await queryMonitoring(
    mine,
    ['code'],
    job,
    async (req) => (req.action === 'water-point-definitions' ? [d] : ++crossRequests === 1 ? [{ ...sample, UnitId: 5 }] : []),
    signal,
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
  const data = { job, readings: [], fetchedAt: '2025-06-09 00:00:00' }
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
  const read = async (s = 'one') =>
    (
      await fetch(
        'http://127.0.0.1:' + address.port + WORKSPACE_ROUTE + '/monitoring/' + receipt.id + '?session=' + s,
      )
    ).status
  assert.equal(await read(), 200)
  assert.equal(await read(), 200)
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
