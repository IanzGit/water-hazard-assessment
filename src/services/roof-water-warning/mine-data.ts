import { createHash } from 'node:crypto'
import { readFile, realpath } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { parseDocument } from 'yaml'
import { z } from 'zod'
import {
  MINE_ID_PATTERN, WORKFACE_CODE_PATTERN, DEPLOYED_MINE_CONFIG_FILE, DEPLOYED_STATIC_DATA_DIR,
  type XY, type SpatialFileSource, type MineOverview, type StaticDataRow, type MonitoringMetric, type MonitoringStation, type SpatialMonitoringStation,
} from '../../contracts.ts'

const REQUIRED_TEXT = z.string().trim().min(1)
const RELATIVE_JSON_PATH_SCHEMA = REQUIRED_TEXT.regex(/^(?:[^/\\:<>|?*"\u0000-\u001F]+\/)*[^/\\:<>|?*"\u0000-\u001F]+\.json$/)
  .refine(file => file.split('/').every(part => part !== '.' && part !== '..' && !/[ .]$/.test(part)), 'JSON 须为资料目录内的相对路径')

export type ConfigFields = Record<string, unknown>
export type MineConfig = ConfigFields & {
  mineId: string
  name: string
  workfaces: Record<string, ConfigFields>
  revision: string
}

export function asRecord(value: unknown): ConfigFields {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as ConfigFields : {}
}

// 目录只核对身份与登记关系。具体参数在选定工作面与分项后读取。
export function parseMineConfig(yamlText: string): MineConfig {
  const document = parseDocument(yamlText)
  if (document.errors.length) throw new Error('矿井配置格式无效或存在重复键')
  const raw = asRecord(document.toJS({ maxAliasCount: 0 }))
  const { mineId, name } = z.object({ mineId: z.string().regex(MINE_ID_PATTERN), name: REQUIRED_TEXT }).parse(raw)
  const workfaces: Record<string, ConfigFields> = Object.create(null)
  for (const [id, workface] of Object.entries(asRecord(raw.workfaces))) {
    const key = id.trim().toUpperCase()
    if (!WORKFACE_CODE_PATTERN.test(key) || Object.hasOwn(workfaces, key)) throw new Error('工作面编号无效或重复')
    workfaces[key] = asRecord(workface)
  }
  if (!Object.keys(workfaces).length) throw new Error('未登记工作面')
  return {
    ...raw, // 矿井的资料文件与监测绑定等配置，按实际使用的分项做校验。
    mineId, // 校验后的部署矿井标识，供目标核对。
    name, // 矿井显示名称。
    workfaces, // 以规范化工作面编号索引的登记信息。
    revision: createHash('sha256').update(yamlText).digest('hex'), // 原始 YAML 内容的版本指纹。
  }
}

export async function loadMineConfig(file: string, signal?: AbortSignal): Promise<MineConfig> {
  return parseMineConfig(await readFile(file, { encoding: 'utf8', signal }))
}

export function assessmentTargetIssue(mine: MineConfig, workfaceCode: string, requestedMine?: string): string | null {
  const selectors = [mine.mineId, mine.name]
  if (Number.isSafeInteger(mine.platformUnitId)) selectors.push(String(mine.platformUnitId))
  if (requestedMine !== undefined && !selectors.some(id => id.toLowerCase() === requestedMine.trim().toLowerCase())) {
    return '指定矿井与本次部署不符。'
  }
  return Object.hasOwn(mine.workfaces, workfaceCode) ? null : '该工作面未在本矿登记。'
}

/** 静态资料允许分目录维护，且必须位于实际资料目录内。 */
export async function resolveStaticDataPath(directory: string, file: unknown): Promise<string> {
  const root = await realpath(directory)
  const target = await realpath(resolve(root, RELATIVE_JSON_PATH_SCHEMA.parse(file)))
  const subpath = relative(root, target)
  if (!subpath || subpath === '..' || subpath.startsWith('..' + sep) || isAbsolute(subpath)) {
    throw new Error('静态资料路径超出维护目录')
  }
  return target
}

export type RoofWarningSettings = {
  appId: string; pluginRoot: string; staticDataDir?: string; mineCatalogFile?: string; allowedMineIds?: readonly string[]
}

export type MineDataContext = { mine: MineConfig; signal: AbortSignal; staticDataDirectory: string }

export async function loadMineDataContext(settings: RoofWarningSettings, signal: AbortSignal): Promise<MineDataContext> {
  const configPath = settings.mineCatalogFile ?? join(settings.pluginRoot, DEPLOYED_MINE_CONFIG_FILE)
  const staticDataDirectory = settings.staticDataDir ?? join(settings.pluginRoot, DEPLOYED_STATIC_DATA_DIR)
  if (!isAbsolute(configPath) || !isAbsolute(staticDataDirectory)) throw new Error('资料目录配置无效')
  const allowedMineIds = settings.allowedMineIds
  if (allowedMineIds !== undefined && (!Array.isArray(allowedMineIds) ||
      allowedMineIds.some(id => typeof id !== 'string' || !MINE_ID_PATTERN.test(id)))) {
    throw new Error('矿井部署范围无效')
  }
  const mine = await loadMineConfig(configPath, signal).catch(() => {
    signal.throwIfAborted()
    throw new Error('无法读取本矿配置，请检查配置文件与工作面登记。')
  })
  if (allowedMineIds !== undefined && !allowedMineIds.includes(mine.mineId)) {
    throw new Error('本次部署未开放该矿井。')
  }
  return { mine, signal, staticDataDirectory }
}

async function readSpatialDocument(
  { mine, signal, staticDataDirectory }: MineDataContext, recordSource?: (source: SpatialFileSource) => void,
): Promise<ConfigFields> {
  const file = mine.spatialDataFile
  if (typeof file !== 'string' || !file.trim()) throw new Error('未配置矿井空间资料文件')
  const filePath = await resolveStaticDataPath(staticDataDirectory, file).catch(() => {
    signal.throwIfAborted()
    throw new Error('矿井空间资料路径无效或文件缺失')
  })
  const bytes = await readFile(filePath, { signal }).catch(() => {
    signal.throwIfAborted()
    throw new Error('矿井空间资料读取失败')
  })
  recordSource?.({ file, sha256: createHash('sha256').update(bytes).digest('hex') })
  let document: unknown
  try {
    document = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''))
  } catch {
    throw new Error('矿井空间资料 JSON 格式无效')
  }
  const fields = asRecord(document)
  if (fields !== document) throw new Error('矿井空间资料必须为 JSON 对象')
  if (fields.矿井标识 != null && fields.矿井标识 !== mine.mineId) throw new Error('空间资料所属矿井与部署配置不符')
  signal.throwIfAborted()
  return fields
}

