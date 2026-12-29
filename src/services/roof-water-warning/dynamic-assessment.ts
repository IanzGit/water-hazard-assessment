import type { Execution } from '../../../../../shared/plugin-contract.ts'
import { authorizeTool } from '../../../../../shared/runtime/authorization.ts'
import { GEOLOGY_TOOL_NAME } from '../../contracts.ts'
import type {
  MonitoringMetric, BoreholeSelection, DynamicAssessmentResult, MonitoringSource,
  MonitoringQuery, MonitoringReading, MonitoringSnapshot,
} from '../../contracts.ts'
import { asRecord, type ConfigFields, type MineConfig } from './mine-data.ts'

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

type PlatformMonitoringPoint = { pointId: number; code: string; name: string; unit: string }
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
    code, // 台账与平台目录匹配的测点编码。
    unit: normalizeUnit(definition.Unit), // 统一单位写法后用于监测展示。
    name: typeof definition.Name === 'string' ? definition.Name.trim() : '', // 平台目录中的测点名称。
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
  if (windowStart.calendarMs >= windowEnd.calendarMs || windowEnd.calendarMs > resolveAssessmentTime(undefined) + 1000)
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
  mine: MineConfig,
  codes: string[],
  job: MonitoringQuery,
  read: ReadMonitoringRows,
  signal: AbortSignal,
): Promise<MonitoringSnapshot> {
  const subSysId = Number(mine.subSysId)
  if (!Number.isFinite(subSysId)) throw Error('未配置有效的水文监测子系统')
  const pointRows = await readMonitoringApi(read, 'points', { subSysId }, signal)
  const resolveStation = (code: string) => resolvePlatformMonitoringPoint(pointRows, code)
  const fetchedAt = formatPlatformCalendarTime(resolveAssessmentTime(undefined))
  let readings: MonitoringReading[]
  let unit: string | null = null
  if (job.mode === 'current') {
    const points = codes.map(resolveStation)
    const ids = points.flatMap(point => point ? [point.pointId] : [])
    const currentRows = ids.length
      ? await readMonitoringApi(read, 'realtime', { pointIds: ids.join(',') }, signal)
      : []
    readings = points.map((point, index) => {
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
            status = sample.isValid ? '有效' : '无效'
          } catch (error) {
            signal.throwIfAborted()
            status = formatMonitoringError(error)
          }
        }
      }
      return {
        code: codes[index], // 台账编码，用于将读数回填到对应测点。
        unit: point?.unit ?? '', // 测点单位，未取得定义时为空字符串。
        time: sample?.time ?? '', // 实际观测时间，无读数时为空字符串。
        value: sample?.value ?? null, // 当前读数，缺失时为空。保留数值 0，有效性见 status。
        status, // 读数状态或缺项原因，供页面显示。
      }
    })
  } else {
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
    readings = samplesInRange.sort((first, second) => first.timestampKey.localeCompare(second.timestampKey))
      .map(sample => ({
        code: point.code, // 历史记录所属的测点编码。
        unit: point.unit, // 用于历史表格及趋势图的读数单位。
        time: sample.time, // 实际采集或小时统计时间。
        value: sample.value, // 源数值，无法解析时为空。
        status: sample.isValid ? '有效' : '无效', // 保留数据状态，供页面区分有效读数。
      }))
    unit = point.unit
  }
  return {
    job, // 本次查询请求，工作台用它匹配回执。
    readings, // 当前或历史读数，供快照接口分页交付。
    fetchedAt, // 本次查询的北京时间，供页面标注更新时间。
    unit, // 单点历史的统一单位，当前值模式逐点用各自单位。
  }
}

// 动态风险计算。四类业务各自定义窗口、缺项和判据。

export function resolveAssessmentTime(input: string | undefined, startedAt = Date.now()): number {
  const startedAtCalendarMs = Math.floor(startedAt / 1000) * 1000 + BEIJING_OFFSET_MS
  if (input === undefined || input === formatBeijingDate(startedAtCalendarMs)) return startedAtCalendarMs
  const assessmentTimeMs = CALENDAR_DATE.test(input)
    ? parseBeijingCalendarDate(input) + DAY_MS - 1000
    : parsePlatformCalendarTime(input).calendarMs
  if (assessmentTimeMs > startedAtCalendarMs) throw new Error('研判时刻不能晚于当前北京时间')
  return assessmentTimeMs
}

