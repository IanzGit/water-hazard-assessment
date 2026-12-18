import { ROOF_METRIC_NAMES, ROOF_MONITORING_SITE as site, type MonitoringPointConfig,
  rainfallThresholds, inflowThresholds, drainageThresholds, boreholeThresholds } from './config.ts'
import { DAY, HOUR, clock, dayLabel, monitoringError, resolveRoofPeriod,
  type RealReading, type Sample, type MonitoringWindow, type MonitoringData, type MonitoringPoints, type Period } from './monitoring-data.ts'
import type { Stage, Table } from './assessment-result.ts'

export type WarningLevel = 0 | 1 | 2 | 3 | 4
const WARNING_LEVEL_NAMES = ['正常（无预警）', '蓝色预警（IV级）', '黄色预警（III级）', '橙色预警（II级）', '红色预警（I级）'] as const

type WarningDecision =
  | { status: 'rated'; level: WarningLevel; allWindowsRated: boolean }
  | { status: 'candidate' | 'minimum'; level: Exclude<WarningLevel, 0> }
  | { status: 'unavailable' }

/** 评级性质与观测覆盖独立表达。完整覆盖的雨量仍可能需要确认持续性。 */
export type DailyWarningAssessment = WarningDecision & {
  day: number
  value?: number
  baseline?: number
  change?: number
  window?: string
  coverageComplete: boolean
  note: string
}

const missing = (day: number, note: string): DailyWarningAssessment => ({ day, status: 'unavailable', coverageComplete: false, note })
const daysOf = ({ begin, lastDay }: MonitoringWindow) =>
  Array.from({ length: (lastDay - begin) / DAY + 1 }, (_, index) => begin + index * DAY)
const elapsedHours = (day: number, { until }: MonitoringWindow) =>
  Math.max(0, Math.floor((Math.min(day + DAY, until) - day) / HOUR))
const span = (start: number, end: number) => `${clock(start)} 至 ${clock(end)}`

function fullyRated(reading: DailyWarningAssessment) {
  return reading.status === 'rated' && reading.allWindowsRated
}

/** 同级沿用后一个有计算值的结果；保留原结果的评级性质与覆盖，不把候选/最低等级升级为明确等级。 */
export function selectHighestSeverityAssessment(readings: DailyWarningAssessment[]): DailyWarningAssessment | undefined {
  const severity = (reading: DailyWarningAssessment) => reading.status === 'unavailable' ? -1 : reading.level
  let best: DailyWarningAssessment | undefined
  for (const reading of readings) {
    if (!best || severity(reading) > severity(best) ||
      (severity(reading) === severity(best) && (reading.value !== undefined || best.value === undefined))) best = reading
  }
  return best
}

function levelLabel(reading?: DailyWarningAssessment) {
  if (!reading || reading.status === 'unavailable') return null
  if (reading.status === 'rated') return reading.level === 0 && !reading.allWindowsRated
    ? '可判定窗口正常，覆盖不足' : WARNING_LEVEL_NAMES[reading.level]
  if (reading.status === 'candidate') return `${WARNING_LEVEL_NAMES[reading.level]}（持续性待确认）`
  return `至少${WARNING_LEVEL_NAMES[reading.level]}`
}

export type DynamicStageResult = { stage: Stage; tables: Table[]; period?: Period; ratedCount: number }