type CoalThicknessSample = { advanceM: number | null; eastingM: number | null; thicknessM: number | null }
type WorkfaceSpatialData = { code: string; boundary: XY[]; boundaryIssue: string | null; thicknessSamples: CoalThicknessSample[] }
type MineSpatialData = {
  mineBoundary: XY[]
  workfaces: WorkfaceSpatialData[]
  roadwayPolylines: XY[][]
  waterloggedAreas: { areaId: string; polygon: XY[] }[]
  waterloggedAreaIssue: string | null
  monitoringStations: { code: string | null; name: string; kind: string; xy?: XY }[]
  specificCapacityPoints: { id: string; xy?: XY; specificCapacity: number | null }[]
  warnings: string[]
}

const list = (value: unknown): unknown[] => Array.isArray(value) ? value : []
const label = (value: unknown): string => typeof value === 'string' ? value.trim() : ''
const finiteNumber = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) ? value : null

function coordinates(value: unknown): XY | undefined {
  if (!Array.isArray(value) || value.length !== 2 || !value.every(Number.isFinite)) return undefined
  return [value[0], value[1]]
}

function coordinateList(value: unknown): XY[] {
  const points = list(value).map(coordinates)
  if (points.some(point => point === undefined)) throw new Error('存在无效平面坐标')
  return points as XY[]
}

function readStations(document: ConfigFields): MineSpatialData['monitoringStations'] {
  return list(document.水文监测点列表).map(value => {
    const row = asRecord(value)
    const code = label(row.平台点号) || null
    const point = coordinates(row.坐标)
    return {
      code,
      name: label(row.平台测点名称) || label(row.图纸监测点名称) || code || '未命名测点',
      kind: label(row.测点类型),
      xy: point?.some(value => value !== 0) ? point : undefined,
    }
  })
}

export async function loadPlatformStationCodes(context: MineDataContext): Promise<string[]> {
  const document = await readSpatialDocument(context)
  const codes = readStations(document).flatMap(({ code }) => code === null ? [] : [code])
  if (!codes.length) throw new Error('空间资料缺少平台监测点编码')
  return [...new Set(codes)]
}

