import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadMineConfig } from '../src/services/roof-water-warning/mine-data.ts'
import {
  analyzeDynamicWarnings, DAY_MS as day, HOUR_MS as hour, formatPlatformCalendarTime as stamp,
  boreholeWarningGrade, parseMonitoringRows, resolveAssessmentTime, type MonitoringApiRow, type ReadMonitoringRows,
} from '../src/services/roof-water-warning/dynamic-assessment.ts'

const time = Date.UTC(2025, 5, 15, 14, 35)
const signal = new AbortController().signal
const nearest = { boreholeId: 'Z6', distanceM: 15, skippedBoreholeIds: [], unavailableReason: null }
const current = await loadMineConfig('mines.yaml')
type StaticDataRow = MonitoringApiRow
const point = (PointId: number, ValueTypeId: number, Unit: string) => ({
  PointId, Name: '平台新名称', Code: String(PointId), UnitId: 10001, SubSysId: 1025, ValueTypeId, Unit, IsSum: 1,
})
const rainPoint = { ...point(1,18532,'mm/min'), IsSum: false }
const catalog = [rainPoint, point(2,10501,'m³/min'), point(3,10501,'m³'), point(4,12001,'m'), point(5,12001,'m')]
const binding = (pointId: number) => ({ pointId, code: String(pointId) })
const mine = {
  ...current, rainfall: binding(1), inflow: binding(2),
  drainage: binding(3), boreholes: { Z6: binding(4), Z7: binding(5) },
}
const reading = (PointId: number, t: number, Value: number) => ({ PointId, ValueTime: stamp(t), ValueValid: 1, Value })
const rowsOf = (n: number, fn: (i: number) => StaticDataRow) => Array.from({ length: n }, (_, i) => fn(i))
const history = (rows: StaticDataRow[], _definitions: StaticDataRow[] = catalog, realtime: StaticDataRow[] = []): ReadMonitoringRows => async ({ action, params }) => {
  assert.notEqual(action, 'water-point-definitions')
  if (action === 'water-point-realtime') {
    assert.equal(params.pointIds,'1')
    return realtime
  }
  assert.equal(action, params.pointIds === '2' ? 'water-hourly-history' : 'water-raw-history')
  return rows.filter(r => {
    const date = String(r.ValueTime ?? r.StaTime)
    return String(r.PointId) === params.pointIds && date >= String(params.startTime) && date < String(params.endTime)
  })
}
const run = (rows: StaticDataRow[], settings = mine, t = time) => analyzeDynamicWarnings(history(rows), settings, nearest, t, signal)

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

const minute = 60_000
const rainSnapshot = (when: number, value: number) => ({
  ...rainPoint, ...reading(1,when,value), DevStatusId:110, ValueStatusId:1,
})
const rain = async (read: ReadMonitoringRows, t = time, currentAssessment = false) => {
  const { rainfall3h, rainfall6h, rainfall12h } = await analyzeDynamicWarnings(read, mine, nearest, t, signal, currentAssessment)
  return [rainfall3h, rainfall6h, rainfall12h]
}
const details = (reading: { description: string | null; unavailableReason: string | null }) =>
  [reading.description, reading.unavailableReason].filter(Boolean).join('，')

