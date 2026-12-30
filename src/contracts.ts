import {
  ASSESSMENT_SCORE_NAMES, BOREHOLE_WATER_LEVEL_RULE, DRAINAGE_WARNING_RULE, INFLOW_WARNING_RULE, MATRIX_SCORE_IDS,
  RAINFALL_RULE, STATIC_PARTITION_RULES, WATER_SOURCE_RULE, rainfallConditionName, staticPartitionName, warningGradeName,
  type EMERGENCY_RULES, type matrixWarningGrade,
} from './services/roof-water-warning/assessment-rules.ts'

export const WORKFACE_CODE_PATTERN = /^[A-Za-z0-9]+(?:[-_][A-Za-z0-9]+)*$/
export const MINE_ID_PATTERN = /^[a-z0-9]+(?:[-_][a-z0-9]+)*$/
export const STATIC_DATA_SOURCE_DIR = 'src/services/roof-water-warning/data'
export const DEPLOYED_STATIC_DATA_DIR = 'dist/static-data'
export const MINE_CONFIG_FILE = 'mines.yaml'
export const DEPLOYED_MINE_CONFIG_FILE = 'dist/mines.yaml'

/**
 * 水害研判的当前时间，返回 Unix 毫秒时间戳。
 * 测试时只修改这个函数，不影响监测页面查询和票据过期时间。
 */
export function getCurrentTime(): number {
  // return Date.now()
  // 固定时间测试示例：使用时注释上面的 return，启用下面一行。
  return Date.parse('2026-11-17')
}

export type MonitoringMetric = 'rainfall' | 'inflow' | 'drainage' | 'borehole'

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
export const ROOF_MAPS_VERSION = 4
export type RoofMapsDto = {
  version: typeof ROOF_MAPS_VERSION
  workface: string
  mineBoundary: XY[]
  faceBoundary: XY[]
  roadwayPolylines: XY[][]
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
type HistoryMonitoringReading = { time: string; value: number | null; status: string }
export type CurrentMonitoringReading = HistoryMonitoringReading & { code: string; unit: string }
export type CurrentMonitoringSnapshot = {
  job: Extract<MonitoringQuery, { mode: 'current' }>
  fetchedAt: string
  readings: CurrentMonitoringReading[]
}
export type HistoryMonitoringSnapshot = {
  job: Extract<MonitoringQuery, { mode: 'history' }>
  fetchedAt: string
  unit: string
  readings: HistoryMonitoringReading[]
}
export type MonitoringSnapshot = CurrentMonitoringSnapshot | HistoryMonitoringSnapshot
export type AssessmentSnapshot = {
  job: Extract<WorkspaceTaskRequest, { mode: 'assessment' }>
  session: string
  assessment: RoofWaterAssessmentResult
  maps: RoofMapsDto | null
}
export type AssessmentPageSnapshot = Omit<AssessmentSnapshot, 'assessment'> & {
  assessment: Omit<RoofWaterAssessmentResult, 'sources'> & {
    sources: {
      configurationRevision: string | null
      rulesRevision?: string | null
      spatialFileNames: string[]
      hasMonitoringRequests: boolean
      monitoringSystem?: MonitoringSource['system'] | null
    }
  }
}
export type WorkspaceSnapshot = MonitoringSnapshot | AssessmentSnapshot
export type StaticDataRow = Record<string, string>
export type StaticDataTable = 'mine' | 'faces' | 'holes' | 'areas' | 'stations' | 'coal'
export type MonitoringStation = { code: string; name: string; kind: string; xy?: XY }
export type SpatialMonitoringStation = { code: null; name: string; kind: string; xy: XY }
export type MineOverview = {
  mineName: string
  selectedWorkfaceCode: string
  registeredWorkfaceCodes: string[]
  workfacesWithInvalidBoundaries: string[]
  fractureMiningRatio: number | null
  protectionFactor: number | null
  warnings: string[]
  mineBoundary: XY[]
  roadwayPolylines: XY[][]
  workfaceBoundaries: Record<string, XY[]>
  waterloggedAreaBoundaries: Record<string, XY[]>
  boreholeMarkers: { name: string; xy: XY }[]
  monitoringStations: MonitoringStation[]
  unboundMonitoringStations: SpatialMonitoringStation[]
  primaryMonitoringStations: { code: string; metric: MonitoringMetric }[]
  coalThicknessSamples: { positionM: number; thicknessM: number | null }[]
}
export type HistoryQuery = Extract<MonitoringQuery, { mode: 'history' }>

export function historyKey({ code, start, end, interval }: HistoryQuery) {
  return JSON.stringify([code, start, end, interval])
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

type StaticPartition = {
  grade: number | null
  unavailableReason: string | null
}
export type StaticAssessmentResult = {
  ruleParameters?: {
    fractureMiningRatio: number | null
    protectionFactor: number | null
    spacingM: number | null
    hazardWeights: { richness: number; channel: number } | null
  }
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
  description: string | null
}

type RainfallAssessment = {
  pointCode: string | null
  cumulativeRainfallMm: number | null
  rainfallCondition: number | null
  description: string | null
  unavailableReason: string | null
}
export type DynamicAssessmentResult = {
  rainfall3h: RainfallAssessment
  rainfall6h: RainfallAssessment
  rainfall12h: RainfallAssessment
  inflow: {
    pointCode: string | null
    increasePercent: number | null
    warningGrade: number | null
    description: string | null
    unavailableReason: string | null
  }
  drainage: {
    pointCode: string | null
    dailyDrainageM3: number | null
    warningGrade: number | null
    description: string | null
    unavailableReason: string | null
  }
  boreholeWaterLevel: {
    pointCode: string | null
    boreholeId: string | null
    waterLevelDropM: number | null
    warningGrade: number | null
    description: string | null
    unavailableReason: string | null
  }
}

export type ScoreId = (typeof MATRIX_SCORE_IDS)[number]
export type Rule = keyof typeof EMERGENCY_RULES
export type MonitoringComposite = {
  warningGrade: number | null
  minimumWarningGrade: number | null
}
export type ComprehensiveAssessmentResult = {
  method: 'emergency' | 'matrix' | 'unavailable'
  warningGrade: ReturnType<typeof matrixWarningGrade> | (typeof EMERGENCY_RULES)[Rule]['warningGrade'] | null
  monitoringComposite: MonitoringComposite
  emergencyRuleId: Rule | null
  matrixResult: {
    scores: Record<ScoreId, number>
    waterSourceIndex: number
    waterSourceLevel: number
    comprehensiveRiskScore: number
  } | null
  missingIndicators: { id: ScoreId | 'inflow'; unavailableReason: string }[]
  uncheckedRules: Rule[]
  description: string
}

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
    rulesRevision?: string // 新结果写入，早期保存的结果可能没有此字段。
    spatialFiles: SpatialFileSource[]
    hasMonitoringRequests: boolean
    monitoringSources: MonitoringSource | null
  }
}

