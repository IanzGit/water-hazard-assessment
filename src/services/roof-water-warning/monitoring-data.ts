import { ROOF_MONITORING_SITE as site, type MonitoringPointConfig } from './config.ts'
import type { Execution } from '../../../../../shared/plugin-contract.ts'
import { authorizeTool } from '../../../../../shared/runtime/authorization.ts'

export type ApiRow = Record<string, unknown>
export type Period = { start: string; end: string }

type ApiTable = { path: string; rows: ApiRow[]; total: number }
export type WaterHazardReadRequest = {
  domain: 'geology'
  action: string
  path: string
  params: Record<string, string | number | boolean>
  /** 时间区间被截断时，由现有水害逻辑继续二分，不导出残缺快照。 */
  interval?: boolean
}
export type WaterHazardRead = (request: WaterHazardReadRequest, signal: AbortSignal) => Promise<{ rows: ApiRow[]; total: number }>

export const CONTROL_PLATFORM_PATHS = {
  realtime: '/Monitor/MReal/GetPointRealData2',
  points: '/Monitor/MPoint/GetPointInfo',
  raw: '/Base/Dev_HisRecord/QueryChartData',
  hourly: '/Base/Dev_HisStaRecord/QueryChartData',
} as const

export function createMonitoringData(
  readData: WaterHazardRead,
  record?: (path: string, pointIds: number[]) => void,
) {
  async function read(
    action: string,
    path: string,
    params: WaterHazardReadRequest['params'],
    signal: AbortSignal,
    interval = false,
  ): Promise<ApiTable> {
    const result = await readData({ domain: 'geology', action, path, params, interval }, signal)
    const values = rows(result.rows, path)
    const total = count(result.total, 'total')
    record?.(path, String(params.pointIds ?? '').split(',').filter(Boolean).map(Number))
    return { path, rows: values, total }
  }

  async function completeRows(
    action: string,
    path: string,
    params: WaterHazardReadRequest['params'],
    signal: AbortSignal,
  ): Promise<ApiRow[]> {
    const table = await read(action, path, params, signal)
    if (table.rows.length !== table.total) {
      throw new WaterHazardAPIError(`${path} 数据不完整（应有${table.total}条，返回${table.rows.length}条）`)
    }
    return table.rows
  }

  const platform = {
    pointInfo: (subSysId: number, signal: AbortSignal) =>
      completeRows('water-point-definitions', CONTROL_PLATFORM_PATHS.points, { subSysId }, signal),
    history: (kind: 'raw' | 'hourly', pointIds: readonly number[], startTime: string, endTime: string, signal: AbortSignal) =>
      read(kind === 'raw' ? 'water-raw-history' : 'water-hourly-history', CONTROL_PLATFORM_PATHS[kind],
        { pointIds: pointIds.join(','), startTime, endTime }, signal, true),
    pointRealtimeData: (pointIds: readonly number[], signal: AbortSignal) =>
      completeRows('water-point-realtime', CONTROL_PLATFORM_PATHS.realtime, { pointIds: pointIds.join(',') }, signal),
  }
  return {
    readPoints: (observedAt: number, signal: AbortSignal) => readMonitoringPoints(platform, observedAt, signal),
    readHourlyHistory: (points: readonly MonitoringPointConfig[], begin: number, end: number, signal: AbortSignal) =>
      readDailyMonitoringHistory(platform, 'hourly', points, begin, end, signal),
    readRawHistory: (points: readonly MonitoringPointConfig[], begin: number, end: number, signal: AbortSignal) =>
      readDailyMonitoringHistory(platform, 'raw', points, begin, end, signal),
  }
}

type PlatformData = {
  pointInfo(subSysId: number, signal: AbortSignal): Promise<ApiRow[]>
  pointRealtimeData(pointIds: readonly number[], signal: AbortSignal): Promise<ApiRow[]>
  history(kind: HistoryKind, pointIds: readonly number[], startTime: string, endTime: string, signal: AbortSignal): Promise<ApiTable>
}
export type MonitoringData = ReturnType<typeof createMonitoringData>