export async function analyzeDynamicWarnings(
  monitoring: MonitoringData, workface: string, start: string, end: string, signal: AbortSignal,
  { now = Date.now(), rainfallIncrementMinutes = site.rainfallIncrementMinutes } = {},
): Promise<DynamicStageResult> {
  const stage = '动态指标'
  signal.throwIfAborted()
  const unavailable = (status: Stage['status'], reason: string): DynamicStageResult =>
    ({ stage: { stage, status, reason }, tables: [], ratedCount: 0 })
  if (!site.workfaces.includes(workface)) {
    return unavailable('未执行', `工作面 ${workface} 未配置红柳煤矿全矿动态监测`)
  }
  let window: MonitoringWindow
  try {
    window = resolveRoofPeriod(start, end, now)
  } catch (error) {
    return unavailable('失败', error instanceof Error ? error.message : '动态周期无效')
  }
  let points: MonitoringPoints
  try {
    points = await monitoring.readPoints(window.observedAt, signal)
  } catch (error) {
    signal.throwIfAborted()
    return unavailable('失败', monitoringError(error))
  }
  const matched = new Set(points.matched.map(point => point.pointId))
  const boreholes = analyzeBoreholeHistory(monitoring, points.matched.filter(point => point.metric === 'borehole'), window, signal)
  const results = await Promise.all(site.points.map(async point => {
    const reading = points.readings.get(point.pointId)!
    let days: DailyWarningAssessment[]
    if (!matched.has(point.pointId)) {
      days = daysOf(window).map(day => missing(day, '测点目录缺少匹配的矿井、子系统、点号、编码、名称、类型、单位或累计属性'))
    } else {
      switch (point.metric) {
        case 'rainfall': days = await analyzeRainfallHistory(monitoring, point, window, rainfallIncrementMinutes, signal); break
        case 'inflow': days = await analyzeInflowHistory(monitoring, point, window, signal); break
        case 'drainage': days = await analyzeDrainageHistory(monitoring, point, window, reading, signal); break
        case 'borehole': days = (await boreholes).get(point.pointId)!; break
      }
    }
    return { point, reading, days }
  }))
  signal.throwIfAborted()
  return summarizeMonitoringWarnings(results, window.period)
}

function metricValueUnit(point: MonitoringPointConfig) {
  return point.metric === 'inflow' ? 'm³' : point.unit
}

export function calculateRainfallWarning(day: number, window: MonitoringWindow, step: number, slots: ReadonlyMap<number, number>, issues: ReadonlyMap<number, string>): DailyWarningAssessment {
  const valid: DailyWarningAssessment[] = []
  const end = Math.min(day + DAY, window.until)
  const count = Math.max(0, Math.floor((end - day) / step))
  let covered12h = 0
  for (let stop = day + step; stop <= end; stop += step) {
    const rain = new Map<number, number>()
    let sum = 0
    for (let offset = step; offset <= 12 * HOUR; offset += step) {
      const value = slots.get(stop - offset)
      if (value === undefined) break
      sum += value
      if (offset === 3 * HOUR || offset === 6 * HOUR || offset === 12 * HOUR) rain.set(offset / HOUR, sum)
    }
    for (const [index, [hours, threshold]] of rainfallThresholds.entries()) {
      const value = rain.get(hours)
      if (value !== undefined && value >= threshold) {
        valid.push({
          day, status: 'candidate', level: (index + 1) as Exclude<WarningLevel, 0>, value, window: span(stop - hours * HOUR, stop),
          coverageComplete: false, note: `${hours}小时降雨量达到${threshold} mm，持续性待确认`,
        })
      }
    }
    if (rain.has(12)) {
      covered12h++
      valid.push({ day, status: 'rated', allWindowsRated: true, level: 0, value: rain.get(12), window: span(stop - 12 * HOUR, stop), coverageComplete: true, note: '' })
    }
  }
  const best = selectHighestSeverityAssessment(valid) ?? missing(day, '')
  const coverageComplete = count > 0 && covered12h === count
  const note = [best.note, `12小时窗口覆盖 ${covered12h}/${count}`, ...new Set(issues.values())].filter(Boolean).join('；')
  if (covered12h < count && best.status === 'rated' && best.level === 0) {
    return { ...missing(day, note), value: best.value, window: best.window }
  }
  return { ...best, coverageComplete, note }
}

async function analyzeRainfallHistory(
  monitoring: MonitoringData, point: MonitoringPointConfig, window: MonitoringWindow, incrementMinutes: number | null, signal: AbortSignal,
) {
  if (!incrementMinutes || !Number.isInteger(incrementMinutes) || incrementMinutes < 1 || 60 % incrementMinutes !== 0) {
    return daysOf(window).map(day => missing(day, '降雨点历史采样周期与区间增量口径待现场确认'))
  }
  const step = incrementMinutes * 60_000
  const slots = new Map<number, number>()
  const rated: DailyWarningAssessment[] = []
  const issues = new Map<number, string>()
  for await (const { day, byPoint } of monitoring.readRawHistory([point], window.begin - 12 * HOUR, window.until, signal)) {
    const { samples, issue } = byPoint.get(point.pointId)!
    if (issue) issues.set(day, issue)
    if (samples.some(sample => sample.millis % step !== 0 || !sample.key.endsWith(':00.0000000'))) {
      issues.set(day, '雨量样本时间未对齐已核定的增量周期')
    }
    if (!issues.has(day)) {
      for (const sample of samples) {
        if (sample.value !== null) slots.set(sample.millis, sample.value)
      }
    }
    if (day >= window.begin) rated.push(calculateRainfallWarning(day, window, step, slots, issues))
    const retainFrom = Math.floor(day / DAY) * DAY + 12 * HOUR
    for (const time of slots.keys()) {
      if (time < retainFrom) slots.delete(time)
    }
    for (const date of issues.keys()) {
      if (date < day) issues.delete(date)
    }
  }
  if (rated.length === 0 || rated.at(-1)!.day < window.lastDay) rated.push(calculateRainfallWarning(window.lastDay, window, step, slots, issues))
  return rated
}

