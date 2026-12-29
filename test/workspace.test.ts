import test from 'node:test'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { progress } from '../src/client/api.ts'
import { catalog, openMine, stationRows } from '../src/services/workspace/catalog.ts'
import { queryMonitoring, validateQuery } from '../src/services/workspace/monitoring.ts'
import { createSnapshots, workspaceHandler } from '../src/services/workspace/resources.ts'
import { assessName, monitorName, geologyName, workspaceRoute } from '../src/services/workspace/contracts.ts'
import { STATIC_CSV_SOURCE_DIR } from '../src/services/roof-water-warning/config.ts'
import { createServer } from 'node:http'
import { once } from 'node:events'

const signal = new AbortController().signal
const config = {
  appId: 'coal',
  pluginRoot: process.cwd(),
  staticDataDir: resolve(STATIC_CSV_SOURCE_DIR),
  mineCatalogFile: resolve('mines.yaml'),
}
const owner = { appId: 'coal', userId: 'a', sessionId: 'one', tools: [monitorName, assessName, geologyName] }
const job = {
  mode: 'history',
  interval: 'raw',
  code: 'code',
  start: '2025-06-01 00:00:00',
  end: '2025-06-09 00:00:00',
} as const

test('资料页排除空点号，保留无坐标点和所有工作面，异常边界只展示折线', async () => {
  const c = await catalog(config, null, signal)
  assert.ok('stations' in c)
  const source = await openMine(config, signal)
  const stations = await stationRows(source)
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
  await assert.rejects(catalog({ ...config, allowedMineIds: [] }, null, signal))
  await assert.rejects(catalog(config, null, signal, '../../mines.yaml'))
})

test('历史按七天分段，保留合法重复采样与无效标记，拒绝错误归属、额外参数和非法点号', async () => {
  const { mine } = await openMine(config, signal)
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
    validateQuery(job),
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
  assert.throws(() => validateQuery({ ...job, userId: 'b' }))
  assert.throws(() => validateQuery({ ...job, start: job.end }))
  await assert.rejects(queryMonitoring(mine, ['other'], job, async () => [], signal))
  await assert.rejects(
    queryMonitoring(
      mine,
      ['code'],
      job,
      async (req) => (req.action === 'water-point-definitions' ? [d] : [{ ...sample, UnitId: 5 }]),
      signal,
    ),
  )
})

test('结果必须来自匹配 rpcId 的轮次，同一回执去重，多次执行、工作面错配和模型文本不能冒充结果', () => {
  const receipt = { id: crypto.randomUUID(), job, session: 'one', run: '101' }
  const e = (type: string, data: any) => ({ type: 'event', event: { type, data, seq: 101 } })
  const start = e('turn/start', { turn: 5 }),
    end = e('turn/end', { turn: 5, reason: { kind: 'completed' } })
  const message = e('user/message', { source: { kind: 'user', rpcId: 'r' } })
  const result = (r: any) => e('tool/result', { turn: 5, meta: { waterWorkspace: r } })
  const check = (...events: any[]) => progress([start, message, ...events, end], 'one', 'r', job)
  assert.equal(check(result(receipt), result(receipt)), receipt)
  assert.throws(() => check(result(receipt), result({ ...receipt, id: crypto.randomUUID() })))
  assert.throws(() => check(result({ ...receipt, session: 'other' })))
  assert.throws(() => check(result({ ...receipt, run: '99' })))
  assert.throws(() => check(result({ ...receipt, job: { ...job, code: 'another' } })))
  assert.throws(() => check(e('assistant/message', { text: '完成' })))
  assert.equal(typeof progress([start, message, end], 'one', 'other', job), 'string')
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
        'http://127.0.0.1:' + address.port + workspaceRoute + '/monitoring/' + receipt.id + '?session=' + s,
      )
    ).status
  assert.equal(await read(), 200)
  assert.equal(await read(), 200)
  assert.equal(await read('two'), 404)
  assert.equal(await read('one&session=one'), 404)
  userId = 'b'
  assert.equal(await read(), 404)
  userId = 'a'
  deny = geologyName
  assert.equal(await read(), 404)
  deny = monitorName
  assert.equal(await read(), 404)
})
