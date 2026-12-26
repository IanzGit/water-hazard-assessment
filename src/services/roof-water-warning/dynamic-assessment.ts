import type { Execution } from '../../../../../shared/plugin-contract.ts'
import { authorizeTool } from '../../../../../shared/runtime/authorization.ts'
import type { AssessmentStage, AssessmentTable, MonitoringMetric } from './config.ts'
import type { ResolvedMonitoringPoint, DynamicAssessmentConfig, DynamicRules } from './mine-catalog.ts'

const ROOF_METRIC_NAMES = {
  rainfall: '降雨量',
  inflow: '矿井涌水量',
  drainage: '矿井排水量',
  borehole: '长观孔水位标高',
} as const satisfies Record<MonitoringMetric, string>
const WARNING_LEVEL_NAMES = ['正常（无预警）', '蓝色预警（IV级）', '黄色预警（III级）', '橙色预警（II级）', '红色预警（I级）'] as const

export type MonitoringPeriod = { start: string; end: string }

// 所有 *Ms 日历字段用 UTC 数字编码北京时间，只有传入的 now 是实际 Unix 时间。
export type MonitoringWindow = {
  period: MonitoringPeriod
  firstDayStartMs: number
  lastDayStartMs: number
  endExclusiveMs: number
  observedAtMs: number
  today: string
}
export type RealtimeReading = { value: number | null; time: string | null; calendarMs: number | null; note: string }

export type WarningLevel = 0 | 1 | 2 | 3 | 4
type WarningDecision =
  | { status: 'rated'; level: WarningLevel; allWindowsRated: boolean }
  | { status: 'candidate' | 'minimum'; level: Exclude<WarningLevel, 0> }
  | { status: 'unavailable' }

/** 评级性质与观测覆盖独立表达。完整覆盖的雨量仍可能需要确认持续性。 */
export type DailyWarningAssessment = WarningDecision & {
  dayStartMs: number
  calculatedValue?: number
  baselineValue?: number
  changeValue?: number
  assessmentWindow?: string
  coverageComplete: boolean
  note: string
}

export type MonitoringPointAssessment = { point: ResolvedMonitoringPoint; reading: RealtimeReading; days: DailyWarningAssessment[] }

/** 业务级动态数据缺口类别：不暴露接口地址、点号、子系统或原始错误码。 */
export type DynamicDataGap =
  | 'static_only'
  | 'points_unconfigured'
  | 'rules_missing'
  | 'period_invalid'
  | 'service_unavailable'
  | 'points_unmatched'
  | 'history_missing'
  | 'caliber_pending'

export type DynamicAssessmentResult = {
  stage: AssessmentStage
  gaps: DynamicDataGap[]
  tables: AssessmentTable[]
  period?: MonitoringPeriod
  pointsWithRatedDays: number
  // 供后续综合判据直接使用逐点、逐日评级及覆盖状态。
  assessments: MonitoringPointAssessment[]
}

// 动态评估：测点按配置顺序交付；只有通过目录核验的点才读取历史。

export async function analyzeDynamicWarnings(
  readRows: ReadMonitoringRows, { points: configuredPoints, rules }: DynamicAssessmentConfig,
  start: string, end: string, signal: AbortSignal, { now = Date.now() } = {},
): Promise<DynamicAssessmentResult> {
  signal.throwIfAborted()
  if (!configuredPoints.length) {
    return buildUnavailableMonitoring('未执行', '工作面未配置动态监测', ['points_unconfigured'])
  }
  if (configuredPoints.some(point => rules[point.metric] === undefined)) {
    return buildUnavailableMonitoring('未执行', '工作面的已配置测点缺少对应的动态判据', ['rules_missing'])
  }
  let window: MonitoringWindow
  try {
    window = resolveMonitoringWindow(start, end, now)
  } catch (error) {
    return buildUnavailableMonitoring('失败', error instanceof Error ? error.message : '动态周期无效', ['period_invalid'])
  }

  const monitoring = await readVerifiedMonitoringPoints(readRows, configuredPoints, window.observedAtMs, signal)
  if (!monitoring.hasAvailableCatalog) {
    const reason = [...new Set(monitoring.catalogIssuesBySubsystem.values())].join('；')
    return buildUnavailableMonitoring('失败', reason, ['service_unavailable'])
  }
  const { verifiedPoints, verifiedPointIds, readingsByPointId, catalogIssuesBySubsystem } = monitoring
  const boreholePoints = verifiedPoints.filter(point => point.metric === 'borehole')
  const boreholeAssessments = boreholePoints.length
    ? analyzeBoreholeWaterLevel(readRows, boreholePoints, window, rules.borehole!, signal)
    : undefined
  const assessments = await Promise.all(configuredPoints.map(async point => {
    const reading = readingsByPointId.get(point.pointId)!
    let days: DailyWarningAssessment[]
    if (!verifiedPointIds.has(point.pointId)) {
      const reason = catalogIssuesBySubsystem.get(point.subSysId) ?? '测点目录缺少匹配的矿井、子系统、点号、编码、名称、类型、单位或累计属性'
      days = listDayStarts(window).map(dayStartMs => buildMissingDay(dayStartMs, reason))
    } else {
      switch (point.metric) {
        case 'rainfall': days = await analyzeRainfall(readRows, point, window, rules.rainfall!, signal); break
        case 'inflow': days = await analyzeInflow(readRows, point, window, rules.inflow!, signal); break
        case 'drainage': days = await analyzeDrainage(readRows, point, window, reading, rules.drainage!, signal); break
        case 'borehole': days = (await boreholeAssessments)!.get(point.pointId)!.days; break
      }
    }
    return { point, reading, days }
  }))
  signal.throwIfAborted()

  // 正式评级日、全窗口获评、有效读数是三个独立条件。零读数也属于有效证据。
  const pointsWithRatedDays = assessments.filter(({ days }) => days.some(assessment => assessment.status === 'rated')).length
  const incompletePointCount = assessments.filter(({ days }) => !days.every(isFullyRatedDay)).length
  const isComplete = incompletePointCount === 0
  const hasEvidence = assessments.some(({ reading, days }) =>
    reading.value !== null || days.some(assessment => assessment.calculatedValue !== undefined))
  const buildWarningColumns = (point: ResolvedMonitoringPoint, assessment?: DailyWarningAssessment) => ({
    时段: assessment?.assessmentWindow ?? null,
    计算值: assessment?.calculatedValue ?? null,
    计算单位: assessment?.calculatedValue === undefined ? null : point.metric === 'inflow' ? 'm³' : point.unit,
    基线值: assessment?.baselineValue ?? null,
    变化值: assessment?.changeValue ?? null,
    变化单位: assessment?.changeValue === undefined ? null : point.metric === 'inflow' ? '%' : 'm',
    预警等级: formatWarningLevel(assessment),
    说明: assessment?.note ?? null,
  })
  const buildPointColumns = (point: ResolvedMonitoringPoint) => ({
    监测指标: ROOF_METRIC_NAMES[point.metric], 监测点: point.name, 点号: point.pointId,
    测点归属: point.scope === 'mine' ? '矿井公共测点' : '工作面测点',
  })
  const summaryRows = assessments.map(({ point, reading, days }) => ({
    ...buildPointColumns(point),
    平台最近读数: reading.value,
    读数单位: point.unit,
    采集时间: reading.time,
    读数状态: reading.note,
    ...buildWarningColumns(point, selectHighestSeverityAssessment(days)),
    完整判定日数: days.filter(isFullyRatedDay).length,
    分析日数: days.length,
  }))
  const detailRows = assessments.flatMap(({ point, days }) => days.map(assessment => ({
    日期: formatBeijingDate(assessment.dayStartMs),
    ...buildPointColumns(point),
    ...buildWarningColumns(point, assessment),
    完整性: isFullyRatedDay(assessment) ? '完整' : '部分或缺测',
  })))
  const gaps: DynamicDataGap[] = []
  if (catalogIssuesBySubsystem.size) gaps.push('service_unavailable')
  if (verifiedPoints.length < configuredPoints.length) gaps.push('points_unmatched')
  if (!isComplete) gaps.push('history_missing')
  if (configuredPoints.some(point => point.metric === 'rainfall' && point.incrementMinutes === null)) gaps.push('caliber_pending')
  return {
    stage: {
      stage: '动态指标', status: isComplete ? '成功' : hasEvidence ? '部分完成' : '失败',
      reason: isComplete ? '动态监测分析已完成' : `${incompletePointCount}个测点存在缺测、覆盖不足或口径待确认，见动态监测明细`,
    },
    gaps,
    period: window.period,
    pointsWithRatedDays,
    assessments,
    tables: [
      { title: '监测动态指标状态表', columns: Object.keys(summaryRows[0]), rows: summaryRows, complete: isComplete },
      { title: '动态监测逐日明细', columns: Object.keys(detailRows[0]), rows: detailRows, complete: isComplete },
    ],
  }
}

