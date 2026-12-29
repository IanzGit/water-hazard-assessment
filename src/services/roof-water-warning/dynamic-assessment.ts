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
export { warningNames } from './config.ts'
export const definitions = {
  rainfall: { title: '累计降雨量', valueTypeId: 18532, unit: 'mm/min', resultUnit: 'mm' },
  inflow: { title: '涌水量增幅', valueTypeId: 10501, unit: 'm³/min', resultUnit: '%' },
  drainage: { title: '当日累计排水量', valueTypeId: 10501, unit: 'm³', resultUnit: 'm³' },
  borehole: { title: '24 h 水位降幅', valueTypeId: 12001, unit: 'm', resultUnit: 'm' },
}
type Point = MonitoringPointConfig & { unitId: number; subSysId: number }
type Reading = ReturnType<typeof parsePlatformCalendarTime> & { value: number }
type History = (start: number, end: number) => Promise<Reading[]>
const rainHours = [3, 6, 12]
const MINUTE_MS = 60_000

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
function monitoringTargets(mine: MineCatalog, borehole: BoreholeSelection) {
  const targets: Target[] = (['rainfall', 'inflow', 'drainage'] as const).map(metric =>
    ({ metric, binding: fields(mine[metric]), title: definitions[metric].title }))
  if (borehole.value) {
    const { id, distanceM, skippedIds } = borehole.value
    const location = '孔位距工作面 ' + distanceM.toFixed(2) + ' m' +
      (skippedIds?.length ? '，已跳过坐标缺失或无效的候选孔 ' + skippedIds.join('、') : '')
    targets.push({ metric: 'borehole', binding: fields(fields(mine.boreholes)[id]),
      title: id + ' ' + definitions.borehole.title, location })
  } else targets.push({ metric: 'borehole', binding: {}, title: definitions.borehole.title, reason: borehole.reason })
  return targets
}

function unavailable({ metric, title, location }: Target, evidence: string): DynamicIndicator[] {
  const unit = definitions[metric].resultUnit
  return metric === 'rainfall'
    ? rainHours.map(hours => ({ metric, title: `${hours} h ${title}`, unit, evidence }))
    : [{ metric, title, unit, evidence: location ? location + '，' + evidence : evidence }]
}

export function unavailableMonitoring(mine: MineCatalog, borehole: BoreholeSelection, reason: string) {
  return monitoringTargets(mine, borehole).flatMap(target => unavailable(target, target.reason ?? reason))
}

function positiveId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

