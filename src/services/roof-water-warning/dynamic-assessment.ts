import type { Execution } from '../../../../../shared/plugin-contract.ts'
import { authorizeTool } from '../../../../../shared/runtime/authorization.ts'
import type { MonitoringMetric, MonitoringPointConfig } from './config.ts'
import { fields, type Fields, type MineCatalog } from './mine-catalog.ts'
import type { BoreholeSelection } from './static-assessment.ts'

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
export const warningNames = ['未触发预警', '蓝色', '黄色', '橙色', '红色']
const definitions = {
  rainfall: { title: '累计降雨量', valueTypeId: 18532, unit: 'mm', resultUnit: 'mm' },
  inflow: { title: '涌水量增幅', valueTypeId: 10501, unit: 'm³/min', resultUnit: '%' },
  drainage: { title: '当日累计排水量', valueTypeId: 10501, unit: 'm³', resultUnit: 'm³' },
  borehole: { title: '24 h 水位降幅', valueTypeId: 12001, unit: 'm', resultUnit: 'm' },
  pressure: { title: '水压', valueTypeId: undefined, unit: '', resultUnit: '' },
}
type Point = MonitoringPointConfig & { unitId: number; subSysId: number }
type Reading = ReturnType<typeof parsePlatformCalendarTime> & { value: number }
type History = (start: number, end: number) => Promise<Reading[]>
const rainHours = [3, 6, 12]

export function resolveAssessmentTime(input: string | undefined, startedAt = Date.now()) {
  const now = Math.floor(startedAt / 1000) * 1000 + BEIJING_OFFSET_MS
  if (input === undefined || input === formatBeijingDate(now)) return now
  const time = CALENDAR_DATE.test(input)
    ? parseBeijingCalendarDate(input) + DAY_MS - 1000
    : parsePlatformCalendarTime(input).calendarMs
  if (time > now) throw new Error('研判时刻不能晚于当前北京时间')
  return time
}

type Target = { metric: MonitoringMetric; binding: Fields; title: string; location?: string; reason?: string }
function monitoringTargets(mine: MineCatalog, workface: string, borehole: BoreholeSelection) {
  const targets: Target[] = (['rainfall', 'inflow', 'drainage'] as const).map(metric =>
    ({ metric, binding: fields(mine[metric]), title: definitions[metric].title }))
  if (borehole.value) {
    const { id, distanceM } = borehole.value
    targets.push({ metric: 'borehole', binding: fields(fields(mine.boreholes)[id]),
      title: id + ' ' + definitions.borehole.title, location: '孔位距工作面 ' + distanceM.toFixed(2) + ' m' })
  } else targets.push({ metric: 'borehole', binding: {}, title: definitions.borehole.title, reason: borehole.reason })
  targets.push({ metric: 'pressure', binding: fields(mine.workfaces[workface].pressure), title: definitions.pressure.title })
  return targets
}

function unavailable({ metric, title, location }: Target, evidence: string): DynamicIndicator[] {
  const unit = definitions[metric].resultUnit
  return metric === 'rainfall'
    ? rainHours.map(hours => ({ metric, title: `${hours} h ${title}`, unit, evidence }))
    : [{ metric, title, unit, evidence: location ? location + '，' + evidence : evidence }]
}

export function unavailableMonitoring(mine: MineCatalog, workface: string, borehole: BoreholeSelection, reason: string) {
  return monitoringTargets(mine, workface, borehole).flatMap(target => unavailable(target, target.reason ?? reason))
}

function positiveId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

