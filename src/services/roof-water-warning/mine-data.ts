import { createHash } from 'node:crypto'
import { readFile, realpath } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { parseDocument } from 'yaml'
import { z } from 'zod'
import {
  MINE_ID_PATTERN, WORKFACE_CODE_PATTERN, DEPLOYED_MINE_CONFIG_FILE, DEPLOYED_STATIC_CSV_DIR,
  type XY, type SpatialFileSource, type MineOverview, type StaticDataTable, type MonitoringStation,
} from '../../contracts.ts'

const REQUIRED_TEXT = z.string().trim().min(1)
const RELATIVE_CSV_PATH_SCHEMA = REQUIRED_TEXT.regex(/^(?:[^/\\:<>|?*"\u0000-\u001F]+\/)*[^/\\:<>|?*"\u0000-\u001F]+\.csv$/)
  .refine(file => file.split('/').every(part => part !== '.' && part !== '..' && !/[ .]$/.test(part)), 'CSV 须为资料目录内的相对路径')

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

// 构建时只收集打包需要的文件名，绝不从业务输入读取路径。
export function listConfiguredCsvFiles(mine: MineConfig): Set<string> {
  const files = [mine.mineBoundaryFile, mine.workfaceBoundaryFile, mine.specificCapacityFile, mine.waterloggedAreasFile,
    mine.monitoringCoordinatesFile,
    ...Object.values(mine.workfaces).map(face => face.thicknessFile)]
  return new Set(files.filter(file => file != null).map(file => RELATIVE_CSV_PATH_SCHEMA.parse(file)))
}

/** 静态资料允许分目录维护，但不跟随资料目录之外的符号链接。 */
export async function resolveStaticCsvPath(directory: string, file: unknown): Promise<string> {
  const root = await realpath(directory)
  const target = await realpath(resolve(root, RELATIVE_CSV_PATH_SCHEMA.parse(file)))
  const subpath = relative(root, target)
  if (!subpath || subpath === '..' || subpath.startsWith(`..${sep}`) || isAbsolute(subpath)) {
    throw new Error('静态资料路径超出维护目录')
  }
  return target
}

export type RoofWarningSettings = {
  appId: string; pluginRoot: string; staticDataDir?: string; mineCatalogFile?: string; allowedMineIds?: readonly string[]
}

// 可信部署配置及本次 CSV 读取边界
type CsvRow = { line: number; fields: Record<string, string> }
type ReadCsv = (
  file: unknown, label: string, requiredColumns: string[], recordSource?: (source: SpatialFileSource) => void,
) => Promise<CsvRow[]>
export type MineDataContext = { mine: MineConfig; signal: AbortSignal; readCsv: ReadCsv }

export async function loadMineDataContext(settings: RoofWarningSettings, signal: AbortSignal): Promise<MineDataContext> {
  const configPath = settings.mineCatalogFile ?? join(settings.pluginRoot, DEPLOYED_MINE_CONFIG_FILE)
  const csvDirectory = settings.staticDataDir ?? join(settings.pluginRoot, DEPLOYED_STATIC_CSV_DIR)
  if (!isAbsolute(configPath) || !isAbsolute(csvDirectory)) throw new Error('资料目录配置无效')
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

  const readCsv: ReadCsv = async (file, label, requiredColumns, recordSource) => {
    if (typeof file !== 'string' || !file) throw new Error(label + '未配置')
    const filePath = await resolveStaticCsvPath(csvDirectory, file).catch(() => {
      signal.throwIfAborted()
      throw new Error(label + '路径无效或文件缺失')
    })
    const bytes = await readFile(filePath, { signal }).catch(() => {
      signal.throwIfAborted()
      throw new Error(label + '读取失败')
    })
    recordSource?.({ file, sha256: createHash('sha256').update(bytes).digest('hex') })
    return parseCsvRows(bytes.toString('utf8'), label, requiredColumns)
  }
  return {
    mine, // 当前部署允许的单矿配置。
    signal, // 本次读取和后续计算共用的取消信号。
    readCsv, // 从受控目录读取 CSV，可在解析前登记文件和内容哈希。
  }
}

// 首页摘要和单表浏览
const STATIC_DATA_TABLES = {
  mine: { label: '井田边界', file: 'mineBoundaryFile', columns: ['点号', 'X', 'Y'] },
  faces: { label: '工作面边界', file: 'workfaceBoundaryFile', columns: ['工作面编号', '顶点序号', 'X', 'Y'] },
  holes: { label: '富水性钻孔', file: 'specificCapacityFile', columns: ['编号', 'X', 'Y', 'q'] },
  areas: { label: '积水区边界', file: 'waterloggedAreasFile', columns: ['积水区编号'] },
  stations: { label: '水文监测点坐标', file: 'monitoringCoordinatesFile', columns: ['平台点号'] },
  coal: { label: '煤厚', file: 'thicknessFile', columns: ['位置横坐标Y', '煤厚/采高(m)'] },
}

export async function loadStaticDataTable(context: MineDataContext, tableName: string, workfaceCode?: string | null): Promise<CsvRow[]> {
  if (!Object.hasOwn(STATIC_DATA_TABLES, tableName)) throw new Error('资料类型无效')
  if (tableName === 'stations') return loadMonitoringStationRows(context)
  const { mine, readCsv } = context
  const table = STATIC_DATA_TABLES[tableName as StaticDataTable]
  const selectedWorkfaceCode = workfaceCode ?? Object.keys(mine.workfaces)[0]
  const file = tableName === 'coal' ? mine.workfaces[selectedWorkfaceCode]?.thicknessFile : mine[table.file]
  return readCsv(file, table.label, table.columns)
}

export async function loadMonitoringStationRows(context: MineDataContext): Promise<CsvRow[]> {
  const { label, columns } = STATIC_DATA_TABLES.stations
  const rows = await context.readCsv(context.mine.monitoringCoordinatesFile, label, columns)
  return rows.filter(row => row.fields.平台点号)
}

function groupBoundaryRows(rows: CsvRow[], idColumn: string) {
  const rowsByBoundaryId = new Map<string, CsvRow[]>()
  for (const row of rows) {
    const boundaryId = row.fields[idColumn].toUpperCase()
    const boundaryRows = rowsByBoundaryId.get(boundaryId)
    if (boundaryRows) boundaryRows.push(row)
    else rowsByBoundaryId.set(boundaryId, [row])
  }
  return rowsByBoundaryId
}

function readDisplayCoordinates(row: CsvRow): XY | undefined {
  try {
    return parseCoordinates(row, 'X', 'Y')
  } catch {
    return undefined
  }
}

export async function loadMineOverview(context: MineDataContext, workfaceCode: string | null): Promise<MineOverview> {
  const { mine, signal } = context
  const registeredWorkfaceCodes = Object.keys(mine.workfaces)
  const selectedWorkfaceCode = workfaceCode ?? registeredWorkfaceCodes[0]
  const selectedWorkface = mine.workfaces[selectedWorkfaceCode]
  const warnings: string[] = []
  const loadOverviewTable = (table: StaticDataTable) => loadStaticDataTable(context, table, selectedWorkfaceCode).catch(error => {
    warnings.push(spatialIssue(error, signal))
    return []
  })
  // 首页需要地图、台账和当前工作面煤厚曲线。明细行仅由单表路由读取。
  const [mineRows, workfaceRows, boreholeRows, waterloggedAreaRows, stationRows, thicknessRows] = await Promise.all([
    loadOverviewTable('mine'), loadOverviewTable('faces'), loadOverviewTable('holes'),
    loadOverviewTable('areas'), loadOverviewTable('stations'), selectedWorkface ? loadOverviewTable('coal') : [],
  ])
  let mineBoundary: XY[] = []
  if (mineRows.length) {
    try {
      mineBoundary = parseBoundary(mineRows, '点号')
    } catch (error) {
      warnings.push('井田边界不可用：' + spatialIssue(error, signal))
    }
  }
  const workfaceBoundaries: Record<string, XY[]> = Object.create(null)
  const workfacesWithInvalidBoundaries = new Set(registeredWorkfaceCodes)
  for (const [code, boundaryRows] of groupBoundaryRows(workfaceRows, '工作面编号')) {
    if (!code) continue
    try {
      const polygon = parseBoundary(boundaryRows, '顶点序号')
      if (!mineBoundary.length || !isPolygonContained(polygon, mineBoundary)) {
        throw new Error('无法核实工作面位于井田内')
      }
      workfaceBoundaries[code] = polygon
      workfacesWithInvalidBoundaries.delete(code)
    } catch {
      workfacesWithInvalidBoundaries.add(code)
      const polyline = [...boundaryRows]
        .sort((first, second) => Number(first.fields.顶点序号) - Number(second.fields.顶点序号))
        .map(readDisplayCoordinates)
      if (polyline.length >= 2 && polyline.every(point => point !== undefined)) workfaceBoundaries[code] = polyline
    }
  }
  const waterloggedAreaBoundaries: Record<string, XY[]> = Object.create(null)
  for (const [areaId, boundaryRows] of groupBoundaryRows(waterloggedAreaRows, '积水区编号')) {
    try {
      waterloggedAreaBoundaries[areaId] = parseWaterloggedBoundary(areaId, boundaryRows)
    } catch (error) {
      warnings.push(spatialIssue(error, signal))
    }
  }
  const monitoringStations: MonitoringStation[] = stationRows.map(row => ({
    code: row.fields.平台点号, // 用于关联平台读数的台账编码。
    name: row.fields.平台测点名称 || row.fields.平台点号, // 页面显示名称，缺失时用点号。
    kind: row.fields.定义类型, // 台账中的测点类别。
    xy: readDisplayCoordinates(row), // 图上标注位置，缺少可用坐标时省略。
  }))
  const primaryMonitoringStations = [
    ['降雨', mine.rainfall], ['矿井涌水', mine.inflow], ['当日排水', mine.drainage],
    ...Object.entries(asRecord(mine.boreholes)).map(([id, binding]) => [id + ' 水位', binding]),
  ].flatMap(([name, binding]) => {
    const { code } = asRecord(binding)
    return typeof code === 'string' && monitoringStations.some(station => station.code === code)
      ? [{ name: String(name), code }] : []
  })
  const boreholeMarkers = boreholeRows.flatMap(row => {
    const coordinates = readDisplayCoordinates(row)
    return coordinates ? [{ name: row.fields.编号, xy: coordinates }] : []
  })
  const coalThicknessSamples = thicknessRows.flatMap(row => {
    const positionColumn = row.fields['回采进尺(m)'] ? '回采进尺(m)' : '位置横坐标Y'
    let positionM: number
    try {
      positionM = parseCsvNumber(row, positionColumn)
    } catch {
      return [] // 位置无法确认时无法定位该样点。
    }
    let thicknessM: number | null
    try {
      thicknessM = parseCsvNumber(row, '煤厚/采高(m)')
    } catch {
      thicknessM = null // 保留位置处的缺项，曲线在缺项处断开。
    }
    return [{ positionM, thicknessM }]
  }).sort((first, second) => first.positionM - second.positionM)

  return {
    mineName: mine.name, // 工作台展示的矿井名称。
    selectedWorkfaceCode, // 当前选中的工作面编号。
    registeredWorkfaceCodes, // 已登记研判参数的工作面编号。
    workfacesWithInvalidBoundaries: [...workfacesWithInvalidBoundaries], // 边界未通过校验的工作面，不可发起研判。
    aquifer: String(selectedWorkface?.aquifer ?? ''), // 当前工作面的保护对象名称。
    warnings, // 图层和静态资料读取或校验异常，供概览提示。
    mineBoundary, // 工作台地图所用的井田边界。
    workfaceBoundaries, // 按编号组织的可展示工作面轮廓，含待核实折线。
    waterloggedAreaBoundaries, // 按编号组织的可展示积水区边界。
    boreholeMarkers, // 有效坐标的钻孔标记。
    boreholeCount: boreholeRows.length, // 原始资料行数，包含没有有效地图坐标的钻孔。
    monitoringStations, // 用于地图和监测台账的测点资料。
    primaryMonitoringStations, // 已能匹配台账的重点测点名称和编码。
    coalThicknessSamples, // 煤厚曲线样点，位置优先用进尺，未提供时用东向坐标。
  }
}

export function readWaterloggedBoundaries(rows: CsvRow[]): { areaId: string; polygon: XY[] }[] {
  if (!rows.length) throw new Error('积水区边界无记录')
  // 研判保留原始编号，按登记顺序处理同距区域。
  const rowsByAreaId = new Map<string, CsvRow[]>()
  for (const row of rows) {
    const areaId = row.fields.积水区编号
    const areaRows = rowsByAreaId.get(areaId)
    if (areaRows) areaRows.push(row)
    else rowsByAreaId.set(areaId, [row])
  }
  return [...rowsByAreaId].map(([areaId, areaRows]) => ({
    areaId, // 原始的积水区登记编号。
    polygon: parseWaterloggedBoundary(areaId, areaRows), // 校验后的外环顶点，供最短距离计算。
  }))
}

function parseWaterloggedBoundary(areaId: string, rows: CsvRow[]) {
  if (!areaId) throw new Error('积水区编号缺失')
  return rows[0].fields.边界坐标 === undefined ? parseBoundary(rows, '顶点序号') : parseWaterloggedRing(areaId, rows)
}

export function spatialIssue(error: unknown, signal: AbortSignal): string {
  signal.throwIfAborted()
  return error instanceof Error && error.constructor === Error ? error.message : '静态资料处理失败'
}

type SpatialValue<T> = { value: T; reason?: never } | { value?: never; reason: string }
export type AssessmentSpatialData = {
  boundaries: SpatialValue<{ mineBoundary: XY[]; faceBoundary: XY[] }>
  csv: (file: unknown, label: string, columns: string[]) => Promise<CsvRow[]>
  read: <T>(load: () => Promise<T>) => Promise<SpatialValue<T>>
  spatialFiles: () => SpatialFileSource[]
}

export async function loadAssessmentSpatialData(
  mineContext: MineDataContext, workface: string,
): Promise<AssessmentSpatialData> {
  const { mine, signal, readCsv } = mineContext
  const filesRead = new Map<string, SpatialFileSource>()
  const csv: AssessmentSpatialData['csv'] = (file, label, columns) =>
    readCsv(file, label, columns, source => filesRead.set(JSON.stringify([source.file, source.sha256]), source))
  const read: AssessmentSpatialData['read'] = async load => {
    try {
      return { value: await load() } // value 为校验后可供下游计算的空间资料。
    } catch (error) {
      return { reason: spatialIssue(error, signal) } // reason 为可报告的缺项原因，取消调用时向上抛出。
    }
  }
  const boundaries = await read(async () => {
    const mineBoundary = parseBoundary(await csv(mine.mineBoundaryFile, '井田边界', ['点号', 'X', 'Y']), '点号')
    const rows = await csv(mine.workfaceBoundaryFile, '工作面边界', ['工作面编号', '顶点序号', 'X', 'Y'])
    const target = groupBoundaryRows(rows, '工作面编号').get(workface)
    if (!target) throw new Error('缺少目标工作面边界')
    const faceBoundary = parseBoundary(target, '顶点序号')
    if (!isPolygonContained(faceBoundary, mineBoundary)) throw new Error('目标工作面边界超出井田')
    return {
      mineBoundary, // 井田有效外环，供富水性分区与绘图使用。
      faceBoundary, // 目标工作面有效外环，用于面积、选孔与距离计算。
    }
  })
  return {
    boundaries, // 校验通过的两个边界，或无法取得边界的原因。
    csv, // 读取静态资料并登记实际文件来源。
    read, // 执行空间资料读取，将普通失败转为可报告的缺项。
    spatialFiles: () => Array.from(filesRead.values()), // 阶段结束后供研判入口取得去重的资料文件与哈希。
  }
}

// CSV 与坐标规范化

export function parseCsvRows(csvText: string, file: string, requiredColumns: string[]): CsvRow[] {
  const content = csvText.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  const token = /(?:"((?:[^"]|"")*)"|([^",\n]*))([,\n]|$)/y
  const records: { line: number; values: string[] }[] = []
  let line = 1
  let recordStartLine = 1
  let values: string[] = []
  while (token.lastIndex < content.length) {
    const match = token.exec(content)
    if (!match) throw new Error(`${file} 第${line}行 CSV 引号或分隔符无效`)
    const [, quoted, rawField, delimiter] = match
    values.push((quoted !== undefined ? quoted.replaceAll('""', '"') : rawField).trim())
    line += match[0].split('\n').length - 1
    if (delimiter !== ',') {
      if (values.length > 1 || values[0]) records.push({ line: recordStartLine, values })
      values = []
      recordStartLine = line
    }
  }
  if (values.length) records.push({ line: recordStartLine, values: [...values, ''] })
  const headers = records.shift()?.values
  if (!headers || headers.some(value => !value) || new Set(headers).size !== headers.length ||
    !requiredColumns.every(field => headers.includes(field))) {
    throw new Error(`${file} 表头无效，需要 ${requiredColumns.join('、')}`)
  }
  return records.map(({ line, values }) => {
    if (values.length !== headers.length) throw new Error(`${file} 第${line}行字段数量与表头不一致`)
    return {
      line, // 原始 CSV 的记录起始行号，用于报错定位。
      fields: Object.fromEntries(headers.map((field, index) => [field, values[index]])), // 按表头索引的原始单元格值。
    }
  })
}