export function buildUnavailableMonitoring(
  status: '未执行' | '失败', reason: string, gaps: DynamicDataGap[],
): DynamicAssessmentResult {
  return {
    stage: { stage: '动态指标', status, reason }, gaps, tables: [], pointsWithRatedDays: 0, assessments: [],
  }
}

function isFullyRatedDay(assessment: DailyWarningAssessment) {
  return assessment.status === 'rated' && assessment.allWindowsRated
}

/** 同级沿用后一个有计算值的结果；保留原结果的评级性质与覆盖，不把候选/最低等级升级为明确等级。 */
export function selectHighestSeverityAssessment(assessments: DailyWarningAssessment[]): DailyWarningAssessment | undefined {
  const warningRank = (assessment: DailyWarningAssessment) => assessment.status === 'unavailable' ? -1 : assessment.level
  let highest: DailyWarningAssessment | undefined
  for (const assessment of assessments) {
    if (!highest || warningRank(assessment) > warningRank(highest)) {
      highest = assessment
    } else if (warningRank(assessment) === warningRank(highest) &&
      (assessment.calculatedValue !== undefined || highest.calculatedValue === undefined)) {
      highest = assessment
    }
  }
  return highest
}

function formatWarningLevel(assessment?: DailyWarningAssessment) {
  if (!assessment || assessment.status === 'unavailable') return null
  if (assessment.status === 'rated') return assessment.level === 0 && !assessment.allWindowsRated
    ? '可判定窗口正常，覆盖不足' : WARNING_LEVEL_NAMES[assessment.level]
  if (assessment.status === 'candidate') return `${WARNING_LEVEL_NAMES[assessment.level]}（持续性待确认）`
  return `至少${WARNING_LEVEL_NAMES[assessment.level]}`
}

// 降雨量：按增量周期向前累计，最长窗口决定观测覆盖；越限只给候选等级。

async function analyzeRainfall(
  readRows: ReadMonitoringRows, point: Extract<ResolvedMonitoringPoint, { metric: 'rainfall' }>,
  window: MonitoringWindow, thresholds: DynamicRules['rainfall'], signal: AbortSignal,
) {
  if (point.incrementMinutes === null) {
    return listDayStarts(window).map(dayStartMs => buildMissingDay(dayStartMs, '降雨点历史采样周期与区间增量口径待现场确认'))
  }
  const longestRainfallWindowHours = thresholds[0][0]
  const intervalMs = point.incrementMinutes * 60_000
  const rainfallMmByTime = new Map<number, number>()
  const dailyAssessments: DailyWarningAssessment[] = []
  const issuesByDay = new Map<number, string>()
  const historyStartMs = window.firstDayStartMs - longestRainfallWindowHours * HOUR_MS
  const history = readDailyMonitoringHistory(readRows, 'raw', [point], historyStartMs, window.endExclusiveMs, signal)
  for await (const { requestStartMs: dayStartMs, historyByPointId } of history) {
    const { samples, issue } = historyByPointId.get(point.pointId)!
    if (issue) issuesByDay.set(dayStartMs, issue)
    if (samples.some(sample => sample.calendarMs % intervalMs !== 0 || !sample.timestampKey.endsWith(':00.0000000'))) {
      issuesByDay.set(dayStartMs, '雨量样本时间未对齐已核定的增量周期')
    }
    if (!issuesByDay.has(dayStartMs)) {
      for (const sample of samples) {
        if (sample.value !== null) rainfallMmByTime.set(sample.calendarMs, sample.value)
      }
    }
    if (dayStartMs >= window.firstDayStartMs) {
      dailyAssessments.push(calculateRainfallWarning(dayStartMs, window, intervalMs, rainfallMmByTime, issuesByDay, thresholds))
    }
    const retainFromMs = Math.floor(dayStartMs / DAY_MS) * DAY_MS + DAY_MS - longestRainfallWindowHours * HOUR_MS
    for (const sampleTimeMs of rainfallMmByTime.keys()) {
      if (sampleTimeMs < retainFromMs) rainfallMmByTime.delete(sampleTimeMs)
    }
    for (const issueDayMs of issuesByDay.keys()) {
      if (issueDayMs < dayStartMs) issuesByDay.delete(issueDayMs)
    }
  }
  if (dailyAssessments.length === 0 || dailyAssessments.at(-1)!.dayStartMs < window.lastDayStartMs) {
    dailyAssessments.push(calculateRainfallWarning(window.lastDayStartMs, window, intervalMs, rainfallMmByTime, issuesByDay, thresholds))
  }
  return dailyAssessments
}

