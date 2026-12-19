/** 动态真实上游只读验收，不启动模型或 DSH 会话，不输出原始监测数据。 */
import { resolve } from 'node:path'
import { mineCatalogFile } from '../src/services/roof-water-warning/config.ts'
import { loadMineCatalog, resolveAssessmentTarget } from '../src/services/roof-water-warning/mine-catalog.ts'
import { analyzeDynamicWarnings, resolveRoofPeriod, type WaterHazardRead } from '../src/services/roof-water-warning/dynamic-assessment.ts'
import { fixtureDataAccess, fixtureReader } from './fixtures/data-access.ts'

const { UPSTREAM_BASE, WATER_HAZARD_ACCEPTANCE_FACE, WATER_HAZARD_ACCEPTANCE_MINE,
  WATER_HAZARD_ACCEPTANCE_START, WATER_HAZARD_ACCEPTANCE_END, WATER_HAZARD_MINE_CATALOG_FILE } = process.env
const workface = WATER_HAZARD_ACCEPTANCE_FACE?.toUpperCase() ?? 'I040206'
if (!UPSTREAM_BASE || !WATER_HAZARD_ACCEPTANCE_START || !WATER_HAZARD_ACCEPTANCE_END) {
  throw new Error('请提供 UPSTREAM_BASE 和验收起止日期，WATER_HAZARD_ACCEPTANCE_FACE 默认 I040206')
}
const { period: { start, end } } = resolveRoofPeriod(WATER_HAZARD_ACCEPTANCE_START, WATER_HAZARD_ACCEPTANCE_END)
const abort = AbortSignal.timeout(180_000)
const catalog = await loadMineCatalog(WATER_HAZARD_MINE_CATALOG_FILE ?? resolve(import.meta.dirname, '..', mineCatalogFile), abort)
const target = resolveAssessmentTarget(catalog, workface, WATER_HAZARD_ACCEPTANCE_MINE)
if (!target.dynamic) throw new Error('目标工作面未配置动态监测')
const access = fixtureDataAccess((url, init) => fetch(url, {
  ...init, signal: AbortSignal.any([abort, AbortSignal.timeout(20_000)]),
}), UPSTREAM_BASE)
const read = fixtureReader(access)
let requests = 0
const api: WaterHazardRead = (request, signal) => {
  requests++
  return read(request, signal)
}
const result = await analyzeDynamicWarnings(api, target.dynamic, start, end, abort)
const summary = result.tables[0]?.rows.map(row => ({
  pointId: row.点号, state: row.读数状态, level: row.预警等级, coverage: row.完整判定日数,
}))
console.log(JSON.stringify({ mineId: target.mineId, workface: target.workface, period: result.period, stage: result.stage, ratedCount: result.ratedCount, requests, summary }))
if (result.stage.status === '失败' || result.ratedCount === 0) process.exitCode = 1