const monitoringPointCode = (binding: ConfigFields): string | null =>
  typeof binding.code === 'string' && binding.code.trim() ? binding.code : null
const monitoringWindow = (startMs: number, endMs: number): { start: string; end: string } =>
  ({ start: formatPlatformCalendarTime(startMs), end: formatPlatformCalendarTime(endMs) })

export async function analyzeDynamicWarnings(
  source: ReadMonitoringRows | 'unavailable' | 'unauthorized',
  mine: MineConfig, borehole: BoreholeSelection, assessmentTimeMs: number, signal: AbortSignal, isCurrentAssessment = false,
): Promise<DynamicAssessmentResult> {
  const sourceStatus = typeof source === 'function' ? 'available' : source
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
    sourceStatus, // 数据服务可用、不可用或未获授权，具体缺项见各分项。
    rainfall3h, // 截至研判时刻的最近 3 小时雨量及条件。
    rainfall6h, // 截至研判时刻的最近 6 小时雨量及条件。
    rainfall12h, // 截至研判时刻的最近 12 小时雨量及条件。
    inflow, // 24 小时涌水量相对历史日均的增幅及等级，供综合预警使用。
    drainage, // 当日最新有效累计排水量及采集时间。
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
  const oldestWindowStartMs = assessmentTimeMs - 12 * HOUR_MS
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

  function calculateWindowRainfall(hours: 3 | 6 | 12): RainfallAssessment {
    const windowStartMs = assessmentTimeMs - hours * HOUR_MS
    const windowStartKey = timestampKey(windowStartMs)
    const window = monitoringWindow(windowStartMs, assessmentTimeMs)
    const historyCount = historyReadings.filter(r => r.timestampKey >= windowStartKey).length
    const inWindow = readings.filter(r => r.timestampKey >= windowStartKey)
    const initialRainfallReading = readings.findLast(r => atOrBefore(r, windowStartMs))
    let cumulativeRainfallMm: number | null = null
    let startBasis: RainfallAssessment['startBasis'] = null
    let unavailableReason = historyIssue
    let description = historyIssue ? null :
      `${formatMonitoringInterval(windowStartMs, assessmentTimeMs)}，分钟雨强积分（mm/min），窗口内有效记录 ${inWindow.length} 条`
    if (!historyIssue) {
      if (historyCount === 0 && realtimeReading && realtimeReading.value > 0) {
        unavailableReason = '实时雨强非零且窗口内无有效历史，无法评估'
      } else if (historyCount === 0 && isCurrentAssessment && realtimeReading?.value === 0 &&
          assessmentTimeMs - realtimeReading.calendarMs <= MINUTE_MS) {
        // 空历史只用一分钟内有效实时零值推定晴天，已有正雨强基准时不能覆盖它。
        if (baselineIssue && !initialRainfallReading) unavailableReason = baselineIssue
        else if (initialRainfallReading && initialRainfallReading.value > 0) {
          unavailableReason = '起点正雨强与实时零值之间缺少历史变化记录'
        } else {
          cumulativeRainfallMm = 0
          startBasis = 'realtime-zero'
          description += `，历史无有效记录，实时状态正常且 ${realtimeReading.time} 的有效读数为 0`
        }
      } else if (historyCount === 0 && initialRainfallReading && initialRainfallReading.value > 0) {
        unavailableReason = '窗口内无有效历史，无法核实起点正雨强的持续时间'
      } else if (!initialRainfallReading) {
        unavailableReason = [baselineIssue || '缺少窗口起点的有效雨强', snapshotIssue].filter(Boolean).join('，')
      } else {
        let rainfallRateMmPerMin = initialRainfallReading.value
        let nextReadingIndex = 0
        const minuteRainfallAmountsMm: number[] = []
        for (let minuteStartMs = windowStartMs; minuteStartMs < assessmentTimeMs; minuteStartMs += MINUTE_MS) {
          const key = timestampKey(minuteStartMs)
          while (nextReadingIndex < inWindow.length && inWindow[nextReadingIndex].timestampKey <= key) {
            rainfallRateMmPerMin = inWindow[nextReadingIndex++].value
          }
          minuteRainfallAmountsMm.push(rainfallRateMmPerMin)
        }
        const rainfallMm = sumReadings(minuteRainfallAmountsMm)
        if (Number.isFinite(rainfallMm)) {
          cumulativeRainfallMm = rainfallMm
          startBasis = 'observed-rate'
          description += `，起点沿用 ${initialRainfallReading.time} 的 ${initialRainfallReading.value} mm/min`
          if (mergedRealtimeReading && mergedRealtimeReading.timestampKey >= windowStartKey) {
            description += `，含 ${mergedRealtimeReading.time} 实时读数`
          }
        } else unavailableReason = '积分结果无效'
      }
    }
    const rainfallCondition = cumulativeRainfallMm === null ? null :
      cumulativeRainfallMm < 50 ? 0 : hours === 12 ? 1 : hours === 6 ? 2 : cumulativeRainfallMm >= 100 ? 4 : 3
    return {
      pointCode, // 绑定的雨量测点编码。
      window, // 以研判时刻为终点的统计窗，采用北京时间。
      cumulativeRainfallMm, // 按分钟雨强积分得到的累计量（mm），无法求得时为空。
      rainfallCondition, // 指定窗口的雨量条件档位，0 表示未达阈值。
      validReadingCount: historyIssue ? null : inWindow.length, // 时间窗内保留的有效记录数，查询失败时为空。
      // 起点最近有效雨强及实际观测时间，供复核沿用的雨强。
      startReading: !historyIssue && initialRainfallReading
        ? { observedAt: initialRainfallReading.time, rainfallRateMmPerMin: initialRainfallReading.value } : null,
      // 实时雨强候选及其采集时间，用于核查并入历史或确认零值的依据。
      realtimeReading: !historyIssue && realtimeReading
        ? { observedAt: realtimeReading.time, rainfallRateMmPerMin: realtimeReading.value } : null,
      startBasis, // 沿用实测雨强或以近期实时零值推定，无有效依据时为空。
      description, // 正文可展示的积分窗口和读数依据。
      unavailableReason, // 无法计算累计雨量的原因，有效零值时为空。
    }
  }

  return {
    rainfall3h: calculateWindowRainfall(3), // 用于短时强降雨条件判定。
    rainfall6h: calculateWindowRainfall(6), // 用于 6 小时累计雨量条件判定。
    rainfall12h: calculateWindowRainfall(12), // 用于 12 小时累计雨量条件判定。
  }
}