test('分钟网格相对 T 布置，沿用分钟开始前最后有效读数，拼接实时并排除迟于 T 的小数秒', async () => {
  const t = time + 17_000
  const initial = reading(1,t-12*hour-30_000,0)
  const change = reading(1,t-2*minute-30_000,0.7)
  const rows = [change, initial, change, { ...reading(1,t-minute,19), ValueValid:0 },
    reading(1,t-2*minute,-1), { ...reading(1,t,999), ValueTime: stamp(t) + '.0000001' }]
  const items = await rain(history(rows,catalog,[rainSnapshot(t-minute,0.2)]),t)
  for (const item of items) {
    assert.ok(Math.abs(item.cumulativeRainfallMm! - 0.9) < 1e-12)
    assert.equal(item.rainfallCondition,0)
    assert.ok(item.description?.includes(`至 ${stamp(t)}期间`))
    assert.match(item.description!,/累计降雨量为 0\.9 mm。窗口内有效记录 2 条/)
    assert.ok(item.description?.includes(`${initial.ValueTime} 采集的雨强 0 mm/min`))
    assert.ok(item.description?.includes(`${stamp(t-minute)} 采集的实时雨强 0.2 mm/min`))
  }
  for (const realtimeTime of [t, t+1000]) {
    const unused = await rain(history(rows,catalog,[rainSnapshot(realtimeTime,0.2)]),t)
    assert.deepEqual(unused.map(i => i.cumulativeRainfallMm),[1.4,1.4,1.4])
    assert.ok(unused.every(i => !i.description?.includes('实时雨强')))
  }
})

test('窗口独立取起点基准，保持状态按时间计算，达到 50 或 100 mm 即升档', async () => {
  const early = reading(1,time-7*hour,0)
  const items = await rain(history([early, reading(1,time-100*minute,0.5)]))
  assert.deepEqual(items.map(i => [i.cumulativeRainfallMm,i.rainfallCondition]), [[50,3],[50,2],[null,null]])
  assert.match(details(items[2]),/缺少窗口起点/)
  assert.equal(items[2].description,null)
  const red = await rain(history([reading(1,time-12*hour,0), reading(1,time-150*minute,0.7), reading(1,time-50*minute,0.6)]))
  assert.deepEqual(red.map(i => [i.cumulativeRainfallMm,i.rainfallCondition]),[[100,4],[100,2],[100,1]])
  for (const [index, hours] of [3, 6, 12].entries()) {
    assert.ok(red[index].description?.includes(`${stamp(time-hours*hour)} 至 ${stamp(time)}`))
    assert.ok(red[index].description?.includes(`近${hours}小时累计降雨量为 100 mm。`))
  }
})

test('当前窗口无有效历史时，正常且有效的近期实时零值可判 0，历史复盘不以此补值', async () => {
  const read = history([],catalog,[rainSnapshot(time-30_000,0)])
  const zero = await rain(read,time,true)
  assert.deepEqual(zero.map(i => [i.cumulativeRainfallMm,i.rainfallCondition]),[[0,0],[0,0],[0,0]])
  assert.match(zero[0].description!,/无有效历史雨强记录.*状态正常.*有效实时雨强为 0 mm\/min，据此推定近3小时累计降雨量为 0 mm/)
  assert.ok(zero[0].description?.includes(stamp(time-30_000)))
  assert.ok((await rain(read)).every(i => i.cumulativeRainfallMm === null))
  for (const row of [
    rainSnapshot(time-30_000,0.7), rainSnapshot(time-20*minute,0), rainSnapshot(time+1000,0),
    { ...rainSnapshot(time,0), DevStatusId:116 }, { ...rainSnapshot(time,0), ValueStatusId:0 },
    { ...rainSnapshot(time,0), ValueValid:0 },
  ]) {
    assert.ok((await rain(history([],catalog,[row]),time,true)).every(i => i.cumulativeRainfallMm === null))
  }
  const conflict = await rain(history([reading(1,time-13*hour,0.7)],catalog,[rainSnapshot(time,0)]),time,true)
  assert.ok(conflict.every(i => i.cumulativeRainfallMm === null && details(i).includes('缺少历史变化记录')))
})