export async function analyzeDynamicWarnings(
  read: ReadMonitoringRows, mine: MineCatalog, workface: string, borehole: BoreholeSelection, time: number, signal: AbortSignal,
): Promise<DynamicIndicator[]> {
  const { platformUnitId: unitId } = mine
  const targets = monitoringTargets(mine, workface, borehole)
  const catalogs = new Map<number, Promise<MonitoringApiRow[]>>()
  const results: DynamicIndicator[] = []
  for (const target of targets) {
    signal.throwIfAborted()
    const { binding, title, metric, location } = target
    const { pointId, code, intervalMinutes, hourlyMeanTime, beijingDayTotal } = binding
    const subSysId = binding.subSysId ?? mine.subSysId
    const missing = (reason: string) => results.push(...unavailable(target, reason))
    if (target.reason) {
      missing(target.reason)
      continue
    }
    if (!positiveId(unitId) || !positiveId(subSysId) || !positiveId(pointId) || typeof code !== 'string' || !code.trim()) {
      missing('未配置有效的监测点或矿井归属')
      continue
    }
    if (targets.some(other => other !== target && (other.binding.pointId === pointId || other.binding.code === code))) {
      missing('测点重复绑定，请核实')
      continue
    }
    if (metric === 'rainfall' && !positiveId(intervalMinutes) ||
        metric === 'inflow' && hourlyMeanTime !== 'start' && hourlyMeanTime !== 'end' ||
        metric === 'drainage' && beijingDayTotal !== true) {
      missing('现场数据口径待核实')
      continue
    }
    try {
      let catalog = catalogs.get(subSysId)
      if (!catalog) {
        catalog = readMonitoringApi(read, 'points', { subSysId }, signal)
        catalogs.set(subSysId, catalog)
      }
      const definition = definitions[metric]
      const matches = (await catalog).filter(row => matchesPlatformId(row.PointId, pointId) ||
        (matchesPlatformId(row.UnitId, unitId) && matchesPlatformId(row.SubSysId, subSysId) && row.Code === code))
      const row = matches[0]
      if (matches.length !== 1 || !matchesPlatformId(row.PointId, pointId) || row.Code !== code ||
          !matchesPlatformId(row.UnitId, unitId) || !matchesPlatformId(row.SubSysId, subSysId) ||
          metric === 'drainage' && !isMarkedValid(row.IsSum)) {
        missing('测点绑定、归属或数据口径不匹配，请核实')
        continue
      }
      const unit = normalizeUnit(row.Unit)
      const valueTypeId = definition.valueTypeId ?? parseMonitoringValue(row.ValueTypeId)
      const validUnit = metric === 'pressure' ? ['Pa', 'kPa', 'MPa', 'bar'].includes(unit) : unit === definition.unit
      if (!positiveId(valueTypeId) || !matchesPlatformId(row.ValueTypeId, valueTypeId) || !validUnit) {
        missing('测点类型或单位不匹配，请核实')
        continue
      }
      const pointName = typeof row.Name === 'string' ? row.Name.trim() : ''
      const point: Point = { metric, unit, valueTypeId, pointId, unitId, subSysId, code, name: pointName }
      const base = { metric, title, unit: definition.resultUnit || unit, pointName }
      const history: History = (start, end) => readHistory(read, point, start, end, signal)
      switch (metric) {
        case 'rainfall':
          results.push(...await assessRainfall(history, time, intervalMinutes as number, base))
          break
        case 'inflow':
          results.push({ ...base, ...await assessInflow(history, time, hourlyMeanTime === 'end', signal) })
          break
        case 'drainage': {
          const start = Math.floor(time / DAY_MS) * DAY_MS
          const latest = (await history(start, time + 1000)).filter(r => atOrBefore(r, time)).at(-1)
          if (!latest) missing('当日无有效累计读数')
          else results.push({ ...base, value: latest.value, grade: [22584, 47186, 71788, 96390].filter(v => latest.value >= v).length,
            evidence: `从 ${formatPlatformCalendarTime(start)} 累计，实际采集 ${latest.time}` })
          break
        }
        case 'borehole': {
          const assessed = await assessBorehole(history, time, signal)
          results.push({ ...base, ...assessed, evidence: location + '，' + assessed.evidence })
          break
        }
        case 'pressure':
          results.push({ ...base, ...await assessPressure(history, time, signal, binding.thresholds, unit) })
          break
      }
    } catch (error) {
      signal.throwIfAborted()
      missing(formatMonitoringError(error))
    }
  }
  return results
}

// 对小数读数补偿连续求和的舍入误差，避免恰好达到分界值时掉档。
function sumReadings(values: number[]) {
  let sum = 0, correction = 0
  for (const value of values) {
    const adjusted = value - correction
    const next = sum + adjusted
    correction = (next - sum) - adjusted
    sum = next
  }
  return sum
}

