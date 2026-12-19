import type { Execution } from '../../../../../shared/plugin-contract.ts'
import { authorizeTool } from '../../../../../shared/runtime/authorization.ts'
import { ROOF_METRIC_NAMES, monitoringApis, WARNING_LEVEL_NAMES, type Stage, type Table } from './config.ts'
import type { BoundPoint, DynamicAssessmentConfig, DynamicRules } from './mine-catalog.ts'

// ============================================================
// 一、动态评估数据类型
// ============================================================

export type ApiRow = Record<string, unknown>
export type Period = { start: string; end: string }

export type WaterHazardReadRequest = {
  domain: 'geology'
  action: string
  path: string
  params: Record<string, string | number | boolean>
}
export type WaterHazardRead = (request: WaterHazardReadRequest, signal: AbortSignal) => Promise<ApiRow[]>

export type MonitoringWindow = { period: Period; begin: number; lastDay: number; until: number; observedAt: number; today: string }

export type RealReading = { value: number | null; time: string | null; millis: number | null; note: string }

export type Sample = { millis: number; time: string; key: string; value: number | null }
type HistoryKind = 'raw' | 'hourly'
type HistoryData = { samples: Sample[]; issue?: string }

export type WarningLevel = 0 | 1 | 2 | 3 | 4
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

type DailyBoreholeLevel = { min: number; max: number; last: number; time: string }

export type MonitoringAssessment = { point: BoundPoint; reading: RealReading; days: DailyWarningAssessment[] }

export type DynamicAssessmentResult = {
  stage: Stage
  tables: Table[]
  period?: Period
  ratedCount: number
  // 供后续综合判据直接使用逐点、逐日评级及覆盖状态。
  assessments: MonitoringAssessment[]
}

// ============================================================
// 二、管控平台数据访问与来源授权
// ============================================================

/** 只使用稳定错误码，不透传上游 SQL、异常文本或凭据。 */
function waterHazardDataError(path: string, result: any) {
  const reason = result?.error === 'upstream_business_error'
    ? '业务请求失败'
    : result?.error === 'upstream_http_error' && Number.isInteger(result?.status)
      ? `请求失败：HTTP ${result.status}`
      : result?.error === 'upstream_non_json'
        ? '返回的不是有效 JSON'
        : result?.error === 'upstream_unreachable'
          ? '网络请求失败'
          : result?.error === 'permission_denied'
            ? '查询未获授权'
            : '数据查询失败'
  return new WaterHazardAPIError(`${path} ${reason}`)
}

/** 行数由数据服务核对；水害侧只接收标记完整的行。 */
export function readWaterHazardRows(path: string, result: any): ApiRow[] {
  if (result?.error || result?.isError) throw waterHazardDataError(path, result)
  if (result?.source?.complete !== true || result.truncated === true) {
    throw new WaterHazardAPIError(`${path} 数据不完整`)
  }
  const rows = result.rows
  if (!Array.isArray(rows)) {
    throw new WaterHazardAPIError(`${path} 返回的数据列表格式错误`)
  }
  if (rows.some(row => row === null || typeof row !== 'object' || Array.isArray(row))) {
    throw new WaterHazardAPIError(`${path} 返回的对象格式错误`)
  }
  return rows
}

/** 水害只通过公开服务取数；模型预览永不作为固定分析输入。 */
export function createDataAccessReader(ctx: any, exec: Execution, tool: string) {
  const service = ctx.coalApplication.services.forPlugin('water-hazard-assessment', tool)
  const sources: {
    action: string
    path: string
    params: WaterHazardReadRequest['params']
    complete: boolean
  }[] = []
  const sourceTools = new Set<string>()
  const pointIds = new Set<number>()
  let sequence = 0

  const read: WaterHazardRead = async (request, signal) => {
    signal.throwIfAborted()
    sourceTools.add(`mcp__control-platform__${request.domain}`)
    const source = { action: request.action, path: request.path, params: request.params, complete: false }
    sources.push(source)
    for (const id of String(request.params.pointIds ?? '').split(',').filter(Boolean).map(Number)) pointIds.add(id)
    const result = await service.call('control-platform-access.v1', 1, 'execute', {
      tool: request.domain,
      arguments: { action: request.action, params: request.params },
    }, {
      ...exec,
      signal,
      callId: `${exec.callId}:water-hazard-assessment:${++sequence}:execute`,
    })
    signal.throwIfAborted()
    const rows = readWaterHazardRows(request.path, result)
    source.complete = true
    return rows
  }

  async function authorize() {
    await authorizeTool(ctx.shellRuntime, exec, tool)
    for (const sourceTool of sourceTools) await authorizeTool(ctx.shellRuntime, exec, sourceTool)
  }

  function source(period: Period | undefined) {
    return {
      system: 'control-platform',
      sourceTools: [tool, ...sourceTools],
      apis: [...new Set(sources.map(({ path }) => path))],
      data_access: [...new Set(sources.map(({ action }) => action))],
      pointIds: [...pointIds],
      requests: sources,
      ...(period ? { period } : {}),
    }
  }

  return { read, authorize, source }
}

