import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadMineCatalog } from '../src/services/roof-water-warning/mine-catalog.ts'
import {
  analyzeDynamicWarnings, DAY_MS as day, HOUR_MS as hour, formatPlatformCalendarTime as stamp,
  parseMonitoringRows, resolveAssessmentTime, waterLevelGrade, type MonitoringApiRow, type ReadMonitoringRows,
} from '../src/services/roof-water-warning/dynamic-assessment.ts'

const time = Date.UTC(2025, 5, 15, 14, 35)
const signal = new AbortController().signal
const face = 'I040206'
const nearest = { value: { id: 'Z6', distanceM: 15 } }
const current = await loadMineCatalog('mines.yaml')
type Row = MonitoringApiRow
const point = (PointId: number, ValueTypeId: number, Unit: string) => ({
  PointId, Name: '平台新名称', Code: String(PointId), UnitId: 10001, SubSysId: 1025, ValueTypeId, Unit, IsSum: 1,
})
const catalog = [point(1,18532,'mm'), point(2,10501,'m³/min'), point(3,10501,'m³'), point(4,12001,'m'), point(5,12001,'m'), point(6,10502,'MPa')]
const binding = (pointId: number) => ({ pointId, code: String(pointId) })
const mine = {
  ...current, rainfall: { ...binding(1), intervalMinutes: 10 }, inflow: { ...binding(2), hourlyMeanTime: 'start' },
  drainage: { ...binding(3), beijingDayTotal: true }, boreholes: { Z6: binding(4), Z7: binding(5) },
}
const reading = (PointId: number, t: number, Value: number) => ({ PointId, ValueTime: stamp(t), ValueValid: 1, Value })
const rowsOf = (n: number, fn: (i: number) => Row) => Array.from({ length: n }, (_, i) => fn(i))
const history = (rows: Row[], definitions: Row[] = catalog): ReadMonitoringRows => async ({ action, params }) => {
  if (action === 'water-point-definitions') return definitions
  assert.equal(action, params.pointIds === '2' ? 'water-hourly-history' : 'water-raw-history')
  return rows.filter(r => {
    const date = String(r.ValueTime ?? r.StaTime)
    return String(r.PointId) === params.pointIds && date >= String(params.startTime) && date < String(params.endTime)
  })
}
const run = (rows: Row[], settings = mine, t = time) => analyzeDynamicWarnings(history(rows), settings, face, nearest, t, signal)

test('北京时间今天和默认时刻取启动秒，过去日期取日末，拒绝未来与非法日期', () => {
  const now = time - 8 * hour + 982
  assert.equal(resolveAssessmentTime(undefined, now), time)
  assert.equal(resolveAssessmentTime('2025-06-15', now), time)
  assert.equal(resolveAssessmentTime('2025-06-14', now), Date.UTC(2025,5,14,23,59,59))
  assert.throws(() => resolveAssessmentTime('2025-06-15 14:35:01', now))
  assert.throws(() => resolveAssessmentTime('2025-02-29', now))
})

test('服务响应必须成功且完整，拒绝预览、截断和错误', () => {
  const full = { source: { complete: true }, rows: [] }
  assert.deepEqual(parseMonitoringRows(full), [])
  for (const response of [{ rows: [] }, { ...full, truncated: true }, { ...full, isError: true }, { ...full, rows: [{} , null] }]) {
    assert.throws(() => parseMonitoringRows(response))
  }
})

