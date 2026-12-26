export const WORKFACE_CODE_PATTERN = /^[A-Za-z0-9]+(?:[-_][A-Za-z0-9]+)*$/
export const MINE_ID_PATTERN = /^[a-z0-9]+(?:[-_][a-z0-9]+)*$/
export const STATIC_CSV_SOURCE_DIR = 'src/services/roof-water-warning/data'
export const DEPLOYED_STATIC_CSV_DIR = 'dist/static-data'
export const MINE_CATALOG_FILE = 'mines.yaml'
export const DEPLOYED_MINE_CATALOG_FILE = 'dist/mines.yaml'

// 计算上限；矿井适用参数和分级判据由配置目录提供。
export const GRID_LIMITS = { mineNodes: 700, workfaceCells: 500_000 }

// 插件入口的兼容导出与监测指标共用。
export type MonitoringMetric = 'rainfall' | 'inflow' | 'drainage' | 'borehole'
export type MonitoringPointConfig = {
  metric: MonitoringMetric
  pointId: number
  code: string
  name: string
  valueTypeId: number
  unit: string
}

export type XY = [easting: number, northing: number]
export type GridLayout = { origin: XY; step: XY; columns: number; rows: number }
export type Bounds = { xmin: number; ymin: number; xmax: number; ymax: number }
export type StaticMapKind = 'richness' | 'channel' | 'hazard'
export type StaticZoneLevel = 1 | 2 | 3 | 4 | 5
export type ProtectionJudgment = '满足名义保护厚度' | '达到保护厚度临界值' | '保护层厚度不足' | '存在几何沟通条件'
export type AssessmentStage = { stage: string; status: '成功' | '部分完成' | '失败' | '未执行'; reason: string }
export type AssessmentRow = Record<string, string | number | null>
export type AssessmentTable = { title: string; columns: string[]; rows: AssessmentRow[]; complete?: boolean }

export const ROOF_MAPS_ROUTE = '/api/water-hazard-assessment/roof-maps'
