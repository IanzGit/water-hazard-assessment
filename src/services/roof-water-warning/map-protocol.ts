import type { Bounds, XY, GridLayout } from './geometry.ts'
export type { XY } from './geometry.ts'

export type MapKind = 'richness' | 'channel' | 'hazard'
export type ZoneLevel = 1 | 2 | 3 | 4 | 5
export type GeometryJudgment = '满足名义保护厚度' | '达到保护厚度临界值' | '保护层厚度不足' | '存在几何沟通条件'

export type ProtectionResult = {
  remaining: number
  margin: number
  judgment: GeometryJudgment
}

export type FractureResult = {
  empirical: number
  ratio: number
  control: number
  required: number
  protection: ProtectionResult[]
}

export type MapCell = {
  index: number
  at: XY
  area: number
  level?: ZoneLevel
  q?: number
  richnessLevel?: ZoneLevel
  channelLevel?: ZoneLevel
  risk?: number
  progress?: number
  thickness?: number
  fracture?: FractureResult
  method?: string
  gap?: string
}

export type RichnessSample = {
  id: string
  x: number
  y: number
  value: number
  level?: ZoneLevel
  insideMine?: boolean
}

export type RoofMap = {
  kind: MapKind
  title: string
  unit: string
  levels: readonly string[]
  criteria: string[]
  method: string
  grid: GridLayout
  calculationBoundary: XY[]
  /** 额外裁去进尺资料未覆盖的区域。 */
  coverageBoundary?: XY[]
  cells: MapCell[]
}

export type RoofMapsData = {
  version: 2
  workface: string
  mine: string
  richnessUnit: string
  displayBounds: Bounds
  mineBoundary: XY[]
  workfaces: { id: string; boundary: XY[] }[]
  protectionObjects: string[]
  samples: RichnessSample[]
  maps: RoofMap[]
}

export type RoofMapsView = { session: string; roofMaps: string }

export const roofMapsRoute = '/api/water-hazard-assessment/roof-maps'
export const roofMapsUrl = (session: string, id: string) =>
  `${roofMapsRoute}/${encodeURIComponent(id)}?session=${encodeURIComponent(session)}`