// 聊天、页面和报告共用的展示映射，仅格式化本次研判结果。
export const ASSESSMENT_MISSING_VALUE = '—'

export function formatAssessmentValue(value: number | null, unit: string, decimals: number) {
  return value === null ? ASSESSMENT_MISSING_VALUE : `${Number(value.toFixed(decimals))} ${unit}`.trimEnd()
}

export function formatWarningGrade(grade: number | null) {
  return grade === null ? ASSESSMENT_MISSING_VALUE : warningGradeName(grade)
}

export function formatRainfallCondition(condition: number | null) {
  return condition === null ? ASSESSMENT_MISSING_VALUE : rainfallConditionName(condition)
}

export function formatMonitoringComposite({ warningGrade, minimumWarningGrade }: MonitoringComposite) {
  if (warningGrade !== null) return formatWarningGrade(warningGrade)
  return minimumWarningGrade === null ? '等级未确定' : '等级未确定，至少为' + warningGradeName(minimumWarningGrade)
}

export function staticAssessmentRows(assessment: StaticAssessmentResult) {
  const { partitionResults: { waterRichness, waterConductingChannel, staticHazard }, descriptions } = assessment
  const rows = [
    { kind: 'richness' as const, value: waterRichness.specificCapacity,
      decimals: 6, partition: waterRichness, description: descriptions.waterRichness },
    { kind: 'channel' as const, value: waterConductingChannel.protectionMarginM,
      decimals: 4, partition: waterConductingChannel, description: descriptions.waterConductingChannel },
    { kind: 'hazard' as const, value: staticHazard.hazardIndex,
      decimals: 4, partition: staticHazard, description: descriptions.staticHazard },
  ]
  return rows.map(({ kind, value, decimals, partition, description }) => ({
    title: kind === 'hazard' ? STATIC_PARTITION_RULES.hazard.metric :
      `${STATIC_PARTITION_RULES[kind].name} · ${STATIC_PARTITION_RULES[kind].metric}`,
    valueText: formatAssessmentValue(value, STATIC_PARTITION_RULES[kind].unit, decimals),
    gradeText: partition.grade === null ? ASSESSMENT_MISSING_VALUE : `${partition.grade} 级 · ${staticPartitionName(kind, partition.grade)}`,
    description,
    unavailableReason: partition.unavailableReason,
  }))
}