async function assessRainfall(
  history: History, time: number, minutes: number, base: Omit<DynamicIndicator, 'evidence'>,
): Promise<DynamicIndicator[]> {
  const period = minutes * 60_000
  const end = Math.floor(time / period) * period
  const rows = await history(end - 12 * HOUR_MS, end)
  return rainHours.map(hours => {
    const start = end - hours * HOUR_MS
    const item = { ...base, title: `${hours} h ${base.title}` }
    const readings = rows.filter(r => r.calendarMs >= start)
    const interval = formatMonitoringInterval(start, end)
    if (readings.length * period !== hours * HOUR_MS ||
        readings.some((r, i) => r.timestampKey !== timestampKey(start + i * period))) {
      return { ...item, evidence: interval + '，增量未完整覆盖' }
    }
    const value = sumReadings(readings.map(r => r.value))
    const rainBand = value < 50 ? 0 : hours === 12 ? 1 : hours === 6 ? 2 : value >= 100 ? 4 : 3
    return { ...item, value, rainBand, evidence: interval + (rainBand ? '，持续性待人工确认' : '，未达该时长阈值') }
  })
}

async function assessInflow(history: History, time: number, atEnd: boolean, signal: AbortSignal) {
  const end = Math.floor(time / HOUR_MS) * HOUR_MS
  const rate = new Map<number, number>()
  const shift = atEnd ? HOUR_MS : 0
  const issues: string[] = []
  // 逐日查询，缺失时独立保留另一期的水量。
  for (let day = 8; day > 0; day--) {
    const start = end - day * DAY_MS + shift
    try {
      for (const r of await history(start, start + DAY_MS)) rate.set(r.calendarMs - shift, r.value)
    } catch (error) {
      signal.throwIfAborted()
      issues.push(formatMonitoringError(error))
    }
  }
  function volume(start: number, stop: number) {
    const rates: number[] = []
    const gaps: string[] = []
    for (let t = start; t < stop;) {
      const flow = rate.get(t)
      if (flow !== undefined) {
        rates.push(flow)
        t += HOUR_MS
      } else {
        const from = t
        while (t < stop && !rate.has(t)) t += HOUR_MS
        gaps.push(formatMonitoringInterval(from, t))
      }
    }
    if (!gaps.length) return sumReadings(rates) * 60
    issues.push(`缺少 ${(stop - start) / HOUR_MS - rates.length} 小时（${gaps.join('、')}）`)
  }
  const observed = volume(end - DAY_MS, end)
  const previous = volume(end - 8 * DAY_MS, end - DAY_MS)
  const baseline = previous === undefined ? undefined : previous / 7
  if (baseline === 0) issues.push('基线为零，无法计算增幅')
  const evidence = [`观测期 ${formatMonitoringInterval(end - DAY_MS, end)}，基线期 ${formatMonitoringInterval(end - 8 * DAY_MS, end - DAY_MS)}`,
    observed === undefined ? '' : `24 h 总量 ${observed.toFixed(2)} m³`,
    baseline === undefined ? '' : `前 7 天日均 ${baseline.toFixed(2)} m³`, ...new Set(issues)].filter(Boolean).join('，')
  if (observed === undefined || !baseline) return { evidence }
  const value = Number(((observed - baseline) / baseline * 100).toPrecision(14))
  return { value, grade: [30, 50, 80, 100].filter(limit => value >= limit).length, evidence }
}

const timestampKey = (ms: number) => formatPlatformCalendarTime(ms) + '.0000000'
const atOrBefore = (r: Reading, time: number) => r.timestampKey <= timestampKey(time)

// 回溯只跨过已查全的空白区间。
async function earlierReading(history: History, end: number, signal: AbortSignal) {
  const earliest = parseBeijingCalendarDate('0001-01-01')
  for (let span = 30 * DAY_MS; end > earliest; span *= 2) {
    signal.throwIfAborted()
    const start = Math.max(earliest, end - span)
    const latest = (await history(start, end)).at(-1)
    if (latest) return latest
    end = start
  }
}

async function assessPressure(history: History, time: number, signal: AbortSignal, configuration: unknown, unit: string) {
  const start = time - DAY_MS
  const latest = (await history(start, time + 1000)).filter(r => atOrBefore(r, time)).at(-1)
    ?? await earlierReading(history, start, signal)
  if (!latest) return { evidence: '研判时刻及之前无有效水压读数' }
  const evidence = `实际采集 ${latest.time}`
  const thresholds = fields(configuration)
  const limits = [thresholds.blue, thresholds.yellow, thresholds.orange, thresholds.red]
  if (thresholds.unit !== unit || !limits.every((value): value is number => typeof value === 'number' && Number.isFinite(value)) ||
      limits[0] < 0 || limits.some((value, i) => i > 0 && value <= limits[i - 1])) {
    return { value: latest.value, evidence: evidence + '，四档阈值未核实或配置无效，无法评级' }
  }
  return { value: latest.value, grade: limits.filter(limit => latest.value >= limit).length,
    evidence: `${evidence}，蓝／黄／橙／红阈值 ${limits.join('／')} ${unit}` }
}

