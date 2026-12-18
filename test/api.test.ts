import test from 'node:test'
import assert from 'node:assert/strict'
import { createDataAccessReader } from '../src/services/roof-water-warning/dynamic-assessment.ts'

function readerFixture(total = 193, complete = true) {
  const rows = Array.from({ length: total }, (_, index) => ({ UnitId: 10002, PointId: index + 1 }))
  const calls: { method: string; args: any }[] = []
  const ctx: any = {
    coalApplication: {
      services: {
        forPlugin: () => ({
          call: async (_id: string, _version: number, method: string, args: any) => {
            calls.push({ id: _id, method, args })
            if (method === 'execute') {
              return {
                total,
                rows: rows.slice(0, 10),
                returned: Math.min(10, total),
                truncated: !complete,
                source: { complete },
              }
            }
            if (method === 'exportData') return { artifact_id: 'fixture-artifact' }
            throw new Error('未知服务')
          },
        }),
      },
    },
    analysis: {
      artifacts: {
        rows: async function* () {
          yield* rows
        },
      },
    },
  }
  const exec: any = {
    name: 'analyze_roof_water_warning', callId: 'call-1', agent: {}, signal: new AbortController().signal,
  }
  return { reader: createDataAccessReader(ctx, exec, 'root-1', exec.name), calls, rows }
}

const request = {
  domain: 'geology' as const,
  action: 'water-raw-history',
  path: '/Base/Dev_HisRecord/QueryChartData',
  params: {},
}

test('固定分析读取完整制品，不使用模型预览行', async () => {
  const fixture = readerFixture(193)
  const result = await fixture.reader.read(request, new AbortController().signal)
  assert.equal(result.rows.length, 193)
  assert.equal(result.total, 193)
  assert.deepEqual(fixture.calls.map(call => call.method), ['execute', 'exportData'])
  assert.equal(fixture.calls[0].id, 'control-platform-access.v1')
  assert.equal(fixture.calls[0].args.tool, 'geology')
  assert.equal(fixture.calls[1].id, 'query.v1')
  assert.equal(fixture.calls[1].args.data.total, 193)
  assert.equal(fixture.calls[1].args.data.source.complete, true)
})

test('不完整区间不导出残缺快照，非区间不完整立即失败', async () => {
  const interval = readerFixture(2, false)
  const result = await interval.reader.read({ ...request, interval: true }, new AbortController().signal)
  assert.deepEqual(result, { rows: [], total: 2 })
  assert.deepEqual(interval.calls.map(call => call.method), ['execute'])
  const immediate = readerFixture(2, false)
  await assert.rejects(immediate.reader.read(request, new AbortController().signal), /数据不完整/)
  assert.deepEqual(immediate.calls.map(call => call.method), ['execute'])
})

test('预取消不调用服务，完整空结果无需导出', async () => {
  const cancelled = readerFixture()
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(cancelled.reader.read(request, controller.signal))
  assert.equal(cancelled.calls.length, 0)
  const empty = readerFixture(0)
  assert.deepEqual(await empty.reader.read(request, new AbortController().signal), { rows: [], total: 0 })
  assert.deepEqual(empty.calls.map(call => call.method), ['execute'])
})
