import { fields, type MineCatalog } from '../roof-water-warning/mine-catalog.ts'
import {
  parsePlatformCalendarTime,
  formatPlatformCalendarTime,
  resolveAssessmentTime,
  parseMonitoringValue,
  isMarkedValid,
  normalizeUnit,
  matchesSampleIdentity,
  matchesPlatformId,
  readMonitoringApi,
  definitions,
  type ReadMonitoringRows,
  type MonitoringApiRow,
} from '../roof-water-warning/dynamic-assessment.ts'
import type { Query, Reading, MonitorData } from './contracts.ts'

export function validateQuery(input: unknown): Query {
  const args = fields(input)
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
  const a = parsePlatformCalendarTime(start),
    b = parsePlatformCalendarTime(end)
  if (a.calendarMs >= b.calendarMs || b.calendarMs > resolveAssessmentTime(undefined) + 1000)
    throw Error('历史查询时段无效')
  // 限制单次任务拆分出的上游请求数量，防止异常年份导致无界取数。
  if (b.calendarMs - a.calendarMs > 366 * 86400000) throw Error('单次查询最多 366 天，请分段查询')
  return { mode: 'history', code, start: a.time, end: b.time, interval }
}

type Point = {
  pointId: number
  unitId: number
  subSysId: number
  valueTypeId: number
  unit: string
  code: string
  name: string
}
function definePoint(mine: MineCatalog, code: string, rows: MonitoringApiRow[]): Point | undefined {
  const unitId = Number(mine.platformUnitId),
    subSysId = Number(mine.subSysId)
  const matches = rows.filter(
    (r) => r.Code === code && matchesPlatformId(r.UnitId, unitId) && matchesPlatformId(r.SubSysId, subSysId),
  )
  if (matches.length !== 1) return
  const row = matches[0],
    pointId = Number(row.PointId),
    valueTypeId = Number(row.ValueTypeId),
    unit = normalizeUnit(row.Unit)
  if (
    !unit ||
    ![pointId, valueTypeId, unitId, subSysId].every((x) => Number.isSafeInteger(x) && x > 0) ||
    rows.filter((r) => matchesPlatformId(r.PointId, pointId)).length !== 1
  )
    return
  const bindings = [mine.rainfall, mine.inflow, mine.drainage, ...Object.values(fields(mine.boreholes))]
  const i = bindings.findIndex((v) => fields(v).code === code)
  if (i >= 0) {
    const spec = [definitions.rainfall, definitions.inflow, definitions.drainage, definitions.borehole][
      Math.min(3, i)
    ]
    if (
      fields(bindings[i]).pointId !== pointId ||
      valueTypeId !== spec.valueTypeId ||
      unit !== spec.unit ||
      (i === 0 && ![0, '0', false, 'false'].some((v) => v === row.IsSum)) ||
      (i === 2 && !isMarkedValid(row.IsSum))
    )
      return
  }
  return { pointId, unitId, subSysId, valueTypeId, unit, code, name: String(row.Name ?? code) }
}

function reading(row: MonitoringApiRow, point: Point, mode: 'raw' | 'hourly' | 'current'): Reading {
  if (!matchesPlatformId(row.PointId, point.pointId) || !matchesSampleIdentity(row, point))
    throw Error('测点归属或单位不符')
  const hourly = mode === 'hourly'
  const time = parsePlatformCalendarTime(hourly ? row.StaTime : row.ValueTime)
  if (hourly && !time.timestampKey.endsWith(':00:00.0000000')) throw Error('小时统计时间不符')
  const value = parseMonitoringValue(hourly ? row.AvgValue : row.Value)
  const valid = hourly
    ? matchesPlatformId(row.StatusId, 1)
    : isMarkedValid(row.ValueValid) &&
      (mode !== 'current' || (matchesPlatformId(row.DevStatusId, 110) && matchesPlatformId(row.ValueStatusId, 1)))
  return {
    code: point.code,
    unit: point.unit,
    value,
    time: time.time,
    status: valid && value !== null ? '有效' : '无效',
  }
}

export async function queryMonitoring(
  mine: MineCatalog,
  codes: string[],
  job: Query,
  read: ReadMonitoringRows,
  signal: AbortSignal,
): Promise<MonitorData> {
  if (typeof mine.subSysId !== 'number' || !Number.isSafeInteger(mine.subSysId) || !codes.length)
    throw Error('未配置有效测点')
  if (job.mode === 'history' && codes.filter((c) => c === job.code).length !== 1) throw Error('台账测点无效或重复')
  const rows = await readMonitoringApi(read, 'points', { subSysId: mine.subSysId }, signal)
  const fetchedAt = formatPlatformCalendarTime(resolveAssessmentTime(undefined))
  if (job.mode === 'current') {
    const points = codes.map((code) =>
      codes.indexOf(code) === codes.lastIndexOf(code) ? definePoint(mine, code, rows) : undefined,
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
          return reading(samples[0], point, 'current')
        } catch {
          /* 其余测点可独立展示 */
        }
      }
      return { ...empty, status: '数据异常' }
    })
    return { job, readings, fetchedAt }
  }
  const point = definePoint(mine, job.code, rows)
  if (!point) throw Error('无法核实测点定义')
  const readings: Reading[] = []
  let cursor = parsePlatformCalendarTime(job.start).calendarMs
  const end = parsePlatformCalendarTime(job.end).calendarMs
  // 区间左闭右开。保留相同时间的原始采样，不将重复记录视为分页重叠。
  while (cursor < end) {
    signal.throwIfAborted()
    const next = Math.min(cursor + 7 * 86400000, end)
    const startTime = formatPlatformCalendarTime(cursor),
      endTime = formatPlatformCalendarTime(next)
    const samples = await readMonitoringApi(
      read,
      job.interval,
      { pointIds: String(point.pointId), startTime, endTime },
      signal,
    )
    if (readings.length + samples.length > 150000) throw Error('记录过多，请缩小查询范围')
    for (const row of samples) {
      const item = reading(row, point, job.interval)
      if (item.time < startTime || item.time >= endTime) throw Error('时间超出请求区间')
      readings.push(item)
    }
    cursor = next
  }
  readings.sort((a, b) => a.time.localeCompare(b.time))
  return { job, readings, fetchedAt, unit: point.unit }
}