export function waterLevelGrade(drop: number, deviation: number, range: number) {
  const rules = [[0.7, 0.1], [0.9, 0.2], [1.5, 0.3], [2, 0.5]]
  return rules.filter(([multiple, minimum]) => deviation > Number((multiple * range).toPrecision(15)) && drop >= minimum).length
}

async function assessBorehole(history: History, time: number, signal: AbortSignal) {
  const referenceTime = time - DAY_MS
  const baselineStart = referenceTime - 30 * DAY_MS
  const recent = (await history(referenceTime, time + 1000)).filter(r => atOrBefore(r, time))
  const current = recent.at(-1)
  if (!current || atOrBefore(current, referenceTime)) {
    return { evidence: '最近 24 小时没有独立的新观测，无法取得两条独立水位读数' }
  }
  let reference = recent.find(r => atOrBefore(r, referenceTime))
  const dailySums: number[] = []
  let count = 0, minimum = Infinity, maximum = -Infinity
  const gaps: { start: number; end: number; reason: string }[] = []
  let missingDays = 0
  function missing(start: number, end: number, reason: string) {
    missingDays++
    const last = gaps.at(-1)
    if (last?.start === end && last.reason === reason) last.start = start
    else gaps.push({ start, end, reason })
  }
  const currentText = `当前 ${current.value} m（${current.time}）`
  // 从最近一段倒查。参考值可以早于目标时刻，基线的 30 个区间始终固定。
  for (let end = referenceTime; end > baselineStart; end -= DAY_MS) {
    const start = end - DAY_MS
    try {
      const readings = await history(start, end)
      if (!readings.length) missing(start, end, '无有效记录')
      reference ??= readings.at(-1)
      dailySums.push(sumReadings(readings.map(r => r.value)))
      for (const { value } of readings) {
        count++
        minimum = Math.min(minimum, value)
        maximum = Math.max(maximum, value)
      }
    } catch (error) {
      signal.throwIfAborted()
      const reason = formatMonitoringError(error)
      if (!reference) return { evidence: `${currentText}，无法确定参考水位，${formatMonitoringInterval(start, end)} ${reason}` }
      missing(start, end, reason)
    }
  }
  // 基线全空时仍可查找更早的参考读数。扩大空白区间，查询失败时不能跳过该段。
  if (!reference) {
    try {
      reference = await earlierReading(history, baselineStart, signal)
    } catch (error) {
      signal.throwIfAborted()
      return { evidence: `${currentText}，基线前历史回溯失败，无法确定参考水位，${formatMonitoringError(error)}` }
    }
  }
  if (!reference) return { evidence: currentText + '，已查历史无有效参考读数' }
  // 从较大的标高相减时去除二进制尾差，避免恰好 0.1 m 被判为不足。
  const value = Number((reference.value - current.value).toFixed(12))
  const readings = `${currentText}，参考 ${reference.value} m（${reference.time}）`
  if (gaps.length) {
    const details = gaps.reverse().map(g => formatMonitoringInterval(g.start, g.end) + ' ' + g.reason)
    return { value, evidence: `${readings}，历史缺 ${missingDays} 段（${details.join('、')}），无法评级` }
  }
  const average = sumReadings(dailySums) / count
  const range = Number((maximum - minimum).toFixed(12))
  const deviation = Number(Math.abs(current.value - average).toFixed(12))
  return { value, grade: waterLevelGrade(value, deviation, range),
    evidence: `${readings}，历史 ${formatMonitoringInterval(baselineStart, referenceTime)}，均值 ${average.toFixed(3)} m，最大变幅 ${range} m，绝对偏差 ${deviation} m` }
}


// 监测数据接入：仅此处处理 DSH 服务、平台响应、测点核验、来源记录及复核。