test('历史出错或截断时不使用实时零值，起点前回溯失败只影响依赖该数据的窗口', async () => {
  for (const truncated of [true,false]) {
    const fallback = history([],catalog,[rainSnapshot(time,0)])
    const items = await rain(async (request, signal) => {
      if (request.action === 'water-raw-history' && request.params.pointIds === '1') {
        if (truncated) return parseMonitoringRows({ source:{ complete:true }, rows:[], truncated:true })
        throw new Error('private')
      }
      return fallback(request,signal)
    },time,true)
    assert.ok(items.every(i => i.cumulativeRainfallMm === null && !details(i).includes('private')))
  }
  const read = history([reading(1,time-6*hour,0), reading(1,time-100*minute,0.5)])
  const items = await rain((request, signal) => {
    if (request.action === 'water-raw-history' && request.params.endTime === stamp(time-12*hour)) throw new Error('failed')
    return read(request,signal)
  })
  assert.deepEqual(items.map(i => i.cumulativeRainfallMm),[50,50,null])
  assert.match(details(items[2]),/起点前雨强回溯未完成/)
})

test('小时流量按起点对齐，基线排除本期，阈值升档，异常小时和零基线时保留独立水量', async () => {
  const end = Date.UTC(2025,5,15,14)
  const inflow = (ratio: number, baseline = 1000) => rowsOf(192, i => ({
    PointId: 2, StaTime: stamp(end - (192-i)*hour), AvgValue: (i < 168 ? baseline : 1000*ratio) / 1440, StatusId:1,
  }))
  for (const [i,ratio] of [1,1.3,1.5,1.8,2].entries()) {
    const item = (await run(inflow(ratio))).inflow
    assert.equal(item.warningGrade, i)
    assert.match(item.description, /日均涌水量为 1000\.00 m³/)
    assert.ok(item.description.includes(['持平，未达到涌水量预警阈值，判定为无预警', '蓝色预警（IV级）条件', '黄色预警（III级）条件', '橙色预警（II级）条件', '红色预警（I级）条件'][i]))
  }
  const decreased = (await run(inflow(0.8))).inflow
  assert.equal(decreased.increasePercent, -20)
  assert.match(decreased.description,/减少 20%，未达到涌水量预警阈值/)
  const rows = inflow(1.5)
  const complete = (await run([
    ...rows, rows[0], { ...rows[191], StaTime:stamp(end), AvgValue:9999 },
  ].reverse())).inflow
  assert.equal(complete.increasePercent,50)
  assert.ok(complete.description.includes(`${stamp(end-day)} 至 ${stamp(end)}，累计涌水量为 1500.00 m³`))
  assert.ok(complete.description.includes(`${stamp(end-8*day)} 至 ${stamp(end-day)}，累计涌水量为 7000.00 m³`))
  assert.match(complete.description,/增加 50%，达到黄色预警（III级）条件/)
  const zero = (await run(inflow(0.12, 0))).inflow
  assert.match(details(zero), /120.00.*基线为零/)
  assert.equal(zero.increasePercent, null)
  assert.equal(zero.warningGrade, null)
  assert.doesNotMatch(zero.description, /%|预警（|无预警/)
  for (const gap of [0,191]) {
    for (const StatusId of [0,2,undefined]) {
      const item = (await run(rows.map((r,i) => i === gap ? { ...r, StatusId, ValueValid:1 } : r))).inflow
      const gapEnd = stamp(end - (191-gap)*hour)
      assert.equal(item.unavailableReason, `${gap ? '观测期' : '基线期'}缺少 1 小时（${rows[gap].StaTime} 至 ${gapEnd}）`)
      assert.match(item.description, gap ? /累计涌水量为 7000.00.*日均涌水量为 1000.00/ : /累计涌水量为 1500.00/)
      assert.doesNotMatch(item.description, /%|预警（|无预警/)
      assert.equal(item.increasePercent,null)
      assert.equal(item.warningGrade,null)
    }
  }
  const normal = (await run(rows.map(r => ({ ...r, StatusId:'1', ValueValid:0 })))).inflow
  assert.equal(normal.increasePercent,50)
})