export async function analyzeDynamicWarnings(
  read: ReadMonitoringRows, mine: MineCatalog, borehole: BoreholeSelection, time: number, signal: AbortSignal,
  currentAssessment = false,
): Promise<DynamicIndicator[]> {
  const { platformUnitId: unitId } = mine
  const targets = monitoringTargets(mine, borehole)
  const catalogs = new Map<number, Promise<MonitoringApiRow[]>>()
  const results: DynamicIndicator[] = []
  for (const target of targets) {
    signal.throwIfAborted()
    const { binding, title, metric, location } = target
    const { pointId, code } = binding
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
      if (metric === 'rainfall' && (unit !== definition.unit || ![false, 0, '0', 'false'].some(value => value === row.IsSum))) {
        missing('测点定义未确认非累计的分钟雨强（mm/min）')
        continue
      }
      const { valueTypeId, resultUnit } = definition
      if (!matchesPlatformId(row.ValueTypeId, valueTypeId) || unit !== definition.unit) {
        missing('测点类型或单位不匹配，请核实')
        continue
      }
      const pointName = typeof row.Name === 'string' ? row.Name.trim() : ''
      const point: Point = { metric, unit, valueTypeId, pointId, unitId, subSysId, code, name: pointName }
      const base = { metric, title, unit: resultUnit, pointName }
      const history: History = (start, end) => readHistory(read, point, start, end, signal)
      switch (metric) {
        case 'rainfall':
          results.push(...await assessRainfall(
            history, () => readRainSnapshot(read, point, time, signal), time, currentAssessment, base, signal,
          ))
          break
        case 'inflow':
          results.push({ ...base, ...await assessInflow(history, time, signal) })
          break
        case 'drainage': {
          const start = Math.floor(time / DAY_MS) * DAY_MS
          const latest = (await history(start, time + 1000)).filter(r => atOrBefore(r, time)).at(-1)
          if (!latest) missing('当日无有效累计读数')
          else results.push({ ...base, value: latest.value, grade: [22584, 47186, 71788, 96390].filter(v => latest.value >= v).length,
            evidence: `实际采集时间 ${latest.time}` })
          break
        }
        case 'borehole': {
          const assessed = await assessBorehole(history, time, signal)
          results.push({ ...base, ...assessed, evidence: location + '，' + assessed.evidence })
          break
        }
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
  history: History, snapshot: () => Promise<Reading | undefined>, time: number, currentAssessment: boolean,
  base: Omit<DynamicIndicator, 'evidence'>, signal: AbortSignal,
): Promise<DynamicIndicator[]> {
  const oldestStart = time - 12 * HOUR_MS
  const historical = (await history(oldestStart, time + 1000)).filter(r => atOrBefore(r, time))
  let latest: Reading | undefined
  let snapshotIssue = ''
  try {
    latest = await snapshot()
    if (!latest) snapshotIssue = '无不晚于研判时刻的实时读数'
  } catch (error) {
    signal.throwIfAborted()
    snapshotIssue = '实时雨强不可用，' + formatMonitoringError(error)
    if (currentAssessment) throw new WaterHazardAPIError(snapshotIssue)
  }

  let prior: Reading | undefined
  let baselineIssue = ''
  if (!historical[0] || !atOrBefore(historical[0], oldestStart)) {
    try {
      prior = await earlierReading(history, oldestStart, signal, 12 * HOUR_MS)
    } catch (error) {
      signal.throwIfAborted()
      baselineIssue = '起点前雨强回溯未完成，' + formatMonitoringError(error)
    }
  }
  const combined = new Map(historical.map(r => [r.timestampKey, r]))
  if (prior) combined.set(prior.timestampKey, prior)
  const extra = latest && (latest.calendarMs >= oldestStart || !baselineIssue) &&
    !combined.has(latest.timestampKey) ? latest : undefined
  if (extra) combined.set(extra.timestampKey, extra)
  const readings = [...combined.values()].sort((a, b) => a.timestampKey.localeCompare(b.timestampKey))

  return rainHours.map(hours => {
    const start = time - hours * HOUR_MS
    const startKey = timestampKey(start)
    const item = { ...base, title: `${hours} h ${base.title}` }
    const historyCount = historical.filter(r => r.timestampKey >= startKey).length
    const inWindow = readings.filter(r => r.timestampKey >= startKey)
    const initial = readings.findLast(r => atOrBefore(r, start))
    const evidence = `${formatMonitoringInterval(start, time)}，分钟雨强积分（mm/min），窗口内有效记录 ${inWindow.length} 条`
    if (historyCount === 0 && latest && latest.value > 0) {
      return { ...item, evidence: evidence + '，实时雨强非零且窗口内无有效历史，无法评估' }
    }
    // 空历史时仅用本次研判的一分钟内有效实时零值推定晴天。已有正雨强基准时不能覆盖它。
    if (historyCount === 0 && currentAssessment && latest?.value === 0 && time - latest.calendarMs <= MINUTE_MS) {
      if (baselineIssue && !initial) return { ...item, evidence: evidence + '，' + baselineIssue }
      if (initial && initial.value > 0) return { ...item, evidence: evidence + '，起点正雨强与实时零值之间缺少历史变化记录' }
      return { ...item, value: 0, rainBand: 0, evidence: `${evidence}，历史无有效记录，实时状态正常且 ${latest.time} 的有效读数为 0` }
    }
    if (historyCount === 0 && initial && initial.value > 0) {
      return { ...item, evidence: evidence + '，窗口内无有效历史，无法核实起点正雨强的持续时间' }
    }
    if (!initial) {
      return { ...item, evidence: [evidence, baselineIssue || '缺少窗口起点的有效雨强', snapshotIssue].filter(Boolean).join('，') }
    }

    let rate = initial.value
    let next = 0
    const minutes: number[] = []
    for (let minute = start; minute < time; minute += MINUTE_MS) {
      const key = timestampKey(minute)
      while (next < inWindow.length && inWindow[next].timestampKey <= key) rate = inWindow[next++].value
      minutes.push(rate)
    }
    const value = sumReadings(minutes)
    if (!Number.isFinite(value)) return { ...item, evidence: evidence + '，积分结果无效' }
    const rainBand = value < 50 ? 0 : hours === 12 ? 1 : hours === 6 ? 2 : value >= 100 ? 4 : 3
    const realtime = extra && extra.timestampKey >= startKey ? `，含 ${extra.time} 实时读数` : ''
    return { ...item, value, rainBand, evidence: `${evidence}，起点沿用 ${initial.time} 的 ${initial.value} mm/min${realtime}` }
  })
}

async function readRainSnapshot(read: ReadMonitoringRows, point: Point, time: number, signal: AbortSignal) {
  const rows = await readMonitoringApi(read, 'realtime', { pointIds: String(point.pointId) }, signal)
  if (!rows.length) return undefined
  const [row] = rows
  if (rows.length !== 1 || !matchesPlatformId(row.PointId, point.pointId) || !matchesSampleIdentity(row, point)) {
    throw new WaterHazardAPIError('实时数据测点归属或单位不符')
  }
  const observed = parsePlatformCalendarTime(row.ValueTime)
  if (observed.timestampKey > timestampKey(time)) return undefined
  const value = parseMonitoringValue(row.Value)
  // GetPointRealData2 的正常设备状态为 110，正常监测值状态为 1。
  if (!matchesPlatformId(row.DevStatusId, 110) || !matchesPlatformId(row.ValueStatusId, 1) ||
      !isMarkedValid(row.ValueValid) || value === null || value < 0) {
    throw new WaterHazardAPIError('测点状态异常或实时读数无效')
  }
  return { ...observed, value }
}

async function assessInflow(history: History, time: number, signal: AbortSignal) {
  const end = Math.floor(time / HOUR_MS) * HOUR_MS
  const observationStart = end - DAY_MS
  const baselineStart = end - 8 * DAY_MS
  const periods = `观测期 ${formatMonitoringInterval(observationStart, end)}，基线期 ${formatMonitoringInterval(baselineStart, observationStart)}`
  let rows: Reading[]
  try {
    rows = await history(baselineStart, end)
  } catch (error) {
    signal.throwIfAborted()
    return { evidence: `${periods}，小时统计不可用，${formatMonitoringError(error)}` }
  }

  // StaTime 是小时起点。readHistory 已核验整点、状态及测点归属。
  const rate = new Map(rows.map(r => [r.calendarMs, r.value]))
  const issues: string[] = []
  function volume(period: string, start: number, stop: number) {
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
    issues.push(`${period}缺少 ${(stop - start) / HOUR_MS - rates.length} 小时（${gaps.join('、')}）`)
  }
  const observed = volume('观测期', observationStart, end)
  const baselineVolume = volume('基线期', baselineStart, observationStart)
  const baseline = baselineVolume === undefined ? undefined : baselineVolume / 7
  if (baseline === 0) issues.push('基线为零，无法计算增幅')
  const evidence = [periods,
    observed === undefined ? '' : `24 h 总量 ${observed.toFixed(2)} m³`,
    baselineVolume === undefined ? '' : `前 7 天总量 ${baselineVolume.toFixed(2)} m³`,
    baseline === undefined ? '' : `前 7 天日均 ${baseline.toFixed(2)} m³`, ...issues].filter(Boolean).join('，')
  if (observed === undefined || !baseline) return { evidence }
  const value = Number(((observed - baseline) / baseline * 100).toPrecision(14))
  return { value, grade: [30, 50, 80, 100].filter(limit => value >= limit).length, evidence }
}

const timestampKey = (ms: number) => formatPlatformCalendarTime(ms) + '.0000000'
const atOrBefore = (r: Reading, time: number) => r.timestampKey <= timestampKey(time)

// 回溯只跨过已查全的空白区间。
async function earlierReading(history: History, end: number, signal: AbortSignal, firstSpan = 30 * DAY_MS) {
  const earliest = parseBeijingCalendarDate('0001-01-01')
  for (let span = firstSpan; end > earliest; span *= 2) {
    signal.throwIfAborted()
    const start = Math.max(earliest, end - span)
    const latest = (await history(start, end)).at(-1)
    if (latest) return latest
    end = start
  }
}

export function waterLevelGrade(drop: number, deviation: number, range: number) {
  const rules = [[0.7, 0.1], [0.9, 0.2], [1.5, 0.3], [2, 0.5]]
  return rules.filter(([multiple, minimum]) => deviation > Number((multiple * range).toPrecision(15)) && drop >= minimum).length
}

async function assessBorehole(history: History, time: number, signal: AbortSignal) {
  const referenceTime = time - DAY_MS
  const baselineStart = referenceTime - 30 * DAY_MS
  const referenceKey = timestampKey(referenceTime)
  const historical = (await history(baselineStart, time + 1000)).filter(r => atOrBefore(r, time))
  const latest = historical.at(-1)

  const baseline = historical.filter(r => r.timestampKey < referenceKey)
  const first = baseline[0], last = baseline.at(-1)
  const spanDays = first && last ? (last.calendarMs - first.calendarMs) / DAY_MS : 0
  const coverage = `30 天基线有效 ${baseline.length} 条，实际覆盖 ${spanDays.toFixed(2)} 天` +
    (first && last ? `（${first.time} 至 ${last.time}）` : '')
  if (!latest) return { evidence: `${coverage}，查询区间内无有效历史水位` }

  const latestText = `最新历史水位 ${latest.value} m（${latest.time}）`
  if (latest.timestampKey <= referenceKey) {
    return { evidence: `${latestText}，${coverage}，两个截止时刻命中同一条记录，无法计算降幅` }
  }

  let reference = historical.findLast(r => r.timestampKey <= referenceKey)
  if (!reference) {
    // 只有 31 天批次内没有参考读数时，才回溯更早的历史。
    try {
      reference = await earlierReading(history, baselineStart, signal)
    } catch (error) {
      signal.throwIfAborted()
      return { evidence: `${latestText}，${coverage}，无法确定参考水位，${formatMonitoringError(error)}` }
    }
  }
  if (!reference) return { evidence: `${latestText}，${coverage}，已查历史无有效参考水位` }

  // 从较大的标高相减时去除二进制尾差，避免恰好 0.1 m 被判为不足。
  const value = Number((reference.value - latest.value).toFixed(12))
  const evidence = `${latestText}，参考水位 ${reference.value} m（${reference.time}），${coverage}`
  const minimumLastTimeKey = first && formatPlatformCalendarTime(first.calendarMs + 10 * DAY_MS) + first.timestampKey.slice(19)
  if (baseline.length < 3 || !last || !minimumLastTimeKey || last.timestampKey < minimumLastTimeKey) {
    return { value, evidence: `${evidence}，基线需至少 3 条且跨度至少 10 天，无法评级` }
  }

  const levels = baseline.map(r => r.value)
  const average = sumReadings(levels) / levels.length
  let minimum = levels[0], maximum = levels[0]
  for (const level of levels) {
    minimum = Math.min(minimum, level)
    maximum = Math.max(maximum, level)
  }
  const range = Number((maximum - minimum).toFixed(12))
  const deviation = Number(Math.abs(latest.value - average).toFixed(12))
  return { value, grade: waterLevelGrade(value, deviation, range),
    evidence: `${evidence}，均值 ${average.toFixed(3)} m，最大变幅 ${range} m，绝对偏差 ${deviation} m` }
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

export function readMonitoringApi(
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
    if (hourly ? !matchesPlatformId(row.StatusId, 1) : !isMarkedValid(row.ValueValid)) continue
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

export function parsePlatformCalendarTime(value: unknown) {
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

export const normalizeUnit = (value: unknown) => typeof value === 'string' ? value.trim().replace(/m3/g, 'm³') : ''
export const isMarkedValid = (value: unknown) => [true, 1, '1', 'true'].includes(value as string | number | boolean)
export const matchesPlatformId = (value: unknown, id: number) =>
  value === id || (typeof value === 'string' && /^\d+$/.test(value) && Number(value) === id)

export const formatMonitoringError = (error: unknown) =>
  error instanceof WaterHazardAPIError ? error.message : '平台查询失败'

export function matchesSampleIdentity(row: MonitoringApiRow, point: Omit<Point, 'metric'>) {
  return (row.UnitId == null || matchesPlatformId(row.UnitId, point.unitId)) &&
    (row.SubSysId == null || matchesPlatformId(row.SubSysId, point.subSysId)) &&
    (row.Code == null || row.Code === point.code) &&
    (row.ValueTypeId == null || matchesPlatformId(row.ValueTypeId, point.valueTypeId)) &&
    (row.Unit == null || normalizeUnit(row.Unit) === point.unit)
}