export function calculateRainfallWarning(
  dayStartMs: number, window: MonitoringWindow, intervalMs: number, rainfallMmByTime: ReadonlyMap<number, number>,
  issuesByDay: ReadonlyMap<number, string>, thresholds: DynamicRules['rainfall'],
): DailyWarningAssessment {
  const longestRainfallWindowHours = thresholds[0][0]
  // 计算各结束时刻的连续累计雨量，任何缺测都会终止该窗口。
  const windowAssessments: DailyWarningAssessment[] = []
  const dayEndMs = Math.min(dayStartMs + DAY_MS, window.endExclusiveMs)
  const expectedWindowCount = Math.max(0, Math.floor((dayEndMs - dayStartMs) / intervalMs))
  let coveredWindowCount = 0
  for (let windowEndMs = dayStartMs + intervalMs; windowEndMs <= dayEndMs; windowEndMs += intervalMs) {
    const rainfallMmByHours = new Map<number, number>()
    let accumulatedRainfallMm = 0
    for (let lookbackMs = intervalMs; lookbackMs <= longestRainfallWindowHours * HOUR_MS; lookbackMs += intervalMs) {
      const incrementMm = rainfallMmByTime.get(windowEndMs - lookbackMs)
      if (incrementMm === undefined) break
      accumulatedRainfallMm += incrementMm
      if (thresholds.some(([windowHours]) => lookbackMs === windowHours * HOUR_MS)) rainfallMmByHours.set(lookbackMs / HOUR_MS, accumulatedRainfallMm)
    }
    for (const [index, [windowHours, thresholdMm]] of thresholds.entries()) {
      const rainfallMm = rainfallMmByHours.get(windowHours)
      if (rainfallMm !== undefined && rainfallMm >= thresholdMm) {
        windowAssessments.push({
          dayStartMs, status: 'candidate', level: (index + 1) as Exclude<WarningLevel, 0>,
          calculatedValue: rainfallMm,
          assessmentWindow: formatMonitoringInterval(windowEndMs - windowHours * HOUR_MS, windowEndMs),
          coverageComplete: false, note: `${windowHours}小时降雨量达到${thresholdMm} mm，持续性待确认`,
        })
      }
    }
    if (rainfallMmByHours.has(longestRainfallWindowHours)) {
      coveredWindowCount++
      windowAssessments.push({
        dayStartMs, status: 'rated', allWindowsRated: true, level: 0,
        calculatedValue: rainfallMmByHours.get(longestRainfallWindowHours),
        assessmentWindow: formatMonitoringInterval(windowEndMs - longestRainfallWindowHours * HOUR_MS, windowEndMs),
        coverageComplete: true, note: '',
      })
    }
  }
  const highestWarning = selectHighestSeverityAssessment(windowAssessments) ?? buildMissingDay(dayStartMs, '')
  const coverageComplete = expectedWindowCount > 0 && coveredWindowCount === expectedWindowCount
  const note = [
    highestWarning.note, `${longestRainfallWindowHours}小时窗口覆盖 ${coveredWindowCount}/${expectedWindowCount}`,
    ...new Set(issuesByDay.values()),
  ].filter(Boolean).join('；')
  if (coveredWindowCount < expectedWindowCount && highestWarning.status === 'rated' && highestWarning.level === 0) {
    return { ...buildMissingDay(dayStartMs, note), calculatedValue: highestWarning.calculatedValue, assessmentWindow: highestWarning.assessmentWindow }
  }
  return { ...highestWarning, coverageComplete, note }
}

// 矿井涌水量：将小时均流量（m³/min）换算为小时体积，按整点比较等时长的体积。

async function analyzeInflow(
  readRows: ReadMonitoringRows, point: ResolvedMonitoringPoint, window: MonitoringWindow,
  rules: DynamicRules['inflow'], signal: AbortSignal,
) {
  const inflowM3ByHour = new Map<number, number>()
  const issuesByDay = new Map<number, string>()
  const dailyAssessments: DailyWarningAssessment[] = []
  const requiredHistoryMs = rules.hours * HOUR_MS + rules.baselineDays * DAY_MS
  const historyStartMs = window.firstDayStartMs - requiredHistoryMs
  const history = readDailyMonitoringHistory(readRows, 'hourly', [point], historyStartMs, window.endExclusiveMs, signal)
  for await (const { requestStartMs: dayStartMs, historyByPointId } of history) {
    const { samples, issue } = historyByPointId.get(point.pointId)!
    if (issue) issuesByDay.set(dayStartMs, issue)
    for (const sample of samples) {
      if (sample.value !== null) inflowM3ByHour.set(sample.calendarMs, sample.value * 60)
    }
    if (dayStartMs >= window.firstDayStartMs) {
      const elapsedHours = countElapsedHours(dayStartMs, window)
      dailyAssessments.push(calculateInflowWarning(dayStartMs, elapsedHours, inflowM3ByHour, issuesByDay, rules))
    }
    const retainFromMs = Math.floor(dayStartMs / DAY_MS) * DAY_MS + DAY_MS - requiredHistoryMs
    for (const hourStartMs of inflowM3ByHour.keys()) {
      if (hourStartMs < retainFromMs) inflowM3ByHour.delete(hourStartMs)
    }
    for (const issueDay of issuesByDay.keys()) {
      if (Math.floor(issueDay / DAY_MS) * DAY_MS + DAY_MS <= retainFromMs) issuesByDay.delete(issueDay)
    }
  }
  if (dailyAssessments.length === 0 || dailyAssessments.at(-1)!.dayStartMs < window.lastDayStartMs) {
    const elapsedHours = countElapsedHours(window.lastDayStartMs, window)
    dailyAssessments.push(calculateInflowWarning(window.lastDayStartMs, elapsedHours, inflowM3ByHour, issuesByDay, rules))
  }
  return dailyAssessments
}