test('复盘模拟 11 月涌水历史：每次仅请求一次小时表，完整窗口评级，停更缺 24 和 51 个小时', async () => {
  const nov = (d: number, h: number) => Date.UTC(2025,10,d,h)
  const first = nov(5,21), last = nov(20,10), gap = nov(6,14), comparison = nov(17,11)
  const hourly = rowsOf(350, i => {
    const t = first + i*hour
    return { PointId:2, StaTime:stamp(t), AvgValue:t >= comparison - day && t < comparison ? 2.9742 : 2, StatusId:1 }
  }).filter(r => r.StaTime !== stamp(gap))
  const settings = { ...mine, rainfall:null, drainage:null }
  const read = history(hourly, [catalog[1]])
  async function assess(t: number, truncated = false) {
    let hourlyRequests = 0
    const end = Math.floor(t/hour)*hour
    const result = await analyzeDynamicWarnings((request, signal) => {
      if (request.action === 'water-hourly-history') {
        assert.deepEqual(request.params,{ pointIds:'2', startTime:stamp(end-8*day), endTime:stamp(end) })
        hourlyRequests++
        if (truncated) return Promise.resolve(parseMonitoringRows({
          source:{ complete:true }, truncated:true, rows:hourly,
        }))
      }
      return read(request,signal)
    },settings,nearest,t,signal)
    assert.equal(hourlyRequests,1)
    return result.inflow
  }
  const rated: number[] = []
  for (let end = first+8*day; end <= last+hour; end += hour) {
    if ((await assess(end)).warningGrade !== null) rated.push(end)
  }
  assert.equal(rated.length,141)
  assert.equal(rated[0],nov(14,15))
  assert.equal(rated.at(-1),nov(20,11))
  const blue = await assess(comparison + 35*minute)
  assert.equal(blue.increasePercent,48.71)
  assert.equal(blue.warningGrade,1)
  const stopped = await assess(nov(23,14))
  assert.match(details(stopped),/观测期缺少 24 小时.*基线期缺少 51 小时/)
  assert.equal(stopped.increasePercent,null)
  assert.equal(stopped.warningGrade,null)
  const unavailable = await assess(comparison,true)
  assert.match(details(unavailable),/小时统计不可用.*数据不完整/)
  assert.equal(unavailable.warningGrade,null)
  assert.doesNotMatch(unavailable.description,/累计涌水量为|预警条件/)
})

test('排水量取当日最近有效累计，不跨日、不累加，包含 T 并排除晚 0.0000001 秒的记录', async () => {
  for (const [i,n] of [22584,47186,71788,96390].entries()) {
    for (const offset of [-1,0]) {
      const item = (await run([reading(3,time,n+offset), reading(3,time-hour,120000), {
        ...reading(3,time,99999), ValueTime: stamp(time) + '.0000001',
      }])).drainage
      assert.equal(item.dailyDrainageM3, n + offset)
      assert.equal(item.warningGrade, i+1+offset)
      assert.equal(item.pointCode, '3')
      assert.ok(item.description?.includes(`截至北京时间${stamp(time)}，当日累计排水量为 ${n+offset} m³`))
      assert.ok(item.description?.includes(['未达到排水量预警阈值，判定为无预警', '蓝色预警（IV级）条件', '黄色预警（III级）条件', '橙色预警（II级）条件', '红色预警（I级）条件'][i+1+offset]))
    }
  }
  const midnight = Date.UTC(2025,5,15)
  const missing = (await run([reading(3,midnight-1000,15000), { ...reading(3,midnight,0), ValueValid:0 }], mine, midnight)).drainage
  assert.equal(missing.dailyDrainageM3,null)
  assert.equal(missing.warningGrade,null)
  assert.equal(details(missing),'当日无有效累计读数')
  const zero = (await run([reading(3,midnight,0)])).drainage
  assert.equal(zero.dailyDrainageM3, 0)
  assert.equal(zero.warningGrade, 0)
  assert.ok(zero.description?.includes(`截至北京时间${stamp(midnight)}，当日累计排水量为 0 m³`))
})