function readMonitoringApi(
  readData: WaterHazardRead, kind: keyof typeof monitoringApis,
  params: WaterHazardReadRequest['params'], signal: AbortSignal,
) {
  const { action, path } = monitoringApis[kind]
  return readData({ domain: 'geology', action, path, params }, signal)
}

export async function* readDailyMonitoringHistory(
  readData: WaterHazardRead, kind: HistoryKind, points: readonly BoundPoint[], begin: number, end: number, signal: AbortSignal,
) {
  const bindings = new Map(points.map(point => [point.pointId, point]))
  const ids = [...bindings.keys()]
  for (let day = begin; ids.length && day < end; day = Math.floor(day / DAY) * DAY + DAY) {
    const stop = Math.min(Math.floor(day / DAY) * DAY + DAY, end)
    const byPoint = new Map<number, HistoryData>(ids.map(id => [id, { samples: [] }]))
    try {
      signal.throwIfAborted()
      const rows = await readMonitoringApi(
        readData, kind, { pointIds: ids.join(','), startTime: clock(day), endTime: clock(stop) }, signal,
      )
      for (const row of rows) {
        const id = parsePointIdentifier(row.PointId, 'PointId')
        const binding = bindings.get(id)
        if (!binding) throw new WaterHazardAPIError('历史接口返回了未请求的点号')
        const entry = byPoint.get(id)!
        if (!matchesSample(row, binding)) {
          entry.issue = '历史数据矿井、子系统、点号、监测类型或单位不符'
          continue
        }
        try {
          const time = parsedTime(kind === 'raw' ? row.ValueTime : row.StaTime)
          if (time.millis < day || time.millis >= stop) throw new WaterHazardAPIError('历史接口返回了请求区间之外的数据')
          if (kind === 'hourly' && !time.key.endsWith(':00:00.0000000')) throw new WaterHazardAPIError('小时统计时间未对齐整点')
          const raw = kind === 'raw' ? row.Value : binding.metric === 'drainage' ? row.MaxValue : row.AvgValue
          const valid = kind === 'raw' ? markedValid(row.ValueValid) : row.ValueValid == null || markedValid(row.ValueValid)
          entry.samples.push({ ...time, value: valid ? valueOf(raw, binding) : null })
        } catch (error) {
          entry.issue = error instanceof Error ? error.message : '历史记录时间无效'
        }
      }
      for (const entry of byPoint.values()) {
        entry.samples.sort((a, b) => a.key.localeCompare(b.key))
        if (entry.samples.some((item, index, values) => index > 0 && values[index - 1].key === item.key && values[index - 1].value !== item.value)) {
          entry.issue = '同一时刻存在冲突的历史读数'
        }
        entry.samples = entry.issue ? [] : entry.samples.filter((item, index, values) => index === 0 || values[index - 1].key !== item.key)
      }
    } catch (error) {
      signal.throwIfAborted()
      for (const entry of byPoint.values()) {
        entry.issue = monitoringError(error)
        entry.samples = []
      }
    }
    yield { day, byPoint }
  }
}

// ============================================================
// 三、监测数据校验及时间处理
// ============================================================

// 数据访问共用的字段校验
const CALENDAR_DATE = /^\d{4}-\d{2}-\d{2}$/

/** 校验真实的 YYYY-MM-DD 日历日期，返回 UTC 毫秒供自然日计算。 */
export function dateValue(value: string): number {
  const millis = Date.parse(`${value}T00:00:00Z`)
  if (
    !CALENDAR_DATE.test(value) ||
    value.startsWith('0000-') ||
    !Number.isFinite(millis) ||
    new Date(millis).toISOString().slice(0, 10) !== value
  ) {
    throw new Error(`日期必须为有效 YYYY-MM-DD：${value}`)
  }
  return millis
}

export class WaterHazardAPIError extends Error {
  override name = 'WaterHazardAPIError'
}

function parsePointIdentifier(value: unknown, field: string): number {
  if (typeof value !== 'number' && !(typeof value === 'string' && /^\d+$/.test(value))) {
    throw new WaterHazardAPIError(`缺少合法 ${field}`)
  }
  const result = Number(value)
  if (!Number.isSafeInteger(result) || result < 0) {
    throw new WaterHazardAPIError(`缺少合法 ${field}`)
  }
  if (result === 0) {
    throw new WaterHazardAPIError(`${field} 必须为正整数`)
  }
  return result
}