export function calculateInflowWarning(
  dayStartMs: number, elapsedHourCount: number, inflowM3ByHour: ReadonlyMap<number, number>, issuesByDay: ReadonlyMap<number, string>,
  { hours, baselineDays, thresholds }: DynamicRules['inflow'],
): DailyWarningAssessment {
  const baselineHours = baselineDays * DAY_MS / HOUR_MS
  const ratedWindows: DailyWarningAssessment[] = []
  let coveredWindowCount = 0
  let hasZeroBaseline = false
  let lastObservation: DailyWarningAssessment | undefined
  for (let i = 1; i <= elapsedHourCount; i++) {
    // 观测窗口和历史基线不重叠；比较相同时长的体积。
    const windowEndMs = dayStartMs + i * HOUR_MS
    const baselineStartMs = windowEndMs - (hours + baselineHours) * HOUR_MS
    const hourlyVolumesM3: number[] = []
    for (let hourStartMs = windowEndMs - HOUR_MS; hourStartMs >= baselineStartMs; hourStartMs -= HOUR_MS) {
      const hourlyInflowM3 = inflowM3ByHour.get(hourStartMs)
      if (hourlyInflowM3 === undefined) break
      hourlyVolumesM3.push(hourlyInflowM3)
    }
    if (hourlyVolumesM3.length < hours) continue
    const observedInflowM3 = hourlyVolumesM3.slice(0, hours).reduce((sum, value) => sum + value, 0)
    if (!Number.isFinite(observedInflowM3)) continue
    const assessmentWindow = formatMonitoringInterval(windowEndMs - hours * HOUR_MS, windowEndMs)
    lastObservation = {
      dayStartMs, calculatedValue: observedInflowM3, assessmentWindow,
      status: 'unavailable', coverageComplete: false, note: '',
    }
    if (hourlyVolumesM3.length !== hours + baselineHours) continue
    const baselineInflowM3 = hourlyVolumesM3.slice(hours).reduce((sum, value) => sum + value, 0) / (baselineHours / hours)
    if (!Number.isFinite(baselineInflowM3)) continue
    coveredWindowCount++
    if (baselineInflowM3 === 0) {
      hasZeroBaseline = true
      lastObservation.baselineValue = baselineInflowM3
      continue
    }
    ratedWindows.push({
      dayStartMs, calculatedValue: observedInflowM3, baselineValue: baselineInflowM3, changeValue: (observedInflowM3 / baselineInflowM3 - 1) * 100,
      status: 'rated', allWindowsRated: true, level: classifyInflowWarning(observedInflowM3, baselineInflowM3, thresholds),
      assessmentWindow, coverageComplete: true, note: '',
    })
  }
  const issue = [...new Set(issuesByDay.values())].join('；')
  const dailyAssessment = selectHighestSeverityAssessment(ratedWindows) ?? lastObservation ?? buildMissingDay(dayStartMs, '')
  dailyAssessment.coverageComplete = elapsedHourCount > 0 && coveredWindowCount === elapsedHourCount
  if (dailyAssessment.status === 'rated') dailyAssessment.allWindowsRated = elapsedHourCount > 0 && ratedWindows.length === elapsedHourCount
  dailyAssessment.note = [
    `可判定整点 ${ratedWindows.length}/${elapsedHourCount}`,
    elapsedHourCount === 0 ? '当日尚无完整小时' : '',
    ratedWindows.length < elapsedHourCount ? `需连续取得本期${hours}小时和此前${baselineDays}天的有效小时数据` : '',
    hasZeroBaseline ? '部分或全部窗口的基线为0，无法计算增幅' : '',
    issue,
  ].filter(Boolean).join('；')
  return dailyAssessment
}

export function classifyInflowWarning(observedInflowM3: number, baselineInflowM3: number, thresholdsPercent: readonly number[]): WarningLevel {
  // 用交叉乘积比较，避免先计算百分比在临界值附近产生舍入误差。
  return thresholdsPercent.filter(percent => observedInflowM3 * 100 >= baselineInflowM3 * (100 + percent)).length as WarningLevel
}

// 矿井排水量：完整历史日按日累计最大值判级；未结束或缺小时只给已跨过的最低等级。

async function analyzeDrainage(
  readRows: ReadMonitoringRows, point: ResolvedMonitoringPoint, window: MonitoringWindow,
  realtime: RealtimeReading, thresholdsM3: readonly number[], signal: AbortSignal,
) {
  const dailyAssessments: DailyWarningAssessment[] = []
  const history = readDailyMonitoringHistory(readRows, 'hourly', [point], window.firstDayStartMs, window.endExclusiveMs, signal)
  for await (const { requestStartMs: dayStartMs, historyByPointId } of history) {
    const { samples, issue } = historyByPointId.get(point.pointId)!
    dailyAssessments.push(calculateDrainageWarning(dayStartMs, samples, issue, window, realtime, thresholdsM3))
  }
  if (dailyAssessments.length === 0 || dailyAssessments.at(-1)!.dayStartMs < window.lastDayStartMs) {
    dailyAssessments.push(buildMissingDay(window.lastDayStartMs, '当日尚无可评估时段'))
  }
  return dailyAssessments
}

export function calculateDrainageWarning(
  dayStartMs: number, samples: readonly MonitoringSample[], issue: string | undefined, window: MonitoringWindow,
  realtime: RealtimeReading, thresholdsM3: readonly number[],
): DailyWarningAssessment {
  // 只使用完整小时统计，当前日另纳入已取得的有效实时累计。
  const completeHours = samples.filter((sample): sample is MonitoringSample & { value: number } =>
    sample.value !== null && sample.calendarMs + HOUR_MS <= window.endExclusiveMs)
  const hourlyMaximaM3 = completeHours.map(sample => sample.value)
  const realtimeCumulativeM3 = formatBeijingDate(dayStartMs) === window.today && realtime.calendarMs !== null &&
    realtime.calendarMs >= dayStartMs && realtime.calendarMs <= window.observedAtMs ? realtime.value : null
  const cumulativeVolumesM3 = realtimeCumulativeM3 === null ? hourlyMaximaM3 : [...hourlyMaximaM3, realtimeCumulativeM3]
  if (!cumulativeVolumesM3.length) {
    return buildMissingDay(dayStartMs, issue ?? '无有效日排水累计值')
  }
  const dailyMaximumM3 = Math.max(...cumulativeVolumesM3)
  const level = classifyDrainageWarning(dailyMaximumM3, thresholdsM3)
  const lastHour = completeHours.at(-1)
  const isRealtimeLagging = realtimeCumulativeM3 !== null && lastHour !== undefined &&
    realtime.calendarMs !== null && realtime.calendarMs < lastHour.calendarMs + HOUR_MS
  const chronologicalVolumesM3 = isRealtimeLagging ? hourlyMaximaM3 : cumulativeVolumesM3
  // 累计回落需要核实复位；只有完整且单调的历史全天可明确评级。
  const isNondecreasing = chronologicalVolumesM3.every((reading, index) => !index || reading >= chronologicalVolumesM3[index - 1])
  const coverageComplete = dayStartMs + DAY_MS <= window.endExclusiveMs && hourlyMaximaM3.length === 24
  const canRateDay = coverageComplete && isNondecreasing
  const decision: WarningDecision = canRateDay ? { status: 'rated', level, allWindowsRated: true }
    : level !== 0 && isNondecreasing && !issue ? { status: 'minimum', level } : { status: 'unavailable' }
  return {
    dayStartMs, calculatedValue: dailyMaximumM3, coverageComplete,
    assessmentWindow: formatMonitoringInterval(dayStartMs, Math.min(dayStartMs + DAY_MS, window.endExclusiveMs)),
    ...decision,
    note: [
      canRateDay ? '全天24个小时统计的累计最大值' : `累计未完成或覆盖不足，有效小时 ${hourlyMaximaM3.length}/24`,
      !isNondecreasing ? '日累计序列出现回落，需核对计数器复位' : '',
      issue,
    ].filter(Boolean).join('；'),
  }
}

