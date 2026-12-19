import type { BoundPoint } from '../../src/services/roof-water-warning/mine-catalog.ts'
import { clock, formatBeijingDate, DAY, HOUR, dateValue, type ApiRow } from '../../src/services/roof-water-warning/dynamic-assessment.ts'
import { fixtureDataAccess, fixtureReader } from './data-access.ts'
import { dynamicConfig } from './mine-catalog.ts'

type Request = { path: string; form: URLSearchParams }
export function mockBusiness(handler: (request: Request) => unknown | Promise<unknown>) {
  const requests: Request[] = []
  const fetcher: typeof fetch = async (url, init) => {
    const parsed = new URL(String(url))
    const request = {
      path: parsed.pathname,
      form: init?.method === 'GET' ? parsed.searchParams : new URLSearchParams(String(init?.body ?? '')),
    }
    requests.push(request)
    const data = await handler(request)
    return data instanceof Response ? data : Response.json({ IsSuccess: true, Data: data })
  }
  const dataAccess = fixtureDataAccess(fetcher)
  return { api: fixtureReader(dataAccess), requests, fetcher }
}

export const dataTable = (rows: ApiRow[], total = rows.length) =>
  ({ rows, total, pageIndex: 1, pageCount: 1, pageSize: 10000 })

export const pointDefinition = (point: BoundPoint): ApiRow => ({
  UnitId: point.unitId, SubSysId: point.subSysId, PointId: point.pointId, Name: point.name,
  Code: point.code, Unit: point.unit.replace('m³', 'm3'), ValueTypeId: point.valueTypeId,
  IsSum: point.metric === 'drainage',
})

export const sampleDay = '2026-08-08'
export const sampleDate = dateValue(sampleDay)
export const fixtureNow = Date.parse('2026-08-09T01:00:00+08:00')

function samples(point: BoundPoint, hourly: boolean, begin: string, end: string): ApiRow[] {
  const date = dateValue(begin.slice(0, 10))
  const daysAgo = (sampleDate - date) / DAY
  const binding = pointDefinition(point)
  if (hourly) {
    return Array.from({ length: 24 }, (_, hour) => ({
      ...binding, StaTime: clock(date + hour * HOUR),
      AvgValue: point.metric === 'inflow' ? daysAgo > 0 ? 1 : 2 : undefined,
      MaxValue: point.metric === 'drainage' ? Math.ceil((hour + 1) * 47186 / 24) : undefined,
    })).filter(row => row.StaTime >= begin && row.StaTime < end)
  }
  if (point.metric === 'rainfall') {
    return Array.from({ length: 24 }, (_, hour) => ({
      ...binding, ValueTime: clock(date + hour * HOUR), ValueValid: 1, Value: daysAgo === 0 && hour >= 21 ? 40 : 0,
    })).filter(row => row.ValueTime >= begin && row.ValueTime < end)
  }
  if (point.pointId === 18415642) return []
  const value = daysAgo === 0 ? 99.6 : daysAgo % 2 === 0 ? 100 : 100.1
  return [{ ...binding, ValueTime: `${formatBeijingDate(date)} 00:45:01`, Value: value, ValueValid: 1 }]
    .filter(row => row.ValueTime >= begin && row.ValueTime < end)
}

export function roofMonitoringFixture(customize?: (request: Request, rows: ApiRow[]) => unknown, configuredPoints = dynamicConfig.points) {
  return mockBusiness(request => {
    const { path, form } = request
    const ids = form.get('pointIds')?.split(',').filter(Boolean).map(Number) ?? []
    const points = configuredPoints.filter(point => ids.length === 0 || ids.includes(point.pointId))
    let rows: ApiRow[]
    if (path.endsWith('/GetPointInfo')) {
      rows = points.filter(point => point.subSysId === Number(form.get('subSysId'))).map(pointDefinition)
    } else if (path.endsWith('/GetPointRealData2')) {
      rows = points.filter(point => point.pointId !== 18415642).map(point => ({
        ...pointDefinition(point),
        ValueTime: `${sampleDay} 08:04:00`,
        Value: point.metric === 'drainage' ? 30000 : 1,
        ValueValid: 1,
      }))
    } else {
      const begin = form.get('beginTime')!
      const end = form.get('endTime')!
      const hourly = path.includes('/Dev_HisStaRecord/')
      rows = points.flatMap(point => samples(point, hourly, begin, end))
    }
    return customize?.(request, rows) ?? dataTable(rows)
  })
}
