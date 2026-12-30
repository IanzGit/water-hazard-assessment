import type { Execution } from '../../../../../shared/plugin-contract.ts'
import { authorizeTool } from '../../../../../shared/runtime/authorization.ts'
import { GEOLOGY_TOOL_NAME, formatWarningGrade, getCurrentTime } from '../../contracts.ts'
import {
  BOREHOLE_WATER_LEVEL_RULE, DRAINAGE_WARNING_RULE, INFLOW_WARNING_RULE, RAINFALL_RULE,
} from './assessment-rules.ts'
import type {
  MonitoringMetric, BoreholeSelection, DynamicAssessmentResult, MonitoringSource,
  MonitoringQuery, MonitoringSnapshot,
} from '../../contracts.ts'
import { asRecord, loadPlatformStationCodes, type ConfigFields, type MineConfig, type MineDataContext } from './mine-data.ts'

// 监测数据接入：仅此处处理 DSH 服务、平台响应、点号映射、来源记录及复核。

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
export function createMonitoringAccess(ctx: any, exec: Execution, tool: string): {
  read: ReadMonitoringRows
  authorizeSources: () => Promise<void>
  buildSource: () => MonitoringSource | null
} {
  const service = ctx.coalApplication.services.forPlugin('water-hazard-assessment', tool)
  const requestSources: MonitoringSource['requests'] = []
  let requestSequence = 0

  const read: ReadMonitoringRows = async (request, signal) => {
    signal.throwIfAborted()
    const requestSource = { action: request.action, path: request.path, params: request.params, complete: false }
    requestSources.push(requestSource)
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
    // 已通过平台响应完整性校验的原始行，由本次查询或研判分项解释字段。
    return rows
  }

  async function authorizeSources(): Promise<void> {
    if (requestSources.length) await authorizeTool(ctx.shellRuntime, exec, GEOLOGY_TOOL_NAME)
  }

  function buildSource(): MonitoringSource | null {
    if (!requestSources.length) return null // 本轮未向平台发出监测请求。
    return {
      system: 'control-platform', // 监测数据来源系统。
      sourceTools: [tool, GEOLOGY_TOOL_NAME], // 发起查询的业务工具及取数所需的地质工具。
      requests: requestSources.slice(), // 每项记录动作、路径、参数及数据完整性，供溯源。
    }
  }

  return {
    read, // 读取响应完整的平台数据并登记请求。
    authorizeSources, // 在发布成果前复核本次取数的地质工具权限。
    buildSource, // 整理已登记的请求，供业务结果或任务记录保存。
  }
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
    calendarMs, // 用 UTC 编码的北京时间日历毫秒值，供时间窗计算。
    time: fraction ? `${wholeSeconds}.${fraction}` : wholeSeconds, // 保留源小数秒精度的展示时间。
    timestampKey: `${wholeSeconds}.${fractionalSeconds}`, // 补齐七位小数秒，供排序、去重和精确边界比较。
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

type PlatformMonitoringPoint = { pointId: number; unit: string }
type ParsedPlatformReading = ReturnType<typeof parsePlatformCalendarTime> & { value: number | null; isValid: boolean }
type ValidMonitoringReading = ReturnType<typeof parsePlatformCalendarTime> & { value: number }
type History = (startMs: number, endMs: number) => Promise<ValidMonitoringReading[]>
const MINUTE_MS = 60_000
const MAX_HISTORY_RECORDS = 150_000
const HISTORY_SEGMENT_MS = 7 * DAY_MS

function resolvePlatformMonitoringPoint(rows: MonitoringApiRow[], code: string): PlatformMonitoringPoint | undefined {
  const definition = rows.find(row => row.Code === code)
  if (!definition) return undefined
  return {
    pointId: Number(definition.PointId), // 平台查询使用的内部测点 ID。
    unit: normalizeUnit(definition.Unit), // 统一单位写法后用于监测展示。
  }
}

function parsePlatformMonitoringReading(
  row: MonitoringApiRow, kind: 'raw' | 'hourly' | 'realtime',
): ParsedPlatformReading {
  const isHourly = kind === 'hourly'
  const observedAt = parsePlatformCalendarTime(isHourly ? row.StaTime : row.ValueTime)
  if (isHourly && !observedAt.timestampKey.endsWith(':00:00.0000000')) {
    throw new WaterHazardAPIError('小时数据未对齐整点')
  }
  const value = parseMonitoringValue(isHourly ? row.AvgValue : row.Value)
  const isValidStatus = isHourly ? matchesPlatformId(row.StatusId, 1) : isMarkedValid(row.ValueValid) &&
    (kind !== 'realtime' || (matchesPlatformId(row.DevStatusId, 110) && matchesPlatformId(row.ValueStatusId, 1)))
  return {
    ...observedAt, // 采集或小时统计时间，含时间窗、显示与精确排序所需的形式。
    value, // 原始读数或小时均值，无法换成有限数值时为空。
    isValid: isValidStatus && value !== null, // 同时通过源状态与数值校验才算有效。
  }
}

async function readAssessmentHistory(
  read: ReadMonitoringRows, pointId: number, metric: MonitoringMetric,
  windowStartMs: number, windowEndMs: number, signal: AbortSignal,
) {
  const kind = metric === 'inflow' ? 'hourly' : 'raw'
  const rows = await readMonitoringApi(read, kind, {
    pointIds: String(pointId),
    startTime: formatPlatformCalendarTime(windowStartMs), endTime: formatPlatformCalendarTime(windowEndMs),
  }, signal)
  const samplesByTime = new Map<string, ValidMonitoringReading>()
  for (const row of rows) {
    const sample = parsePlatformMonitoringReading(row, kind)
    if (sample.calendarMs < windowStartMs || sample.calendarMs >= windowEndMs) {
      throw new WaterHazardAPIError('历史数据超出请求区间')
    }
    if (!sample.isValid || sample.value === null || (sample.value < 0 && metric !== 'borehole')) continue
    samplesByTime.set(sample.timestampKey, { ...sample, value: sample.value })
  }
  return [...samplesByTime.values()].sort((first, second) => first.timestampKey.localeCompare(second.timestampKey))
}

async function readRainSnapshot(read: ReadMonitoringRows, pointId: number, assessmentTimeMs: number, signal: AbortSignal) {
  const rows = await readMonitoringApi(read, 'realtime', { pointIds: String(pointId) }, signal)
  if (!rows.length) return undefined
  const sample = parsePlatformMonitoringReading(rows[0], 'realtime')
  if (!atOrBefore(sample, assessmentTimeMs)) return undefined
  if (!sample.isValid || sample.value === null || sample.value < 0) {
    throw new WaterHazardAPIError('测点状态异常或实时读数无效')
  }
  return {
    ...sample, // 已校验的实时采集时间和状态。
    value: sample.value, // 非负实时雨强（mm/min），供窗口积分或核实无降雨。
  }
}

// 监测浏览保留重复原始记录及无效状态。

export function validateMonitoringQuery(input: unknown): MonitoringQuery {
  const args = asRecord(input)
  // 当前值模式只需模式标识，按静态台账的测点取数。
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
  if (windowStart.calendarMs >= windowEnd.calendarMs || windowEnd.calendarMs > resolveAssessmentTime(undefined, Date.now()) + 1000)
    throw Error('历史查询时段无效')
  // 限制单次任务拆分出的上游请求数量，防止异常年份导致无界取数。
  if (windowEnd.calendarMs - windowStart.calendarMs > 366 * DAY_MS) throw Error('单次查询最多 366 天，请分段查询')
  return {
    mode: 'history', // 依据时间范围读取单点历史。
    code, // 用户选中的测点台账编码。
    start: windowStart.time, // 北京时间起点，包含此时刻。
    end: windowEnd.time, // 北京时间终点，不包含此时刻。
    interval, // 原始读数或小时均值。
  }
}

export async function queryMonitoring(
  context: MineDataContext, job: MonitoringQuery, read: ReadMonitoringRows,
): Promise<MonitoringSnapshot> {
  const { mine, signal } = context
  const stationCodes = job.mode === 'current'
    ? await loadPlatformStationCodes(context) : []
  const subSysId = Number(mine.subSysId)
  if (!Number.isFinite(subSysId)) throw Error('未配置有效的水文监测子系统')
  const pointRows = await readMonitoringApi(read, 'points', { subSysId }, signal)
  const resolveStation = (code: string) => resolvePlatformMonitoringPoint(pointRows, code)
  const fetchedAt = formatPlatformCalendarTime(resolveAssessmentTime(undefined, Date.now()))
  if (job.mode === 'current') {
    const points = stationCodes.map(resolveStation)
    const ids = points.flatMap(point => point ? [point.pointId] : [])
    const currentRows = ids.length
      ? await readMonitoringApi(read, 'realtime', { pointIds: ids.join(',') }, signal)
      : []
    const readings = points.map((point, index) => {
      let sample: ParsedPlatformReading | undefined
      let status: string
      if (!point) status = '未找到测点'
      else {
        const rows = currentRows.filter(row => matchesPlatformId(row.PointId, point.pointId))
        if (!rows.length) status = '无数据'
        else if (rows.length !== 1) status = '数据异常'
        else {
          try {
            sample = parsePlatformMonitoringReading(rows[0], 'realtime')
            const platformStatus = [rows[0].ValueStatusName, rows[0].DevStatusName, rows[0].StatusTxt]
            status = platformStatus.some(text => typeof text === 'string' && /过期|陈旧|数据超时/.test(text)) ? '数据已过期'
              : sample.isValid ? '有效' : '无效'
          } catch (error) {
            signal.throwIfAborted()
            status = formatMonitoringError(error)
          }
        }
      }
      return {
        code: stationCodes[index], // 台账编码，用于将读数回填到对应测点。
        unit: point?.unit ?? '', // 测点单位，未取得定义时为空字符串。
        time: sample?.time ?? '', // 实际观测时间，无读数时为空字符串。
        value: sample?.value ?? null, // 当前读数，缺失时为空。保留数值 0，有效性见 status。
        status, // 读数状态或缺项原因，供页面显示。
      }
    })
    return {
      job, // 工作台匹配本次实时查询的请求。
      fetchedAt, // 本次查询的北京时间。
      readings, // 每条读数独立携带测点编码与单位。
    }
  }

  const point = resolveStation(job.code)
  if (!point) throw Error('未找到测点')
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
      const sample = parsePlatformMonitoringReading(row, job.interval)
      if (sample.calendarMs < cursor || sample.calendarMs >= next) throw Error('时间超出请求区间')
      samplesInRange.push(sample)
    }
    cursor = next
  }
  const readings = samplesInRange.sort((first, second) => first.timestampKey.localeCompare(second.timestampKey))
    .map(sample => ({
      time: sample.time, // 保留采集或小时统计时间的源精度。
      value: sample.value, // 源数值，无法解析时为空。
      status: sample.isValid ? '有效' : '无效', // 用于历史表格和曲线区分无效读数。
    }))
  return {
    job, // 包含本次单点历史查询的测点编码及时间范围。
    fetchedAt, // 本次查询的北京时间。
    unit: point.unit, // 单点历史的统一单位，无记录时仍保留。
    readings, // 按时间排列的历史读数，保留合法重复采样。
  }
}

