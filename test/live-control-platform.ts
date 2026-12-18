/** 动态真实上游只读验收，不启动模型或 DSH 会话，不输出原始监测数据。 */
import { createMonitoringData } from '../src/services/roof-water-warning/monitoring-data.ts'
import { ROOF_MONITORING_SITE } from '../src/services/roof-water-warning/config.ts'
import { analyzeDynamicWarnings } from '../src/services/roof-water-warning/dynamic-assessment.ts'
import { resolveRoofPeriod } from '../src/services/roof-water-warning/monitoring-data.ts'
import { fixtureDataAccess, fixtureReader } from './fixtures/data-access.ts'

const { UPSTREAM_BASE, WATER_HAZARD_ACCEPTANCE_FACE, WATER_HAZARD_ACCEPTANCE_START, WATER_HAZARD_ACCEPTANCE_END } = process.env
const workface = WATER_HAZARD_ACCEPTANCE_FACE?.toUpperCase() ?? 'I040206'
if (!UPSTREAM_BASE || !ROOF_MONITORING_SITE.workfaces.includes(workface) || !WATER_HAZARD_ACCEPTANCE_START || !WATER_HAZARD_ACCEPTANCE_END) {
  throw new Error('请提供 UPSTREAM_BASE 和验收起止日期，WATER_HAZARD_ACCEPTANCE_FACE 默认 I040206')
}
const { period: { start, end } } = resolveRoofPeriod(WATER_HAZARD_ACCEPTANCE_START, WATER_HAZARD_ACCEPTANCE_END)
const abort = AbortSignal.timeout(180_000)
const access = fixtureDataAccess((url, init) => fetch(url, {
  ...init, signal: AbortSignal.any([abort, AbortSignal.timeout(20_000)]),
}), UPSTREAM_BASE)
let requests = 0
const api = createMonitoringData(request => fixtureReader(access, request), () => { requests++ })
const result = await analyzeDynamicWarnings(api, workface, start, end, abort)
const summary = result.tables[0]?.rows.map(row => ({
  pointId: row.点号, state: row.读数状态, level: row.预警等级, coverage: row.完整判定日数,
}))
console.log(JSON.stringify({ period: result.period, stage: result.stage, ratedCount: result.ratedCount, requests, summary }))
if (result.stage.status === '失败' || result.ratedCount === 0) process.exitCode = 1
