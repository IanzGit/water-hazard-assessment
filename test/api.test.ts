import test from 'node:test'
import assert from 'node:assert/strict'
import { createDataAccessReader } from '../src/services/roof-water-warning/dynamic-assessment.ts'

function readerFixture(rowCount = 193, { complete = true, truncated = false } = {}) {
  const rows = Array.from({ length: rowCount }, (_, index) => ({ UnitId: 10002, PointId: index + 1 }))
  const calls: { id: string; version: number; method: string; args: unknown }[] = []
  const ctx: any = {
    coalApplication: {
      services: {
        forPlugin: () => ({
          call: async (id: string, version: number, method: string, args: unknown) => {
            calls.push({ id, version, method, args })
            return { rows, truncated, source: { complete } }
          },
        }),
      },
    },
  }
  const exec: any = {
    name: 'analyze_roof_water_warning', callId: 'call-1', agent: {}, signal: new AbortController().signal,
  }
  return { reader: createDataAccessReader(ctx, exec, exec.name), calls, rows }
}

const request = {
  domain: 'geology' as const,
  action: 'water-raw-history',
  path: '/Base/Dev_HisRecord/QueryChartData',
  params: {},
}

test('固定分析只调用管控平台 execute 并直接使用全量行', async () => {
  const fixture = readerFixture(193)
  const result = await fixture.reader.read(request, new AbortController().signal)
  assert.deepEqual(result, fixture.rows)
  assert.deepEqual(fixture.calls, [{
    id: 'control-platform-access.v1', version: 1, method: 'execute',
    args: { tool: 'geology', arguments: { action: request.action, params: request.params } },
  }])
})

test('未标记完整或被标记截断的响应不交给分析', async () => {
  for (const flags of [{ complete: false }, { truncated: true }]) {
    const fixture = readerFixture(2, flags)
    await assert.rejects(fixture.reader.read(request, new AbortController().signal), /数据不完整/)
    assert.deepEqual(fixture.calls.map(call => call.method), ['execute'])
    assert.equal(fixture.reader.source(undefined).requests[0].complete, false)
  }
})

test('预取消不调用服务，完整空结果直接返回', async () => {
  const cancelled = readerFixture()
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(cancelled.reader.read(request, controller.signal))
  assert.equal(cancelled.calls.length, 0)
  const empty = readerFixture(0)
  assert.deepEqual(await empty.reader.read(request, new AbortController().signal), [])
  assert.deepEqual(empty.calls.map(call => call.method), ['execute'])
})
