export const WARNING_NAMES = ['未触发预警', '蓝色', '黄色', '橙色', '红色']
export const WORKFACE_CODE_PATTERN = /^[A-Za-z0-9]+(?:[-_][A-Za-z0-9]+)*$/
export const MINE_ID_PATTERN = /^[a-z0-9]+(?:[-_][a-z0-9]+)*$/
export const STATIC_CSV_SOURCE_DIR = 'src/services/roof-water-warning/data'
export const DEPLOYED_STATIC_CSV_DIR = 'dist/static-data'
export const MINE_CONFIG_FILE = 'mines.yaml'
export const DEPLOYED_MINE_CONFIG_FILE = 'dist/mines.yaml'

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

export const SNAPSHOT_ID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/
export const WATER_HAZARD_GUIDE_NAME = 'water-hazard-assessment-guide'
export const WORKSPACE_ROUTE = '/api/water-hazard-assessment/workspace'
export const MONITORING_TOOL_NAME = 'water_hazard_monitoring'
export const ASSESSMENT_TOOL_NAME = 'analyze_roof_water_warning'
export const GEOLOGY_TOOL_NAME = 'mcp__control-platform__geology'
export type MonitoringQuery =
  | { mode: 'current' }
  | { mode: 'history'; code: string; start: string; end: string; interval: 'raw' | 'hourly' }
export type WorkspaceTaskRequest = MonitoringQuery | { mode: 'assessment'; workface: string }
export type WorkspaceTaskReceipt = { id: string; session: string; run: string; job: WorkspaceTaskRequest }
export type MonitoringReading = { code: string; unit: string; time: string; value: number | null; status: string }
export type MonitoringSnapshot = { job: MonitoringQuery; readings: MonitoringReading[]; fetchedAt: string; unit?: string }
export type AssessmentSnapshot = {
  job: Extract<WorkspaceTaskRequest, { mode: 'assessment' }>
  result: RoofWarningResult
  maps?: RoofMapsDto
}
export type WorkspaceSnapshot = MonitoringSnapshot | AssessmentSnapshot
export type StaticDataRow = Record<string, string>
export type StaticDataTable = 'mine' | 'faces' | 'holes' | 'areas' | 'stations' | 'coal'
export type MonitoringStation = { code: string; name: string; kind: string; unit: string; xy?: XY }
export type MineOverview = {
  name: string
  revision: string
  registered: string[]
  current: string
  aquifer: string
  unverified: string[]
  counts: Record<StaticDataTable, number>
  warnings: string[]
  mine: XY[]
  faces: Record<string, XY[]>
  areas: Record<string, XY[]>
  holes: { name: string; xy: XY }[]
  stations: MonitoringStation[]
  focus: { name: string; code: string }[]
  coal: StaticDataRow[]
}
export function matchesWorkspaceTask(left: WorkspaceTaskRequest, right: WorkspaceTaskRequest) {
  if (left.mode === 'current') return right.mode === 'current'
  if (left.mode === 'assessment') return right.mode === 'assessment' && left.workface === right.workface
  return (
    right.mode === 'history' &&
    left.code === right.code &&
    left.start === right.start &&
    left.end === right.end &&
    left.interval === right.interval
  )
}

export type StaticIndicator = {
  kind: StaticMapKind
  title: string
  unit: string
  levels: string[]
  value?: number
  grade?: number
  areaByGradeM2: number[]
  coverage: number
  missingAreaM2: number
  reason?: string
}
export type StaticResult = {
  areaM2: number
  indicators: StaticIndicator[]
  sources: { file: string; sha256: string }[]
  basis: string[]
  mapData?: RoofMapsDto
}

export type SpatialValue<T> = { value: T; reason?: never } | { value?: never; reason: string }
export type LocatedBorehole = { id: string; distanceM: number; skippedIds?: string[] }
export type BoreholeSelection = SpatialValue<LocatedBorehole>
export type WaterloggedDistance = SpatialValue<{ id: string; distanceM: number }>

export type DynamicIndicator = {
  metric: MonitoringMetric
  title: string
  pointName?: string
  value?: number
  unit: string
  grade?: number
  rainBand?: number
  evidence: string
}
export type ComprehensiveResult = {
  monitoring: MonitoringComposite
  missing: string[]
  uncheckedRules: Rule[]
} & (
  | { method: 'emergency'; grade: 4; rule: Rule; evidence: string }
  | { method: 'matrix'; grade: 1 | 3 | 4; scores: { id: ScoreId; grade: number; score: number; role: string }[]
      waterSourceIndex: number; waterSourceLevel: number; channelLevel: number; risk: number }
  | { method: 'unavailable' }
)

export type ScoreId = 'C1' | 'C3' | 'C4' | 'C5' | 'C6'
export type Rule = 'R1' | 'R2' | 'R3'
export type MonitoringComposite = {
  grade?: number
  minimum?: number
  missing: readonly string[]
}

export const ASSESSMENT_SCORE_NAMES = {
  C1: '富水性', C3: '静态危险性', C4: '长观孔水位', C5: '积水区距离', C6: '导水通道',
}
export const WATER_SOURCE_FORMULA = 'S1 = 0.067×C1 + 0.144×C3 + 0.067×C4 + 0.144×C5'
export type RoofWarningArgs = {
  workface: string; mine?: string; scope?: 'full' | 'static' | 'dynamic'; assessment_time?: string
}

export type RoofWarningResult = {
  session: string
  workface: string
  scope: NonNullable<RoofWarningArgs['scope']>
  mineId?: string
  mineName?: string
  catalogRevision?: string
  assessmentTime?: string
  status: '完成' | '部分完成' | '无法评估'
  answer: string
  static?: Omit<StaticResult, 'mapData'>
  dynamic?: DynamicIndicator[]
  distance?: WaterloggedDistance
  comprehensive?: ComprehensiveResult
  spatialSources?: StaticResult['sources']
  monitoringSource?: MonitoringSource
  receipt?: WorkspaceTaskReceipt
  roofMaps?: string
  mapWarning?: string
}


export type MonitoringSource = {
  system: string
  sourceTools: string[]
  apis: string[]
  data_access: string[]
  pointIds: number[]
  requests: { action: string; path: string; params: Record<string, string | number | boolean>; complete: boolean }[]
}