type InflowPeriod = DynamicAssessmentResult['inflow']['observationPeriod']

function calculateInflowPeriod(
  flowRateByHour: Map<number, number> | null, startMs: number, endMs: number,
): InflowPeriod {
  const hourlyFlowRatesM3PerMin: number[] = []
  const missingHourRanges: NonNullable<InflowPeriod['missingHourRanges']> = []
  if (flowRateByHour) {
    for (let hourMs = startMs; hourMs < endMs;) {
      const flowRate = flowRateByHour.get(hourMs)
      if (flowRate !== undefined) {
        hourlyFlowRatesM3PerMin.push(flowRate)
        hourMs += HOUR_MS
      } else {
        const gapStartMs = hourMs
        while (hourMs < endMs && !flowRateByHour.has(hourMs)) hourMs += HOUR_MS
        missingHourRanges.push(monitoringWindow(gapStartMs, hourMs))
      }
    }
  }
  const totalVolumeM3 = flowRateByHour && !missingHourRanges.length ? sumReadings(hourlyFlowRatesM3PerMin) * 60 : null
  return {
    window: monitoringWindow(startMs, endMs), // 已结束的整小时区间，左闭右开。
    totalVolumeM3: totalVolumeM3 !== null && Number.isFinite(totalVolumeM3) ? totalVolumeM3 : null, // 该期完整的累计涌水量（m³）。
    missingHourCount: flowRateByHour ? (endMs - startMs) / HOUR_MS - hourlyFlowRatesM3PerMin.length : null, // 缺小时数，查询失败时为空。
    missingHourRanges: flowRateByHour ? missingHourRanges : null, // 合并相邻的缺小时区间，完整时为空数组。
  }
}