export function scoreInflow(volume: number, baseline: number): WarningLevel {
  // 用交叉乘积比较，避免先计算百分比在临界值附近产生舍入误差。
  return inflowThresholds.filter(percent => volume * 100 >= baseline * (100 + percent)).length as WarningLevel
}

export function calculateInflowWarning(day: number, count: number, hourlyVolumesM3: ReadonlyMap<number, number>, issues: ReadonlyMap<number, string>): DailyWarningAssessment {
  const valid: DailyWarningAssessment[] = []
  let coveredWindows = 0
  let zeroBaseline = false
  let observed: DailyWarningAssessment | undefined
  for (let i = 1; i <= count; i++) {
    const stop = day + i * HOUR
    const start = stop - 8 * DAY
    const volumes: number[] = []
    for (let hour = stop - HOUR; hour >= start; hour -= HOUR) {
      const value = hourlyVolumesM3.get(hour)
      if (value === undefined) break
      volumes.push(value)
    }
    if (volumes.length < 24) continue
    const total = volumes.slice(0, 24).reduce((sum, volume) => sum + volume, 0)
    if (!Number.isFinite(total)) continue
    observed = { day, value: total, window: span(stop - DAY, stop), status: 'unavailable', coverageComplete: false, note: '' }
    if (volumes.length !== 8 * 24) continue
    const baseline = volumes.slice(24).reduce((sum, volume) => sum + volume, 0) / 7
    if (!Number.isFinite(baseline)) continue
    coveredWindows++
    if (baseline === 0) {
      zeroBaseline = true
      observed.baseline = baseline
      continue
    }
    valid.push({
      day, value: total, baseline, change: (total / baseline - 1) * 100, status: 'rated', allWindowsRated: true, level: scoreInflow(total, baseline),
      window: span(stop - DAY, stop), coverageComplete: true, note: '',
    })
  }
  const issue = [...new Set([...issues.values()])].join('；')
  const result = selectHighestSeverityAssessment(valid) ?? observed ?? missing(day, '')
  result.coverageComplete = count > 0 && coveredWindows === count
  if (result.status === 'rated') result.allWindowsRated = count > 0 && valid.length === count
  result.note = [
    `可判定整点 ${valid.length}/${count}`,
    count === 0 ? '当日尚无完整小时' : '',
    valid.length < count ? '需连续取得本期24小时和此前7天的有效小时数据' : '',
    zeroBaseline ? '部分或全部窗口的基线为0，无法计算增幅' : '',
    issue,
  ].filter(Boolean).join('；')
  return result
}

// 小时均值以 m³/min 给出，乘 60 后为该小时体积。
async function analyzeInflowHistory(monitoring: MonitoringData, point: MonitoringPointConfig, window: MonitoringWindow, signal: AbortSignal) {
  const hours = new Map<number, number>()
  const issues = new Map<number, string>()
  const rated: DailyWarningAssessment[] = []
  for await (const { day, byPoint } of monitoring.readHourlyHistory([point], window.begin - 8 * DAY, window.until, signal)) {
    const { samples, issue } = byPoint.get(point.pointId)!
    if (issue) issues.set(day, issue)
    for (const sample of samples) {
      if (sample.value !== null) hours.set(sample.millis, sample.value * 60)
    }
    if (day >= window.begin) rated.push(calculateInflowWarning(day, elapsedHours(day, window), hours, issues))
    const used = day - 8 * DAY
    issues.delete(used)
    for (let hour = used; hour < used + DAY; hour += HOUR) hours.delete(hour)
  }
  if (rated.length === 0 || rated.at(-1)!.day < window.lastDay) {
    rated.push(calculateInflowWarning(window.lastDay, elapsedHours(window.lastDay, window), hours, issues))
  }
  return rated
}