async function loadMineSpatialData(
  context: MineDataContext, recordSource?: (source: SpatialFileSource) => void,
): Promise<MineSpatialData> {
  const document = await readSpatialDocument(context, recordSource)
  const { signal } = context
  const warnings: string[] = []
  let mineBoundary: XY[] = []
  try {
    mineBoundary = validateBoundary(coordinateList(document.矿井边界顶点列表))
  } catch (error) {
    warnings.push('井田边界不可用：' + spatialIssue(error, signal))
  }

  const workfaces: WorkfaceSpatialData[] = []
  for (const value of list(document.工作面列表)) {
    const row = asRecord(value)
    const code = label(row.工作面编号).toUpperCase()
    if (!WORKFACE_CODE_PATTERN.test(code)) continue
    let boundary: XY[] = []
    let boundaryIssue: string | null = null
    try {
      boundary = coordinateList(row.顶点坐标列表)
      validateBoundary(boundary)
      if (!mineBoundary.length || !isPolygonContained(boundary, mineBoundary)) throw new Error('工作面边界超出井田或井田边界不可用')
    } catch (error) {
      boundaryIssue = spatialIssue(error, signal)
    }
    const thicknessSamples = list(row.煤厚样点列表).map(value => {
      const sample = asRecord(value)
      const thickness = finiteNumber(sample.煤厚)
      return { advanceM: finiteNumber(sample.回采进尺), eastingM: finiteNumber(sample.东坐标),
        thicknessM: thickness !== null && thickness > 0 ? thickness : null }
    })
    workfaces.push({ code, boundary, boundaryIssue, thicknessSamples })
  }

  const roadwayRows = list(document.巷道节点列表)
  const roadwayPolylines = roadwayRows.flatMap(value => {
    const points = list(value).map(coordinates)
    return points.length >= 2 && points.every(point => point !== undefined) ? [points] : []
  })
  if (!roadwayPolylines.length || roadwayPolylines.length !== roadwayRows.length) warnings.push('部分或全部巷道折线不可用')

  const waterloggedAreas: MineSpatialData['waterloggedAreas'] = []
  const areaIds = new Set<string>()
  let waterloggedAreaIssue: string | null = null
  for (const value of list(document.积水区列表)) {
    const row = asRecord(value)
    const areaId = label(row.积水区编号)
    try {
      if (!areaId || areaIds.has(areaId)) throw new Error('积水区编号缺失或重复')
      areaIds.add(areaId)
      waterloggedAreas.push({ areaId, polygon: validateBoundary(coordinateList(row.顶点坐标列表)) })
    } catch (error) {
      waterloggedAreaIssue ??= '积水区边界不可用：' + spatialIssue(error, signal)
    }
  }
  if (!waterloggedAreas.length) waterloggedAreaIssue ??= '积水区边界无记录'
  if (waterloggedAreaIssue) warnings.push(waterloggedAreaIssue)

  const monitoringStations = readStations(document)
  if (!monitoringStations.length) warnings.push('水文测点资料无记录')
  const specificCapacityPoints = list(document.钻孔涌水量列表).map(value => {
    const row = asRecord(value)
    return { id: label(row.钻孔编号), xy: coordinates(row.坐标), specificCapacity: finiteNumber(row.单位涌水量q) }
  })
  if (!specificCapacityPoints.length) warnings.push('富水性钻孔无记录')
  signal.throwIfAborted()
  return {
    mineBoundary, workfaces, roadwayPolylines, waterloggedAreas, waterloggedAreaIssue,
    monitoringStations, specificCapacityPoints, warnings,
  }
}

// 原始明细按需交付。复杂坐标列按原值显示，不参与研判计算。
export async function loadStaticDataTable(context: MineDataContext, tableName: string, workfaceCode?: string | null): Promise<StaticDataRow[]> {
  const selectedWorkfaceCode = workfaceCode ?? Object.keys(context.mine.workfaces)[0]
  const document = await readSpatialDocument(context)
  const faces = list(document.工作面列表).map(asRecord)
  let rows: unknown[]
  switch (tableName) {
    case 'mine':
      rows = list(document.矿井边界顶点列表).map((point, index) => ({ 顶点序号: index + 1, 坐标: point }))
      break
    case 'faces':
      rows = faces.map(({ 工作面编号, 顶点坐标列表 }) => ({ 工作面编号, 顶点坐标列表 }))
      break
    case 'holes': rows = list(document.钻孔涌水量列表); break
    case 'areas': rows = list(document.积水区列表); break
    case 'stations': rows = list(document.水文监测点列表); break
    case 'coal':
      rows = list(faces.find(face => face.工作面编号 === selectedWorkfaceCode)?.煤厚样点列表)
      break
    default: throw new Error('资料类型无效')
  }
  return rows.map(row => Object.fromEntries(Object.entries(asRecord(row))
    .map(([key, value]) => [key, value == null ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value)])))
}