async function assessInflow(
  pointCode: string | null, history: History, assessmentTimeMs: number, signal: AbortSignal,
): Promise<DynamicAssessmentResult['inflow']> {
  const hourWindowEndMs = Math.floor(assessmentTimeMs / HOUR_MS) * HOUR_MS
  const observationStartMs = hourWindowEndMs - DAY_MS
  const baselineStartMs = hourWindowEndMs - 8 * DAY_MS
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
  const baselineDailyVolumeM3 = baselineVolumeM3 === null ? null : baselineVolumeM3 / 7
  const increase = observationVolumeM3 !== null && baselineDailyVolumeM3 !== null && baselineDailyVolumeM3 > 0
    ? Number(((observationVolumeM3 - baselineDailyVolumeM3) / baselineDailyVolumeM3 * 100).toPrecision(14)) : null
  const increasePercent = increase !== null && Number.isFinite(increase) ? increase : null
  const warningGrade = increasePercent === null ? null : [30, 50, 80, 100].filter(limit => increasePercent >= limit).length

  const description = [
    `观测期 ${formatMonitoringInterval(observationStartMs, hourWindowEndMs)}，基线期 ${formatMonitoringInterval(baselineStartMs, observationStartMs)}`,
    observationVolumeM3 === null ? null : `24 h 总量 ${observationVolumeM3.toFixed(2)} m³`,
    baselineVolumeM3 === null ? null : `前 7 天总量 ${baselineVolumeM3.toFixed(2)} m³`,
    baselineDailyVolumeM3 === null ? null : `前 7 天日均 ${baselineDailyVolumeM3.toFixed(2)} m³`,
  ].filter(Boolean).join('，')
  const unavailableReason = historyIssue ?? (increasePercent === null ? [
    describeInflowGap('观测期', observationPeriod),
    describeInflowGap('基线期', baselinePeriod),
    baselineDailyVolumeM3 === 0 ? '基线为零，无法计算增幅' : null,
  ].filter(Boolean).join('，') || '涌水量计算结果无效' : null)

  return {
    pointCode, // 绑定的涌水监测点编码。
    observationPeriod, // 最近完整 24 小时的累计量及缺小时信息。
    baselinePeriod, // 观测期前连续 7 天的累计量及缺小时信息。
    baselineDailyVolumeM3, // 7 天完整累计量折算的日均涌水量（m³/d）。
    increasePercent, // 24 小时累计量相比基线日均的变化百分比，基线为零时为空。
    warningGrade, // 增幅预警等级，是综合监测复合和 R1 的输入。
    description, // 展示两期的时段、可用总量及基线日均。
    unavailableReason, // 取数、小时覆盖或增幅计算的缺项原因。
  }
}