export function dynamicAssessmentRows(assessment: DynamicAssessmentResult) {
  const { inflow, drainage, boreholeWaterLevel } = assessment
  const rainfallRows = (Object.keys(RAINFALL_RULE.windows) as (keyof typeof RAINFALL_RULE.windows)[]).map(field => {
    const reading = assessment[field]
    return {
      title: `${RAINFALL_RULE.windows[field].hours} h 累计降雨量`, reading,
      value: reading.cumulativeRainfallMm, unit: RAINFALL_RULE.unit, gradeText: formatRainfallCondition(reading.rainfallCondition),
    }
  })
  const rows = [
    ...rainfallRows,
    { title: INFLOW_WARNING_RULE.metric, reading: inflow, value: inflow.increasePercent,
      unit: INFLOW_WARNING_RULE.unit, gradeText: formatWarningGrade(inflow.warningGrade) },
    { title: DRAINAGE_WARNING_RULE.metric, reading: drainage, value: drainage.dailyDrainageM3,
      unit: DRAINAGE_WARNING_RULE.unit, gradeText: formatWarningGrade(drainage.warningGrade) },
    { title: (boreholeWaterLevel.boreholeId ? boreholeWaterLevel.boreholeId + ' ' : '') +
        `${BOREHOLE_WATER_LEVEL_RULE.observationHours} h ${BOREHOLE_WATER_LEVEL_RULE.metric}`,
      reading: boreholeWaterLevel, value: boreholeWaterLevel.waterLevelDropM,
      unit: BOREHOLE_WATER_LEVEL_RULE.unit, gradeText: formatWarningGrade(boreholeWaterLevel.warningGrade) },
  ]
  return rows.map(({ title, reading, value, unit, gradeText }) => ({
    title,
    value,
    valueText: formatAssessmentValue(value, unit, 6),
    gradeText,
    pointCode: reading.pointCode,
    details: [reading.description, reading.unavailableReason].filter(Boolean).join(' '),
  }))
}

export function matrixScoreRows(
  { staticAssessment, dynamicAssessment, waterloggedAreaAssessment }:
    Pick<RoofWaterAssessmentResult, 'staticAssessment' | 'dynamicAssessment' | 'waterloggedAreaAssessment'>,
  scores: Record<ScoreId, number>,
  matchingRules = true,
) {
  const partitions = staticAssessment?.partitionResults
  const originalGrades = {
    C1: partitions?.waterRichness.grade ?? null,
    C3: partitions?.staticHazard.grade ?? null,
    C4: dynamicAssessment?.boreholeWaterLevel.warningGrade ?? null,
    C5: waterloggedAreaAssessment?.warningGrade ?? null,
    C6: partitions?.waterConductingChannel.grade ?? null,
  }
  return MATRIX_SCORE_IDS.map(id => {
    const grade = originalGrades[id]
    return {
      id,
      title: `${id} ${ASSESSMENT_SCORE_NAMES[id]}`,
      gradeText: matchingRules && (id === 'C4' || id === 'C5') ? formatWarningGrade(grade) :
        grade === null ? ASSESSMENT_MISSING_VALUE : `${grade} 级`,
      score: scores[id],
      role: id === 'C6' ? '通道档位' : !matchingRules ? 'S1' : `S1 权重 ${(WATER_SOURCE_RULE.weightsThousandths[id] / WATER_SOURCE_RULE.scale).toFixed(WATER_SOURCE_RULE.decimals)}`,
    }
  })
}

export type RoofWarningToolResult = {
  assessment: RoofWaterAssessmentResult
  answer: string
  session: string
  roofMaps: string | null
  receipt: WorkspaceTaskReceipt | null
}
export type MonitoringToolResult = {
  receipt: WorkspaceTaskReceipt
  summary: string
  source: MonitoringSource
}