export function classifyDrainageWarning(dailyMaximumM3: number, thresholdsM3: readonly number[]): WarningLevel {
  return thresholdsM3.filter(threshold => dailyMaximumM3 > threshold).length as WarningLevel
}

// 长观孔：批量取数，逐孔维护日末标高和基期最高、最低标高。

type DailyBoreholeLevel = { minimumElevationM: number; maximumElevationM: number; lastElevationM: number; lastReadingTime: string }

async function analyzeBoreholeWaterLevel(
  readRows: ReadMonitoringRows, points: ResolvedMonitoringPoint[], window: MonitoringWindow, rules: DynamicRules['borehole'], signal: AbortSignal,
) {
  // 每个观测孔的历史、缺项与评级保存在同一个对象，批量读取时保持各孔独立。
  const assessmentsByPointId = new Map(points.map(point => [point.pointId, {
    waterLevelsByDay: new Map<number, DailyBoreholeLevel>(), issuesByDay: new Map<number, string>(), days: [] as DailyWarningAssessment[],
  }]))
  const baselineMs = rules.baselineDays * DAY_MS
  const history = readDailyMonitoringHistory(readRows, 'raw', points, window.firstDayStartMs - baselineMs, window.endExclusiveMs, signal)
  for await (const { requestStartMs: dayStartMs, historyByPointId } of history) {
    for (const point of points) {
      const { samples, issue } = historyByPointId.get(point.pointId)!
      const { waterLevelsByDay, issuesByDay, days } = assessmentsByPointId.get(point.pointId)!
      // 逐孔取当日最低、最高及最后一次有效水位（m）。
      let dailyWaterLevel: DailyBoreholeLevel | undefined
      for (const { value: elevationM, time } of samples) {
        if (elevationM === null) continue
        dailyWaterLevel = {
          minimumElevationM: Math.min(dailyWaterLevel?.minimumElevationM ?? elevationM, elevationM),
          maximumElevationM: Math.max(dailyWaterLevel?.maximumElevationM ?? elevationM, elevationM),
          lastElevationM: elevationM, lastReadingTime: time,
        }
      }
      if (dailyWaterLevel) waterLevelsByDay.set(dayStartMs, dailyWaterLevel)
      if (issue) issuesByDay.set(dayStartMs, issue)
      if (dayStartMs >= window.firstDayStartMs) days.push(calculateBoreholeWaterLevelWarning(dayStartMs, waterLevelsByDay, issuesByDay, rules))
      waterLevelsByDay.delete(dayStartMs - baselineMs)
      issuesByDay.delete(dayStartMs - baselineMs)
    }
  }
  for (const { waterLevelsByDay, issuesByDay, days } of assessmentsByPointId.values()) {
    if (days.length === 0 || days.at(-1)!.dayStartMs < window.lastDayStartMs) {
      days.push(calculateBoreholeWaterLevelWarning(window.lastDayStartMs, waterLevelsByDay, issuesByDay, rules))
    }
  }
  return assessmentsByPointId
}

export function calculateBoreholeWaterLevelWarning(
  dayStartMs: number, waterLevelsByDay: ReadonlyMap<number, DailyBoreholeLevel>, issuesByDay: ReadonlyMap<number, string>,
  { baselineDays, thresholds }: DynamicRules['borehole'],
): DailyWarningAssessment {
  const currentDay = waterLevelsByDay.get(dayStartMs)
  const previousDay = waterLevelsByDay.get(dayStartMs - DAY_MS)
  const baselineDaysWithReadings = [...waterLevelsByDay]
    .filter(([dateMs]) => dateMs >= dayStartMs - baselineDays * DAY_MS && dateMs < dayStartMs)
    .map(([, waterLevel]) => waterLevel)
  if (!currentDay || !previousDay || baselineDaysWithReadings.length !== baselineDays) {
    const problems = [...new Set(issuesByDay.values())]
    return {
      ...buildMissingDay(dayStartMs, [
        `前${baselineDays}天有效观测 ${baselineDaysWithReadings.length}/${baselineDays} 日`,
        !currentDay ? '当日无有效水位' : '',
        !previousDay ? '前一日无有效水位' : '',
        ...problems,
      ].filter(Boolean).join('；')),
      ...(currentDay ? { calculatedValue: currentDay.lastElevationM, assessmentWindow: currentDay.lastReadingTime } : {}),
    }
  }
  // 水位标高相减时保留九位小数，消除相近大数相减导致的阈值误差。
  const waterLevelDropM = Number((previousDay.lastElevationM - currentDay.lastElevationM).toFixed(9))
  const highestElevationM = Math.max(...baselineDaysWithReadings.map(day => day.maximumElevationM))
  const lowestElevationM = Math.min(...baselineDaysWithReadings.map(day => day.minimumElevationM))
  const baselineWaterLevelRangeM = Number((highestElevationM - lowestElevationM).toFixed(9))
  return {
    dayStartMs, calculatedValue: currentDay.lastElevationM, baselineValue: baselineWaterLevelRangeM, changeValue: waterLevelDropM,
    assessmentWindow: `${previousDay.lastReadingTime} 至 ${currentDay.lastReadingTime}`,
    status: 'rated', allWindowsRated: true, coverageComplete: true,
    level: classifyBoreholeWaterLevelWarning(waterLevelDropM, baselineWaterLevelRangeM, thresholds),
    note: `相邻自然日末值降幅，前${baselineDays}个自然日最大变幅为基线`,
  }
}

export function classifyBoreholeWaterLevelWarning(
  waterLevelDropM: number, baselineWaterLevelRangeM: number, thresholds: DynamicRules['borehole']['thresholds'],
): WarningLevel {
  return thresholds.filter(([multiple, minimumDropM]) =>
    waterLevelDropM >= minimumDropM && waterLevelDropM >= Number((multiple * baselineWaterLevelRangeM).toFixed(9))).length as WarningLevel
}

// 监测数据接入：仅此处处理 DSH 服务、平台响应、测点核验、来源记录及复核。

