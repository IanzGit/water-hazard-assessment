export const WARNING_NAMES = ['未触发预警', '蓝色', '黄色', '橙色', '红色']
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

export const STATIC_ZONE_DEFINITIONS = {
  richness: { title: '富水性', unit: 'L/(s·m)', levels: ['弱富水区', '较弱富水区', '一般富水区', '较强富水区', '富水区'] },
  channel: { title: '导水通道', unit: 'm', levels: ['无导通', '弱导通', '中等导通', '强导通', '极强导通'] },
  hazard: { title: '静态危险性', unit: '', levels: ['相对安全区', '较安全区', '过渡区', '较危险区', '危险区'] },
}

// 业务计算和规则表共用边界。通道和距离按严格小于升档，其余数值区间含下限。
export const ZONE_THRESHOLDS = {
  richness: [0.0906, 0.1112, 0.1319, 0.1526],
  channel: [15, 10, 5, 0],
  hazard: [1.5, 2.5, 3.5, 4.5],
} as const
export const DISTANCE_THRESHOLDS = [120, 90, 60, 30] as const
export const INFLOW_THRESHOLDS = [30, 50, 80, 100] as const
export const DRAINAGE_THRESHOLDS = [22584, 47186, 71788, 96390] as const
export const RAINFALL_THRESHOLDS = { 3: [[50, 3], [100, 4]], 6: [[50, 2]], 12: [[50, 1]] } as const
export const WATER_LEVEL_THRESHOLDS = [[0.7, 0.1], [0.9, 0.2], [1.5, 0.3], [2, 0.5]] as const
export const WATER_SOURCE_THRESHOLDS_THOUSANDTHS = [633, 1055, 1477] as const
export const MATRIX_SCORE_THRESHOLDS = [4, 12] as const
export const PROTECTION_FORMULA = { minHeight: 1, maxHeight: 10, splitHeight: 3, multiplier: 20, offset: 10 } as const

export function zoneGrade(kind: StaticMapKind, value: number) {
  return 1 + ZONE_THRESHOLDS[kind].filter(limit => kind === 'channel' ? value < limit : value >= limit).length
}

export function hazardIndexForGrades(richnessGrade: number, channelGrade: number, richnessWeight: number, channelWeight: number) {
  return richnessWeight * richnessGrade + channelWeight * channelGrade
}

export function matrixWarningGrade(score: number): 1 | 3 | 4 {
  return score <= MATRIX_SCORE_THRESHOLDS[0] ? 1 : score <= MATRIX_SCORE_THRESHOLDS[1] ? 3 : 4
}