test('现场未核实的三项没有读数、试算或补值，测点编码、矿井、单位和历史归属独立校验', async () => {
  const inputs: string[] = []
  const missing = await analyzeDynamicWarnings(async req => {
    inputs.push(req.action)
    return []
  }, current, face, nearest, time, signal)
  assert.deepEqual(inputs, ['water-point-definitions'])
  assert.ok(missing.slice(0,5).every(i => !i.value && i.evidence.includes('待核实')))
  for (const patch of [{ Code: 'other' }, { UnitId: 9 }, { Unit: 'mm' }, { PointId: 999 }, { SubSysId: 1 }]) {
    const definitions = catalog.map(item => item.PointId === 3 ? { ...item, ...patch } : item)
    const results = await analyzeDynamicWarnings(history([reading(3,time,99999)], definitions), mine, face, nearest, time, signal)
    assert.match(results[4].evidence, /不匹配/)
    assert.equal(results[4].value, undefined)
  }
  const cross = await run([{ ...reading(3,time,99999), UnitId: 2 }])
  assert.match(cross[4].evidence, /归属/)
})

test('雨量截止到完整周期，重复记录只计一次，各窗口独立留值，缺最后一期不回退', async () => {
  const end = time - 5 * 60000
  const rain = rowsOf(72, i => reading(1, end - (i+1)*600000, i === 0 ? 35 : i === 18 ? 20 : 0))
  const partial = await run([...rain.slice(0,47), ...rain.slice(48), rain[0], reading(1,end,888)])
  assert.deepEqual(partial.slice(0,3).map(r => [r.value,r.rainBand,r.grade]), [[35,0,undefined],[55,2,undefined],[undefined,undefined,undefined]])
  const missing = await run(rain.slice(1))
  assert.ok(missing.slice(0,3).every(i => i.value === undefined))
  for (const amount of [0,50,100]) {
    const rows = await run([reading(1,end-600000,amount), ...rain.slice(1)])
    assert.equal(rows[0].rainBand, amount === 0 ? 0 : amount === 50 ? 3 : 4)
    assert.equal(rows[2].rainBand, amount ? 1 : 0)
  }
})

test('45 分钟增量完整覆盖三个窗口', async () => {
  const end = Date.UTC(2025,5,15,15)
  const rows = rowsOf(16, i => reading(1, end - (i+1)*45*60000, 1))
  const result = await run(rows, { ...mine, rainfall: { ...binding(1), intervalMinutes: 45 } }, end)
  assert.deepEqual(result.slice(0,3).map(r => r.value), [4,8,16])
})

test('小时流量按起止时标对齐，前 168 小时排除本期，临界值升档，缺小时和零基线保留独立水量', async () => {
  const end = Date.UTC(2025,5,15,14)
  const inflow = (ratio: number, shift = 0, baseline = 1000) => rowsOf(192, i => ({
    PointId: 2, StaTime: stamp(end - (192-i)*hour + shift), AvgValue: (i < 168 ? baseline : 1000*ratio) / 1440,
  }))
  for (const [i,ratio] of [1,1.3,1.5,1.8,2].entries()) {
    const item = (await run(inflow(ratio)))[3]
    assert.equal(item.grade, i)
    assert.match(item.evidence, /前 7 天日均 1000.00/)
  }
  const shifted = await run(inflow(1.5, hour), { ...mine, inflow: { ...binding(2), hourlyMeanTime: 'end' } })
  assert.equal(shifted[3].value, 50)
  const zero = (await run(inflow(0.12, 0, 0)))[3]
  assert.match(zero.evidence, /120.00.*基线为零/)
  assert.equal(zero.value, undefined)
  for (const gap of [0,191]) {
    const item = (await run(inflow(1.5).filter((_,i) => i !== gap)))[3]
    assert.match(item.evidence, /缺少 1 小时/)
    assert.match(item.evidence, gap ? /前 7 天日均/ : /24 h 总量/)
    assert.equal(item.grade, undefined)
  }
})