const MONITORING_APIS = {
  points: { action: 'water-point-definitions', path: '/Monitor/MPoint/GetPointInfo' },
  realtime: { action: 'water-point-realtime', path: '/Monitor/MReal/GetPointRealData2' },
  raw: { action: 'water-raw-history', path: '/Base/Dev_HisRecord/QueryChartData' },
  hourly: { action: 'water-hourly-history', path: '/Base/Dev_HisStaRecord/QueryChartData' },
} as const

export type MonitoringApiRow = Record<string, unknown>
export type MonitoringRequest = {
  domain: 'geology'
  action: string
  path: string
  params: Record<string, string | number | boolean>
}
export type ReadMonitoringRows = (request: MonitoringRequest, signal: AbortSignal) => Promise<MonitoringApiRow[]>

export type MonitoringSample = { calendarMs: number; time: string; timestampKey: string; value: number | null }
type HistoryKind = 'raw' | 'hourly'
type PointHistory = { samples: MonitoringSample[]; issue?: string }

/** 动态服务不可用时，静态分析仍可独立交付。 */
export async function analyzeAuthorizedMonitoring(
  ctx: any, exec: Execution, tool: string, config: DynamicAssessmentConfig, start: string, end: string,
) {
  try {
    const access = createMonitoringAccess(ctx, exec, tool)
    const assessment = await analyzeDynamicWarnings(access.read, config, start, end, exec.signal)
    await access.authorizeSources()
    return { assessment, access }
  } catch {
    exec.signal.throwIfAborted()
    return {
      assessment: buildUnavailableMonitoring('失败', '动态数据服务或来源授权不可用', ['service_unavailable']),
      access: undefined,
    }
  }
}

/** 水害只通过公开服务取数；模型预览永不作为固定分析输入。 */
export function createMonitoringAccess(ctx: any, exec: Execution, tool: string) {
  const service = ctx.coalApplication.services.forPlugin('water-hazard-assessment', tool)
  const requestSources: {
    action: string
    path: string
    params: MonitoringRequest['params']
    complete: boolean
  }[] = []
  const sourceTools = new Set<string>()
  const pointIds = new Set<number>()
  let requestSequence = 0

  const read: ReadMonitoringRows = async (request, signal) => {
    signal.throwIfAborted()
    sourceTools.add(`mcp__control-platform__${request.domain}`)
    const requestSource = { action: request.action, path: request.path, params: request.params, complete: false }
    requestSources.push(requestSource)
    for (const id of String(request.params.pointIds ?? '').split(',').filter(Boolean).map(Number)) pointIds.add(id)
    const response = await service.call('control-platform-access.v1', 1, 'execute', {
      tool: request.domain,
      arguments: { action: request.action, params: request.params },
    }, {
      ...exec,
      signal,
      callId: `${exec.callId}:water-hazard-assessment:${++requestSequence}:execute`,
    })
    signal.throwIfAborted()
    const rows = parseMonitoringRows(request.path, response)
    requestSource.complete = true
    return rows
  }

  async function authorizeSources() {
    await authorizeTool(ctx.shellRuntime, exec, tool)
    for (const sourceTool of sourceTools) await authorizeTool(ctx.shellRuntime, exec, sourceTool)
  }

  function buildSource(period: MonitoringPeriod | undefined) {
    return {
      system: 'control-platform',
      sourceTools: [tool, ...sourceTools],
      apis: [...new Set(requestSources.map(({ path }) => path))],
      data_access: [...new Set(requestSources.map(({ action }) => action))],
      pointIds: [...pointIds],
      requests: requestSources,
      ...(period ? { period } : {}),
    }
  }

  return { read, authorizeSources, buildSource }
}

function readMonitoringApi(
  readRows: ReadMonitoringRows, kind: keyof typeof MONITORING_APIS,
  params: MonitoringRequest['params'], signal: AbortSignal,
) {
  const { action, path } = MONITORING_APIS[kind]
  return readRows({ domain: 'geology', action, path, params }, signal)
}

function buildMonitoringError(path: string, response: MonitoringResponse) {
  let reason = '数据查询失败'
  switch (response.error) {
    case 'upstream_business_error': reason = '业务请求失败'; break
    case 'upstream_http_error':
      if (Number.isInteger(response.status)) reason = `请求失败：HTTP ${response.status}`
      break
    case 'upstream_non_json': reason = '返回的不是有效 JSON'; break
    case 'upstream_unreachable': reason = '网络请求失败'; break
    case 'permission_denied': reason = '查询未获授权'; break
  }
  return new WaterHazardAPIError(`${path} ${reason}`)
}

type MonitoringResponse = {
  error?: unknown
  status?: unknown
  isError?: boolean
  source?: { complete?: boolean }
  truncated?: boolean
  rows?: unknown
}

/** 行数由数据服务核对；水害侧只接收标记完整的行。 */
export function parseMonitoringRows(path: string, response: MonitoringResponse): MonitoringApiRow[] {
  if (response?.error || response?.isError) throw buildMonitoringError(path, response)
  if (response?.source?.complete !== true || response.truncated === true) {
    throw new WaterHazardAPIError(`${path} 数据不完整`)
  }
  const rows = response.rows
  if (!Array.isArray(rows)) {
    throw new WaterHazardAPIError(`${path} 返回的数据列表格式错误`)
  }
  if (rows.some(row => row === null || typeof row !== 'object' || Array.isArray(row))) {
    throw new WaterHazardAPIError(`${path} 返回的对象格式错误`)
  }
  return rows
}

async function readVerifiedMonitoringPoints(
  readRows: ReadMonitoringRows, configuredPoints: ResolvedMonitoringPoint[], observedAtMs: number, signal: AbortSignal,
) {
  const catalogsBySubsystem = new Map<number, MonitoringApiRow[]>()
  const catalogIssuesBySubsystem = new Map<number, string>()
  for (const subSysId of new Set(configuredPoints.map(point => point.subSysId))) {
    try {
      catalogsBySubsystem.set(subSysId, await readMonitoringApi(readRows, 'points', { subSysId }, signal))
    } catch (error) {
      signal.throwIfAborted()
      catalogIssuesBySubsystem.set(subSysId, `测点目录读取失败：${formatMonitoringError(error)}`)
    }
  }
  const verifiedPoints = configuredPoints.filter(point => matchesPointDefinition(point, catalogsBySubsystem.get(point.subSysId) ?? []))
  const verifiedPointIds = new Set(verifiedPoints.map(point => point.pointId))
  let realtimeRows: MonitoringApiRow[] = []
  let realtimeIssue: string | undefined
  if (verifiedPoints.length) {
    try {
      realtimeRows = await readMonitoringApi(readRows, 'realtime', { pointIds: verifiedPoints.map(point => point.pointId).join(',') }, signal)
      if (realtimeRows.some(row => !verifiedPointIds.has(Number(row.PointId)))) {
        realtimeIssue = '实时接口返回了未请求的点号'
        realtimeRows = []
      }
    } catch (error) {
      signal.throwIfAborted()
      realtimeIssue = formatMonitoringError(error)
    }
  }
  const readingsByPointId = new Map<number, RealtimeReading>(configuredPoints.map(point => [point.pointId,
    !verifiedPointIds.has(point.pointId) || realtimeIssue
      ? { value: null, time: null, calendarMs: null, note: catalogIssuesBySubsystem.get(point.subSysId) ?? realtimeIssue ?? '测点绑定未通过目录校验' }
      : parseRealtimeReading(point, realtimeRows, observedAtMs),
  ]))

  return { hasAvailableCatalog: catalogsBySubsystem.size > 0, verifiedPoints, verifiedPointIds, readingsByPointId, catalogIssuesBySubsystem }
}