export function monitoringCompositeForGrades(waterLevel: number | null, inflow: number | null): MonitoringComposite {
  const grades = [waterLevel, inflow]
  const hasMissingGrade = grades.includes(null)
  const orangeCount = grades.filter(grade => grade === 3).length
  const yellowCount = grades.filter(grade => grade === 2).length
  const isConfirmedRed = grades.includes(4) || orangeCount === 2
  const minimumGrade = orangeCount || yellowCount === 2 ? 3 : yellowCount ? 2 : 0
  return {
    warningGrade: isConfirmedRed ? 4 : hasMissingGrade ? null : minimumGrade,
    minimumWarningGrade: !isConfirmedRed && hasMissingGrade && minimumGrade > 0 ? minimumGrade : null,
  }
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

export type ScoreId = 'C1' | 'C3' | 'C4' | 'C5' | 'C6'
export type Rule = 'R1' | 'R2' | 'R3'
export type MonitoringComposite = {
  warningGrade: number | null
  minimumWarningGrade: number | null
}
export type ComprehensiveAssessmentResult = {
  method: 'emergency' | 'matrix' | 'unavailable'
  warningGrade: 1 | 3 | 4 | null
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

export const ASSESSMENT_SCORE_NAMES = {
  C1: '富水性', C3: '静态危险性', C4: '长观孔水位', C5: '积水区距离', C6: '导水通道', inflow: '涌水量增幅',
}
export const MATRIX_SCORE_IDS: readonly ScoreId[] = ['C1', 'C3', 'C4', 'C5', 'C6']
// 计算和水源评分用途说明使用同一组整数千分权重。
export const WATER_SOURCE_WEIGHTS_THOUSANDTHS = { C1: 67, C3: 144, C4: 67, C5: 144 } as const
export const WATER_SOURCE_FORMULA = 'S1 = ' + Object.entries(WATER_SOURCE_WEIGHTS_THOUSANDTHS)
  .map(([id, weight]) => `${(weight / 1000).toFixed(3)}×${id}`).join(' + ')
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
  return grade === null ? ASSESSMENT_MISSING_VALUE : WARNING_NAMES[grade]
}

export function formatRainfallCondition(condition: number | null) {
  return condition === null ? ASSESSMENT_MISSING_VALUE : condition === 0 ? '未达雨量阈值' : WARNING_NAMES[condition] + '雨量条件'
}

export function formatMonitoringComposite({ warningGrade, minimumWarningGrade }: MonitoringComposite) {
  if (warningGrade !== null) return formatWarningGrade(warningGrade)
  return minimumWarningGrade === null ? '等级未确定' : '等级未确定，至少为' + WARNING_NAMES[minimumWarningGrade]
}

export function staticAssessmentRows(assessment: StaticAssessmentResult) {
  const { partitionResults: { waterRichness, waterConductingChannel, staticHazard }, descriptions } = assessment
  const rows = [
    { title: '富水性 · 单位涌水量', definition: STATIC_ZONE_DEFINITIONS.richness, value: waterRichness.specificCapacity,
      decimals: 6, partition: waterRichness, description: descriptions.waterRichness },
    { title: '导水通道 · 保护层余量', definition: STATIC_ZONE_DEFINITIONS.channel, value: waterConductingChannel.protectionMarginM,
      decimals: 4, partition: waterConductingChannel, description: descriptions.waterConductingChannel },
    { title: '静态危险性指数', definition: STATIC_ZONE_DEFINITIONS.hazard, value: staticHazard.hazardIndex,
      decimals: 4, partition: staticHazard, description: descriptions.staticHazard },
  ]
  return rows.map(({ title, definition, value, decimals, partition, description }) => ({
    title,
    valueText: formatAssessmentValue(value, definition.unit, decimals),
    gradeText: partition.grade === null ? ASSESSMENT_MISSING_VALUE : `${partition.grade} 级 · ${definition.levels[partition.grade - 1]}`,
    description,
    unavailableReason: partition.unavailableReason,
  }))
}

export function dynamicAssessmentRows(assessment: DynamicAssessmentResult) {
  const { rainfall3h, rainfall6h, rainfall12h, inflow, drainage, boreholeWaterLevel } = assessment
  const rows = [
    { title: '3 h 累计降雨量', reading: rainfall3h, value: rainfall3h.cumulativeRainfallMm, unit: 'mm', gradeText: formatRainfallCondition(rainfall3h.rainfallCondition) },
    { title: '6 h 累计降雨量', reading: rainfall6h, value: rainfall6h.cumulativeRainfallMm, unit: 'mm', gradeText: formatRainfallCondition(rainfall6h.rainfallCondition) },
    { title: '12 h 累计降雨量', reading: rainfall12h, value: rainfall12h.cumulativeRainfallMm, unit: 'mm', gradeText: formatRainfallCondition(rainfall12h.rainfallCondition) },
    { title: ASSESSMENT_SCORE_NAMES.inflow, reading: inflow, value: inflow.increasePercent, unit: '%', gradeText: formatWarningGrade(inflow.warningGrade) },
    { title: '当日累计排水量', reading: drainage, value: drainage.dailyDrainageM3, unit: 'm³', gradeText: formatWarningGrade(drainage.warningGrade) },
    { title: (boreholeWaterLevel.boreholeId ? boreholeWaterLevel.boreholeId + ' ' : '') + '24 h 水位降幅',
      reading: boreholeWaterLevel, value: boreholeWaterLevel.waterLevelDropM, unit: 'm', gradeText: formatWarningGrade(boreholeWaterLevel.warningGrade) },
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
      gradeText: id === 'C4' || id === 'C5' ? formatWarningGrade(grade) : grade === null ? ASSESSMENT_MISSING_VALUE : `${grade} 级`,
      score: scores[id],
      role: id === 'C6' ? '通道档位' : `S1 权重 ${(WATER_SOURCE_WEIGHTS_THOUSANDTHS[id] / 1000).toFixed(3)}`,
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