export function scoreDrainage(volume: number): WarningLevel {
  return drainageThresholds.filter(threshold => volume > threshold).length as WarningLevel
}

export function calculateDrainageWarning(day: number, samples: readonly Sample[], issue: string | undefined, window: MonitoringWindow, realtime: RealReading): DailyWarningAssessment {
  const hours = samples.filter((sample): sample is Sample & { value: number } => sample.value !== null && sample.millis + HOUR <= window.until)
  const values = hours.map(sample => sample.value)
  const current = dayLabel(day) === window.today && realtime.millis !== null &&
    realtime.millis >= day && realtime.millis <= window.observedAt ? realtime.value : null
  const observations = current === null ? values : [...values, current]
  if (!observations.length) {
    return missing(day, issue ?? '无有效日排水累计值')
  }
  const value = Math.max(...observations)
  const level = scoreDrainage(value)
  const lastHour = hours.at(-1)
  const laggingRealtime = current !== null && lastHour && realtime.millis !== null && realtime.millis < lastHour.millis + HOUR
  const ordered = laggingRealtime ? values : observations
  const monotonic = ordered.every((reading, index) => !index || reading >= ordered[index - 1])
  const coverageComplete = day + DAY <= window.until && values.length === 24
  const complete = coverageComplete && monotonic
  const decision: WarningDecision = complete ? { status: 'rated', level, allWindowsRated: true }
    : level !== 0 && monotonic && !issue ? { status: 'minimum', level } : { status: 'unavailable' }
  return {
    day, value, coverageComplete, window: span(day, Math.min(day + DAY, window.until)),
    ...decision,
    note: [
      complete ? '全天24个小时统计的累计最大值' : `累计未完成或覆盖不足，有效小时 ${values.length}/24`,
      !monotonic ? '日累计序列出现回落，需核对计数器复位' : '',
      issue,
    ].filter(Boolean).join('；'),
  }
}

async function analyzeDrainageHistory(monitoring: MonitoringData, point: MonitoringPointConfig, window: MonitoringWindow, realtime: RealReading, signal: AbortSignal) {
  const rated: DailyWarningAssessment[] = []
  for await (const { day, byPoint } of monitoring.readHourlyHistory([point], window.begin, window.until, signal)) {
    const { samples, issue } = byPoint.get(point.pointId)!
    rated.push(calculateDrainageWarning(day, samples, issue, window, realtime))
  }
  if (rated.length === 0 || rated.at(-1)!.day < window.lastDay) rated.push(missing(window.lastDay, '当日尚无可评估时段'))
  return rated
}

type DailyBoreholeLevel = { min: number; max: number; last: number; time: string }

function summarizeBoreholeDay(samples: readonly Sample[]): DailyBoreholeLevel | undefined {
  let result: DailyBoreholeLevel | undefined
  for (const { value, time } of samples) {
    if (value === null) continue
    result = {
      min: Math.min(result?.min ?? value, value), max: Math.max(result?.max ?? value, value), last: value, time,
    }
  }
  return result
}

export function scoreWaterLevel(drop: number, range: number): WarningLevel {
  return boreholeThresholds.filter(([multiple, minimum]) =>
    drop >= minimum && drop >= Number((multiple * range).toFixed(9))).length as WarningLevel
}

export function calculateBoreholeWaterLevelWarning(day: number, history: ReadonlyMap<number, DailyBoreholeLevel>, issues: ReadonlyMap<number, string>): DailyWarningAssessment {
  const current = history.get(day)
  const previous = history.get(day - DAY)
  const baseline = [...history].filter(([date]) => date >= day - 30 * DAY && date < day).map(([, values]) => values)
  if (!current || !previous || baseline.length !== 30) {
    const problems = [...new Set(issues.values())]
    return {
      ...missing(day, [
        `前30天有效观测 ${baseline.length}/30 日`,
        !current ? '当日无有效水位' : '',
        !previous ? '前一日无有效水位' : '',
        ...problems,
      ].filter(Boolean).join('；')),
      ...(current ? { value: current.last, window: current.time } : {}),
    }
  }
  // 水位标高相减时保留九位小数，消除相近大数相减导致的阈值误差。
  const drop = Number((previous.last - current.last).toFixed(9))
  const range = Number((Math.max(...baseline.map(row => row.max)) - Math.min(...baseline.map(row => row.min))).toFixed(9))
  return {
    day, value: current.last, baseline: range, change: drop, window: `${previous.time} 至 ${current.time}`,
    status: 'rated', allWindowsRated: true, level: scoreWaterLevel(drop, range), coverageComplete: true, note: '相邻自然日末值降幅，前30个自然日最大变幅为基线',
  }
}