const MONITORING_APIS = {
  points: { action: 'water-point-definitions', path: '/Monitor/MPoint/GetPointInfo' },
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
    const rows = parseMonitoringRows(response)
    requestSource.complete = true
    return rows
  }

  async function authorizeSources() {
    await authorizeTool(ctx.shellRuntime, exec, tool)
    for (const sourceTool of sourceTools) await authorizeTool(ctx.shellRuntime, exec, sourceTool)
  }

  function buildSource() {
    return {
      system: 'control-platform',
      sourceTools: [tool, ...sourceTools],
      apis: [...new Set(requestSources.map(({ path }) => path))],
      data_access: [...new Set(requestSources.map(({ action }) => action))],
      pointIds: [...pointIds],
      requests: requestSources,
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
type MonitoringResponse = {
  error?: unknown; isError?: boolean; source?: { complete?: boolean }; truncated?: boolean; rows?: unknown
}
export function parseMonitoringRows(response: MonitoringResponse): MonitoringApiRow[] {
  if (response?.error || response?.isError) throw new WaterHazardAPIError('平台查询失败或未获授权')
  if (response?.source?.complete !== true || response.truncated === true) throw new WaterHazardAPIError('历史或目录数据不完整')
  if (!Array.isArray(response.rows) || response.rows.some(row => !row || typeof row !== 'object' || Array.isArray(row))) {
    throw new WaterHazardAPIError('平台数据格式无效')
  }
  return response.rows
}

async function readHistory(read: ReadMonitoringRows, point: Point, start: number, end: number, signal: AbortSignal) {
  const hourly = point.metric === 'inflow'
  const rows = await readMonitoringApi(read, hourly ? 'hourly' : 'raw', {
    pointIds: String(point.pointId), startTime: formatPlatformCalendarTime(start), endTime: formatPlatformCalendarTime(end),
  }, signal)
  const samples = new Map<string, Reading>()
  for (const row of rows) {
    if (!matchesPlatformId(row.PointId, point.pointId) || !matchesSampleIdentity(row, point)) {
      throw new WaterHazardAPIError('历史数据测点归属或单位不符')
    }
    const time = parsePlatformCalendarTime(hourly ? row.StaTime : row.ValueTime)
    if (time.calendarMs < start || time.calendarMs >= end) throw new WaterHazardAPIError('历史数据超出请求区间')
    if (hourly && !time.timestampKey.endsWith(':00:00.0000000')) throw new WaterHazardAPIError('小时数据未对齐整点')
    // 小时均值只在现场确认整小时有效统计口径后启用。原始行必须有有效标志。
    if (!(hourly && row.ValueValid == null) && !isMarkedValid(row.ValueValid)) continue
    const value = parseMonitoringValue(hourly ? row.AvgValue : row.Value)
    if (value === null || value < 0 && point.metric !== 'borehole') continue
    samples.set(time.timestampKey, { ...time, value })
  }
  return [...samples.values()].sort((a, b) => a.timestampKey.localeCompare(b.timestampKey))
}

export const HOUR_MS = 3_600_000
export const DAY_MS = 24 * HOUR_MS
const BEIJING_OFFSET_MS = 8 * HOUR_MS
// 平台使用北京时间日历时间；内部毫秒值以 UTC 编码该日历时间，非 Unix 实际瞬间。
export const formatPlatformCalendarTime = (calendarMs: number) => new Date(calendarMs).toISOString().slice(0, 19).replace('T', ' ')
export const formatBeijingDate = (calendarMs: number) => formatPlatformCalendarTime(calendarMs).slice(0, 10)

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

const formatMonitoringInterval = (startMs: number, endMs: number) =>
  `${formatPlatformCalendarTime(startMs)} 至 ${formatPlatformCalendarTime(endMs)}`

export class WaterHazardAPIError extends Error {
  override name = 'WaterHazardAPIError'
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

function matchesSampleIdentity(row: MonitoringApiRow, point: Point) {
  return (row.UnitId == null || matchesPlatformId(row.UnitId, point.unitId)) &&
    (row.SubSysId == null || matchesPlatformId(row.SubSysId, point.subSysId)) &&
    (row.Code == null || row.Code === point.code) &&
    (row.ValueTypeId == null || matchesPlatformId(row.ValueTypeId, point.valueTypeId)) &&
    (row.Unit == null || normalizeUnit(row.Unit) === point.unit)
}
