import type { Execution } from '../../../../../shared/plugin-contract.ts'
import { authorizeTool } from '../../../../../shared/runtime/authorization.ts'
import { GEOLOGY_TOOL_NAME } from '../../contracts.ts'
import type {
  MonitoringMetric, MonitoringPointConfig, BoreholeSelection, DynamicIndicator, MonitoringSource,
  MonitoringQuery, MonitoringReading, MonitoringSnapshot,
} from '../../contracts.ts'
import { asRecord, type ConfigFields, type MineConfig } from './mine-data.ts'

const MONITORING_DEFINITIONS = {
  rainfall: { title: '累计降雨量', valueTypeId: 18532, unit: 'mm/min', resultUnit: 'mm' },
  inflow: { title: '涌水量增幅', valueTypeId: 10501, unit: 'm³/min', resultUnit: '%' },
  drainage: { title: '当日累计排水量', valueTypeId: 10501, unit: 'm³', resultUnit: 'm³' },
  borehole: { title: '24 h 水位降幅', valueTypeId: 12001, unit: 'm', resultUnit: 'm' },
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
    sourceTools.add(GEOLOGY_TOOL_NAME)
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
    for (const sourceTool of sourceTools) await authorizeTool(ctx.shellRuntime, exec, sourceTool)
  }

  function buildSource(): MonitoringSource {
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

export const HOUR_MS = 3_600_000
export const DAY_MS = 24 * HOUR_MS
const BEIJING_OFFSET_MS = 8 * HOUR_MS
// 平台使用北京时间日历时间；内部毫秒值以 UTC 编码该日历时间，非 Unix 实际瞬间。
export const formatPlatformCalendarTime = (calendarMs: number) => new Date(calendarMs).toISOString().slice(0, 19).replace('T', ' ')
const formatBeijingDate = (calendarMs: number) => formatPlatformCalendarTime(calendarMs).slice(0, 10)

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

class WaterHazardAPIError extends Error {
  override name = 'WaterHazardAPIError'
}

/** 接口中的数值允许十进制字符串，拒绝空白、布尔和非有限值。 */
function parseMonitoringValue(value: unknown): number | null {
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

const formatMonitoringError = (error: unknown) =>
  error instanceof WaterHazardAPIError ? error.message : '平台查询失败'

function matchesSampleIdentity(row: MonitoringApiRow, point: PlatformMonitoringPoint) {
  return (row.UnitId == null || matchesPlatformId(row.UnitId, point.unitId)) &&
    (row.SubSysId == null || matchesPlatformId(row.SubSysId, point.subSysId)) &&
    (row.Code == null || row.Code === point.code) &&
    (row.ValueTypeId == null || matchesPlatformId(row.ValueTypeId, point.valueTypeId)) &&
    (row.Unit == null || normalizeUnit(row.Unit) === point.unit)
}

type PlatformMonitoringPoint = Omit<MonitoringPointConfig, 'metric'> & { unitId: number; subSysId: number }
type ParsedPlatformReading = ReturnType<typeof parsePlatformCalendarTime> & { value: number | null; isValid: boolean }
type ValidMonitoringReading = ReturnType<typeof parsePlatformCalendarTime> & { value: number }
type History = (startMs: number, endMs: number) => Promise<ValidMonitoringReading[]>
const MINUTE_MS = 60_000
const RAINFALL_WINDOW_HOURS = [3, 6, 12]
const MAX_HISTORY_RECORDS = 150_000
const HISTORY_SEGMENT_MS = 7 * DAY_MS

function positiveId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function resolvePlatformMonitoringPoint(
  rows: MonitoringApiRow[], code: string, unitId: number, subSysId: number,
  configuredPoint?: { metric: MonitoringMetric; binding: ConfigFields },
): { point: PlatformMonitoringPoint; reason?: never } | { point?: never; reason: string } {
  const matches = rows.filter(row => row.Code === code &&
    matchesPlatformId(row.UnitId, unitId) && matchesPlatformId(row.SubSysId, subSysId))
  const [definition] = matches
  const pointId = Number(definition?.PointId)
  if (matches.length !== 1 || ![pointId, unitId, subSysId].every(positiveId) ||
      rows.filter(row => matchesPlatformId(row.PointId, pointId)).length !== 1 ||
      (configuredPoint && configuredPoint.binding.pointId !== pointId)) {
    return { reason: '测点绑定、归属或数据口径不匹配，请核实' }
  }
  const unit = normalizeUnit(definition.Unit)
  const valueTypeId = Number(definition.ValueTypeId)
  if (configuredPoint) {
    const { metric } = configuredPoint
    const expected = MONITORING_DEFINITIONS[metric]
    if (metric === 'rainfall' && (unit !== expected.unit || ![false, 0, '0', 'false'].some(value => value === definition.IsSum))) {
      return { reason: '测点定义未确认非累计的分钟雨强（mm/min）' }
    }
    if (metric === 'drainage' && !isMarkedValid(definition.IsSum)) {
      return { reason: '测点绑定、归属或数据口径不匹配，请核实' }
    }
    if (!matchesPlatformId(definition.ValueTypeId, expected.valueTypeId) || unit !== expected.unit) {
      return { reason: '测点类型或单位不匹配，请核实' }
    }
  } else if (!unit || !positiveId(valueTypeId)) {
    return { reason: '测点类型或单位不匹配，请核实' }
  }
  const name = typeof definition.Name === 'string' ? definition.Name.trim() : ''
  return { point: { pointId, unitId, subSysId, valueTypeId, unit, code, name } }
}

function parsePlatformMonitoringReading(
  row: MonitoringApiRow, point: PlatformMonitoringPoint, kind: 'raw' | 'hourly' | 'realtime',
): ParsedPlatformReading {
  if (!matchesPlatformId(row.PointId, point.pointId) || !matchesSampleIdentity(row, point)) {
    throw new WaterHazardAPIError('测点归属或单位不符')
  }
  const isHourly = kind === 'hourly'
  const observedAt = parsePlatformCalendarTime(isHourly ? row.StaTime : row.ValueTime)
  if (isHourly && !observedAt.timestampKey.endsWith(':00:00.0000000')) {
    throw new WaterHazardAPIError('小时数据未对齐整点')
  }
  const value = parseMonitoringValue(isHourly ? row.AvgValue : row.Value)
  const isValidStatus = isHourly ? matchesPlatformId(row.StatusId, 1) : isMarkedValid(row.ValueValid) &&
    (kind !== 'realtime' || (matchesPlatformId(row.DevStatusId, 110) && matchesPlatformId(row.ValueStatusId, 1)))
  return { ...observedAt, value, isValid: isValidStatus && value !== null }
}

async function readAssessmentHistory(
  read: ReadMonitoringRows, point: PlatformMonitoringPoint, metric: MonitoringMetric,
  windowStartMs: number, windowEndMs: number, signal: AbortSignal,
) {
  const kind = metric === 'inflow' ? 'hourly' : 'raw'
  const rows = await readMonitoringApi(read, kind, {
    pointIds: String(point.pointId),
    startTime: formatPlatformCalendarTime(windowStartMs), endTime: formatPlatformCalendarTime(windowEndMs),
  }, signal)
  const samplesByTime = new Map<string, ValidMonitoringReading>()
  for (const row of rows) {
    const sample = parsePlatformMonitoringReading(row, point, kind)
    if (sample.calendarMs < windowStartMs || sample.calendarMs >= windowEndMs) {
      throw new WaterHazardAPIError('历史数据超出请求区间')
    }
    if (!sample.isValid || sample.value === null || (sample.value < 0 && metric !== 'borehole')) continue
    samplesByTime.set(sample.timestampKey, { ...sample, value: sample.value })
  }
  return [...samplesByTime.values()].sort((first, second) => first.timestampKey.localeCompare(second.timestampKey))
}

async function readRainSnapshot(read: ReadMonitoringRows, point: PlatformMonitoringPoint, assessmentTimeMs: number, signal: AbortSignal) {
  const rows = await readMonitoringApi(read, 'realtime', { pointIds: String(point.pointId) }, signal)
  if (!rows.length) return undefined
  if (rows.length !== 1) throw new WaterHazardAPIError('实时数据测点归属或单位不符')
  const sample = parsePlatformMonitoringReading(rows[0], point, 'realtime')
  if (!atOrBefore(sample, assessmentTimeMs)) return undefined
  if (!sample.isValid || sample.value === null || sample.value < 0) {
    throw new WaterHazardAPIError('测点状态异常或实时读数无效')
  }
  return { ...sample, value: sample.value }
}

// 监测浏览保留重复原始记录及无效状态。

export function validateMonitoringQuery(input: unknown): MonitoringQuery {
  const args = asRecord(input)
  if (args.mode === 'current' && Object.keys(args).length === 1) return { mode: 'current' }
  const { code, start, end, interval } = args
  if (
    args.mode !== 'history' ||
    Object.keys(args).length !== 5 ||
    typeof code !== 'string' ||
    !code.trim() ||
    code.length > 160 ||
    typeof start !== 'string' ||
    typeof end !== 'string' ||
    start.length !== 19 ||
    end.length !== 19 ||
    (interval !== 'raw' && interval !== 'hourly')
  )
    throw Error('请选择台账测点、北京时间及采样类型')
  const windowStart = parsePlatformCalendarTime(start)
  const windowEnd = parsePlatformCalendarTime(end)
  if (windowStart.calendarMs >= windowEnd.calendarMs || windowEnd.calendarMs > resolveAssessmentTime(undefined) + 1000)
    throw Error('历史查询时段无效')
  // 限制单次任务拆分出的上游请求数量，防止异常年份导致无界取数。
  if (windowEnd.calendarMs - windowStart.calendarMs > 366 * DAY_MS) throw Error('单次查询最多 366 天，请分段查询')
  return { mode: 'history', code, start: windowStart.time, end: windowEnd.time, interval }
}

export async function queryMonitoring(
  mine: MineConfig,
  codes: string[],
  job: MonitoringQuery,
  read: ReadMonitoringRows,
  signal: AbortSignal,
): Promise<MonitoringSnapshot> {
  if (!positiveId(mine.subSysId) || !codes.length)
    throw Error('未配置有效测点')
  if (job.mode === 'history' && codes.filter((c) => c === job.code).length !== 1) throw Error('台账测点无效或重复')
  const pointRows = await readMonitoringApi(read, 'points', { subSysId: mine.subSysId }, signal)
  const configuredBindings = [
    { metric: 'rainfall', binding: asRecord(mine.rainfall) },
    { metric: 'inflow', binding: asRecord(mine.inflow) },
    { metric: 'drainage', binding: asRecord(mine.drainage) },
    ...Object.values(asRecord(mine.boreholes)).map(binding => ({ metric: 'borehole' as const, binding: asRecord(binding) })),
  ] satisfies { metric: MonitoringMetric; binding: ConfigFields }[]
  const resolveStation = (code: string) => {
    const configuredPoint = configuredBindings.find(({ binding }) => binding.code === code)
    return resolvePlatformMonitoringPoint(pointRows, code, Number(mine.platformUnitId), Number(mine.subSysId), configuredPoint).point
  }
  const fetchedAt = formatPlatformCalendarTime(resolveAssessmentTime(undefined))
  if (job.mode === 'current') {
    const points = codes.map((code) =>
      codes.indexOf(code) === codes.lastIndexOf(code) ? resolveStation(code) : undefined,
    )
    const ids = points.flatMap((p) => (p ? [p.pointId] : []))
    const current = ids.length
      ? await readMonitoringApi(read, 'realtime', { pointIds: ids.join(',') }, signal)
      : []
    const readings = points.map((point, i) => {
      const empty = { code: codes[i], time: '', unit: point?.unit ?? '', value: null }
      if (!point) return { ...empty, status: '定义不匹配' }
      const samples = current.filter((r) => matchesPlatformId(r.PointId, point.pointId))
      if (!samples.length) return { ...empty, status: '无数据' }
      if (samples.length === 1) {
        try {
          const sample = parsePlatformMonitoringReading(samples[0], point, 'realtime')
          return { ...empty, time: sample.time, value: sample.value, status: sample.isValid ? '有效' : '无效' }
        } catch (error) {
          signal.throwIfAborted()
          return { ...empty, status: formatMonitoringError(error) }
        }
      }
      return { ...empty, status: '数据异常' }
    })
    return { job, readings, fetchedAt }
  }
  const point = resolveStation(job.code)
  if (!point) throw Error('无法核实测点定义')
  const samplesInRange: ParsedPlatformReading[] = []
  let cursor = parsePlatformCalendarTime(job.start).calendarMs
  const end = parsePlatformCalendarTime(job.end).calendarMs
  // 区间左闭右开。保留相同时间的原始采样，不将重复记录视为分页重叠。
  while (cursor < end) {
    signal.throwIfAborted()
    const next = Math.min(cursor + HISTORY_SEGMENT_MS, end)
    const startTime = formatPlatformCalendarTime(cursor),
      endTime = formatPlatformCalendarTime(next)
    const samples = await readMonitoringApi(
      read,
      job.interval,
      { pointIds: String(point.pointId), startTime, endTime },
      signal,
    )
    if (samplesInRange.length + samples.length > MAX_HISTORY_RECORDS) throw Error('记录过多，请缩小查询范围')
    for (const row of samples) {
      const sample = parsePlatformMonitoringReading(row, point, job.interval)
      if (sample.calendarMs < cursor || sample.calendarMs >= next) throw Error('时间超出请求区间')
      samplesInRange.push(sample)
    }
    cursor = next
  }
  const readings: MonitoringReading[] = samplesInRange.sort((first, second) => first.timestampKey.localeCompare(second.timestampKey))
    .map(sample => ({ code: point.code, unit: point.unit, time: sample.time, value: sample.value, status: sample.isValid ? '有效' : '无效' }))
  return { job, readings, fetchedAt, unit: point.unit }
}

// 动态风险计算。四类业务各自定义窗口、缺项和判据。

export function resolveAssessmentTime(input: string | undefined, startedAt = Date.now()) {
  const startedAtCalendarMs = Math.floor(startedAt / 1000) * 1000 + BEIJING_OFFSET_MS
  if (input === undefined || input === formatBeijingDate(startedAtCalendarMs)) return startedAtCalendarMs
  const assessmentTimeMs = CALENDAR_DATE.test(input)
    ? parseBeijingCalendarDate(input) + DAY_MS - 1000
    : parsePlatformCalendarTime(input).calendarMs
  if (assessmentTimeMs > startedAtCalendarMs) throw new Error('研判时刻不能晚于当前北京时间')
  return assessmentTimeMs
}

type Target = { metric: MonitoringMetric; binding: ConfigFields; title: string; location?: string; reason?: string }
function monitoringTargets(mine: MineConfig, borehole: BoreholeSelection) {
  const targets: Target[] = (['rainfall', 'inflow', 'drainage'] as const).map(metric =>
    ({ metric, binding: asRecord(mine[metric]), title: MONITORING_DEFINITIONS[metric].title }))
  if (borehole.value) {
    const { id, distanceM, skippedIds } = borehole.value
    const location = '孔位距工作面 ' + distanceM.toFixed(2) + ' m' +
      (skippedIds?.length ? '，已跳过坐标缺失或无效的候选孔 ' + skippedIds.join('、') : '')
    targets.push({ metric: 'borehole', binding: asRecord(asRecord(mine.boreholes)[id]),
      title: id + ' ' + MONITORING_DEFINITIONS.borehole.title, location })
  } else targets.push({ metric: 'borehole', binding: {}, title: MONITORING_DEFINITIONS.borehole.title, reason: borehole.reason })
  return targets
}

function unavailable({ metric, title, location }: Target, evidence: string): DynamicIndicator[] {
  const unit = MONITORING_DEFINITIONS[metric].resultUnit
  return metric === 'rainfall'
    ? RAINFALL_WINDOW_HOURS.map(hours => ({ metric, title: `${hours} h ${title}`, unit, evidence }))
    : [{ metric, title, unit, evidence: location ? location + '，' + evidence : evidence }]
}

export function unavailableMonitoring(mine: MineConfig, borehole: BoreholeSelection, reason: string) {
  return monitoringTargets(mine, borehole).flatMap(target => unavailable(target, target.reason ?? reason))
}

export async function analyzeDynamicWarnings(
  read: ReadMonitoringRows, mine: MineConfig, borehole: BoreholeSelection, time: number, signal: AbortSignal,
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
      const pointResolution = resolvePlatformMonitoringPoint(await catalog, code, unitId, subSysId, { metric, binding })
      if (!pointResolution.point) {
        missing(pointResolution.reason)
        continue
      }
      const { point } = pointResolution
      const base = { metric, title, unit: MONITORING_DEFINITIONS[metric].resultUnit, pointName: point.name }
      const history: History = (start, end) => readAssessmentHistory(read, point, metric, start, end, signal)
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
  history: History, snapshot: () => Promise<ValidMonitoringReading | undefined>, assessmentTimeMs: number, isCurrentAssessment: boolean,
  base: Omit<DynamicIndicator, 'evidence'>, signal: AbortSignal,
): Promise<DynamicIndicator[]> {
  const oldestWindowStartMs = assessmentTimeMs - 12 * HOUR_MS
  const historyReadings = (await history(oldestWindowStartMs, assessmentTimeMs + 1000)).filter(r => atOrBefore(r, assessmentTimeMs))
  let realtimeReading: ValidMonitoringReading | undefined
  let snapshotIssue = ''
  try {
    realtimeReading = await snapshot()
    if (!realtimeReading) snapshotIssue = '无不晚于研判时刻的实时读数'
  } catch (error) {
    signal.throwIfAborted()
    snapshotIssue = '实时雨强不可用，' + formatMonitoringError(error)
    if (isCurrentAssessment) throw new WaterHazardAPIError(snapshotIssue)
  }

  let priorRainfallReading: ValidMonitoringReading | undefined
  let baselineIssue = ''
  if (!historyReadings[0] || !atOrBefore(historyReadings[0], oldestWindowStartMs)) {
    try {
      priorRainfallReading = await earlierReading(history, oldestWindowStartMs, signal, 12 * HOUR_MS)
    } catch (error) {
      signal.throwIfAborted()
      baselineIssue = '起点前雨强回溯未完成，' + formatMonitoringError(error)
    }
  }
  const readingsByTime = new Map(historyReadings.map(r => [r.timestampKey, r]))
  if (priorRainfallReading) readingsByTime.set(priorRainfallReading.timestampKey, priorRainfallReading)
  const mergedRealtimeReading = realtimeReading && (realtimeReading.calendarMs >= oldestWindowStartMs || !baselineIssue) &&
    !readingsByTime.has(realtimeReading.timestampKey) ? realtimeReading : undefined
  if (mergedRealtimeReading) readingsByTime.set(mergedRealtimeReading.timestampKey, mergedRealtimeReading)
  const readings = [...readingsByTime.values()].sort((a, b) => a.timestampKey.localeCompare(b.timestampKey))

  return RAINFALL_WINDOW_HOURS.map(hours => {
    const windowStartMs = assessmentTimeMs - hours * HOUR_MS
    const windowStartKey = timestampKey(windowStartMs)
    const item = { ...base, title: `${hours} h ${base.title}` }
    const historyCount = historyReadings.filter(r => r.timestampKey >= windowStartKey).length
    const inWindow = readings.filter(r => r.timestampKey >= windowStartKey)
    const initialRainfallReading = readings.findLast(r => atOrBefore(r, windowStartMs))
    const evidence = `${formatMonitoringInterval(windowStartMs, assessmentTimeMs)}，分钟雨强积分（mm/min），窗口内有效记录 ${inWindow.length} 条`
    if (historyCount === 0 && realtimeReading && realtimeReading.value > 0) {
      return { ...item, evidence: evidence + '，实时雨强非零且窗口内无有效历史，无法评估' }
    }
    // 空历史时仅用本次研判的一分钟内有效实时零值推定晴天。已有正雨强基准时不能覆盖它。
    if (historyCount === 0 && isCurrentAssessment && realtimeReading?.value === 0 && assessmentTimeMs - realtimeReading.calendarMs <= MINUTE_MS) {
      if (baselineIssue && !initialRainfallReading) return { ...item, evidence: evidence + '，' + baselineIssue }
      if (initialRainfallReading && initialRainfallReading.value > 0) return { ...item, evidence: evidence + '，起点正雨强与实时零值之间缺少历史变化记录' }
      return { ...item, value: 0, rainBand: 0, evidence: `${evidence}，历史无有效记录，实时状态正常且 ${realtimeReading.time} 的有效读数为 0` }
    }
    if (historyCount === 0 && initialRainfallReading && initialRainfallReading.value > 0) {
      return { ...item, evidence: evidence + '，窗口内无有效历史，无法核实起点正雨强的持续时间' }
    }
    if (!initialRainfallReading) {
      return { ...item, evidence: [evidence, baselineIssue || '缺少窗口起点的有效雨强', snapshotIssue].filter(Boolean).join('，') }
    }

    let rainfallRateMmPerMin = initialRainfallReading.value
    let nextReadingIndex = 0
    const minuteRainfallAmountsMm: number[] = []
    for (let minuteStartMs = windowStartMs; minuteStartMs < assessmentTimeMs; minuteStartMs += MINUTE_MS) {
      const key = timestampKey(minuteStartMs)
      while (nextReadingIndex < inWindow.length && inWindow[nextReadingIndex].timestampKey <= key) rainfallRateMmPerMin = inWindow[nextReadingIndex++].value
      minuteRainfallAmountsMm.push(rainfallRateMmPerMin)
    }
    const rainfallMm = sumReadings(minuteRainfallAmountsMm)
    if (!Number.isFinite(rainfallMm)) return { ...item, evidence: evidence + '，积分结果无效' }
    const rainBand = rainfallMm < 50 ? 0 : hours === 12 ? 1 : hours === 6 ? 2 : rainfallMm >= 100 ? 4 : 3
    const realtime = mergedRealtimeReading && mergedRealtimeReading.timestampKey >= windowStartKey ? `，含 ${mergedRealtimeReading.time} 实时读数` : ''
    return { ...item, value: rainfallMm, rainBand, evidence: `${evidence}，起点沿用 ${initialRainfallReading.time} 的 ${initialRainfallReading.value} mm/min${realtime}` }
  })
}

async function assessInflow(history: History, assessmentTimeMs: number, signal: AbortSignal) {
  const hourWindowEndMs = Math.floor(assessmentTimeMs / HOUR_MS) * HOUR_MS
  const observationStartMs = hourWindowEndMs - DAY_MS
  const baselineStartMs = hourWindowEndMs - 8 * DAY_MS
  const periods = `观测期 ${formatMonitoringInterval(observationStartMs, hourWindowEndMs)}，基线期 ${formatMonitoringInterval(baselineStartMs, observationStartMs)}`
  let hourlyReadings: ValidMonitoringReading[]
  try {
    hourlyReadings = await history(baselineStartMs, hourWindowEndMs)
  } catch (error) {
    signal.throwIfAborted()
    return { evidence: `${periods}，小时统计不可用，${formatMonitoringError(error)}` }
  }

  // StaTime 是小时起点。历史读数已核验整点、状态及测点归属。
  const flowRateByHour = new Map(hourlyReadings.map(r => [r.calendarMs, r.value]))
  const issues: string[] = []
  function calculatePeriodVolumeM3(period: string, periodStartMs: number, periodEndMs: number) {
    const hourlyFlowRatesM3PerMin: number[] = []
    const missingHourRanges: string[] = []
    for (let t = periodStartMs; t < periodEndMs;) {
      const flow = flowRateByHour.get(t)
      if (flow !== undefined) {
        hourlyFlowRatesM3PerMin.push(flow)
        t += HOUR_MS
      } else {
        const from = t
        while (t < periodEndMs && !flowRateByHour.has(t)) t += HOUR_MS
        missingHourRanges.push(formatMonitoringInterval(from, t))
      }
    }
    if (!missingHourRanges.length) return sumReadings(hourlyFlowRatesM3PerMin) * 60
    issues.push(`${period}缺少 ${(periodEndMs - periodStartMs) / HOUR_MS - hourlyFlowRatesM3PerMin.length} 小时（${missingHourRanges.join('、')}）`)
  }
  const observationVolumeM3 = calculatePeriodVolumeM3('观测期', observationStartMs, hourWindowEndMs)
  const baselineVolumeM3 = calculatePeriodVolumeM3('基线期', baselineStartMs, observationStartMs)
  const baselineDailyVolumeM3 = baselineVolumeM3 === undefined ? undefined : baselineVolumeM3 / 7
  if (baselineDailyVolumeM3 === 0) issues.push('基线为零，无法计算增幅')
  const evidence = [periods,
    observationVolumeM3 === undefined ? '' : `24 h 总量 ${observationVolumeM3.toFixed(2)} m³`,
    baselineVolumeM3 === undefined ? '' : `前 7 天总量 ${baselineVolumeM3.toFixed(2)} m³`,
    baselineDailyVolumeM3 === undefined ? '' : `前 7 天日均 ${baselineDailyVolumeM3.toFixed(2)} m³`, ...issues].filter(Boolean).join('，')
  if (observationVolumeM3 === undefined || !baselineDailyVolumeM3) return { evidence }
  const inflowIncreasePercent = Number(((observationVolumeM3 - baselineDailyVolumeM3) / baselineDailyVolumeM3 * 100).toPrecision(14))
  return { value: inflowIncreasePercent, grade: [30, 50, 80, 100].filter(limit => inflowIncreasePercent >= limit).length, evidence }
}

const timestampKey = (ms: number) => formatPlatformCalendarTime(ms) + '.0000000'
const atOrBefore = (r: Pick<ParsedPlatformReading, 'timestampKey'>, time: number) => r.timestampKey <= timestampKey(time)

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