async function analyzeBoreholeHistory(monitoring: MonitoringData, points: MonitoringPointConfig[], window: MonitoringWindow, signal: AbortSignal) {
  const histories = new Map(points.map(point => [point.pointId, new Map<number, DailyBoreholeLevel>()]))
  const issues = new Map(points.map(point => [point.pointId, new Map<number, string>()]))
  const ratings = new Map(points.map(point => [point.pointId, [] as DailyWarningAssessment[]]))
  for await (const { day, byPoint } of monitoring.readRawHistory(points, window.begin - 30 * DAY, window.until, signal)) {
    for (const point of points) {
      const id = point.pointId
      const { samples, issue } = byPoint.get(id)!
      const daily = summarizeBoreholeDay(samples)
      if (daily) histories.get(id)!.set(day, daily)
      if (issue) issues.get(id)!.set(day, issue)
      if (day >= window.begin) ratings.get(id)!.push(calculateBoreholeWaterLevelWarning(day, histories.get(id)!, issues.get(id)!))
      histories.get(id)!.delete(day - 30 * DAY)
      issues.get(id)!.delete(day - 30 * DAY)
    }
  }
  for (const [id, rated] of ratings) {
    if (rated.length === 0 || rated.at(-1)!.day < window.lastDay) rated.push(calculateBoreholeWaterLevelWarning(window.lastDay, histories.get(id)!, issues.get(id)!))
  }
  return ratings
}

type MonitoringAssessment = { point: MonitoringPointConfig; reading: RealReading; days: DailyWarningAssessment[] }

function summarizeMonitoringWarnings(results: MonitoringAssessment[], period: Period): DynamicStageResult {
  const stage = '动态指标'
  const ratedCount = results.filter(({ days }) => days.some(day => day.status === 'rated')).length
  const complete = results.every(({ days }) => days.every(fullyRated))
  const hasEvidence = results.some(({ reading, days }) => reading.value !== null || days.some(day => day.value !== undefined))
  const missingPoints = results.filter(({ days }) => days.some(day => !fullyRated(day))).length
  return {
    stage: {
      stage, status: complete ? '成功' : hasEvidence ? '部分完成' : '失败',
      reason: complete ? '动态监测分析已完成' : `${missingPoints}个测点存在缺测、覆盖不足或口径待确认，见动态监测明细`,
    },
    period,
    ratedCount,
    tables: buildDynamicAssessmentTables(results, complete),
  }
}

function buildDynamicAssessmentTables(results: MonitoringAssessment[], complete: boolean): Table[] {
  const detail = (point: MonitoringPointConfig, item?: DailyWarningAssessment) => ({
    时段: item?.window ?? null,
    计算值: item?.value ?? null,
    计算单位: item?.value === undefined ? null : metricValueUnit(point),
    基线值: item?.baseline ?? null,
    变化值: item?.change ?? null,
    变化单位: item?.change === undefined ? null : point.metric === 'inflow' ? '%' : 'm',
    预警等级: levelLabel(item),
    说明: item?.note ?? null,
  })
  const identity = (point: MonitoringPointConfig) => ({
    监测指标: ROOF_METRIC_NAMES[point.metric], 监测点: point.name, 点号: point.pointId,
  })
  const summaryRows = results.map(({ point, reading, days }) => ({
    ...identity(point),
    平台最近读数: reading.value,
    读数单位: point.unit,
    采集时间: reading.time,
    读数状态: reading.note,
    ...detail(point, selectHighestSeverityAssessment(days)),
    完整判定日数: days.filter(fullyRated).length,
    分析日数: days.length,
  }))
  const detailRows = results.flatMap(({ point, days }) => days.map(day => ({
    日期: dayLabel(day.day), ...identity(point), ...detail(point, day), 完整性: fullyRated(day) ? '完整' : '部分或缺测',
  })))
  return [
    { title: '监测动态指标状态表', columns: Object.keys(summaryRows[0]), rows: summaryRows, complete },
    { title: '动态监测逐日明细', columns: Object.keys(detailRows[0]), rows: detailRows, complete },
  ]
}