function describeInflowGap(periodName: string, period: InflowPeriod): string | null {
  if (!period.missingHourCount || !period.missingHourRanges) return null
  const ranges = period.missingHourRanges.map(({ start, end }) => `${start} 至 ${end}`)
  return `${periodName}缺少 ${period.missingHourCount} 小时（${ranges.join('、')}）`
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
  const warningGrade = dailyDrainageM3 === null ? null : [22584, 47186, 71788, 96390].filter(limit => dailyDrainageM3 >= limit).length
  return {
    pointCode, // 绑定的排水监测点编码。
    dailyDrainageM3, // 当日截至研判时刻的最新有效累计排水量（m³）。
    observedAt, // 对应累计量的实际采集时间，无读数时为空。
    warningGrade, // 累计量对应的排水预警等级。
    description: observedAt === null ? null : `实际采集时间 ${observedAt}`, // 供正文和报告标注数据时间。
    unavailableReason: latestReading ? null : historyIssue ?? '当日无有效累计读数', // 取数失败或当日无有效值的原因。
  }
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

export function waterLevelGrade(drop: number, deviation: number, range: number): number {
  const rules = [[0.7, 0.1], [0.9, 0.2], [1.5, 0.3], [2, 0.5]]
  return rules.filter(([multiple, minimum]) => deviation > Number((multiple * range).toPrecision(15)) && drop >= minimum).length
}

async function assessBorehole(
  selection: BoreholeSelection, pointCode: string | null, history: History, assessmentTimeMs: number, signal: AbortSignal,
): Promise<DynamicAssessmentResult['boreholeWaterLevel']> {
  const referenceTimeMs = assessmentTimeMs - DAY_MS
  const baselineStartMs = referenceTimeMs - 30 * DAY_MS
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
      // 只有 31 天批次内没有参考读数时，才回溯更早的历史。
      try {
        reference = await earlierReading(history, baselineStartMs, signal)
        if (!reference) unavailableReason = '已查历史无有效参考水位'
      } catch (error) {
        signal.throwIfAborted()
        unavailableReason = '无法确定参考水位，' + formatMonitoringError(error)
      }
    }
  }

  // 从较大的标高相减时去除二进制尾差，避免恰好 0.1 m 被判为不足。
  const dropM = latest && reference && !unavailableReason ? Number((reference.value - latest.value).toFixed(12)) : null
  const waterLevelDropM = dropM !== null && Number.isFinite(dropM) ? dropM : null
  const minimumLastTimeKey = first && formatPlatformCalendarTime(first.calendarMs + 10 * DAY_MS) + first.timestampKey.slice(19)
  let meanWaterLevelM: number | null = null
  let maximumVariationM: number | null = null
  let absoluteDeviationM: number | null = null
  let warningGrade: number | null = null
  if (dropM !== null && waterLevelDropM === null) unavailableReason = '水位降幅计算结果无效'
  if (waterLevelDropM !== null && latest) {
    if (baseline.length < 3 || !last || !minimumLastTimeKey || last.timestampKey < minimumLastTimeKey) {
      unavailableReason = '基线需至少 3 条且跨度至少 10 天，无法评级'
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
        warningGrade = waterLevelGrade(waterLevelDropM, absoluteDeviationM, maximumVariationM)
      } else unavailableReason = '历史水位统计结果无效，无法评级'
    }
  }

  const selectionDescription = selection.distanceM === null ? null : `孔位距工作面 ${selection.distanceM.toFixed(2)} m`
  const skippedDescription = selection.skippedBoreholeIds.length
    ? '已跳过坐标缺失或无效的候选孔 ' + selection.skippedBoreholeIds.join('、') : null
  const description = [
    selectionDescription, skippedDescription,
    latest ? `最新历史水位 ${latest.value} m（${latest.time}）` : null,
    reference && reference !== latest ? `参考水位 ${reference.value} m（${reference.time}）` : null,
    historyIssue ? null : `30 天基线有效 ${baseline.length} 条` +
      (spanDays !== null && first && last ? `，实际覆盖 ${spanDays.toFixed(2)} 天（${first.time} 至 ${last.time}）` : ''),
    meanWaterLevelM === null ? null : `均值 ${meanWaterLevelM.toFixed(3)} m，最大变幅 ${maximumVariationM} m，绝对偏差 ${absoluteDeviationM} m`,
  ].filter(Boolean).join('，') || null

  return {
    pointCode, // 所选长观孔对应的监测点编码。
    boreholeId: selection.boreholeId, // 通过空间关联选中的长观孔编号。
    distanceM: selection.distanceM, // 孔位到工作面区域的最短平面距离（m）。
    skippedBoreholeIds: selection.skippedBoreholeIds, // 坐标缺失或无效的候选孔编号。
    latestReading: latest ? { observedAt: latest.time, waterLevelM: latest.value } : null, // 截至研判时刻的最新有效标高和观测时间。
    referenceReading: reference ? { observedAt: reference.time, waterLevelM: reference.value } : null, // 截至前 24 小时对应时刻的最近有效标高和时间。
    waterLevelDropM, // 参考标高减最新标高（m），正值表示下降，两时刻命中同一条记录时为空。
    baseline: {
      window: monitoringWindow(baselineStartMs, referenceTimeMs), // 参考时刻之前的 30 天基线区间。
      validReadingCount: historyIssue ? null : baseline.length, // 基线内有效记录数，未取得记录范围时为空。
      firstObservedAt: first?.time ?? null, // 基线内第一条有效记录的观测时间。
      lastObservedAt: last?.time ?? null, // 基线内最后一条有效记录的观测时间。
      spanDays, // 首末有效记录之间的实际跨度（天），供评级检查。
      meanWaterLevelM, // 基线有效观测的平均水位标高（m）。
      maximumVariationM, // 基线最高与最低水位标高之差（m）。
      absoluteDeviationM, // 最新水位标高与基线均值之差的绝对值（m）。
    },
    warningGrade, // 综合 C4 所用的水位预警等级，基线不足时可保留降幅但等级为空。
    description, // 选孔、观测时间与基线统计的展示说明。
    unavailableReason, // 无法选孔、取数、计算降幅或确定等级的原因。
  }
}
