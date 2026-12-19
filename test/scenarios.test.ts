import test from 'node:test'
import assert from 'node:assert/strict'
import { analyzeDynamicWarnings } from '../src/services/roof-water-warning/dynamic-assessment.ts'
import { fixtureNow, roofMonitoringFixture, dataTable, sampleDay } from './fixtures/water-hazard.ts'
import { dynamicConfig } from './fixtures/mine-catalog.ts'

const signal = () => new AbortController().signal
const run = (fixture = roofMonitoringFixture(), { now = fixtureNow, rainfallIncrementMinutes }: { now?: number; rainfallIncrementMinutes?: number } = {}) => {
  const points = dynamicConfig.points.map(point => point.metric === 'rainfall' && rainfallIncrementMinutes !== undefined
    ? { ...point, incrementMinutes: rainfallIncrementMinutes } : point)
  return analyzeDynamicWarnings(fixture.api, { ...dynamicConfig, points }, sampleDay, sampleDay, signal(), { now })
}
const at = (result: Awaited<ReturnType<typeof run>>, id: number) => result.tables[0].rows.find(row => row.点号 === id)!

test('红柳矿井动态评分明确区分全矿、独立观测孔、旧读数和缺项', async () => {
  const fixture = roofMonitoringFixture()
  const result = await run(fixture)
  assert.equal(result.stage.status, '部分完成')
  assert.equal(result.ratedCount, 8)
  assert.equal(result.tables[0].rows.length, 10)
  assert.equal(result.tables[1].rows.length, 10)
  assert.equal(at(result, 18415659).计算值, 2880)
  assert.equal(at(result, 18415659).基线值, 1440)
  assert.equal(at(result, 18415659).变化值, 100)
  assert.match(String(at(result, 18415659).预警等级), /红色/)
  assert.equal(at(result, 18415654).计算值, 47186)
  assert.match(String(at(result, 18415654).预警等级), /蓝色/)
  assert.match(String(at(result, 18415638).预警等级), /红色/)
  assert.equal(at(result, 18415642).预警等级, null)
  assert.match(String(at(result, 18415642).说明), /0\/30/)
  assert.equal(at(result, 18415652).预警等级, null)
  assert.match(String(at(result, 18415652).说明), /口径待现场确认/)
  assert.match(String(at(result, 18415652).读数状态), /早于当前日/)
  assert.equal(result.assessments.find(item => item.point.metric === 'inflow')?.days[0].status, 'rated')
  assert.equal(result.assessments.find(item => item.point.pointId === 18415642)?.days[0].status, 'unavailable')
  assert.equal(fixture.requests.filter(request => request.path.endsWith('/GetPointRealData2')).length, 1)
})

test('已知区间雨量达到红色阈值时交付候选等级', async () => {
  const result = await run(roofMonitoringFixture(), { rainfallIncrementMinutes: 60 })
  const rain = at(result, 18415652)
  assert.equal(rain.计算值, 120)
  assert.match(String(rain.预警等级), /红色.*持续性待确认/)
  assert.equal(rain.完整判定日数, 0)
  assert.equal(result.assessments.find(item => item.point.metric === 'rainfall')?.days[0].status, 'candidate')
  assert.equal(result.ratedCount, 8)
})

test('漏记雨量窗口报覆盖缺口，零涌水基线保留体积但不给等级', async () => {
  const fixture = roofMonitoringFixture(({ path, form }, rows) => {
    const ids = form.get('pointIds')
    const begin = form.get('beginTime')
    if (path.includes('/Dev_HisStaRecord/') && ids === '18415659' && begin && begin < sampleDay) {
      return dataTable(rows.map(row => ({ ...row, AvgValue: 0 })))
    }
    if (path.includes('/Dev_HisRecord/') && ids === '18415652' && begin?.startsWith(sampleDay)) {
      return dataTable(rows.filter(row => row.ValueTime !== `${sampleDay} 22:00:00`))
    }
  })
  const result = await run(fixture, { rainfallIncrementMinutes: 60 })
  assert.equal(at(result, 18415652).预警等级, null)
  assert.match(String(at(result, 18415652).说明), /22\/24/)
  assert.equal(at(result, 18415659).计算值, 2880)
  assert.equal(at(result, 18415659).基线值, 0)
  assert.equal(at(result, 18415659).预警等级, null)
  assert.match(String(at(result, 18415659).说明), /基线为0/)
})

test('当前日排水量只交付已达到的最低等级，缺一小时的历史日不判正常', async () => {
  const ongoing = await run(roofMonitoringFixture(), { now: Date.parse(`${sampleDay}T10:15:00+08:00`) })
  assert.match(String(at(ongoing, 18415654).预警等级), /至少蓝色/)
  assert.equal(at(ongoing, 18415654).完整判定日数, 0)
  assert.equal(ongoing.assessments.find(item => item.point.metric === 'drainage')?.days[0].status, 'minimum')
  const incomplete = await run(roofMonitoringFixture(({ path, form }, rows) => {
    if (path.includes('/Dev_HisStaRecord/') && form.get('pointIds') === '18415654') return dataTable(rows.slice(0, 8))
  }))
  assert.equal(at(incomplete, 18415654).预警等级, null)
})

test('上游截断的排水历史标为缺项，不重查或影响其余指标', async () => {
  const isDrainageHistory = ({ path, form }: { path: string; form: URLSearchParams }) =>
    path.includes('/Dev_HisStaRecord/') && form.get('pointIds') === '18415654'
  const fixture = roofMonitoringFixture((request, rows) => {
    if (isDrainageHistory(request)) return dataTable(rows.slice(-1), rows.length)
  })
  const result = await run(fixture)
  const drainage = at(result, 18415654)
  assert.equal(drainage.计算值, null)
  assert.equal(drainage.预警等级, null)
  assert.match(String(drainage.说明), /数据不完整/)
  assert.match(String(at(result, 18415659).预警等级), /红色/)
  assert.equal(fixture.requests.filter(isDrainageHistory).length, 1)
})

test('接口失败或身份不匹配不拖累其余指标，空数据不冒充正常', async () => {
  const mismatch = roofMonitoringFixture(({ path }, rows) => {
    if (path.endsWith('/GetPointInfo')) {
      return dataTable(rows.map(row => row.PointId === 18415659 ? { ...row, UnitId: 10002 } : row))
    }
    if (path.includes('/Dev_HisStaRecord/')) return new Response('', { status: 503 })
  })
  const partial = await run(mismatch)
  assert.match(String(at(partial, 18415659).说明), /测点目录/)
  assert.match(String(at(partial, 18415654).说明), /503/)
  assert.match(String(at(partial, 18415638).预警等级), /红色/)
  const empty = await run(roofMonitoringFixture(({ path }) => path.endsWith('/GetPointInfo') ? undefined : dataTable([])))
  assert.equal(empty.stage.status, '失败')
  assert.equal(empty.ratedCount, 0)
  assert.ok(empty.tables[0].rows.every(row => row.预警等级 === null))
})

test('未配置测点和不合法的日期均不发起动态取数', async () => {
  const fixture = roofMonitoringFixture()
  const unsupported = await analyzeDynamicWarnings(fixture.api, { ...dynamicConfig, points: [] }, '', '', signal())
  const invalid = await analyzeDynamicWarnings(fixture.api, dynamicConfig, 'bad', sampleDay, signal())
  assert.equal(unsupported.stage.status, '未执行')
  assert.equal(invalid.stage.status, '失败')
  assert.equal(fixture.requests.length, 0)
})
