export const warningNames = ['未触发预警', '蓝色', '黄色', '橙色', '红色']
export const WORKFACE_CODE_PATTERN = /^[A-Za-z0-9]+(?:[-_][A-Za-z0-9]+)*$/
export const MINE_ID_PATTERN = /^[a-z0-9]+(?:[-_][a-z0-9]+)*$/
export const STATIC_CSV_SOURCE_DIR = 'src/services/roof-water-warning/data'
export const DEPLOYED_STATIC_CSV_DIR = 'dist/static-data'
export const MINE_CATALOG_FILE = 'mines.yaml'
export const DEPLOYED_MINE_CATALOG_FILE = 'dist/mines.yaml'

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

export const ROOF_MAPS_ROUTE = '/api/water-hazard-assessment/roof-maps'
export type RoofMapDto = {
  kind: StaticMapKind
  title: string
  levels: readonly string[]
  grid: GridLayout
  // 行优先排列，0 表示未分级，1～5 为颜色索引。边界外不绘制。
  grades: number[]
  coveredEastings?: [number, number]
}
export type RoofMapsDto = {
  version: 3
  workface: string
  mine: string
  mineBoundary: XY[]
  faceBoundary: XY[]
  samples: { id: string; point: XY }[]
  maps: RoofMapDto[]
}
export type RoofMapsView = { session: string; roofMaps: string }