export function parseCsvNumber(row: CsvRow, field: string): number {
  const value = row.fields[field]
  const parsedNumber = Number(value)
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(value) || !Number.isFinite(parsedNumber)) {
    throw new Error(`第${row.line}行 ${field} 缺失或不是有效数值`)
  }
  return parsedNumber
}

export function parseCoordinates(row: CsvRow, eastColumn: string, northColumn: string): XY {
  return [parseCsvNumber(row, eastColumn), parseCsvNumber(row, northColumn)]
}

export function parseBoundary(rows: CsvRow[], sequenceColumn: string): XY[] {
  const vertices = rows.map(row => ({ seq: parseCsvNumber(row, sequenceColumn), point: parseCoordinates(row, 'X', 'Y') }))
    .sort((a, b) => a.seq - b.seq)
  if (vertices.some(({ seq }, index) => !Number.isSafeInteger(seq) || seq < 1 || seq === vertices[index - 1]?.seq)) {
    throw new Error('边界顶点序号重复或无效')
  }
  return validateBoundary(vertices.map(({ point }) => point))
}

export function parseWaterloggedRing(id: string, rows: CsvRow[]): XY[] {
  if (rows.length !== 1) throw new Error('积水区 ' + id + ' 重复登记')
  const rings: unknown = JSON.parse(rows[0].fields.边界坐标)
  if (!Array.isArray(rings) || rings.length !== 1 || !Array.isArray(rings[0]) ||
      !rings[0].every(point => Array.isArray(point) && point.length === 2 && point.every(Number.isFinite))) {
    throw new Error('积水区 ' + id + ' 边界坐标必须为单个平面坐标环')
  }
  return validateBoundary(rings[0] as XY[])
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