test('水位偏差须严格超过极差倍数，降幅含下限，稀疏基线够跨度即可评级', async () => {
  for (const [i,[multiple,minimum]] of [[0.7,0.1],[0.9,0.2],[1.5,0.3],[2,0.5]].entries()) {
    assert.deepEqual([-1e-6, 0, 1e-6].map(offset => boreholeWarningGrade(minimum, multiple + offset, 1)), [i, i, i+1])
    assert.deepEqual([-1e-6, 0, 1e-6].map(offset => boreholeWarningGrade(minimum + offset, multiple + 1e-6, 1)), [i, i+1, i+1])
  }
  assert.equal(boreholeWarningGrade(0.08,10,0), 0)
  const baseline = [reading(4,time-12*day,1001), reading(4,time-8*day,999), reading(4,time-2*day,1000)]
  const pair = [reading(4,time-day,996), reading(4,time,995.5), { ...reading(4,time,0), ValueTime: stamp(time)+'.001' }]
  const item = (await run([...baseline,...pair])).boreholeWaterLevel
  assert.equal(item.warningGrade,4)
  assert.equal(item.waterLevelDropM,0.5)
  assert.ok(item.description?.includes(`参考水位为 996 m（${stamp(time-day)}）。最新水位为 995.5 m（${stamp(time)}）`))
  assert.ok(item.description?.includes(`${stamp(time-31*day)} 至 ${stamp(time-day)}，有效观测 3 条`))
  assert.ok(item.description?.includes(`${baseline[0].ValueTime} 至 ${baseline[2].ValueTime}，实际覆盖 10.00 天`))
  assert.match(item.description!,/水位下降 0\.5 m/)
  assert.match(item.description!,/平均水位为 1000\.000 m，最大变幅为 2 m，当前水位绝对偏差为 4\.5 m.*按矿井暂行判据，判定为红色预警（I级）/)
  const unchanged = (await run([...baseline,pair[0],reading(4,time,996)])).boreholeWaterLevel
  assert.equal(unchanged.waterLevelDropM,0)
  assert.equal(unchanged.warningGrade,0)
  assert.match(unchanged.description!,/水位未发生变化.*未达到长观孔水位预警阈值，判定为无预警/)
  for (const insufficient of [
    [baseline[0],baseline[2]],
    [reading(4,time-11*day,1001), ...baseline.slice(1)],
    [{ ...baseline[0], ValueTime:baseline[0].ValueTime + '.0000001' }, ...baseline.slice(1)],
  ]) {
    const partial = (await run([...insufficient,...pair])).boreholeWaterLevel
    assert.equal(partial.waterLevelDropM,0.5)
    assert.equal(partial.warningGrade,null)
    assert.match(details(partial),/最新水位.*水位下降 0\.5 m.*基线需至少 3 条且跨度至少 10 天，无法评级/)
    assert.doesNotMatch(partial.description!,/判定为|未达到长观孔水位预警阈值/)
  }
})

test('模拟 11-05 起至 11-20 的快照，正常时取得 0 级，11-23 时两端同一条留缺', async () => {
  const november = (date: number) => Date.UTC(2025,10,date,9)
  const rows = [reading(4,november(5),1000), reading(4,november(10),1000.05), reading(4,november(18),1000.01),
    reading(4,november(19),1000.02), reading(4,november(20),1000)]
  const calls: string[][] = []
  const read = history(rows)
  const check = async (t: number) => (await analyzeDynamicWarnings((request, signal) => {
    if (request.params.pointIds === '4') calls.push([request.action,String(request.params.startTime),String(request.params.endTime)])
    return read(request,signal)
  },mine,nearest,t,signal)).boreholeWaterLevel
  const normal = await check(november(20))
  assert.equal(normal.waterLevelDropM,0.02)
  assert.equal(normal.warningGrade,0)
  assert.match(details(normal),/有效观测 3 条.*实际覆盖 13.00 天.*未达到长观孔水位预警阈值/)
  assert.deepEqual(calls.splice(0),[['water-raw-history',stamp(november(20)-31*day),stamp(november(20)+1000)]])
  const stopped = await check(november(23))
  assert.equal(stopped.waterLevelDropM,null)
  assert.equal(stopped.warningGrade,null)
  assert.match(details(stopped),/最新水位为 1000 m（2025-11-20 09:00:00）.*实际覆盖 15.00 天.*命中同一条/)
  assert.doesNotMatch(stopped.description!,/未发生变化|水位下降|水位上升/)
  assert.deepEqual(calls,[['water-raw-history',stamp(november(23)-31*day),stamp(november(23)+1000)]])
})