export function parseRealtimeReading(point: ResolvedMonitoringPoint, rows: readonly MonitoringApiRow[], observedAtMs: number): RealtimeReading {
  const matches = rows.filter(row => matchesPlatformId(row.PointId, point.pointId))
  const empty = { value: null, time: null, calendarMs: null }
  if (!matches.length) return { ...empty, note: '实时接口未返回该点' }
  const [row] = matches
  if (matches.length !== 1 || !matchesSampleIdentity(row, point, true)) {
    return { ...empty, note: '实时数据重复或矿井、子系统、点号、监测类型、单位不符' }
  }
  const value = isMarkedValid(row.ValueValid) ? parsePointReading(row.Value, point) : null
  if (row.ValueTime == null) return { ...empty, note: '无有效实时读数或采集时间' }
  try {
    const { calendarMs, time } = parsePlatformCalendarTime(row.ValueTime)
    if (calendarMs > observedAtMs) return { ...empty, note: '实时读数的采集时间晚于取数截止时间' }
    return {
      value, time, calendarMs,
      note: value === null ? '实时读数无效' : formatBeijingDate(calendarMs) !== formatBeijingDate(observedAtMs) ? '平台最近读数，采集日早于当前日' : '平台最近读数',
    }
  } catch {
    return { ...empty, note: '实时读数的采集时间格式无效' }
  }
}

export async function* readDailyMonitoringHistory(
  readRows: ReadMonitoringRows, kind: HistoryKind, points: readonly ResolvedMonitoringPoint[],
  startMs: number, endExclusiveMs: number, signal: AbortSignal,
) {
  const pointsById = new Map(points.map(point => [point.pointId, point]))
  const pointIds = [...pointsById.keys()]
  if (!pointIds.length) return
  // 基期首日允许从日内开始，后续请求按北京时间零点分隔，右端点不计入本批。
  let requestStartMs = startMs
  while (requestStartMs < endExclusiveMs) {
    const nextDayStartMs = Math.floor(requestStartMs / DAY_MS) * DAY_MS + DAY_MS
    const requestEndMs = Math.min(nextDayStartMs, endExclusiveMs)
    const historyByPointId = new Map<number, PointHistory>(pointIds.map(pointId => [pointId, { samples: [] }]))
    try {
      signal.throwIfAborted()
      const rows = await readMonitoringApi(readRows, kind, {
        pointIds: pointIds.join(','),
        startTime: formatPlatformCalendarTime(requestStartMs),
        endTime: formatPlatformCalendarTime(requestEndMs),
      }, signal)
      for (const row of rows) {
        const pointId = parsePointIdentifier(row.PointId, 'PointId')
        const point = pointsById.get(pointId)
        if (!point) throw new WaterHazardAPIError('历史接口返回了未请求的点号')
        const history = historyByPointId.get(pointId)!
        if (!matchesSampleIdentity(row, point)) {
          history.issue = '历史数据矿井、子系统、点号、监测类型或单位不符'
          continue
        }
        try {
          const time = parsePlatformCalendarTime(kind === 'raw' ? row.ValueTime : row.StaTime)
          if (time.calendarMs < requestStartMs || time.calendarMs >= requestEndMs) throw new WaterHazardAPIError('历史接口返回了请求区间之外的数据')
          if (kind === 'hourly' && !time.timestampKey.endsWith(':00:00.0000000')) throw new WaterHazardAPIError('小时统计时间未对齐整点')
          const rawReading = kind === 'raw' ? row.Value : point.metric === 'drainage' ? row.MaxValue : row.AvgValue
          const isValid = kind === 'raw' ? isMarkedValid(row.ValueValid) : row.ValueValid == null || isMarkedValid(row.ValueValid)
          history.samples.push({ ...time, value: isValid ? parsePointReading(rawReading, point) : null })
        } catch (error) {
          history.issue = error instanceof Error ? error.message : '历史记录时间无效'
        }
      }
      for (const history of historyByPointId.values()) {
        history.samples.sort((a, b) => a.timestampKey.localeCompare(b.timestampKey))
        const uniqueSamples: MonitoringSample[] = []
        for (const sample of history.samples) {
          const previous = uniqueSamples.at(-1)
          if (previous?.timestampKey !== sample.timestampKey) {
            uniqueSamples.push(sample)
          } else if (previous.value !== sample.value) {
            history.issue = '同一时刻存在冲突的历史读数'
            break
          }
        }
        history.samples = history.issue ? [] : uniqueSamples
      }
    } catch (error) {
      signal.throwIfAborted()
      for (const history of historyByPointId.values()) {
        history.issue = formatMonitoringError(error)
        history.samples = []
      }
    }
    yield { requestStartMs, historyByPointId }
    requestStartMs = requestEndMs
  }
}

// 北京时间日历、平台字段、测点身份与物理单位

export const HOUR_MS = 3_600_000
export const DAY_MS = 24 * HOUR_MS
const BEIJING_OFFSET_MS = 8 * HOUR_MS
// 平台使用北京时间日历时间；内部毫秒值以 UTC 编码该日历时间，非 Unix 实际瞬间。
export const formatPlatformCalendarTime = (calendarMs: number) => new Date(calendarMs).toISOString().slice(0, 19).replace('T', ' ')
export const formatBeijingDate = (calendarMs: number) => formatPlatformCalendarTime(calendarMs).slice(0, 10)

