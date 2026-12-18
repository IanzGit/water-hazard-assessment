import test from 'node:test'
import assert from 'node:assert/strict'
import { DAY, dateValue, resolveRoofPeriod, readDailyMonitoringHistory, type WaterHazardRead, type WaterHazardReadRequest } from '../src/services/roof-water-warning/dynamic-assessment.ts'
import { monitoringSite as site } from '../src/services/roof-water-warning/config.ts'
import { fixtureNow, pointDefinition, sampleDay } from './fixtures/water-hazard.ts'

const signal = () => new AbortController().signal
const point = site.points.find(point => point.metric === 'borehole')!
const begin = dateValue(sampleDay)

test('北京时间自然日、显式首尾日期及当日执行截止', () => {
  const defaultWindow = resolveRoofPeriod('', '', fixtureNow)
  assert.deepEqual(defaultWindow.period, { start: '2026-08-09', end: '2026-08-09' })
  assert.equal(defaultWindow.until - defaultWindow.begin, 3_600_000)
  assert.equal(resolveRoofPeriod(sampleDay, sampleDay, fixtureNow).until, begin + DAY)
  assert.throws(() => resolveRoofPeriod(sampleDay, '', fixtureNow), /同时传入/)
  assert.throws(() => resolveRoofPeriod('2026-02-29', sampleDay, fixtureNow), /有效 YYYY-MM-DD/)
  assert.throws(() => resolveRoofPeriod('2026-08-10', '2026-08-10', fixtureNow), /晚于北京时间当天/)
})

test('截断分段按真实边界重取并核对总量，保留七位小数的相邻记录', async () => {
  const requests: WaterHazardReadRequest[] = []
  const rows = ['00:00:00.0000001', '00:00:00.0000002', '12:00:00'].map(time => ({
    ...pointDefinition(point), ValueTime: `${sampleDay} ${time}`, ValueValid: 1, Value: 1234.5,
  }))
  const api: WaterHazardRead = async request => {
    requests.push(request)
    const selected = rows.filter(row => row.ValueTime >= String(request.params.startTime) && row.ValueTime < String(request.params.endTime))
    return { total: selected.length, rows: selected.length === 3 ? selected.slice(0, 1) : selected }
  }
  const [result] = await Array.fromAsync(readDailyMonitoringHistory(api, 'raw', [point], begin, begin + DAY, signal()))
  assert.equal(requests.length, 3)
  assert.equal(requests[0].action, 'water-raw-history')
  assert.equal(requests[0].params.endTime, '2026-08-09 00:00:00')
  assert.equal(requests[1].params.endTime, requests[2].params.startTime)
  assert.deepEqual(result.byPoint.get(point.pointId)?.samples.map(row => row.time), rows.map(row => row.ValueTime))
})

test('记录越界、其他测点、错误单位及分段不完整都留下明确原因', async () => {
  const row = { ...pointDefinition(point), ValueTime: `${sampleDay} 00:00:00`, ValueValid: 1, Value: 1 }
  for (const [fields, reason] of [
    [{ ValueTime: '2026-08-09 00:00:00' }, /区间之外/],
    [{ UnitId: 10002 }, /矿井/],
    [{ PointId: 22 }, /未请求/],
    [{ Unit: 'mm' }, /单位/],
  ] as const) {
    const api: WaterHazardRead = async () => ({ rows: [{ ...row, ...fields }], total: 1 })
    const [result] = await Array.fromAsync(readDailyMonitoringHistory(api, 'raw', [point], begin, begin + DAY, signal()))
    assert.match(result.byPoint.get(point.pointId)?.issue ?? '', reason)
  }
  const api: WaterHazardRead = async () => ({ rows: [], total: 1 })
  const [result] = await Array.fromAsync(readDailyMonitoringHistory(api, 'raw', [point], begin, begin + 1000, signal()))
  assert.match(result.byPoint.get(point.pointId)?.issue ?? '', /一秒区间仍不完整/)
})


test('历史同一时刻冲突的读数拒绝进入计算，完全相同的重复记录去重', async () => {
  const row = { ...pointDefinition(point), ValueTime: `${sampleDay} 00:00:00`, ValueValid: 1, Value: 100 }
  const duplicates: WaterHazardRead = async () => ({ rows: [row, { ...row }], total: 2 })
  const [deduplicated] = await Array.fromAsync(readDailyMonitoringHistory(duplicates, 'raw', [point], begin, begin + DAY, signal()))
  assert.equal(deduplicated.byPoint.get(point.pointId)?.samples.length, 1)
  const conflicts: WaterHazardRead = async () => ({ rows: [row, { ...row, Value: 101 }], total: 2 })
  const [rejected] = await Array.fromAsync(readDailyMonitoringHistory(conflicts, 'raw', [point], begin, begin + DAY, signal()))
  assert.equal(rejected.byPoint.get(point.pointId)?.samples.length, 0)
  assert.match(rejected.byPoint.get(point.pointId)?.issue ?? '', /同一时刻存在冲突/)
})