// 动态风险计算。按统一判据处理四类监测时间序列并组织分项结果。

export function resolveAssessmentTime(input: string | undefined, currentTime = getCurrentTime()): number {
  const currentTimeCalendarMs = Math.floor(currentTime / 1000) * 1000 + BEIJING_OFFSET_MS
  if (input === undefined || input === formatBeijingDate(currentTimeCalendarMs)) return currentTimeCalendarMs
  const assessmentTimeMs = CALENDAR_DATE.test(input)
    ? parseBeijingCalendarDate(input) + DAY_MS - 1000
    : parsePlatformCalendarTime(input).calendarMs
  if (assessmentTimeMs > currentTimeCalendarMs) throw new Error('研判时刻不能晚于当前北京时间')
  return assessmentTimeMs
}

const monitoringPointCode = (binding: ConfigFields): string | null =>
  typeof binding.code === 'string' && binding.code.trim() ? binding.code : null

export async function analyzeDynamicWarnings(
  source: ReadMonitoringRows | 'unavailable' | 'unauthorized',
  mine: MineConfig, borehole: BoreholeSelection, assessmentTimeMs: number, signal: AbortSignal, isCurrentAssessment = false,
): Promise<DynamicAssessmentResult> {
  const rainfallBinding = asRecord(mine.rainfall)
  const inflowBinding = asRecord(mine.inflow)
  const drainageBinding = asRecord(mine.drainage)
  const boreholeBinding = asRecord(asRecord(mine.boreholes)[borehole.boreholeId ?? ''])

  function requirePointId(binding: ConfigFields): number {
    signal.throwIfAborted()
    const pointId = Number(binding.pointId)
    if (!Number.isSafeInteger(pointId) || pointId <= 0 || !monitoringPointCode(binding)) {
      throw new WaterHazardAPIError('未配置有效监测测点')
    }
    return pointId
  }

  const readRows: ReadMonitoringRows = typeof source === 'function' ? source : async () => {
    throw new WaterHazardAPIError(source === 'unauthorized' ? '动态来源未获授权' : '动态数据服务不可用')
  }
  const historyFor = (binding: ConfigFields, metric: MonitoringMetric): History =>
    async (start, end) => readAssessmentHistory(readRows, requirePointId(binding), metric, start, end, signal)

  const { rainfall3h, rainfall6h, rainfall12h } = await assessRainfall(
    monitoringPointCode(rainfallBinding), historyFor(rainfallBinding, 'rainfall'),
    () => readRainSnapshot(readRows, requirePointId(rainfallBinding), assessmentTimeMs, signal),
    assessmentTimeMs, isCurrentAssessment, signal,
  )
  const inflow = await assessInflow(
    monitoringPointCode(inflowBinding), historyFor(inflowBinding, 'inflow'), assessmentTimeMs, signal,
  )
  const drainage = await assessDrainage(
    monitoringPointCode(drainageBinding), historyFor(drainageBinding, 'drainage'), assessmentTimeMs, signal,
  )
  const boreholeWaterLevel = await assessBorehole(
    borehole, monitoringPointCode(boreholeBinding), historyFor(boreholeBinding, 'borehole'), assessmentTimeMs, signal,
  )
  signal.throwIfAborted()
  return {
    rainfall3h, rainfall6h, rainfall12h, // 各个约定时窗的累计雨量及条件。
    inflow, // 观测期涌水量相对历史日均的增幅及等级，供综合预警使用。
    drainage, // 当日最新有效累计排水量及分项等级。
    boreholeWaterLevel, // 指定长观孔的水位降幅及其等级，对应综合 C4。
  }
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

type RainfallAssessment = DynamicAssessmentResult['rainfall3h']

async function assessRainfall(
  pointCode: string | null, history: History, snapshot: () => Promise<ValidMonitoringReading | undefined>,
  assessmentTimeMs: number, isCurrentAssessment: boolean, signal: AbortSignal,
): Promise<Pick<DynamicAssessmentResult, 'rainfall3h' | 'rainfall6h' | 'rainfall12h'>> {
  const { windows, realtimeZeroMaxAgeMinutes, intensityUnit, unit } = RAINFALL_RULE
  const oldestWindowStartMs = assessmentTimeMs - Math.max(...Object.values(windows).map(window => window.hours)) * HOUR_MS
  let historyReadings: ValidMonitoringReading[] = []
  let realtimeReading: ValidMonitoringReading | undefined
  let priorRainfallReading: ValidMonitoringReading | undefined
  let historyIssue: string | null = null
  let snapshotIssue: string | null = null
  let baselineIssue: string | null = null
  try {
    historyReadings = (await history(oldestWindowStartMs, assessmentTimeMs + 1000)).filter(r => atOrBefore(r, assessmentTimeMs))
    try {
      realtimeReading = await snapshot()
      if (!realtimeReading) snapshotIssue = '无不晚于研判时刻的实时读数'
    } catch (error) {
      signal.throwIfAborted()
      snapshotIssue = '实时雨强不可用，' + formatMonitoringError(error)
      if (isCurrentAssessment) throw new WaterHazardAPIError(snapshotIssue)
    }

    if (!historyReadings[0] || !atOrBefore(historyReadings[0], oldestWindowStartMs)) {
      try {
        priorRainfallReading = await earlierReading(history, oldestWindowStartMs, signal, 12 * HOUR_MS)
      } catch (error) {
        signal.throwIfAborted()
        baselineIssue = '起点前雨强回溯未完成，' + formatMonitoringError(error)
      }
    }
  } catch (error) {
    signal.throwIfAborted()
    historyIssue = formatMonitoringError(error)
  }

  const readingsByTime = new Map(historyReadings.map(r => [r.timestampKey, r]))
  if (priorRainfallReading) readingsByTime.set(priorRainfallReading.timestampKey, priorRainfallReading)
  const mergedRealtimeReading = realtimeReading && (realtimeReading.calendarMs >= oldestWindowStartMs || !baselineIssue) &&
    !readingsByTime.has(realtimeReading.timestampKey) ? realtimeReading : undefined
  if (mergedRealtimeReading) readingsByTime.set(mergedRealtimeReading.timestampKey, mergedRealtimeReading)
  const readings = [...readingsByTime.values()].sort((a, b) => a.timestampKey.localeCompare(b.timestampKey))

  function calculateWindowRainfall(window: (typeof windows)[keyof typeof windows]): RainfallAssessment {
    const { hours } = window
    const windowStartMs = assessmentTimeMs - hours * HOUR_MS
    const windowStartKey = timestampKey(windowStartMs)
    const historyCount = historyReadings.filter(r => r.timestampKey >= windowStartKey).length
    const inWindow = readings.filter(r => r.timestampKey >= windowStartKey)
    const initialRainfallReading = readings.findLast(r => atOrBefore(r, windowStartMs))
    let cumulativeRainfallMm: number | null = null
    let inferredFromZeroReading: ValidMonitoringReading | undefined
    let usedRealtimeReading: ValidMonitoringReading | undefined
    let unavailableReason = historyIssue
    if (!historyIssue) {
      if (historyCount === 0 && realtimeReading && realtimeReading.value > 0) {
        unavailableReason = '实时雨强非零且窗口内无有效历史，无法评估'
      } else if (historyCount === 0 && isCurrentAssessment && realtimeReading?.value === 0 &&
          assessmentTimeMs - realtimeReading.calendarMs <= realtimeZeroMaxAgeMinutes * MINUTE_MS) {
        // 空历史只用时效内的有效实时零值推定晴天，已有正雨强基准时不能覆盖它。
        if (baselineIssue && !initialRainfallReading) unavailableReason = baselineIssue
        else if (initialRainfallReading && initialRainfallReading.value > 0) {
          unavailableReason = '起点正雨强与实时零值之间缺少历史变化记录'
        } else {
          cumulativeRainfallMm = 0
          inferredFromZeroReading = realtimeReading
        }
      } else if (historyCount === 0 && initialRainfallReading && initialRainfallReading.value > 0) {
        unavailableReason = '窗口内无有效历史，无法核实起点正雨强的持续时间'
      } else if (!initialRainfallReading) {
        unavailableReason = [baselineIssue || '缺少窗口起点的有效雨强', snapshotIssue].filter(Boolean).join('，')
      } else {
        let currentReading = initialRainfallReading
        let nextReadingIndex = 0
        const minuteRainfallAmountsMm: number[] = []
        for (let minuteStartMs = windowStartMs; minuteStartMs < assessmentTimeMs; minuteStartMs += MINUTE_MS) {
          const key = timestampKey(minuteStartMs)
          while (nextReadingIndex < inWindow.length && inWindow[nextReadingIndex].timestampKey <= key) {
            currentReading = inWindow[nextReadingIndex++]
          }
          minuteRainfallAmountsMm.push(currentReading.value)
          if (currentReading === mergedRealtimeReading) usedRealtimeReading = currentReading
        }
        const rainfallMm = sumReadings(minuteRainfallAmountsMm)
        if (Number.isFinite(rainfallMm)) cumulativeRainfallMm = rainfallMm
        else unavailableReason = '累计雨量计算结果无效'
      }
    }
    const rainfallCondition = cumulativeRainfallMm === null ? null :
      window.levels.findLast(level => !('minInclusive' in level) || cumulativeRainfallMm >= level.minInclusive)!.grade
    let description: string | null = null
    if (cumulativeRainfallMm !== null) {
      const interval = formatMonitoringInterval(windowStartMs, assessmentTimeMs)
      if (inferredFromZeroReading) {
        description = `北京时间${interval}期间无有效历史雨强记录。` +
          `雨量测点状态正常，${inferredFromZeroReading.time}的有效实时雨强为 0 ${intensityUnit}，据此推定近${hours}小时累计降雨量为 0 ${unit}。`
        if (initialRainfallReading && initialRainfallReading !== inferredFromZeroReading) {
          description += `窗口起点的参考雨强为 ${initialRainfallReading.value} ${intensityUnit}（${initialRainfallReading.time}）。`
        }
      } else {
        description = `根据矿井降雨监测数据，统计北京时间${interval}期间的累计降雨量。` +
          `近${hours}小时累计降雨量为 ${Number(cumulativeRainfallMm.toFixed(6))} ${unit}。窗口内有效记录 ${inWindow.length} 条。`
        if (initialRainfallReading) {
          const readingKind = initialRainfallReading === usedRealtimeReading ? '实时雨强' : '雨强'
          description += `窗口起点沿用 ${initialRainfallReading.time} 采集的${readingKind} ${initialRainfallReading.value} ${intensityUnit}。`
        }
        if (usedRealtimeReading && usedRealtimeReading !== initialRainfallReading) {
          description += `统计采用了 ${usedRealtimeReading.time} 采集的实时雨强 ${usedRealtimeReading.value} ${intensityUnit}。`
        }
      }
    }
    return {
      pointCode, // 绑定的雨量测点编码。
      cumulativeRainfallMm, // 按分钟雨强积分得到的累计量（mm），无法求得时为空。
      rainfallCondition, // 指定窗口的雨量条件档位，0 表示未达阈值。
      description, // 雨量条件及统计时段、有效记录和雨强依据。
      unavailableReason, // 无法计算累计雨量的原因，有效零值时为空。
    }
  }

  const rainfall3h = calculateWindowRainfall(windows.rainfall3h)
  const rainfall6h = calculateWindowRainfall(windows.rainfall6h)
  const rainfall12h = calculateWindowRainfall(windows.rainfall12h)
  return { rainfall3h, rainfall6h, rainfall12h }
}

type InflowPeriod = {
  totalVolumeM3: number | null
  missingHourCount: number | null
  missingHourRanges: string[]
}

function calculateInflowPeriod(
  flowRateByHour: Map<number, number> | null, startMs: number, endMs: number,
): InflowPeriod {
  const hourlyFlowRatesM3PerMin: number[] = []
  const missingHourRanges: string[] = []
  if (flowRateByHour) {
    for (let hourMs = startMs; hourMs < endMs;) {
      const flowRate = flowRateByHour.get(hourMs)
      if (flowRate !== undefined) {
        hourlyFlowRatesM3PerMin.push(flowRate)
        hourMs += HOUR_MS
      } else {
        const gapStartMs = hourMs
        while (hourMs < endMs && !flowRateByHour.has(hourMs)) hourMs += HOUR_MS
        missingHourRanges.push(formatMonitoringInterval(gapStartMs, hourMs))
      }
    }
  }
  const totalVolumeM3 = flowRateByHour && !missingHourRanges.length ? sumReadings(hourlyFlowRatesM3PerMin) * (HOUR_MS / MINUTE_MS) : null
  return {
    totalVolumeM3: totalVolumeM3 !== null && Number.isFinite(totalVolumeM3) ? totalVolumeM3 : null, // 该期完整的累计涌水量（m³）。
    missingHourCount: flowRateByHour ? (endMs - startMs) / HOUR_MS - hourlyFlowRatesM3PerMin.length : null, // 缺小时数，查询失败时为空。
    missingHourRanges, // 合并相邻的缺小时区间，供说明缺项原因。
  }
}

async function assessInflow(
  pointCode: string | null, history: History, assessmentTimeMs: number, signal: AbortSignal,
): Promise<DynamicAssessmentResult['inflow']> {
  const hourWindowEndMs = Math.floor(assessmentTimeMs / HOUR_MS) * HOUR_MS
  const { observationHours, baselineDays, volumeUnit } = INFLOW_WARNING_RULE
  const observationStartMs = hourWindowEndMs - observationHours * HOUR_MS
  const baselineStartMs = observationStartMs - baselineDays * DAY_MS
  let flowRateByHour: Map<number, number> | null = null
  let historyIssue: string | null = null
  try {
    // StaTime 是小时起点。历史读数已核验整点、状态和记录时间。
    const hourlyReadings = await history(baselineStartMs, hourWindowEndMs)
    flowRateByHour = new Map(hourlyReadings.map(r => [r.calendarMs, r.value]))
  } catch (error) {
    signal.throwIfAborted()
    historyIssue = '小时统计不可用，' + formatMonitoringError(error)
  }
  const observationPeriod = calculateInflowPeriod(flowRateByHour, observationStartMs, hourWindowEndMs)
  const baselinePeriod = calculateInflowPeriod(flowRateByHour, baselineStartMs, observationStartMs)
  const observationVolumeM3 = observationPeriod.totalVolumeM3
  const baselineVolumeM3 = baselinePeriod.totalVolumeM3
  const baselineDailyVolumeM3 = baselineVolumeM3 === null ? null : baselineVolumeM3 / baselineDays
  const increase = observationVolumeM3 !== null && baselineDailyVolumeM3 !== null &&
    baselineDailyVolumeM3 > INFLOW_WARNING_RULE.minimumBaselineExclusiveM3
    ? Number(((observationVolumeM3 - baselineDailyVolumeM3) / baselineDailyVolumeM3 * 100).toPrecision(14)) : null
  const increasePercent = increase !== null && Number.isFinite(increase) ? increase : null
  const warningGrade = increasePercent === null ? null : INFLOW_WARNING_RULE.levels.findLast(level =>
    !('minInclusive' in level) || increasePercent >= level.minInclusive)!.grade

  const unavailableReason = historyIssue ?? (increasePercent === null ? [
    describeInflowGap('观测期', observationPeriod),
    describeInflowGap('基线期', baselinePeriod),
    baselineDailyVolumeM3 === 0 ? '基线为零，无法计算增幅' : null,
  ].filter(Boolean).join('，') || '涌水量计算结果无效' : null)

  const observationInterval = formatMonitoringInterval(observationStartMs, hourWindowEndMs)
  const baselineInterval = formatMonitoringInterval(baselineStartMs, observationStartMs)
  let description = `矿井涌水量监测的最近完整${observationHours}小时观测期为北京时间${observationInterval}` +
    (observationVolumeM3 === null ? '。' : `，累计涌水量为 ${observationVolumeM3.toFixed(2)} ${volumeUnit}。`) +
    `此前连续${baselineDays}天的基线期为${baselineInterval}` +
    (baselineVolumeM3 === null ? '' : `，累计涌水量为 ${baselineVolumeM3.toFixed(2)} ${volumeUnit}`) +
    (baselineDailyVolumeM3 === null ? '。' : `，日均涌水量为 ${baselineDailyVolumeM3.toFixed(2)} ${volumeUnit}。`)
  if (increasePercent !== null && warningGrade !== null) {
    const change = increasePercent === 0 ? '本次涌水量与历史日均水平持平'
      : `与历史日均水平相比，本次涌水量${increasePercent > 0 ? '增加' : '减少'} ${Math.abs(increasePercent)}${INFLOW_WARNING_RULE.unit}`
    const conclusion = warningGrade === 0 ? `未达到涌水量预警阈值，判定为${formatWarningGrade(warningGrade)}`
      : `达到${formatWarningGrade(warningGrade)}条件`
    description += `${change}，${conclusion}。`
  }

  return {
    pointCode, // 绑定的涌水监测点编码。
    increasePercent, // 观测期累计量相比基线日均的变化百分比，基线为零时为空。
    warningGrade, // 增幅预警等级，是综合监测复合和 R1 的输入。
    description, // 两个统计时段、可用水量及涌水变化研判。
    unavailableReason, // 取数、小时覆盖或增幅计算的缺项原因。
  }
}

function describeInflowGap(periodName: string, period: InflowPeriod): string | null {
  if (!period.missingHourCount) return null
  return `${periodName}缺少 ${period.missingHourCount} 小时（${period.missingHourRanges.join('、')}）`
}

async function assessDrainage(
  pointCode: string | null, history: History, assessmentTimeMs: number, signal: AbortSignal,
): Promise<DynamicAssessmentResult['drainage']> {
  const midnightMs = Math.floor(assessmentTimeMs / DAY_MS) * DAY_MS
  let latestReading: ValidMonitoringReading | undefined
  let historyIssue: string | null = null
  try {
    latestReading = (await history(midnightMs, assessmentTimeMs + 1000)).filter(r => atOrBefore(r, assessmentTimeMs)).at(-1)
  } catch (error) {
    signal.throwIfAborted()
    historyIssue = formatMonitoringError(error)
  }
  const dailyDrainageM3 = latestReading?.value ?? null
  const observedAt = latestReading?.time ?? null
  const warningGrade = dailyDrainageM3 === null ? null : DRAINAGE_WARNING_RULE.levels.findLast(level =>
    !('minInclusive' in level) || dailyDrainageM3 >= level.minInclusive)!.grade
  const description = warningGrade === null ? null
    : `根据矿井排水量监测数据，截至北京时间${observedAt}，当日累计排水量为 ${dailyDrainageM3} ${DRAINAGE_WARNING_RULE.unit}。` +
      (warningGrade === 0 ? `当前累计排水量未达到排水量预警阈值，判定为${formatWarningGrade(warningGrade)}。`
        : `按照矿井排水量分级判据，当前排水量达到${formatWarningGrade(warningGrade)}条件。`)
  const unavailableReason = latestReading ? null : historyIssue ?? '当日无有效累计读数'

  return {
    pointCode, // 绑定的排水监测点编码。
    dailyDrainageM3, // 当日截至研判时刻的最新有效累计排水量（m³）。
    warningGrade, // 累计量对应的排水预警等级。
    description, // 当日累计排水量、实际采集时刻及排水量研判。
    unavailableReason, // 取数失败或当日无有效值的原因。
  }
}

const timestampKey = (ms: number) => formatPlatformCalendarTime(ms) + '.0000000'
const atOrBefore = (r: Pick<ParsedPlatformReading, 'timestampKey'>, time: number) => r.timestampKey <= timestampKey(time)

// 回溯只跨过已查全的空白区间。
async function earlierReading(history: History, end: number, signal: AbortSignal, firstSpan: number) {
  const earliest = parseBeijingCalendarDate('0001-01-01')
  for (let span = firstSpan; end > earliest; span *= 2) {
    signal.throwIfAborted()
    const start = Math.max(earliest, end - span)
    const latest = (await history(start, end)).at(-1)
    if (latest) return latest
    end = start
  }
}

export function boreholeWarningGrade(dropM: number, deviationM: number, historicalRangeM: number) {
  return BOREHOLE_WATER_LEVEL_RULE.levels.findLast(({ deviationMustExceedRangeMultiple, minDropMInclusive }) =>
    deviationM > Number((deviationMustExceedRangeMultiple * historicalRangeM).toPrecision(15)) &&
    dropM >= minDropMInclusive)?.grade ?? 0
}

async function assessBorehole(
  selection: BoreholeSelection, pointCode: string | null, history: History, assessmentTimeMs: number, signal: AbortSignal,
): Promise<DynamicAssessmentResult['boreholeWaterLevel']> {
  const { observationHours, baselineDays, minimumBaselineSpanDays, minimumBaselineReadings, unit } =
    BOREHOLE_WATER_LEVEL_RULE
  const referenceTimeMs = assessmentTimeMs - observationHours * HOUR_MS
  const baselineStartMs = referenceTimeMs - baselineDays * DAY_MS
  const referenceKey = timestampKey(referenceTimeMs)
  let historyIssue = selection.unavailableReason
  let historical: ValidMonitoringReading[] = []
  if (!historyIssue) {
    try {
      historical = (await history(baselineStartMs, assessmentTimeMs + 1000)).filter(r => atOrBefore(r, assessmentTimeMs))
    } catch (error) {
      signal.throwIfAborted()
      historyIssue = formatMonitoringError(error)
    }
  }

  const latest = historical.at(-1)
  const baseline = historical.filter(r => r.timestampKey < referenceKey)
  const first = baseline[0]
  const last = baseline.at(-1)
  const spanDays = first && last ? (last.calendarMs - first.calendarMs) / DAY_MS : null
  let reference = historical.findLast(r => r.timestampKey <= referenceKey)
  let unavailableReason = historyIssue
  if (!historyIssue) {
    if (!latest) unavailableReason = '查询区间内无有效历史水位'
    else if (latest.timestampKey <= referenceKey) unavailableReason = '两个截止时刻命中同一条记录，无法计算降幅'
    else if (!reference) {
      // 初次查询找不到参考读数时，按基线时长开始向前回溯。
      try {
        reference = await earlierReading(history, baselineStartMs, signal, baselineDays * DAY_MS)
        if (!reference) unavailableReason = '已查历史无有效参考水位'
      } catch (error) {
        signal.throwIfAborted()
        unavailableReason = '无法确定参考水位，' + formatMonitoringError(error)
      }
    }
  }

  // 从较大的标高相减时去除二进制尾差，避免恰好达到降幅分界时掉档。
  const dropM = latest && reference && !unavailableReason ? Number((reference.value - latest.value).toFixed(12)) : null
  const waterLevelDropM = dropM !== null && Number.isFinite(dropM) ? dropM : null
  const minimumLastTimeKey = first && formatPlatformCalendarTime(first.calendarMs + minimumBaselineSpanDays * DAY_MS) + first.timestampKey.slice(19)
  let meanWaterLevelM: number | null = null
  let maximumVariationM: number | null = null
  let absoluteDeviationM: number | null = null
  let warningGrade: number | null = null
  if (dropM !== null && waterLevelDropM === null) unavailableReason = '水位降幅计算结果无效'
  if (waterLevelDropM !== null && latest) {
    if (baseline.length < minimumBaselineReadings || !last || !minimumLastTimeKey || last.timestampKey < minimumLastTimeKey) {
      unavailableReason = `基线需至少 ${minimumBaselineReadings} 条且跨度至少 ${minimumBaselineSpanDays} 天，无法评级`
    } else {
      const levels = baseline.map(r => r.value)
      const average = sumReadings(levels) / levels.length
      let minimum = levels[0], maximum = levels[0]
      for (const level of levels) {
        minimum = Math.min(minimum, level)
        maximum = Math.max(maximum, level)
      }
      const range = Number((maximum - minimum).toFixed(12))
      const deviation = Number(Math.abs(latest.value - average).toFixed(12))
      meanWaterLevelM = Number.isFinite(average) ? average : null
      maximumVariationM = Number.isFinite(range) ? range : null
      absoluteDeviationM = Number.isFinite(deviation) ? deviation : null
      if (maximumVariationM !== null && absoluteDeviationM !== null) {
        warningGrade = boreholeWarningGrade(waterLevelDropM, absoluteDeviationM, maximumVariationM)
      } else unavailableReason = '历史水位统计结果无效，无法评级'
    }
  }

  const distance = selection.distanceM === null ? '' : `距工作面 ${selection.distanceM.toFixed(2)} m 的`
  const selectionDescription = selection.boreholeId
    ? `根据工作面空间位置，选取${distance}${selection.boreholeId}长观孔开展水位分析。` : null
  const skippedDescription = selection.skippedBoreholeIds.length
    ? `候选孔 ${selection.skippedBoreholeIds.join('、')} 因坐标缺失或无效未参与选孔。` : null
  const waterLevelChange = waterLevelDropM === null ? null : waterLevelDropM === 0 ? `按${observationHours}小时观测窗口比较，水位未发生变化。`
    : `按${observationHours}小时观测窗口比较，水位${waterLevelDropM > 0 ? '下降' : '上升'} ${Math.abs(waterLevelDropM)} ${unit}。`
  const baselineDescription = historyIssue ? null
    : `此前${baselineDays}天历史水位统计时段为北京时间${formatMonitoringInterval(baselineStartMs, referenceTimeMs)}，有效观测 ${baseline.length} 条` +
      (spanDays !== null && first && last ? `，首末观测时间为 ${first.time} 至 ${last.time}，实际覆盖 ${spanDays.toFixed(2)} 天。` : '。')
  const statistics = [
    meanWaterLevelM === null ? null : `平均水位为 ${meanWaterLevelM.toFixed(3)} ${unit}`,
    maximumVariationM === null ? null : `最大变幅为 ${maximumVariationM} ${unit}`,
    absoluteDeviationM === null ? null : `当前水位绝对偏差为 ${absoluteDeviationM} ${unit}`,
  ].filter(Boolean).join('，')
  const conclusion = warningGrade === null ? null : warningGrade === 0
    ? `按矿井暂行判据，未达到长观孔水位预警阈值，判定为${formatWarningGrade(warningGrade)}。`
    : `按矿井暂行判据，判定为${formatWarningGrade(warningGrade)}。`
  const description = [
    selectionDescription, skippedDescription,
    reference && reference !== latest ? `参考水位为 ${reference.value} ${unit}（${reference.time}）。` : null,
    latest ? `最新水位为 ${latest.value} ${unit}（${latest.time}）。` : null,
    waterLevelChange, baselineDescription, statistics ? statistics + '。' : null, conclusion,
  ].filter(Boolean).join('') || null

  return {
    pointCode, // 所选长观孔对应的监测点编码。
    boreholeId: selection.boreholeId, // 通过空间关联选中的长观孔编号。
    waterLevelDropM, // 参考标高减最新标高（m），正值表示下降，两时刻命中同一条记录时为空。
    warningGrade, // 综合 C4 所用的水位预警等级，基线不足时可保留降幅但等级为空。
    description, // 选孔依据、水位变化、基线统计和矿井暂行判据下的研判。
    unavailableReason, // 无法选孔、取数、计算降幅或确定等级的原因。
  }
}