test('排水量取当日最近有效累计，不跨日、不累加，包含 T 并排除晚 0.0000001 秒的记录', async () => {
  for (const [i,n] of [22584,47186,71788,96390].entries()) {
    for (const offset of [-1,0]) {
      const item = (await run([reading(3,time,n+offset), reading(3,time-hour,200), {
        ...reading(3,time,99999), ValueTime: stamp(time) + '.0000001',
      }]))[4]
      assert.equal(item.value, n + offset)
      assert.equal(item.grade, i+1+offset)
      assert.equal(item.pointName, '平台新名称')
    }
  }
  const midnight = Date.UTC(2025,5,15)
  assert.equal((await run([reading(3,midnight-1000,15000)], mine, midnight))[4].value, undefined)
  assert.equal((await run([reading(3,midnight,0)], mine, midnight))[4].value, 0)
})

test('水位偏差须严格超过倍数，降幅含下限，30 段统计排除参考时刻，缺一段仍保留降幅', async () => {
  for (const [i,[multiple,minimum]] of [[0.7,0.1],[0.9,0.2],[1.5,0.3],[2,0.5]].entries()) {
    assert.equal(waterLevelGrade(minimum,multiple,1), i)
    assert.equal(waterLevelGrade(minimum,multiple+0.01,1), i+1)
  }
  assert.equal(waterLevelGrade(0.08,10,0), 0)
  const baseline = rowsOf(30, i => reading(4,time-(i+2)*day, i%2 ? 999 : 1001))
  const pair = [reading(4,time-day,996), reading(4,time,995.5), { ...reading(4,time,0), ValueTime: stamp(time)+'.001' }]
  const item = (await run([...baseline,...pair]))[5]
  assert.equal(item.grade,4)
  assert.match(item.evidence,/均值 1000.000 m，最大变幅 2 m/)
  const partial = (await run([...baseline.slice(1),...pair]))[5]
  assert.equal(partial.value,0.5)
  assert.equal(partial.grade,undefined)
  assert.match(partial.evidence,/历史缺 1 段/)
})

test('只读取选定孔，不跨未查全区间寻找旧值', async () => {
  const rows = [reading(4,time-40*day,100), reading(4,time-hour,100.1), reading(5,time-day,101), reading(5,time-3*day,102)]
  const result = await run(rows)
  assert.equal(result[5].value,-0.1)
  assert.match(result[5].evidence, /15.00 m/)
  assert.equal(result.filter(i => i.metric === 'borehole').length,1)
  const read = history(rows)
  const blocked = await analyzeDynamicWarnings((request, signal) => {
    if (request.params.startTime === stamp(time-2*day)) throw new Error('internal')
    assert.notEqual(request.params.pointIds, '5')
    return read(request, signal)
  }, mine, face, nearest, time, signal)
  assert.equal(blocked[5].value, undefined)
  assert.match(blocked[5].evidence,/无法确定参考水位/)
  assert.doesNotMatch(blocked[5].evidence,/internal/)
})

test('水压包括研判时刻的有效读数，达到阈值升档，保留无阈值时的读数', async () => {
  const pressure = { ...binding(6), thresholds: { unit:'MPa', blue:1, yellow:2, orange:3, red:4 } }
  const rows = [reading(6,time-5*day,1), reading(6,time,2),
    { ...reading(6,time,4), ValueTime: stamp(time) + '.0000001' }]
  const runPressure = async (rows: Row[], thresholds?: typeof pressure.thresholds) =>
    (await run(rows, { ...mine, workfaces: { [face]: { pressure: { ...pressure, thresholds } } } }))
      .find(i => i.metric === 'pressure')!
  const now = await runPressure(rows, pressure.thresholds)
  assert.equal(now.value,2)
  assert.equal(now.grade,2)
  assert.match(now.evidence,/实际采集 2025-06-15 14:35:00/)
  const earlier = await runPressure(rows.slice(0,1), pressure.thresholds)
  assert.equal(earlier.value,1)
  assert.equal(earlier.grade,1)
  const unrated = await runPressure(rows)
  assert.equal(unrated.value,2)
  assert.equal(unrated.grade,undefined)
  assert.match(unrated.evidence,/无法评级/)
  assert.equal((await runPressure([reading(6,time,0)], pressure.thresholds)).grade,0)
})