export const HOUR = 3_600_000
export const DAY = 24 * HOUR
const BEIJING_OFFSET = 8 * HOUR
// 平台使用北京时间日历时间；内部毫秒值以 UTC 编码该日历时间，非 Unix 实际瞬间。
export const clock = (millis: number) => new Date(millis).toISOString().slice(0, 19).replace('T', ' ')
export const dayLabel = (millis: number) => clock(millis).slice(0, 10)

export type MonitoringWindow = { period: Period; begin: number; lastDay: number; until: number; observedAt: number; today: string }

export function resolveRoofPeriod(start = '', end = '', now = Date.now()): MonitoringWindow {
  const observedAt = now + BEIJING_OFFSET
  const today = dayLabel(observedAt)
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

export const monitoringError = (error: unknown) =>
  error instanceof WaterHazardAPIError ? error.message : '平台查询或制品读取失败'

export function matchPoint(binding: MonitoringPointConfig, entries: readonly ApiRow[]): boolean {
  const matches = entries.filter(row => Number(row.PointId) === binding.pointId || row.Code === binding.code)
  if (matches.length !== 1) return false
  const [row] = matches
  return Number(row.PointId) === binding.pointId && row.Code === binding.code && row.Name === binding.name &&
    Number(row.UnitId) === site.unitId && Number(row.SubSysId) === site.subSysId &&
    Number(row.ValueTypeId) === binding.valueTypeId && normalUnit(row.Unit) === binding.unit &&
    (binding.metric !== 'drainage' || markedValid(row.IsSum))
}

function matchesSample(row: ApiRow, point: MonitoringPointConfig, realtime = false) {
  return (row.UnitId == null && !realtime || Number(row.UnitId) === site.unitId) &&
    (row.SubSysId == null && !realtime || Number(row.SubSysId) === site.subSysId) &&
    (row.Code == null || row.Code === point.code) &&
    (row.ValueTypeId == null || Number(row.ValueTypeId) === point.valueTypeId) &&
    (row.Unit == null && !realtime || normalUnit(row.Unit) === point.unit)
}

function valueOf(raw: unknown, point: MonitoringPointConfig) {
  const value = finiteValue(raw)
  return value !== null && (point.metric === 'borehole' || value >= 0) ? value : null
}

export type RealReading = { value: number | null; time: string | null; millis: number | null; note: string }

export function realtimeReading(point: MonitoringPointConfig, rows: readonly ApiRow[], observedAt: number): RealReading {
  const matches = rows.filter(row => Number(row.PointId) === point.pointId)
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
      note: value === null ? '实时读数无效' : dayLabel(millis) !== dayLabel(observedAt) ? '平台最近读数，采集日早于当前日' : '平台最近读数',
    }
  } catch {
    return { ...empty, note: '实时读数的采集时间格式无效' }
  }
}

export type Sample = { millis: number; time: string; key: string; value: number | null }
type HistoryKind = 'raw' | 'hourly'
type HistoryData = { samples: Sample[]; issue?: string }

async function readCompleteHistoryInterval(
  platform: PlatformData, kind: HistoryKind, pointIds: number[], begin: number, end: number, signal: AbortSignal,
  split = false,
): Promise<ApiRow[]> {
  signal.throwIfAborted()
  const table = await platform.history(kind, pointIds, clock(begin), clock(end), signal)
  if (table.rows.length > table.total) throw new WaterHazardAPIError(`${table.path} 返回条数超过 total`)
  if (table.rows.length === table.total) {
    if (split && table.rows.some(row => {
      const stamp = parsedTime(kind === 'raw' ? row.ValueTime : row.StaTime)
      return stamp.millis < begin || stamp.millis >= end
    })) throw new WaterHazardAPIError('历史接口返回了请求分段之外的数据')
    return table.rows
  }
  if (end - begin <= 1000) throw new WaterHazardAPIError(`${table.path} 一秒区间仍不完整`)
  const middle = begin + Math.floor((end - begin) / 2000) * 1000
  const left = await readCompleteHistoryInterval(platform, kind, pointIds, begin, middle, signal, true)
  const right = await readCompleteHistoryInterval(platform, kind, pointIds, middle, end, signal, true)
  if (left.length + right.length !== table.total) throw new WaterHazardAPIError('历史分段总数变化，无法确认完整性')
  return [...left, ...right]
}