export function resolveMonitoringWindow(start = '', end = '', now = Date.now()): MonitoringWindow {
  const observedAtMs = now + BEIJING_OFFSET_MS
  const today = formatBeijingDate(observedAtMs)
  start = start.trim()
  end = end.trim()
  if (Boolean(start) !== Boolean(end)) throw new Error('start_time 和 end_time 必须同时传入')
  const period: MonitoringPeriod = { start: start || today, end: end || today }
  const firstDayStartMs = parseBeijingCalendarDate(period.start)
  const lastDayStartMs = parseBeijingCalendarDate(period.end)
  if (lastDayStartMs < firstDayStartMs) throw new Error('start_time 不能晚于 end_time')
  if (period.end > today) throw new Error('分析日期不能晚于北京时间当天')
  const endExclusiveMs = Math.min(lastDayStartMs + DAY_MS, Math.floor(observedAtMs / 1000) * 1000)
  return { period, firstDayStartMs, lastDayStartMs, endExclusiveMs, observedAtMs, today }
}

const CALENDAR_DATE = /^\d{4}-\d{2}-\d{2}$/

/** 校验真实的 YYYY-MM-DD 日历日期，返回 UTC 毫秒供自然日计算。 */
export function parseBeijingCalendarDate(value: string): number {
  const calendarMs = Date.parse(`${value}T00:00:00Z`)
  if (
    !CALENDAR_DATE.test(value) ||
    value.startsWith('0000-') ||
    !Number.isFinite(calendarMs) ||
    new Date(calendarMs).toISOString().slice(0, 10) !== value
  ) {
    throw new Error(`日期必须为有效 YYYY-MM-DD：${value}`)
  }
  return calendarMs
}

function parsePlatformCalendarTime(value: unknown) {
  const match = typeof value === 'string' && /^(\d{4}-\d{2}-\d{2})[ T]([01]\d|2[0-3]):([0-5]\d):([0-5]\d)(?:\.(\d{1,7}))?$/.exec(value)
  if (!match) throw new WaterHazardAPIError('平台记录时间不是有效的本地日期时间')
  const [, date, hours, minutes, seconds, fraction = ''] = match
  // 毫秒用于时间窗，排序和去重保留平台的七位小数精度。
  const fractionalSeconds = fraction.padEnd(7, '0')
  const calendarMs = parseBeijingCalendarDate(date) + Number(hours) * HOUR_MS +
    Number(minutes) * 60_000 + Number(seconds) * 1000 + Number(fractionalSeconds.slice(0, 3))
  const wholeSeconds = `${date} ${hours}:${minutes}:${seconds}`
  return {
    calendarMs, time: fraction ? `${wholeSeconds}.${fraction}` : wholeSeconds,
    timestampKey: `${wholeSeconds}.${fractionalSeconds}`,
  }
}

const buildMissingDay = (dayStartMs: number, note: string): DailyWarningAssessment => ({
  dayStartMs, status: 'unavailable', coverageComplete: false, note,
})
const listDayStarts = ({ firstDayStartMs, lastDayStartMs }: MonitoringWindow) =>
  Array.from({ length: (lastDayStartMs - firstDayStartMs) / DAY_MS + 1 }, (_, index) => firstDayStartMs + index * DAY_MS)
const countElapsedHours = (dayStartMs: number, { endExclusiveMs }: MonitoringWindow) =>
  Math.max(0, Math.floor((Math.min(dayStartMs + DAY_MS, endExclusiveMs) - dayStartMs) / HOUR_MS))
const formatMonitoringInterval = (startMs: number, endMs: number) =>
  `${formatPlatformCalendarTime(startMs)} 至 ${formatPlatformCalendarTime(endMs)}`

export class WaterHazardAPIError extends Error {
  override name = 'WaterHazardAPIError'
}

function parsePointIdentifier(value: unknown, field: string): number {
  if (typeof value !== 'number' && !(typeof value === 'string' && /^\d+$/.test(value))) {
    throw new WaterHazardAPIError(`缺少合法 ${field}`)
  }
  const identifier = Number(value)
  if (!Number.isSafeInteger(identifier) || identifier < 0) {
    throw new WaterHazardAPIError(`缺少合法 ${field}`)
  }
  if (identifier === 0) {
    throw new WaterHazardAPIError(`${field} 必须为正整数`)
  }
  return identifier
}

/** 接口中的数值允许十进制字符串，拒绝空白、布尔和非有限值。 */
export function parseMonitoringValue(value: unknown): number | null {
  if (
    typeof value !== 'number' &&
    !(typeof value === 'string' && /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(value.trim()))
  ) {
    return null
  }
  const reading = Number(value)
  return Number.isFinite(reading) ? reading : null
}

const normalizeUnit = (value: unknown) => typeof value === 'string' ? value.trim().replace(/m3/g, 'm³') : ''
const isMarkedValid = (value: unknown) => [true, 1, '1', 'true'].includes(value as string | number | boolean)
const matchesPlatformId = (value: unknown, id: number) =>
  value === id || (typeof value === 'string' && /^\d+$/.test(value) && Number(value) === id)

export const formatMonitoringError = (error: unknown) =>
  error instanceof WaterHazardAPIError ? error.message : '平台查询失败'

export function matchesPointDefinition(point: ResolvedMonitoringPoint, entries: readonly MonitoringApiRow[]): boolean {
  const matches = entries.filter(row => matchesPlatformId(row.PointId, point.pointId) ||
    (matchesPlatformId(row.UnitId, point.unitId) && matchesPlatformId(row.SubSysId, point.subSysId) && row.Code === point.code))
  if (matches.length !== 1) return false
  const [row] = matches
  return matchesPlatformId(row.PointId, point.pointId) && row.Code === point.code && row.Name === point.name &&
    matchesPlatformId(row.UnitId, point.unitId) && matchesPlatformId(row.SubSysId, point.subSysId) &&
    matchesPlatformId(row.ValueTypeId, point.valueTypeId) && normalizeUnit(row.Unit) === point.unit &&
    (point.metric !== 'drainage' || isMarkedValid(row.IsSum))
}

function matchesSampleIdentity(row: MonitoringApiRow, point: ResolvedMonitoringPoint, realtime = false) {
  return (row.UnitId == null && !realtime || matchesPlatformId(row.UnitId, point.unitId)) &&
    (row.SubSysId == null && !realtime || matchesPlatformId(row.SubSysId, point.subSysId)) &&
    (row.Code == null || row.Code === point.code) &&
    (row.ValueTypeId == null || matchesPlatformId(row.ValueTypeId, point.valueTypeId)) &&
    (row.Unit == null && !realtime || normalizeUnit(row.Unit) === point.unit)
}

function parsePointReading(raw: unknown, point: ResolvedMonitoringPoint) {
  const value = parseMonitoringValue(raw)
  return value !== null && (point.metric === 'borehole' || value >= 0) ? value : null
}