/** 接口中的数值允许十进制字符串，拒绝空白、布尔和非有限值。 */
export function parseMonitoringValue(value: unknown): number | null {
  if (
    typeof value !== 'number' &&
    !(typeof value === 'string' && /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(value.trim()))
  ) {
    return null
  }
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

export const HOUR = 3_600_000
export const DAY = 24 * HOUR
const BEIJING_OFFSET = 8 * HOUR
// 平台使用北京时间日历时间；内部毫秒值以 UTC 编码该日历时间，非 Unix 实际瞬间。
export const clock = (millis: number) => new Date(millis).toISOString().slice(0, 19).replace('T', ' ')
export const formatBeijingDate = (millis: number) => clock(millis).slice(0, 10)

export function resolveRoofPeriod(start = '', end = '', now = Date.now()): MonitoringWindow {
  const observedAt = now + BEIJING_OFFSET
  const today = formatBeijingDate(observedAt)
  start = start.trim()
  end = end.trim()
  if (Boolean(start) !== Boolean(end)) throw new Error('start_time 和 end_time 必须同时传入')
  const period: Period = { start: start || today, end: end || today }
  const begin = dateValue(period.start)
  const lastDay = dateValue(period.end)
  if (lastDay < begin) throw new Error('start_time 不能晚于 end_time')
  if (period.end > today) throw new Error('分析日期不能晚于北京时间当天')
  const until = Math.min(lastDay + DAY, Math.floor(observedAt / 1000) * 1000)
  return { period, begin, lastDay, until, observedAt, today }
}

function parsedTime(value: unknown) {
  const match = typeof value === 'string' && /^(\d{4}-\d{2}-\d{2})[ T]([01]\d|2[0-3]):([0-5]\d):([0-5]\d)(?:\.(\d{1,7}))?$/.exec(value)
  if (!match) throw new WaterHazardAPIError('平台记录时间不是有效的本地日期时间')
  const [, date, hours, minutes, seconds, fraction = ''] = match
  const stamp = fraction.padEnd(7, '0')
  const millis = dateValue(date) + Number(hours) * HOUR + Number(minutes) * 60_000 + Number(seconds) * 1000 + Number(stamp.slice(0, 3))
  return { millis, time: `${date} ${hours}:${minutes}:${seconds}${fraction ? '.' + fraction : ''}`, key: `${date} ${hours}:${minutes}:${seconds}.${stamp}` }
}

const normalUnit = (value: unknown) => typeof value === 'string' ? value.trim().replace(/m3/g, 'm³') : ''
const markedValid = (value: unknown) => [true, 1, '1', 'true'].includes(value as string | number | boolean)
const sameId = (value: unknown, id: number) =>
  value === id || (typeof value === 'string' && /^\d+$/.test(value) && Number(value) === id)

export const monitoringError = (error: unknown) =>
  error instanceof WaterHazardAPIError ? error.message : '平台查询失败'

export function matchPoint(binding: BoundPoint, entries: readonly ApiRow[]): boolean {
  const matches = entries.filter(row => sameId(row.PointId, binding.pointId) ||
    (sameId(row.UnitId, binding.unitId) && sameId(row.SubSysId, binding.subSysId) && row.Code === binding.code))
  if (matches.length !== 1) return false
  const [row] = matches
  return sameId(row.PointId, binding.pointId) && row.Code === binding.code && row.Name === binding.name &&
    sameId(row.UnitId, binding.unitId) && sameId(row.SubSysId, binding.subSysId) &&
    sameId(row.ValueTypeId, binding.valueTypeId) && normalUnit(row.Unit) === binding.unit &&
    (binding.metric !== 'drainage' || markedValid(row.IsSum))
}

function matchesSample(row: ApiRow, point: BoundPoint, realtime = false) {
  return (row.UnitId == null && !realtime || sameId(row.UnitId, point.unitId)) &&
    (row.SubSysId == null && !realtime || sameId(row.SubSysId, point.subSysId)) &&
    (row.Code == null || row.Code === point.code) &&
    (row.ValueTypeId == null || sameId(row.ValueTypeId, point.valueTypeId)) &&
    (row.Unit == null && !realtime || normalUnit(row.Unit) === point.unit)
}

function valueOf(raw: unknown, point: BoundPoint) {
  const value = parseMonitoringValue(raw)
  return value !== null && (point.metric === 'borehole' || value >= 0) ? value : null
}

export function realtimeReading(point: BoundPoint, rows: readonly ApiRow[], observedAt: number): RealReading {
  const matches = rows.filter(row => sameId(row.PointId, point.pointId))
  const empty = { value: null, time: null, millis: null }
  if (!matches.length) return { ...empty, note: '实时接口未返回该点' }
  const [row] = matches
  if (matches.length !== 1 || !matchesSample(row, point, true)) {
    return { ...empty, note: '实时数据重复或矿井、子系统、点号、监测类型、单位不符' }
  }
  const value = markedValid(row.ValueValid) ? valueOf(row.Value, point) : null
  if (row.ValueTime == null) return { ...empty, note: '无有效实时读数或采集时间' }
  try {
    const { millis, time } = parsedTime(row.ValueTime)
    if (millis > observedAt) return { ...empty, note: '实时读数的采集时间晚于取数截止时间' }
    return {
      value, time, millis,
      note: value === null ? '实时读数无效' : formatBeijingDate(millis) !== formatBeijingDate(observedAt) ? '平台最近读数，采集日早于当前日' : '平台最近读数',
    }
  } catch {
    return { ...empty, note: '实时读数的采集时间格式无效' }
  }
}

const missing = (day: number, note: string): DailyWarningAssessment => ({ day, status: 'unavailable', coverageComplete: false, note })
const daysOf = ({ begin, lastDay }: MonitoringWindow) =>
  Array.from({ length: (lastDay - begin) / DAY + 1 }, (_, index) => begin + index * DAY)
const elapsedHours = (day: number, { until }: MonitoringWindow) =>
  Math.max(0, Math.floor((Math.min(day + DAY, until) - day) / HOUR))
const span = (start: number, end: number) => `${clock(start)} 至 ${clock(end)}`

function hasCompleteWarningAssessment(reading: DailyWarningAssessment) {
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

// ============================================================
// 四、降雨量异常检测
// ============================================================

export function calculateRainfallWarning(
  day: number, window: MonitoringWindow, step: number, slots: ReadonlyMap<number, number>,
  issues: ReadonlyMap<number, string>, thresholds: DynamicRules['rainfall'],
): DailyWarningAssessment {
  const longestRainfallWindowHours = thresholds[0][0]
  // 计算各结束时刻的连续累计雨量，任何缺测都会终止该窗口。
  const valid: DailyWarningAssessment[] = []
  const end = Math.min(day + DAY, window.until)
  const count = Math.max(0, Math.floor((end - day) / step))
  let coveredWindows = 0
  for (let stop = day + step; stop <= end; stop += step) {
    const rain = new Map<number, number>()
    let sum = 0
    for (let offset = step; offset <= longestRainfallWindowHours * HOUR; offset += step) {
      const value = slots.get(stop - offset)
      if (value === undefined) break
      sum += value
      if (thresholds.some(([hours]) => offset === hours * HOUR)) rain.set(offset / HOUR, sum)
    }
    for (const [index, [hours, threshold]] of thresholds.entries()) {
      const value = rain.get(hours)
      if (value !== undefined && value >= threshold) {
        valid.push({
          day, status: 'candidate', level: (index + 1) as Exclude<WarningLevel, 0>, value, window: span(stop - hours * HOUR, stop),
          coverageComplete: false, note: `${hours}小时降雨量达到${threshold} mm，持续性待确认`,
        })
      }
    }
    if (rain.has(longestRainfallWindowHours)) {
      coveredWindows++
      valid.push({ day, status: 'rated', allWindowsRated: true, level: 0, value: rain.get(longestRainfallWindowHours), window: span(stop - longestRainfallWindowHours * HOUR, stop), coverageComplete: true, note: '' })
    }
  }
  const best = selectHighestSeverityAssessment(valid) ?? missing(day, '')
  const coverageComplete = count > 0 && coveredWindows === count
  const note = [best.note, `${longestRainfallWindowHours}小时窗口覆盖 ${coveredWindows}/${count}`, ...new Set(issues.values())].filter(Boolean).join('；')
  if (coveredWindows < count && best.status === 'rated' && best.level === 0) {
    return { ...missing(day, note), value: best.value, window: best.window }
  }
  return { ...best, coverageComplete, note }
}

async function analyzeRainfall(
  readData: WaterHazardRead, point: Extract<BoundPoint, { metric: 'rainfall' }>,
  window: MonitoringWindow, thresholds: DynamicRules['rainfall'], signal: AbortSignal,
) {
  // -------------------- 步骤 1：确认增量采样周期 --------------------
  if (point.incrementMinutes === null) {
    return daysOf(window).map(day => missing(day, '降雨点历史采样周期与区间增量口径待现场确认'))
  }
  const longestRainfallWindowHours = thresholds[0][0]
  const step = point.incrementMinutes * 60_000
  const slots = new Map<number, number>()
  const rated: DailyWarningAssessment[] = []
  const issues = new Map<number, string>()
  // -------------------- 步骤 2：逐日读取历史雨量并校验采样对齐 --------------------
  for await (const { day, byPoint } of readDailyMonitoringHistory(readData, 'raw', [point], window.begin - longestRainfallWindowHours * HOUR, window.until, signal)) {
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
    // -------------------- 步骤 3：计算滚动雨量、候选等级和覆盖 --------------------
    if (day >= window.begin) rated.push(calculateRainfallWarning(day, window, step, slots, issues, thresholds))
    const retainFrom = Math.floor(day / DAY) * DAY + DAY - longestRainfallWindowHours * HOUR
    for (const time of slots.keys()) {
      if (time < retainFrom) slots.delete(time)
    }
    for (const date of issues.keys()) {
      if (date < day) issues.delete(date)
    }
  }
  if (rated.length === 0 || rated.at(-1)!.day < window.lastDay) {
    rated.push(calculateRainfallWarning(window.lastDay, window, step, slots, issues, thresholds))
  }
  return rated
}

// ============================================================
// 五、涌水量异常检测
// ============================================================

export function scoreInflow(observedVolumeM3: number, baselineVolumeM3: number, thresholds: readonly number[]): WarningLevel {
  // 用交叉乘积比较，避免先计算百分比在临界值附近产生舍入误差。
  return thresholds.filter(percent => observedVolumeM3 * 100 >= baselineVolumeM3 * (100 + percent)).length as WarningLevel
}

export function calculateInflowWarning(
  day: number, count: number, hourlyVolumesM3: ReadonlyMap<number, number>, issues: ReadonlyMap<number, string>,
  { hours, baselineDays, thresholds }: DynamicRules['inflow'],
): DailyWarningAssessment {
  const baselineHours = baselineDays * DAY / HOUR
  const valid: DailyWarningAssessment[] = []
  let coveredWindows = 0
  let zeroBaseline = false
  let observed: DailyWarningAssessment | undefined
  for (let i = 1; i <= count; i++) {
    // 观测窗口和历史基线不重叠；比较相同时长的体积。
    const stop = day + i * HOUR
    const start = stop - (hours + baselineHours) * HOUR
    const volumes: number[] = []
    for (let hour = stop - HOUR; hour >= start; hour -= HOUR) {
      const value = hourlyVolumesM3.get(hour)
      if (value === undefined) break
      volumes.push(value)
    }
    if (volumes.length < hours) continue
    const volume = volumes.slice(0, hours).reduce((sum, value) => sum + value, 0)
    if (!Number.isFinite(volume)) continue
    observed = { day, value: volume, window: span(stop - hours * HOUR, stop), status: 'unavailable', coverageComplete: false, note: '' }
    if (volumes.length !== hours + baselineHours) continue
    const baseline = volumes.slice(hours).reduce((sum, value) => sum + value, 0) / (baselineHours / hours)
    if (!Number.isFinite(baseline)) continue
    coveredWindows++
    if (baseline === 0) {
      zeroBaseline = true
      observed.baseline = baseline
      continue
    }
    valid.push({
      day, value: volume, baseline, change: (volume / baseline - 1) * 100,
      status: 'rated', allWindowsRated: true, level: scoreInflow(volume, baseline, thresholds),
      window: span(stop - hours * HOUR, stop), coverageComplete: true, note: '',
    })
  }
  const issue = [...new Set([...issues.values()])].join('；')
  const result = selectHighestSeverityAssessment(valid) ?? observed ?? missing(day, '')
  result.coverageComplete = count > 0 && coveredWindows === count
  if (result.status === 'rated') result.allWindowsRated = count > 0 && valid.length === count
  result.note = [
    `可判定整点 ${valid.length}/${count}`,
    count === 0 ? '当日尚无完整小时' : '',
    valid.length < count ? `需连续取得本期${hours}小时和此前${baselineDays}天的有效小时数据` : '',
    zeroBaseline ? '部分或全部窗口的基线为0，无法计算增幅' : '',
    issue,
  ].filter(Boolean).join('；')
  return result
}

// 小时均值以 m³/min 给出，乘 60 后为该小时体积。
async function analyzeInflow(readData: WaterHazardRead, point: BoundPoint, window: MonitoringWindow, rules: DynamicRules['inflow'], signal: AbortSignal) {
  const hourlyVolumesM3 = new Map<number, number>()
  const issues = new Map<number, string>()
  const rated: DailyWarningAssessment[] = []
  const requiredHistoryMs = rules.hours * HOUR + rules.baselineDays * DAY
  // -------------------- 步骤 1：获取小时统计并换算涌水体积（m³） --------------------
  for await (const { day, byPoint } of readDailyMonitoringHistory(readData, 'hourly', [point], window.begin - requiredHistoryMs, window.until, signal)) {
    const { samples, issue } = byPoint.get(point.pointId)!
    if (issue) issues.set(day, issue)
    for (const sample of samples) {
      if (sample.value !== null) hourlyVolumesM3.set(sample.millis, sample.value * 60)
    }
    // -------------------- 步骤 2：计算24小时涌水量、此前7天基线与增幅等级 --------------------
    if (day >= window.begin) rated.push(calculateInflowWarning(day, elapsedHours(day, window), hourlyVolumesM3, issues, rules))
    const retainFrom = Math.floor(day / DAY) * DAY + DAY - requiredHistoryMs
    for (const hour of hourlyVolumesM3.keys()) {
      if (hour < retainFrom) hourlyVolumesM3.delete(hour)
    }
    for (const issueDay of issues.keys()) {
      if (Math.floor(issueDay / DAY) * DAY + DAY <= retainFrom) issues.delete(issueDay)
    }
  }
  if (rated.length === 0 || rated.at(-1)!.day < window.lastDay) {
    rated.push(calculateInflowWarning(window.lastDay, elapsedHours(window.lastDay, window), hourlyVolumesM3, issues, rules))
  }
  return rated
}

// ============================================================
// 六、排水量异常检测
// ============================================================

export function scoreDrainage(dailyVolumeM3: number, thresholds: readonly number[]): WarningLevel {
  return thresholds.filter(threshold => dailyVolumeM3 > threshold).length as WarningLevel
}

export function calculateDrainageWarning(
  day: number, samples: readonly Sample[], issue: string | undefined, window: MonitoringWindow,
  realtime: RealReading, thresholds: readonly number[],
): DailyWarningAssessment {
  // 只使用完整小时统计，当前日另纳入已取得的有效实时累计。
  const hours = samples.filter((sample): sample is Sample & { value: number } => sample.value !== null && sample.millis + HOUR <= window.until)
  const values = hours.map(sample => sample.value)
  const current = formatBeijingDate(day) === window.today && realtime.millis !== null &&
    realtime.millis >= day && realtime.millis <= window.observedAt ? realtime.value : null
  const observations = current === null ? values : [...values, current]
  if (!observations.length) {
    return missing(day, issue ?? '无有效日排水累计值')
  }
  const value = Math.max(...observations)
  const level = scoreDrainage(value, thresholds)
  const lastHour = hours.at(-1)
  const laggingRealtime = current !== null && lastHour && realtime.millis !== null && realtime.millis < lastHour.millis + HOUR
  const ordered = laggingRealtime ? values : observations
  // 累计回落需要核实复位；只有完整且单调的历史全天可明确评级。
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

async function analyzeDrainage(
  readData: WaterHazardRead, point: BoundPoint, window: MonitoringWindow, realtime: RealReading, thresholds: readonly number[], signal: AbortSignal,
) {
  const rated: DailyWarningAssessment[] = []
  // -------------------- 步骤 1：读取小时累计最大值 --------------------
  for await (const { day, byPoint } of readDailyMonitoringHistory(readData, 'hourly', [point], window.begin, window.until, signal)) {
    const { samples, issue } = byPoint.get(point.pointId)!
    // -------------------- 步骤 2：结合实时值检查累计序列并判定日等级 --------------------
    rated.push(calculateDrainageWarning(day, samples, issue, window, realtime, thresholds))
  }
  if (rated.length === 0 || rated.at(-1)!.day < window.lastDay) rated.push(missing(window.lastDay, '当日尚无可评估时段'))
  return rated
}

// ============================================================
// 七、长观孔水位异常检测
// ============================================================

export function scoreWaterLevel(dropM: number, baselineRangeM: number, thresholds: DynamicRules['borehole']['thresholds']): WarningLevel {
  return thresholds.filter(([multiple, minimum]) =>
    dropM >= minimum && dropM >= Number((multiple * baselineRangeM).toFixed(9))).length as WarningLevel
}

export function calculateBoreholeWaterLevelWarning(
  day: number, history: ReadonlyMap<number, DailyBoreholeLevel>, issues: ReadonlyMap<number, string>,
  { baselineDays, thresholds }: DynamicRules['borehole'],
): DailyWarningAssessment {
  const current = history.get(day)
  const previous = history.get(day - DAY)
  const baseline = [...history].filter(([date]) => date >= day - baselineDays * DAY && date < day).map(([, values]) => values)
  if (!current || !previous || baseline.length !== baselineDays) {
    const problems = [...new Set(issues.values())]
    return {
      ...missing(day, [
        `前${baselineDays}天有效观测 ${baseline.length}/${baselineDays} 日`,
        !current ? '当日无有效水位' : '',
        !previous ? '前一日无有效水位' : '',
        ...problems,
      ].filter(Boolean).join('；')),
      ...(current ? { value: current.last, window: current.time } : {}),
    }
  }
  // 水位标高相减时保留九位小数，消除相近大数相减导致的阈值误差。
  const dropM = Number((previous.last - current.last).toFixed(9))
  const baselineRangeM = Number((Math.max(...baseline.map(row => row.max)) - Math.min(...baseline.map(row => row.min))).toFixed(9))
  return {
    day, value: current.last, baseline: baselineRangeM, change: dropM, window: `${previous.time} 至 ${current.time}`,
    status: 'rated', allWindowsRated: true, level: scoreWaterLevel(dropM, baselineRangeM, thresholds), coverageComplete: true,
    note: `相邻自然日末值降幅，前${baselineDays}个自然日最大变幅为基线`,
  }
}

async function analyzeBoreholeWaterLevel(
  readData: WaterHazardRead, points: BoundPoint[], window: MonitoringWindow, rules: DynamicRules['borehole'], signal: AbortSignal,
) {
  // 每个观测孔的历史、缺项与评级保存在同一个对象，批量读取时保持各孔独立。
  const assessments = new Map(points.map(point => [point.pointId, {
    history: new Map<number, DailyBoreholeLevel>(), issues: new Map<number, string>(), days: [] as DailyWarningAssessment[],
  }]))
  // -------------------- 步骤 1：批量读取全体已核验长观孔历史 --------------------
  const baselineMs = rules.baselineDays * DAY
  for await (const { day, byPoint } of readDailyMonitoringHistory(readData, 'raw', points, window.begin - baselineMs, window.until, signal)) {
    for (const point of points) {
      const { samples, issue } = byPoint.get(point.pointId)!
      const { history, issues, days } = assessments.get(point.pointId)!
      // 逐孔取当日最低、最高及最后一次有效水位（m）。
      let daily: DailyBoreholeLevel | undefined
      for (const { value, time } of samples) {
        if (value === null) continue
        daily = {
          min: Math.min(daily?.min ?? value, value), max: Math.max(daily?.max ?? value, value), last: value, time,
        }
      }
      if (daily) history.set(day, daily)
      if (issue) issues.set(day, issue)
      // -------------------- 步骤 2：逐孔比较相邻日末值与前30日基线 --------------------
      if (day >= window.begin) days.push(calculateBoreholeWaterLevelWarning(day, history, issues, rules))
      history.delete(day - baselineMs)
      issues.delete(day - baselineMs)
    }
  }
  for (const { history, issues, days } of assessments.values()) {
    if (days.length === 0 || days.at(-1)!.day < window.lastDay) {
      days.push(calculateBoreholeWaterLevelWarning(window.lastDay, history, issues, rules))
    }
  }
  return assessments
}

// ============================================================
// 八、动态指标评估主流程
// ============================================================

export async function analyzeDynamicWarnings(
  readData: WaterHazardRead, { points: configuredPoints, rules }: DynamicAssessmentConfig,
  start: string, end: string, signal: AbortSignal, { now = Date.now() } = {},
): Promise<DynamicAssessmentResult> {
  const stage = '动态指标'
  signal.throwIfAborted()
  const unavailable = (status: Stage['status'], reason: string): DynamicAssessmentResult =>
    ({ stage: { stage, status, reason }, tables: [], ratedCount: 0, assessments: [] })
  if (!configuredPoints.length) {
    return unavailable('未执行', '工作面未配置动态监测')
  }
  if (configuredPoints.some(point => rules[point.metric] === undefined)) {
    return unavailable('未执行', '工作面的已配置测点缺少对应的动态判据')
  }
  // -------------------- 步骤 1：校验分析周期 --------------------
  let window: MonitoringWindow
  try {
    window = resolveRoofPeriod(start, end, now)
  } catch (error) {
    return unavailable('失败', error instanceof Error ? error.message : '动态周期无效')
  }
  // -------------------- 步骤 2：核验目录及批量读取实时点值 --------------------
  const catalogues = new Map<number, ApiRow[]>()
  const catalogueIssues = new Map<number, string>()
  for (const subSysId of new Set(configuredPoints.map(point => point.subSysId))) {
    try {
      catalogues.set(subSysId, await readMonitoringApi(readData, 'points', { subSysId }, signal))
    } catch (error) {
      signal.throwIfAborted()
      catalogueIssues.set(subSysId, `测点目录读取失败：${monitoringError(error)}`)
    }
  }
  if (!catalogues.size) return unavailable('失败', [...new Set(catalogueIssues.values())].join('；'))
  const points = configuredPoints.filter(point => matchPoint(point, catalogues.get(point.subSysId) ?? []))
  const matched = new Set(points.map(point => point.pointId))
  let latest: ApiRow[] = []
  let realtimeIssue: string | undefined
  if (points.length) {
    try {
      latest = await readMonitoringApi(readData, 'realtime', { pointIds: points.map(point => point.pointId).join(',') }, signal)
      if (latest.some(row => !matched.has(Number(row.PointId)))) {
        realtimeIssue = '实时接口返回了未请求的点号'
        latest = []
      }
    } catch (error) {
      signal.throwIfAborted()
      realtimeIssue = monitoringError(error)
    }
  }
  const readings = new Map<number, RealReading>(configuredPoints.map(point => [point.pointId,
    !matched.has(point.pointId) || realtimeIssue
      ? { value: null, time: null, millis: null, note: catalogueIssues.get(point.subSysId) ?? realtimeIssue ?? '测点绑定未通过目录校验' }
      : realtimeReading(point, latest, window.observedAt),
  ]))

  // -------------------- 步骤 3：四类指标独立分析，长观孔共享批量历史请求 --------------------
  const boreholePoints = points.filter(point => point.metric === 'borehole')
  const boreholes = boreholePoints.length ? analyzeBoreholeWaterLevel(readData, boreholePoints, window, rules.borehole!, signal) : undefined
  const results = await Promise.all(configuredPoints.map(async point => {
    const reading = readings.get(point.pointId)!
    let days: DailyWarningAssessment[]
    if (!matched.has(point.pointId)) {
      const reason = catalogueIssues.get(point.subSysId) ?? '测点目录缺少匹配的矿井、子系统、点号、编码、名称、类型、单位或累计属性'
      days = daysOf(window).map(day => missing(day, reason))
    } else {
      switch (point.metric) {
        case 'rainfall': days = await analyzeRainfall(readData, point, window, rules.rainfall!, signal); break
        case 'inflow': days = await analyzeInflow(readData, point, window, rules.inflow!, signal); break
        case 'drainage': days = await analyzeDrainage(readData, point, window, reading, rules.drainage!, signal); break
        case 'borehole': days = (await boreholes)!.get(point.pointId)!.days; break
      }
    }
    return { point, reading, days }
  }))
  signal.throwIfAborted()
  // -------------------- 步骤 4：整理逐日判定、覆盖和平台最近读数 --------------------
  const ratedCount = results.filter(({ days }) => days.some(day => day.status === 'rated')).length
  const complete = results.every(({ days }) => days.every(hasCompleteWarningAssessment))
  const hasEvidence = results.some(({ reading, days }) => reading.value !== null || days.some(day => day.value !== undefined))
  const missingPoints = results.filter(({ days }) => days.some(day => !hasCompleteWarningAssessment(day))).length
  const detail = (point: BoundPoint, item?: DailyWarningAssessment) => ({
    时段: item?.window ?? null,
    计算值: item?.value ?? null,
    计算单位: item?.value === undefined ? null : point.metric === 'inflow' ? 'm³' : point.unit,
    基线值: item?.baseline ?? null,
    变化值: item?.change ?? null,
    变化单位: item?.change === undefined ? null : point.metric === 'inflow' ? '%' : 'm',
    预警等级: levelLabel(item),
    说明: item?.note ?? null,
  })
  const identity = (point: BoundPoint) => ({
    监测指标: ROOF_METRIC_NAMES[point.metric], 监测点: point.name, 点号: point.pointId,
    测点归属: point.scope === 'mine' ? '矿井公共测点' : '工作面测点',
  })
  const summaryRows = results.map(({ point, reading, days }) => ({
    ...identity(point),
    平台最近读数: reading.value,
    读数单位: point.unit,
    采集时间: reading.time,
    读数状态: reading.note,
    ...detail(point, selectHighestSeverityAssessment(days)),
    完整判定日数: days.filter(hasCompleteWarningAssessment).length,
    分析日数: days.length,
  }))
  const detailRows = results.flatMap(({ point, days }) => days.map(day => ({
    日期: formatBeijingDate(day.day), ...identity(point), ...detail(point, day), 完整性: hasCompleteWarningAssessment(day) ? '完整' : '部分或缺测',
  })))
  return {
    stage: {
      stage, status: complete ? '成功' : hasEvidence ? '部分完成' : '失败',
      reason: complete ? '动态监测分析已完成' : `${missingPoints}个测点存在缺测、覆盖不足或口径待确认，见动态监测明细`,
    },
    period: window.period,
    ratedCount,
    assessments: results,
    tables: [
      { title: '监测动态指标状态表', columns: Object.keys(summaryRows[0]), rows: summaryRows, complete },
      { title: '动态监测逐日明细', columns: Object.keys(detailRows[0]), rows: detailRows, complete },
    ],
  }
}