async function* readDailyMonitoringHistory(
  platform: PlatformData, kind: HistoryKind, points: readonly MonitoringPointConfig[], begin: number, end: number, signal: AbortSignal,
) {
  const bindings = new Map(points.map(point => [point.pointId, point]))
  const ids = [...bindings.keys()]
  for (let day = begin; ids.length && day < end; day = Math.floor(day / DAY) * DAY + DAY) {
    const stop = Math.min(Math.floor(day / DAY) * DAY + DAY, end)
    const byPoint = new Map<number, HistoryData>(ids.map(id => [id, { samples: [] }]))
    try {
      const rows = await readCompleteHistoryInterval(platform, kind, ids, day, stop, signal)
      for (const row of rows) {
        const id = identifier(row.PointId, 'PointId')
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

export type MonitoringPoints = { matched: MonitoringPointConfig[]; readings: Map<number, RealReading> }

/** 先核验目录，再批量读取同一批测点的实时读数。历史查询只使用已核验测点。 */
async function readMonitoringPoints(platform: PlatformData, observedAt: number, signal: AbortSignal): Promise<MonitoringPoints> {
  let catalogue: ApiRow[]
  try {
    catalogue = await platform.pointInfo(site.subSysId, signal)
  } catch (error) {
    signal.throwIfAborted()
    throw new WaterHazardAPIError(`测点目录读取失败：${monitoringError(error)}`)
  }
  const points = site.points.filter(point => matchPoint(point, catalogue))
  const matched = new Set(points.map(point => point.pointId))
  let latest: ApiRow[] = []
  let realtimeIssue: string | undefined
  if (points.length) {
    try {
      latest = await platform.pointRealtimeData(points.map(point => point.pointId), signal)
      if (latest.some(row => !matched.has(Number(row.PointId)))) {
        realtimeIssue = '实时接口返回了未请求的点号'
        latest = []
      }
    } catch (error) {
      signal.throwIfAborted()
      realtimeIssue = monitoringError(error)
    }
  }
  const readings = new Map<number, RealReading>(site.points.map(point => [point.pointId,
    !matched.has(point.pointId) || realtimeIssue
      ? { value: null, time: null, millis: null, note: realtimeIssue ?? '测点绑定未通过目录校验' }
      : realtimeReading(point, latest, observedAt),
  ]))
  return { matched: points, readings }
}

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

export function rows(value: unknown, source: string): ApiRow[] {
  if (!Array.isArray(value)) {
    throw new WaterHazardAPIError(`${source} 返回的数据列表格式错误`)
  }
  return value.map(row => {
    if (row === null || typeof row !== 'object' || Array.isArray(row)) {
      throw new WaterHazardAPIError(`${source} 返回的对象格式错误`)
    }
    return row as ApiRow
  })
}

export function count(value: unknown, field: string): number {
  if (typeof value !== 'number' && !(typeof value === 'string' && /^\d+$/.test(value))) {
    throw new WaterHazardAPIError(`缺少合法 ${field}`)
  }
  const result = Number(value)
  if (!Number.isSafeInteger(result) || result < 0) {
    throw new WaterHazardAPIError(`缺少合法 ${field}`)
  }
  return result
}

export function identifier(value: unknown, field: string): number {
  const id = count(value, field)
  if (!id) {
    throw new WaterHazardAPIError(`${field} 必须为正整数`)
  }
  return id
}

/** 接口中的数值允许十进制字符串，拒绝空白、布尔和非有限值。 */
export function finiteValue(value: unknown): number | null {
  if (
    typeof value !== 'number' &&
    !(typeof value === 'string' && /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(value.trim()))
  ) {
    return null
  }
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

// 公开服务取数、制品读取与来源授权
/** 只使用稳定错误码，不透传上游 SQL、异常文本或凭据。 */
export function waterHazardDataError(path: string, result: any) {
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

/** 水害只通过公开服务取数；模型预览永不作为固定分析输入。 */
export function createDataAccessReader(ctx: any, exec: Execution, session: string) {
  const service = ctx.coalApplication.services.forPlugin('water-hazard-assessment', exec.name)
  const sources: {
    action: string
    path: string
    params: WaterHazardReadRequest['params']
    complete: boolean
    artifact_id?: string
  }[] = []
  const sourceTools = new Set<string>()
  let sequence = 0

  const call = (serviceId: string, method: string, args: unknown, signal: AbortSignal) =>
    service.call(serviceId, 1, method, args, {
      ...exec,
      signal,
      callId: `${exec.callId}:water-hazard-assessment:${++sequence}:${method}`,
    })

  const read: WaterHazardRead = async (request, signal) => {
    signal.throwIfAborted()
    sourceTools.add(`mcp__control-platform__${request.domain}`)
    const source = { action: request.action, path: request.path, params: request.params, complete: false, artifact_id: undefined as string | undefined }
    sources.push(source)
    const result = await call('control-platform-access.v1', 'execute', {
      tool: request.domain,
      arguments: { action: request.action, params: request.params },
    }, signal)
    if (result?.error || result?.isError) throw waterHazardDataError(request.path, result)
    const total = count(result?.total, `${request.path} total`)
    if (result?.source?.complete !== true || result?.truncated === true || result?.snapshotError) {
      // 截断的历史分段由调用方缩短时间区间重取，残缺结果不登记制品。
      if (request.interval && total > 0) return { rows: [], total }
      throw new WaterHazardAPIError(`${request.path} 数据不完整`)
    }
    if (total === 0) {
      source.complete = true
      return { rows: [], total }
    }
    sourceTools.add('query_export_data')
    const artifact = await call('query.v1', 'exportData', { data: result }, signal)
    if (typeof artifact?.artifact_id !== 'string' || !artifact.artifact_id) {
      throw new WaterHazardAPIError(`${request.path} 完整制品导出失败`)
    }
    const values: ApiRow[] = []
    for await (const row of ctx.analysis.artifacts.rows(session, artifact.artifact_id, signal)) {
      values.push(row)
    }
    if (values.length !== total) {
      throw new WaterHazardAPIError(
        `${request.path} 完整制品行数不一致（应有${total}条，取得${values.length}条）`,
      )
    }
    source.artifact_id = artifact.artifact_id
    source.complete = true
    return { rows: values, total }
  }

  return { read, sources, sourceTools }
}

/** 只为动态业务建立数据读取器，静态交付仅依赖顶板工具自身授权。 */
export function openDynamicData(ctx: any, exec: Execution, session: string, tool: string) {
  const reader = createDataAccessReader(ctx, exec, session)
  const apis = new Set<string>()
  const pointIds = new Set<number>()
  const monitoring = createMonitoringData(reader.read, (path, ids) => {
    apis.add(path)
    for (const id of ids) pointIds.add(id)
  })

  async function authorize() {
    await authorizeTool(ctx.shellRuntime, exec, tool)
    for (const tool of reader.sourceTools) await authorizeTool(ctx.shellRuntime, exec, tool)
  }

  function source(period: Period | undefined) {
    return {
      system: 'control-platform',
      sourceTools: [tool, ...reader.sourceTools],
      source_ids: [...new Set(reader.sources.flatMap(({ artifact_id }) => artifact_id ? [artifact_id] : []))],
      apis: [...new Set([...apis, ...reader.sources.map(({ path }) => path)])],
      data_access: [...new Set(reader.sources.map(({ action }) => action))],
      pointIds: [...pointIds],
      requests: reader.sources,
      ...(period ? { period } : {}),
    }
  }

  return { monitoring, authorize, source }
}