export async function loadMineOverview(context: MineDataContext, workfaceCode: string | null): Promise<MineOverview> {
  const { mine, signal } = context
  const registeredWorkfaceCodes = Object.keys(mine.workfaces)
  const selectedWorkfaceCode = workfaceCode ?? registeredWorkfaceCodes[0]
  const warnings: string[] = []
  const spatial = await loadMineSpatialData(context).catch(error => {
    warnings.push(spatialIssue(error, signal))
    return null
  })
  if (spatial) warnings.push(...spatial.warnings)
  const workfaceBoundaries: Record<string, XY[]> = Object.create(null)
  const workfacesWithInvalidBoundaries = new Set(registeredWorkfaceCodes)
  const seenWorkfaces = new Set<string>()
  for (const face of spatial?.workfaces ?? []) {
    if (seenWorkfaces.has(face.code)) {
      workfacesWithInvalidBoundaries.add(face.code)
      continue
    }
    seenWorkfaces.add(face.code)
    if (face.boundary.length >= 2) workfaceBoundaries[face.code] = face.boundary
    if (face.boundaryIssue) workfacesWithInvalidBoundaries.add(face.code)
    else workfacesWithInvalidBoundaries.delete(face.code)
  }
  const monitoringStations: MonitoringStation[] = []
  const unboundMonitoringStations: SpatialMonitoringStation[] = []
  for (const { code, name, kind, xy } of spatial?.monitoringStations ?? []) {
    if (code !== null) monitoringStations.push({ code, name, kind, xy })
    else if (xy) unboundMonitoringStations.push({ code, name, kind, xy })
  }
  const configuredStations: (readonly [MonitoringMetric, unknown])[] = [
    ['rainfall', mine.rainfall], ['inflow', mine.inflow], ['drainage', mine.drainage],
    ...Object.values(asRecord(mine.boreholes)).map(binding => ['borehole', binding] as const),
  ]
  const primaryMonitoringStations = configuredStations.flatMap(([metric, binding]) => {
    const { code } = asRecord(binding)
    return typeof code === 'string' && monitoringStations.some(station => station.code === code)
      ? [{ metric, code }] : []
  })
  const boreholeMarkers = (spatial?.specificCapacityPoints ?? []).flatMap(({ id, xy }) => xy ? [{ name: id, xy }] : [])
  const thicknessSamples = spatial?.workfaces.find(face => face.code === selectedWorkfaceCode)?.thicknessSamples ?? []
  const coalThicknessSamples = thicknessSamples.flatMap(({ advanceM, thicknessM }) =>
    advanceM === null ? [] : [{ positionM: advanceM, thicknessM }]).sort((a, b) => a.positionM - b.positionM)

  const { fractureMiningRatio, protectionFactor } = mine.workfaces[selectedWorkfaceCode] ?? {}
  return {
    mineName: mine.name,
    selectedWorkfaceCode,
    registeredWorkfaceCodes,
    workfacesWithInvalidBoundaries: [...workfacesWithInvalidBoundaries],
    fractureMiningRatio: typeof fractureMiningRatio === 'number' && Number.isFinite(fractureMiningRatio) ? fractureMiningRatio : null,
    protectionFactor: typeof protectionFactor === 'number' && Number.isFinite(protectionFactor) ? protectionFactor : null,
    warnings,
    mineBoundary: spatial?.mineBoundary ?? [],
    roadwayPolylines: spatial?.roadwayPolylines ?? [],
    workfaceBoundaries,
    waterloggedAreaBoundaries: Object.fromEntries((spatial?.waterloggedAreas ?? []).map(({ areaId, polygon }) => [areaId, polygon])),
    boreholeMarkers,
    monitoringStations,
    unboundMonitoringStations,
    primaryMonitoringStations,
    coalThicknessSamples,
  }
}

export function spatialIssue(error: unknown, signal: AbortSignal): string {
  signal.throwIfAborted()
  return error instanceof Error && error.constructor === Error ? error.message : '静态资料处理失败'
}

export type AssessmentSpatialData = {
  data: MineSpatialData | null
  face: WorkfaceSpatialData | null
  boundaryIssue: string | null
  spatialFiles: SpatialFileSource[]
}

export async function loadAssessmentSpatialData(context: MineDataContext, workface: string): Promise<AssessmentSpatialData> {
  const spatialFiles: SpatialFileSource[] = []
  let boundaryIssue: string | null = null
  const data = await loadMineSpatialData(context, source => spatialFiles.push(source)).catch(error => {
    boundaryIssue = spatialIssue(error, context.signal)
    return null
  })
  const faces = data?.workfaces.filter(candidate => candidate.code === workface) ?? []
  const face = faces.length === 1 ? faces[0] : null
  boundaryIssue ??= !data?.mineBoundary.length ? '井田边界不可用'
    : face ? face.boundaryIssue : faces.length ? '目标工作面边界重复登记' : '缺少目标工作面边界'
  return { data, face, boundaryIssue, spatialFiles }
}