test('只读取选定孔，保留早于基线的参考读数，不跨未查全区间寻找旧值', async () => {
  const rows = [reading(4,time-40*day,100), reading(4,time-hour,100.1), reading(5,time-day,101), reading(5,time-3*day,102)]
  const read = history(rows)
  const result = await analyzeDynamicWarnings(read, mine, { ...nearest, skippedBoreholeIds: ['Z7'] }, time, signal)
  assert.equal(result.boreholeWaterLevel.waterLevelDropM,-0.1)
  assert.match(result.boreholeWaterLevel.description!, /距工作面 15.00 m 的Z6长观孔.*候选孔 Z7.*水位上升 0\.1 m/)
  assert.ok(result.boreholeWaterLevel.description?.includes(stamp(time-40*day)))
  assert.equal(result.boreholeWaterLevel.boreholeId, 'Z6')
  const blocked = await analyzeDynamicWarnings((request, signal) => {
    if (request.params.pointIds === '4' && request.params.endTime === stamp(time-31*day)) throw new Error('internal')
    assert.notEqual(request.params.pointIds, '5')
    return read(request, signal)
  }, mine, nearest, time, signal)
  assert.equal(blocked.boreholeWaterLevel.waterLevelDropM, null)
  assert.match(details(blocked.boreholeWaterLevel),/无法确定参考水位/)
  assert.doesNotMatch(details(blocked.boreholeWaterLevel),/internal/)
  const truncated = await analyzeDynamicWarnings((request, signal) => {
    if (request.params.pointIds === '4') return Promise.resolve(parseMonitoringRows({
      rows, source:{ complete:true }, truncated:true,
    }))
    return read(request, signal)
  },mine,nearest,time,signal)
  assert.equal(truncated.boreholeWaterLevel.waterLevelDropM,null)
  assert.equal(truncated.boreholeWaterLevel.warningGrade,null)
  assert.match(details(truncated.boreholeWaterLevel),/数据不完整/)
})

test('每个动态累计量和增幅分界上下及等号归属', async () => {
  for (const [field, boundary, lowerGrade, higherGrade] of [
    ['rainfall3h', 50, 0, 3], ['rainfall3h', 100, 3, 4], ['rainfall6h', 50, 0, 2], ['rainfall12h', 50, 0, 1],
  ] as const) {
    for (const offset of [-1e-6, 0, 1e-6]) {
      const rows = [reading(1, time - 12 * hour, 0), reading(1, time - minute, boundary + offset)]
      assert.equal((await run(rows))[field].rainfallCondition, offset < 0 ? lowerGrade : higherGrade)
    }
  }
  const end = Math.floor(time / hour) * hour
  for (const [index, boundary] of [30, 50, 80, 100].entries()) {
    for (const offset of [-1e-6, 0, 1e-6]) {
      const rows = rowsOf(192, i => ({
        PointId: 2, StaTime: stamp(end - (192 - i) * hour), AvgValue: i < 168 ? 100 : 100 + boundary + offset, StatusId: 1,
      }))
      assert.equal((await run(rows)).inflow.warningGrade, offset < 0 ? index : index + 1)
    }
  }
  for (const [index, boundary] of [22584, 47186, 71788, 96390].entries()) {
    for (const offset of [-1e-6, 0, 1e-6]) {
      assert.equal((await run([reading(3, time, boundary + offset)])).drainage.warningGrade, offset < 0 ? index : index + 1)
    }
  }
})
