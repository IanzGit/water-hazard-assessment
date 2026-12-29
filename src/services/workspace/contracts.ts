import type { RoofWarningResult } from '../roof-water-warning/index.ts'
import type { RoofMapsDto, XY } from '../roof-water-warning/config.ts'

export const workspaceRoute = '/api/water-hazard-assessment/workspace'
export const monitorName = 'water_hazard_monitoring'
export const assessName = 'analyze_roof_water_warning'
export const geologyName = 'mcp__control-platform__geology'
export type Query =
  | { mode: 'current' }
  | { mode: 'history'; code: string; start: string; end: string; interval: 'raw' | 'hourly' }
export type Job = Query | { mode: 'assessment'; workface: string }
export type Receipt = { id: string; session: string; run: string; job: Job }
export type Reading = { code: string; unit: string; time: string; value: number | null; status: string }
export type MonitorData = { job: Query; readings: Reading[]; fetchedAt: string; unit?: string }
export type Assessment = {
  job: Extract<Job, { mode: 'assessment' }>
  result: RoofWarningResult
  maps?: RoofMapsDto
}
export type Snapshot = MonitorData | Assessment
export type Row = Record<string, string>
export type Layer = 'mine' | 'faces' | 'holes' | 'areas' | 'stations' | 'coal'
export type Station = { code: string; name: string; kind: string; unit: string; xy?: XY }
export type Catalog = {
  name: string
  revision: string
  registered: string[]
  current: string
  aquifer: string
  unverified: string[]
  counts: Record<Layer, number>
  warnings: string[]
  mine: XY[]
  faces: Record<string, XY[]>
  areas: Record<string, XY[]>
  holes: { name: string; xy: XY }[]
  stations: Station[]
  focus: { name: string; code: string }[]
  coal: Row[]
}
export function sameJob(left: Job, right: Job) {
  if (left.mode === 'current') return right.mode === 'current'
  if (left.mode === 'assessment') return right.mode === 'assessment' && left.workface === right.workface
  return (
    right.mode === 'history' &&
    left.code === right.code &&
    left.start === right.start &&
    left.end === right.end &&
    left.interval === right.interval
  )
}