function validateBoundary(points: XY[]): XY[] {
  // 允许文件显式闭合，其他重复顶点、自交和零面积边界均拒绝。
  if (points.length > 1 && points[0].every((value, i) => value === points.at(-1)![i])) points.pop()
  if (!isValidPolygon(points)) throw new Error('边界顶点重复、边界自交或面积无效')
  return points
}

export function validateUniqueValues<T>(values: T[], name: string) {
  if (new Set(values).size !== values.length) throw new Error(`${name}存在重复`)
}

// 边界合法性和包含关系供资料浏览及研判共用。
export function calculatePolygonAreaM2(points: XY[]): number {
  const origin = points[0]
  return Math.abs(points.reduce((sum, point, i) => sum + cross(origin, point, points[(i + 1) % points.length]), 0)) / 2
}

export const cross = (a: XY, b: XY, c: XY) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
const isWithinSegmentBounds = (a: XY, b: XY, p: XY) =>
  Math.min(a[0], b[0]) - 1e-7 <= p[0] &&
  p[0] <= Math.max(a[0], b[0]) + 1e-7 &&
  Math.min(a[1], b[1]) - 1e-7 <= p[1] &&
  p[1] <= Math.max(a[1], b[1]) + 1e-7
export function segmentsIntersect(a: XY, b: XY, c: XY, d: XY): boolean {
  const ab1 = cross(a, b, c)
  const ab2 = cross(a, b, d)
  const cd1 = cross(c, d, a)
  const cd2 = cross(c, d, b)
  if (
    ((ab1 > 1e-7 && ab2 < -1e-7) || (ab1 < -1e-7 && ab2 > 1e-7)) &&
    ((cd1 > 1e-7 && cd2 < -1e-7) || (cd1 < -1e-7 && cd2 > 1e-7))
  ) {
    return true
  }
  return (
    (Math.abs(ab1) <= 1e-7 && isWithinSegmentBounds(a, b, c)) ||
    (Math.abs(ab2) <= 1e-7 && isWithinSegmentBounds(a, b, d)) ||
    (Math.abs(cd1) <= 1e-7 && isWithinSegmentBounds(c, d, a)) ||
    (Math.abs(cd2) <= 1e-7 && isWithinSegmentBounds(c, d, b))
  )
}
function isValidPolygon(points: XY[]): boolean {
  const areaM2 = calculatePolygonAreaM2(points)
  if (points.length < 3 || !Number.isFinite(areaM2) || areaM2 <= 1e-6 ||
      points.some(point => !Number.isFinite(point[0]) || !Number.isFinite(point[1]))) {
    return false
  }
  if (new Set(points.map(p => p.join(','))).size !== points.length) {
    return false
  }
  for (let i = 0; i < points.length; i++) {
    for (let j = i + 1; j < points.length; j++) {
      if (j === i + 1 || (i === 0 && j === points.length - 1)) {
        continue
      }
      if (
        segmentsIntersect(
          points[i],
          points[(i + 1) % points.length],
          points[j],
          points[(j + 1) % points.length],
        )
      ) {
        return false
      }
    }
  }
  return true
}

export function isInsidePolygon(x: number, y: number, polygon: XY[]): boolean {
  let found = false
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [xi, yi] = polygon[i]
    const [xj, yj] = polygon[j]
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) {
      found = !found
    }
  }
  return found
}

export function isPointInPolygonOrOnBoundary(point: XY, polygon: XY[]): boolean {
  return isInsidePolygon(...point, polygon) || polygon.some((a, i) => {
    const b = polygon[(i + 1) % polygon.length]
    return Math.abs(cross(a, b, point)) <= 1e-7 && isWithinSegmentBounds(a, b, point)
  })
}

export function isPolygonContained(inner: XY[], outer: XY[]): boolean {
  return inner.every((a, i) => {
    const b = inner[(i + 1) % inner.length]
    return isPointInPolygonOrOnBoundary(a, outer) && isPointInPolygonOrOnBoundary([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], outer) &&
      !outer.some((c, j) => {
        const d = outer[(j + 1) % outer.length]
        return cross(a, b, c) * cross(a, b, d) < 0 && cross(c, d, a) * cross(c, d, b) < 0
      })
  })
}
