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
  coveredEastings: [number, number] | null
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
export type MonitoringSnapshot = { job: MonitoringQuery; readings: MonitoringReading[]; fetchedAt: string; unit: string | null }
export type AssessmentSnapshot = {
  job: Extract<WorkspaceTaskRequest, { mode: 'assessment' }>
  session: string
  assessment: RoofWaterAssessmentResult
  maps: RoofMapsDto | null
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

export const STATIC_ZONE_DEFINITIONS = {
  richness: { title: '富水性', unit: 'L/(s·m)', levels: ['弱富水区', '较弱富水区', '一般富水区', '较强富水区', '富水区'] },
  channel: { title: '导水通道', unit: 'm', levels: ['无导通', '弱导通', '中等导通', '强导通', '极强导通'] },
  hazard: { title: '静态危险性', unit: '', levels: ['相对安全区', '较安全区', '过渡区', '较危险区', '危险区'] },
}

type StaticPartition = {
  grade: number | null
  // 按静态 1～5 级排列，仅统计目标工作面内参与对应分项计算的面积。
  areaByGradeM2: number[] | null
  unavailableReason: string | null
}
export type StaticAssessmentResult = {
  workfaceAreaM2: number | null
  partitionResults: {
    waterRichness: StaticPartition & { specificCapacity: number | null }
    waterConductingChannel: StaticPartition & { protectionMarginM: number | null }
    staticHazard: StaticPartition & { hazardIndex: number | null }
  }
  descriptions: {
    waterRichness: string | null
    waterConductingChannel: string | null
    staticHazard: string | null
  }
}

export type BoreholeSelection = {
  boreholeId: string | null
  distanceM: number | null
  skippedBoreholeIds: string[]
  unavailableReason: string | null
}
export type WaterloggedAreaAssessment = {
  areaId: string | null
  distanceM: number | null
  warningGrade: number | null
  unavailableReason: string | null
}

type BeijingTimeWindow = { start: string; end: string }
type RainfallReading = { observedAt: string; rainfallRateMmPerMin: number }
type RainfallAssessment = {
  pointCode: string | null
  window: BeijingTimeWindow
  cumulativeRainfallMm: number | null
  rainfallCondition: number | null
  validReadingCount: number | null
  startReading: RainfallReading | null
  realtimeReading: RainfallReading | null
  startBasis: 'observed-rate' | 'realtime-zero' | null
  description: string | null
  unavailableReason: string | null
}
type InflowPeriod = {
  window: BeijingTimeWindow
  totalVolumeM3: number | null
  missingHourCount: number | null
  missingHourRanges: BeijingTimeWindow[] | null
}
type WaterLevelReading = { observedAt: string; waterLevelM: number }
export type DynamicAssessmentResult = {
  sourceStatus: 'available' | 'unavailable' | 'unauthorized'
  rainfall3h: RainfallAssessment
  rainfall6h: RainfallAssessment
  rainfall12h: RainfallAssessment
  inflow: {
    pointCode: string | null
    observationPeriod: InflowPeriod
    baselinePeriod: InflowPeriod
    baselineDailyVolumeM3: number | null
    increasePercent: number | null
    warningGrade: number | null
    description: string
    unavailableReason: string | null
  }
  drainage: {
    pointCode: string | null
    dailyDrainageM3: number | null
    observedAt: string | null
    warningGrade: number | null
    description: string | null
    unavailableReason: string | null
  }
  boreholeWaterLevel: {
    pointCode: string | null
    boreholeId: string | null
    distanceM: number | null
    skippedBoreholeIds: string[]
    latestReading: WaterLevelReading | null
    referenceReading: WaterLevelReading | null
    waterLevelDropM: number | null
    baseline: {
      window: BeijingTimeWindow
      validReadingCount: number | null
      firstObservedAt: string | null
      lastObservedAt: string | null
      spanDays: number | null
      meanWaterLevelM: number | null
      maximumVariationM: number | null
      absoluteDeviationM: number | null
    }
    warningGrade: number | null
    description: string | null
    unavailableReason: string | null
  }
}

export type ScoreId = 'C1' | 'C3' | 'C4' | 'C5' | 'C6'
export type Rule = 'R1' | 'R2' | 'R3'
export type MonitoringComposite = {
  warningGrade: number | null
  minimumWarningGrade: number | null
}
type MatrixScore = { originalGrade: number; score: number; role: string }
export type ComprehensiveAssessmentResult = {
  method: 'emergency' | 'matrix' | 'unavailable'
  warningGrade: 1 | 3 | 4 | null
  monitoringComposite: MonitoringComposite
  emergencyRule: { id: Rule; triggeredRuleEvidence: string } | null
  matrixResult: {
    scores: Record<ScoreId, MatrixScore>
    waterSourceIndex: number
    waterSourceLevel: number
    channelLevel: number
    comprehensiveRiskScore: number
  } | null
  missingIndicators: { id: ScoreId | 'inflow'; unavailableReason: string }[]
  uncheckedRules: Rule[]
  description: string
}

export const ASSESSMENT_SCORE_NAMES = {
  C1: '富水性', C3: '静态危险性', C4: '长观孔水位', C5: '积水区距离', C6: '导水通道', inflow: '涌水量增幅',
}
export const MATRIX_SCORE_IDS: readonly ScoreId[] = ['C1', 'C3', 'C4', 'C5', 'C6']
export const WATER_SOURCE_FORMULA = 'S1 = 0.067×C1 + 0.144×C3 + 0.067×C4 + 0.144×C5'
export type RoofWarningArgs = {
  workface: string; mine?: string; scope?: 'full' | 'static' | 'dynamic'; assessment_time?: string
}

export type SpatialFileSource = { file: string; sha256: string }
export type MonitoringSource = {
  system: 'control-platform'
  sourceTools: string[]
  requests: { action: string; path: string; params: Record<string, string | number | boolean>; complete: boolean }[]
}
export type RoofWaterAssessmentResult = {
  mineId: string | null
  mineName: string | null
  workfaceCode: string
  // 北京时间。仅静态评估不使用研判时刻。
  assessmentTime: string | null
  assessmentScope: NonNullable<RoofWarningArgs['scope']>
  assessmentStatus: '完成' | '部分完成' | '无法评估'
  unavailableReason: string | null
  staticAssessment: StaticAssessmentResult | null
  dynamicAssessment: DynamicAssessmentResult | null
  waterloggedAreaAssessment: WaterloggedAreaAssessment | null
  comprehensiveAssessment: ComprehensiveAssessmentResult | null
  sources: {
    configurationRevision: string | null
    spatialFiles: SpatialFileSource[]
    monitoringSources: MonitoringSource | null
  }
}
export type RoofWarningToolResult = {
  assessment: RoofWaterAssessmentResult
  answer: string
  session: string
  roofMaps: string | null
  mapWarning: string | null
  receipt: WorkspaceTaskReceipt | null
}
export type MonitoringToolResult = {
  receipt: WorkspaceTaskReceipt
  summary: string
  source: MonitoringSource
}
