import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { setImmediate as yieldTurn } from 'node:timers/promises'
import type { XY, Bounds, GridLayout, StaticMapKind, RoofMapDto, RoofMapsDto } from './config.ts'
import { fields, resolveCatalogCsvPath, type MineCatalog } from './mine-catalog.ts'

const zones = {
  richness: { title: '富水性', unit: 'L/(s·m)', levels: ['弱富水区', '较弱富水区', '一般富水区', '较强富水区', '富水区'] },
  channel: { title: '导水通道', unit: 'm', levels: ['无导通', '弱导通', '中等导通', '强导通', '极强导通'] },
  hazard: { title: '静态危险性', unit: '', levels: ['相对安全区', '较安全区', '过渡区', '较危险区', '危险区'] },
}

type CsvRow = { line: number; fields: Record<string, string> }
type SpecificCapacityPoint = { eastingM: number; northingM: number; specificCapacity: number }
type ThicknessSample = { eastingM: number; thicknessM: number }
type ZoneValue = { index: number; areaM2: number; value: number }
export type StaticIndicator = {
  kind: StaticMapKind
  title: string
  unit: string
  levels: string[]
  value?: number
  grade?: number
  areaByGradeM2: number[]
  coverage: number
  missingAreaM2: number
  reason?: string
}
export type StaticResult = {
  areaM2: number
  indicators: StaticIndicator[]
  sources: { file: string; sha256: string }[]
  basis: string[]
  mapData?: RoofMapsDto
}

type SpatialValue<T> = { value: T; reason?: never } | { value?: never; reason: string }
type LocatedBorehole = { id: string; distanceM: number; skippedIds?: string[] }
export type BoreholeSelection = SpatialValue<LocatedBorehole>
export type WaterloggedDistance = SpatialValue<{ id: string; distanceM: number }>

function spatialIssue(error: unknown, signal: AbortSignal) {
  signal.throwIfAborted()
  return error instanceof Error && error.constructor === Error ? error.message : '静态资料处理失败'
}

export async function loadAssessmentSpatialData(mine: MineCatalog, workface: string, directory: string, signal: AbortSignal) {
  const sources: StaticResult['sources'] = []
  async function csv(file: unknown, label: string, columns: string[]) {
    if (typeof file !== 'string' || !file) throw new Error(label + '未配置')
    const path = await resolveCatalogCsvPath(directory, file).catch(() => { throw new Error(label + '路径无效或文件缺失') })
    const bytes = await readFile(path, { signal }).catch(() => { throw new Error(label + '读取失败') })
    sources.push({ file, sha256: createHash('sha256').update(bytes).digest('hex') })
    return parseCsvRows(bytes.toString('utf8'), label, columns)
  }
  const read = async <T>(load: () => Promise<T>): Promise<SpatialValue<T>> => {
    try {
      return { value: await load() }
    } catch (error) {
      return { reason: spatialIssue(error, signal) }
    }
  }
  const boundaries = await read(async () => {
    const mineBoundary = parseBoundary(await csv(mine.mineBoundaryFile, '井田边界', ['点号', 'X', 'Y']), '点号')
    const rows = await csv(mine.workfaceBoundaryFile, '工作面边界', ['工作面编号', '顶点序号', 'X', 'Y'])
    const target = rows.filter(row => row.fields.工作面编号.toUpperCase() === workface)
    if (!target.length) throw new Error('缺少目标工作面边界')
    const faceBoundary = parseBoundary(target, '顶点序号')
    if (!isPolygonContained(faceBoundary, mineBoundary)) throw new Error('目标工作面边界超出井田')
    return { mineBoundary, faceBoundary }
  })
  return { boundaries, sources, csv, read }
}

type SpatialData = Awaited<ReturnType<typeof loadAssessmentSpatialData>>

export async function selectNearestBorehole(mine: MineCatalog, spatial: SpatialData): Promise<BoreholeSelection> {
  if (!spatial.boundaries.value) return { reason: spatial.boundaries.reason }
  const { faceBoundary } = spatial.boundaries.value
  const holes = fields(mine.boreholes)
  const ids = Object.keys(holes).sort()
  if (!ids.length) return { reason: '未登记候选长观孔' }
  return spatial.read(async () => {
    const rows = await spatial.csv(mine.monitoringCoordinatesFile, '水文监测点坐标', ['平台点号', 'X', 'Y'])
    // 平台点号对应 Code。同距按孔号排序，富水性样点和水位数据均不参与选孔。
    const skippedIds: string[] = []
    let nearest: LocatedBorehole | undefined
    for (const id of ids) {
      const { code } = fields(holes[id])
      const matches = rows.filter(row => row.fields.平台点号 && row.fields.平台点号 === code)
      if (matches.length !== 1) {
        skippedIds.push(id)
        continue
      }
      let point: XY
      try {
        point = parseCoordinates(matches[0], 'X', 'Y')
      } catch {
        skippedIds.push(id)
        continue
      }
      const distanceM = pointToPolygonDistanceM(point, faceBoundary)
      if (!nearest || distanceM < nearest.distanceM) nearest = { id, distanceM }
    }
    if (!nearest) throw new Error('候选长观孔均缺少唯一有效的监测点坐标')
    return skippedIds.length ? { ...nearest, skippedIds } : nearest
  })
}

export async function measureWaterloggedDistance(mine: MineCatalog, spatial: SpatialData): Promise<WaterloggedDistance> {
  if (!spatial.boundaries.value) return { reason: spatial.boundaries.reason }
  const { faceBoundary } = spatial.boundaries.value
  return spatial.read(async () => {
    const rows = await spatial.csv(mine.waterloggedAreasFile, '积水区边界', ['积水区编号'])
    if (!rows.length) throw new Error('积水区边界无记录')
    const groups = new Map<string, CsvRow[]>()
    for (const row of rows) {
      const id = row.fields.积水区编号
      if (!id) throw new Error('积水区编号缺失')
      const vertices = groups.get(id)
      if (vertices) vertices.push(row)
      else groups.set(id, [row])
    }
    const areas = [...groups].map(([id, vertices]) => {
      const json = vertices[0].fields.边界坐标
      const polygon = json === undefined ? parseBoundary(vertices, '顶点序号') : parseWaterloggedRing(id, vertices)
      return { id, distanceM: polygonDistanceM(faceBoundary, polygon) }
    })
    return areas.reduce((nearest, area) => area.distanceM < nearest.distanceM ? area : nearest)
  })
}

// 试算分界使用未作展示舍入的值，保护层余量越小，等级越高。
export function zoneGrade(kind: StaticMapKind, value: number) {
  if (kind === 'channel') return 1 + [15, 10, 5, 0].filter(limit => value < limit).length
  const limits = kind === 'richness' ? [0.0906, 0.1112, 0.1319, 0.1526] : [1.5, 2.5, 3.5, 4.5]
  return 1 + limits.filter(limit => value >= limit).length
}

export function summarizeZone(kind: StaticMapKind, areaM2: number, cells: ZoneValue[], issue?: string): StaticIndicator {
  const areaByGradeM2 = [0, 0, 0, 0, 0]
  let covered = 0
  let mean = 0
  for (const { value, areaM2: area } of cells) {
    if (area <= 0) continue
    areaByGradeM2[zoneGrade(kind, value) - 1] += area
    covered += area
    mean += (value - mean) * (area / covered)
  }
  const missingAreaM2 = Math.abs(areaM2 - covered) < 1e-6 ? 0 : Math.max(0, areaM2 - covered)
  const result = { kind, ...zones[kind], areaByGradeM2, missingAreaM2,
    coverage: areaM2 ? 1 - missingAreaM2 / areaM2 : 0 }
  if (!covered) return { ...result, reason: issue ?? '工作面内无有效计算面积' }
  return { ...result, value: mean, grade: zoneGrade(kind, mean),
    reason: missingAreaM2 ? '仅代表有效区域，资料未覆盖或无法计算的位置未分级' : undefined }
}

export function protectionMarginM(heightM: number, fractureMiningRatio: number, spacingM: number, protectionFactor: number) {
  if (heightM < 1 || heightM > 10) return undefined
  const empiricalHeightM = 20 * (heightM < 3 ? Math.sqrt(heightM) : heightM) + 10
  const fractureHeightM = Math.max(empiricalHeightM, fractureMiningRatio * heightM)
  return spacingM - fractureHeightM - protectionFactor * heightM
}

function positive(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

export async function analyzeStaticWaterHazard(
  mine: MineCatalog, workface: string, directory: string, signal: AbortSignal, spatial?: SpatialData,
): Promise<StaticResult> {
  const face = mine.workfaces[workface]
  const { boundaries, sources, csv } = spatial ?? await loadAssessmentSpatialData(mine, workface, directory, signal)
  const basis: string[] = []
  const maps: RoofMapDto[] = []
  const indicators: StaticIndicator[] = []
  let areaM2 = 0

  function finish(kind: StaticMapKind, cells: ZoneValue[], grid?: GridLayout, reason?: string, coveredEastings?: [number, number]) {
    indicators.push(summarizeZone(kind, areaM2, cells, reason))
    if (!grid || !cells.length) return
    const grades = new Array<number>(grid.rows * grid.columns).fill(0)
    for (const { index, value } of cells) grades[index] = zoneGrade(kind, value)
    maps.push({ kind, title: zones[kind].title + '分区图', levels: zones[kind].levels, grid, grades, coveredEastings })
  }

  if (!boundaries.value) {
    for (const kind of Object.keys(zones) as StaticMapKind[]) finish(kind, [], undefined, boundaries.reason)
    return { areaM2, indicators, sources, basis }
  }
  const { mineBoundary, faceBoundary } = boundaries.value
  areaM2 = calculatePolygonAreaM2(faceBoundary)

  // 井田图按井田裁剪，指标的权重只取同一网格与目标工作面的相交面积。
  let predict: ReturnType<typeof buildRichnessModel> | undefined
  const markers: RoofMapsDto['samples'] = []
  try {
    const rows = await csv(mine.specificCapacityFile, '富水性钻孔', ['编号', 'X', 'Y', 'q'])
    const samples = rows.map(row => {
      const specificCapacity = parseCsvNumber(row, 'q')
      if (!row.fields.编号 || specificCapacity < 0) throw new Error(`第${row.line}行钻孔编号缺失或 q 为负`)
      const [eastingM, northingM] = parseCoordinates(row, 'X', 'Y')
      return { id: row.fields.编号, eastingM, northingM, specificCapacity }
    })
    validateUniqueValues(samples.map(p => p.id), '钻孔编号')
    validateUniqueValues(samples.map(p => [p.eastingM, p.northingM].join(',')), '钻孔坐标')
    predict = buildRichnessModel(samples)
    for (const p of samples) markers.push({ id: p.id, point: [p.eastingM, p.northingM] })
    const grid = buildGridLayout(calculateBounds(mineBoundary))
    const weights = new Map((await buildClippedGridCells(grid, faceBoundary, signal)).map(c => [c.index, c.clippedAreaM2]))
    const values: ZoneValue[] = []
    for (const cell of await buildClippedGridCells(grid, mineBoundary, signal)) {
      const value = predict(cell.calculationPoint)
      if (value !== undefined) values.push({ index: cell.index, areaM2: weights.get(cell.index) ?? 0, value })
    }
    finish('richness', values, grid)
    basis.push(`富水性采用 ${samples.length} 孔球状克里金插值，井田每轴 150 个节点。钻孔凸包外的预测属于空间外推。`)
  } catch (error) {
    finish('richness', [], undefined, spatialIssue(error, signal))
  }

  // 两张工作面图共用网格，分区面积和代表值按各自的有效范围统计。
  try {
    const { fractureMiningRatio, protectionFactor, spacingM, aquifer, richnessWeight, channelWeight } = face
    if (!positive(fractureMiningRatio) || !positive(protectionFactor) || typeof spacingM !== 'number' ||
        !Number.isFinite(spacingM) || spacingM < 0 || typeof aquifer !== 'string' || !aquifer.trim()) {
      throw new Error('请核对工作面的裂采比、保护对象、间距和保护层系数')
    }
    const samples = (await csv(face.thicknessFile, '煤厚', ['位置横坐标Y', '煤厚/采高(m)'])).map(row => {
      const thicknessM = parseCsvNumber(row, '煤厚/采高(m)')
      if (thicknessM <= 0) throw new Error(`第${row.line}行煤厚必须为正`)
      return { eastingM: parseCsvNumber(row, '位置横坐标Y'), thicknessM }
    }).sort((a, b) => a.eastingM - b.eastingM)
    validateUniqueValues(samples.map(p => p.eastingM), '煤厚东向坐标')
    if (samples.length < 2) throw new Error('煤厚至少需要两个有效位置')
    const range: [number, number] = [samples[0].eastingM, samples.at(-1)!.eastingM]
    const grid = buildGridLayout(calculateBounds(faceBoundary), 10)
    if (grid.columns * grid.rows > 500_000) throw new Error('工作面网格超限，请核对边界坐标')
    const cells = await buildClippedGridCells(grid, faceBoundary, signal, [p => p[0] - range[0], p => range[1] - p[0]])
    const channel: ZoneValue[] = [], hazard: ZoneValue[] = []
    const validWeights = positive(richnessWeight) && positive(channelWeight) && Math.abs(richnessWeight + channelWeight - 1) < 1e-12
    for (const { index, calculationPoint, coveredAreaM2: areaM2 } of cells) {
      if (areaM2 <= 1e-9) continue
      const thickness = interpolateCoalThicknessM(samples, calculationPoint[0])
      if (thickness === undefined) continue
      const margin = protectionMarginM(thickness, fractureMiningRatio, spacingM, protectionFactor)
      if (margin === undefined || !Number.isFinite(margin)) continue
      channel.push({ index, areaM2, value: margin })
      if (!predict || !validWeights) continue
      const q = predict(calculationPoint)
      if (q !== undefined) hazard.push({ index, areaM2,
        value: richnessWeight * zoneGrade('richness', q) + channelWeight * zoneGrade('channel', margin) })
    }
    finish('channel', channel, grid, undefined, range)
    finish('hazard', hazard, grid, !predict ? '缺少可用的富水性模型' : !validWeights ? '静态危险性权重无效' : undefined, range)
    basis.push(`保护对象为${aquifer}，参考间距 ${spacingM} m，裂采比 ${fractureMiningRatio}，保护层系数 ${protectionFactor}。10 m 网格按局部煤厚试算采高，公式仅适用于 1～10 m。`)
    if (validWeights) basis.push(`静态危险性指数 = ${richnessWeight} × 同点富水性等级 + ${channelWeight} × 导水通道等级。`)
  } catch (error) {
    finish('channel', [], undefined, spatialIssue(error, signal))
    finish('hazard', [], undefined, '缺少可用的导水通道等级')
  }
  return { areaM2, indicators, sources, basis,
    mapData: maps.length ? { version: 3, mine: mine.name, workface, mineBoundary, faceBoundary, samples: markers, maps } : undefined }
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
    return { line, fields: Object.fromEntries(headers.map((field, index) => [field, values[index]])) }
  })
}

function parseCsvNumber(row: CsvRow, field: string): number {
  const value = row.fields[field]
  const parsedNumber = Number(value)
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(value) || !Number.isFinite(parsedNumber)) {
    throw new Error(`第${row.line}行 ${field} 缺失或不是有效数值`)
  }
  return parsedNumber
}

function parseCoordinates(row: CsvRow, eastColumn: string, northColumn: string): XY {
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

function validateUniqueValues<T>(values: T[], name: string) {
  if (new Set(values).size !== values.length) throw new Error(`${name}存在重复`)
}

export function interpolateCoalThicknessM(thicknessSamples: ThicknessSample[], eastingM: number): number | undefined {
  let low = 0
  let high = thicknessSamples.length - 1
  if (!Number.isFinite(eastingM) || eastingM < thicknessSamples[low].eastingM - 1e-8 || eastingM > thicknessSamples[high].eastingM + 1e-8) return
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2)
    if (thicknessSamples[middle].eastingM <= eastingM) low = middle
    else high = middle
  }
  const start = thicknessSamples[low]
  const end = thicknessSamples[high]
  const fraction = Math.max(0, Math.min(1, (eastingM - start.eastingM) / (end.eastingM - start.eastingM)))
  return start.thicknessM + fraction * (end.thicknessM - start.thicknessM)
}

// 几何裁剪与代表点

export function calculatePolygonAreaM2(points: XY[]): number {
  const origin = points[0]
  return Math.abs(points.reduce((sum, point, i) => sum + cross(origin, point, points[(i + 1) % points.length]), 0)) / 2
}

const cross = (a: XY, b: XY, c: XY) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
const isWithinSegmentBounds = (a: XY, b: XY, p: XY) =>
  Math.min(a[0], b[0]) - 1e-7 <= p[0] &&
  p[0] <= Math.max(a[0], b[0]) + 1e-7 &&
  Math.min(a[1], b[1]) - 1e-7 <= p[1] &&
  p[1] <= Math.max(a[1], b[1]) + 1e-7
function segmentsIntersect(a: XY, b: XY, c: XY, d: XY): boolean {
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
export function isValidPolygon(points: XY[]): boolean {
  if (
    points.length < 3 ||
    points.some(p => !Number.isFinite(p[0]) || !Number.isFinite(p[1])) ||
    calculatePolygonAreaM2(points) <= 1e-6
  ) {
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

export function calculateBounds(points: XY[]): Bounds {
  return points.reduce(({ xmin, xmax, ymin, ymax }, [x, y]) => ({
    xmin: Math.min(xmin, x), xmax: Math.max(xmax, x), ymin: Math.min(ymin, y), ymax: Math.max(ymax, y),
  }), { xmin: Infinity, xmax: -Infinity, ymin: Infinity, ymax: -Infinity })
}

export function isPointInPolygonOrOnBoundary(point: XY, polygon: XY[]): boolean {
  return isInsidePolygon(...point, polygon) || polygon.some((a, i) => {
    const b = polygon[(i + 1) % polygon.length]
    return Math.abs(cross(a, b, point)) <= 1e-7 && isWithinSegmentBounds(a, b, point)
  })
}

function pointToSegmentDistanceM([x, y]: XY, [ax, ay]: XY, [bx, by]: XY) {
  const dx = bx - ax, dy = by - ay
  const projection = ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy)
  const t = Math.max(0, Math.min(1, projection))
  return Math.hypot(x - (ax + t * dx), y - (ay + t * dy))
}

export function pointToPolygonDistanceM(point: XY, polygon: XY[]) {
  if (isPointInPolygonOrOnBoundary(point, polygon)) return 0
  return polygon.reduce((distance, a, i) =>
    Math.min(distance, pointToSegmentDistanceM(point, a, polygon[(i + 1) % polygon.length])), Infinity)
}

export function polygonDistanceM(first: XY[], second: XY[]) {
  if (isPointInPolygonOrOnBoundary(first[0], second) || isPointInPolygonOrOnBoundary(second[0], first)) return 0
  let distance = Infinity
  for (const [i, a] of first.entries()) {
    const b = first[(i + 1) % first.length]
    for (const [j, c] of second.entries()) {
      const d = second[(j + 1) % second.length]
      if (segmentsIntersect(a, b, c, d)) return 0
      distance = Math.min(distance, pointToSegmentDistanceM(a, c, d), pointToSegmentDistanceM(c, a, b))
    }
  }
  return distance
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

/** 用直线半平面裁剪。凹多边形分离时，裁剪线上的往返边在面积积分中相消。 */
export function clipPolygon(points: XY[], distance: (point: XY) => number): XY[] {
  const clipped: XY[] = []
  let previous = points.at(-1)
  if (!previous) return clipped
  let before = distance(previous)
  for (const point of points) {
    const after = distance(point)
    if ((before < 0) !== (after < 0)) {
      const fraction = before / (before - after)
      clipped.push([
        previous[0] + fraction * (point[0] - previous[0]),
        previous[1] + fraction * (point[1] - previous[1]),
      ])
    }
    if (after >= 0) clipped.push(point)
    previous = point
    before = after
  }
  return clipped
}

function findInteriorPoint(points: XY[], center: XY): XY {
  if (isInsidePolygon(...center, points)) return center
  // 边缘网格的中心可能在边界外。用位于截面交点之间的点作为计算位置。
  const ordinates = [...new Set(points.map(p => p[1]))].sort((a, b) => a - b)
  let longestWidthM = 0
  let calculationPoint = points[0]
  for (let j = 1; j < ordinates.length; j++) {
    const y = (ordinates[j - 1] + ordinates[j]) / 2
    const crossings: number[] = []
    for (let i = 0; i < points.length; i++) {
      const [a, b] = [points[i], points[(i + 1) % points.length]]
      if ((a[1] > y) !== (b[1] > y)) crossings.push(a[0] + (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1]))
    }
    crossings.sort((a, b) => a - b)
    for (let i = 1; i < crossings.length; i += 2) {
      const widthM = crossings[i] - crossings[i - 1]
      if (widthM > longestWidthM) {
        longestWidthM = widthM
        calculationPoint = [(crossings[i] + crossings[i - 1]) / 2, y]
      }
    }
  }
  return calculationPoint
}

function buildGridLayout(extent: Bounds, spacingM?: number): GridLayout {
  const nodeCount = 150
  const step: XY = spacingM === undefined
    ? [(extent.xmax - extent.xmin) / (nodeCount - 1), (extent.ymax - extent.ymin) / (nodeCount - 1)]
    : [spacingM, spacingM]
  return {
    origin: spacingM === undefined ? [extent.xmin - step[0] / 2, extent.ymin - step[1] / 2] : [extent.xmin, extent.ymin],
    step,
    columns: spacingM === undefined ? nodeCount : Math.ceil((extent.xmax - extent.xmin) / spacingM),
    rows: spacingM === undefined ? nodeCount : Math.ceil((extent.ymax - extent.ymin) / spacingM),
  }
}

export async function buildClippedGridCells(
  grid: GridLayout, boundary: XY[], signal: AbortSignal, coverageLimits: ((p: XY) => number)[] = [],
) {
  const { origin, step, columns, rows } = grid
  const cells: { index: number; calculationPoint: XY; clippedAreaM2: number; coveredAreaM2: number }[] = []
  for (let j = 0; j < rows; j++) {
    signal.throwIfAborted()
    const ymin = origin[1] + j * step[1]
    const ymax = origin[1] + (j + 1) * step[1]
    const strip = clipPolygon(clipPolygon(boundary, p => p[1] - ymin), p => ymax - p[1])
    for (let i = 0; i < columns && strip.length; i++) {
      const xmin = origin[0] + i * step[0]
      const xmax = origin[0] + (i + 1) * step[0]
      const clippedPolygon = clipPolygon(clipPolygon(strip, p => p[0] - xmin), p => xmax - p[0])
      const clippedAreaM2 = calculatePolygonAreaM2(clippedPolygon)
      if (clippedAreaM2 <= 1e-9) continue
      const coveredPolygon = coverageLimits.reduce(clipPolygon, clippedPolygon)
      const coveredAreaM2 = coverageLimits.length ? calculatePolygonAreaM2(coveredPolygon) : clippedAreaM2
      const center: XY = [(xmin + xmax) / 2, (ymin + ymax) / 2]
      cells.push({
        index: j * columns + i, clippedAreaM2, coveredAreaM2,
        calculationPoint: findInteriorPoint(coveredAreaM2 > 1e-9 ? coveredPolygon : clippedPolygon, center),
      })
    }
    await yieldTurn()
  }
  return cells
}

// 球状克里金的拟合和求解只运行一次，所有预测点共用系数。
export function buildRichnessModel(richnessSamples: SpecificCapacityPoint[]) {
  if (richnessSamples.length < 3) throw new Error('克里金插值至少需要三个钻孔')
  const [a, b] = richnessSamples
  const nonCollinear = richnessSamples.some(p =>
    Math.abs(cross([a.eastingM, a.northingM], [b.eastingM, b.northingM], [p.eastingM, p.northingM])) > 1e-7)
  if (!nonCollinear) throw new Error('钻孔共线，无法拟合二维克里金模型')
  const parameters = fitSphericalVariogram(richnessSamples, 6)
  if (!parameters.every(Number.isFinite) || parameters[1] <= 0) throw new Error('球状变异参数无效')
  const n = richnessSamples.length
  const matrix = Array.from({ length: n + 1 }, (_, i) =>
    Array.from({ length: n + 1 }, (_, j) =>
      i === n && j === n ? 0 : i === n || j === n ? 1 : i === j ? 0
        : -sphericalSemivariance(sampleDistanceM(richnessSamples[i], richnessSamples[j]), parameters),
    ),
  )
  // 克里金矩阵对称，预先求出观测值对应的系数，每个网格点复用。
  const coefficients = solveLinearSystem(matrix, [...richnessSamples.map(point => point.specificCapacity), 0])
  if (!coefficients.every(Number.isFinite)) throw new Error('插值矩阵求解结果无效')
  return ([x, y]: XY): number | undefined => {
    let estimate = coefficients[n]
    for (const [i, sample] of richnessSamples.entries()) {
      const distance = Math.hypot(sample.eastingM - x, sample.northingM - y)
      if (distance <= 1e-8) return sample.specificCapacity
      estimate -= coefficients[i] * sphericalSemivariance(distance, parameters)
    }
    return Number.isFinite(estimate) && estimate >= 0 ? estimate : undefined
  }
}

function sampleDistanceM(first: SpecificCapacityPoint, second: SpecificCapacityPoint) {
  return Math.hypot(first.eastingM - second.eastingM, first.northingM - second.northingM)
}

function sphericalSemivariance(distanceM: number, [partialSill, rangeM, nugget]: number[]) {
  return distanceM <= rangeM
    ? partialSill * ((1.5 * distanceM) / rangeM - 0.5 * (distanceM / rangeM) ** 3) + nugget
    : partialSill + nugget
}

export function fitSphericalVariogram(richnessSamples: SpecificCapacityPoint[], bins: number): number[] {
  const distances: number[] = []
  const variances: number[] = []
  for (let i = 0; i < richnessSamples.length; i++) {
    for (let j = i + 1; j < richnessSamples.length; j++) {
      distances.push(sampleDistanceM(richnessSamples[i], richnessSamples[j]))
      variances.push(0.5 * (richnessSamples[i].specificCapacity - richnessSamples[j].specificCapacity) ** 2)
    }
  }
  const min = Math.min(...distances)
  const max = Math.max(...distances)
  const width = (max - min) / bins
  const lags: number[] = []
  const semivariances: number[] = []
  for (let bin = 0; bin < bins; bin++) {
    const selected = distances
      .map((distance, i) => ({ distance, semivariance: variances[i] }))
      .filter(
        ({ distance }) =>
          distance >= min + bin * width && distance < (bin === bins - 1 ? max + 0.001 : min + (bin + 1) * width),
      )
    if (selected.length) {
      lags.push(selected.reduce((sum, pair) => sum + pair.distance, 0) / selected.length)
      semivariances.push(selected.reduce((sum, pair) => sum + pair.semivariance, 0) / selected.length)
    }
  }
  const highest = Math.max(...semivariances)
  const lowest = Math.min(...semivariances)
  const range = Math.max(...lags)
  if (!Number.isFinite(range) || highest <= 0) {
    throw new Error('变差模型缺少有效变化')
  }
  return fitBoundedLeastSquares(
    p => lags.map((lag, i) => sphericalSemivariance(lag, p) - semivariances[i]),
    [highest - lowest, range * 0.25, lowest],
    [10 * highest, range, highest],
  )
}

function solveLinearSystem(matrix: number[][], target: number[]): number[] {
  const augmentedMatrix = matrix.map((row, i) => [...row, target[i]])
  const size = augmentedMatrix.length
  for (let i = 0; i < size; i++) {
    let pivotRow = i
    for (let j = i + 1; j < size; j++) {
      if (Math.abs(augmentedMatrix[j][i]) > Math.abs(augmentedMatrix[pivotRow][i])) {
        pivotRow = j
      }
    }
    if (Math.abs(augmentedMatrix[pivotRow][i]) < 1e-20) {
      throw new Error('插值矩阵奇异')
    }
    ;[augmentedMatrix[i], augmentedMatrix[pivotRow]] = [augmentedMatrix[pivotRow], augmentedMatrix[i]]
    const divisor = augmentedMatrix[i][i]
    for (let j = i; j <= size; j++) {
      augmentedMatrix[i][j] /= divisor
    }
    for (let k = 0; k < size; k++) {
      if (k !== i) {
        const factor = augmentedMatrix[k][i]
        for (let j = i; j <= size; j++) {
          augmentedMatrix[k][j] -= factor * augmentedMatrix[i][j]
        }
      }
    }
  }
  return augmentedMatrix.map(row => row[size])
}

/** 原模型使用的线性方程和三参数有界稳健拟合。 */
const dotProduct = (a: number[], b: number[]) => a.reduce((sum, value, i) => sum + value * b[i], 0)

const vectorNorm = (a: number[]) => Math.sqrt(dotProduct(a, a))

const multiplyElements = (a: number[], b: number[]) => a.map((value, i) => value * b[i])

/** 单侧 Jacobi SVD，避免 JᵀJ 在近奇异拟合中丢失精度。 */
function calculateJacobiSvd(matrix: number[][]) {
  const columnCount = matrix[0].length
  const rotatedMatrix = matrix.map(row => [...row])
  const rightSingularVectors = Array.from({ length: columnCount }, (_, i) =>
    Array.from({ length: columnCount }, (_, j) => Number(i === j)),
  )
  for (let sweep = 0; sweep < 60; sweep++) {
    let changed = false
    for (let leftIndex = 0; leftIndex < columnCount; leftIndex++) {
      for (let rightIndex = leftIndex + 1; rightIndex < columnCount; rightIndex++) {
        const leftColumn = rotatedMatrix.map(row => row[leftIndex])
        const rightColumn = rotatedMatrix.map(row => row[rightIndex])
        const leftNormSquared = dotProduct(leftColumn, leftColumn)
        const rightNormSquared = dotProduct(rightColumn, rightColumn)
        const columnProduct = dotProduct(leftColumn, rightColumn)
        if (Math.abs(columnProduct) <= Number.EPSILON * Math.sqrt(leftNormSquared * rightNormSquared)) {
          continue
        }
        changed = true
        const tau = (rightNormSquared - leftNormSquared) / (2 * columnProduct)
        const tangent = (tau >= 0 ? 1 : -1) / (Math.abs(tau) + Math.sqrt(1 + tau * tau))
        const cosine = 1 / Math.sqrt(1 + tangent * tangent)
        const sine = cosine * tangent
        for (const row of [...rotatedMatrix, ...rightSingularVectors]) {
          const left = row[leftIndex]
          row[leftIndex] = cosine * left - sine * row[rightIndex]
          row[rightIndex] = sine * left + cosine * row[rightIndex]
        }
      }
    }
    if (!changed) {
      break
    }
  }
  const descendingOrder = Array.from({ length: columnCount }, (_, i) => i).sort(
    (i, j) => vectorNorm(rotatedMatrix.map(row => row[j])) - vectorNorm(rotatedMatrix.map(row => row[i])),
  )
  return {
    singularValues: descendingOrder.map(i => vectorNorm(rotatedMatrix.map(row => row[i]))),
    rightSingularVectors: descendingOrder.map(i => rightSingularVectors.map(row => row[i])),
    scaledLeftSingularVectors: descendingOrder.map(i => rotatedMatrix.map(row => row[i])),
  }
}

const addScaledVector = (a: number[], b: number[], scale = 1) =>
  a.map((value, i) => value + b[i] * scale)

/** Trust-region reflective + soft-L1；范围、差分和终止条件与原模型相同。 */
function fitBoundedLeastSquares(
  calculateResiduals: (parameters: number[]) => number[],
  initial: number[],
  upperBounds: number[],
): number[] {
  const parameterCount = initial.length
  const epsilon = Number.EPSILON
  let parameters = initial.map((value, i) =>
    Math.min(upperBounds[i] - 1e-10 * Math.max(1, upperBounds[i]), Math.max(1e-10, value)),
  )
  let residuals = calculateResiduals(parameters)
  let damping = 0
  let evaluations = 1
  const softL1Cost = (values: number[]) =>
    values.reduce((sum, value) => sum + Math.sqrt(1 + value * value) - 1, 0)
  let cost = softL1Cost(residuals)
  let trustRadius = 0
  for (let iteration = 0; evaluations < 300; iteration++) {
    const jacobian = residuals.map(() => Array<number>(parameterCount).fill(0))
    for (let i = 0; i < parameterCount; i++) {
      let differenceStep = Math.sqrt(epsilon) * Math.max(1, Math.abs(parameters[i]))
      if (parameters[i] + differenceStep > upperBounds[i]) {
        const roomAbove = upperBounds[i] - parameters[i]
        differenceStep = parameters[i] - differenceStep >= 0
          ? -differenceStep
          : roomAbove >= parameters[i] ? roomAbove : -parameters[i]
      }
      const point = [...parameters]
      point[i] += differenceStep
      differenceStep = point[i] - parameters[i]
      const perturbedResiduals = calculateResiduals(point)
      residuals.forEach((value, row) => {
        jacobian[row][i] = (perturbedResiduals[row] - value) / differenceStep
      })
    }
    const scaledResiduals = residuals.map((value, i) => {
      const scale = Math.sqrt(Math.max(epsilon, (1 + value * value) ** -1.5))
      jacobian[i] = jacobian[i].map(coefficient => coefficient * scale)
      return (value * (1 + value * value) ** -0.5) / scale
    })
    const gradient = parameters.map((_, i) =>
      dotProduct(
        jacobian.map(row => row[i]),
        scaledResiduals,
      ),
    )
    const distanceToBound = parameters.map((value, i) => (gradient[i] < 0 ? upperBounds[i] - value : gradient[i] > 0 ? value : 1))
    const scaleDerivative = gradient.map(value => (value < 0 ? -1 : value > 0 ? 1 : 0))
    const gradientNorm = Math.max(...gradient.map((value, i) => Math.abs(value * distanceToBound[i])))
    if (gradientNorm < 1e-8) {
      break
    }
    if (!iteration) {
      trustRadius = vectorNorm(parameters.map((value, i) => value / Math.sqrt(distanceToBound[i]))) || 1
    }
    const parameterScale = distanceToBound.map(Math.sqrt)
    const scaledGradient = multiplyElements(gradient, parameterScale)
    const diagonalCorrection = multiplyElements(gradient, scaleDerivative)
    const scaledJacobian = jacobian.map(row => multiplyElements(row, parameterScale))
    const augmented = [
      ...scaledJacobian,
      ...diagonalCorrection.map((value, i) => parameters.map((_, j) => (i === j ? Math.sqrt(value) : 0))),
    ]
    const { singularValues, rightSingularVectors, scaledLeftSingularVectors } = calculateJacobiSvd(augmented)
    const projectedResiduals = scaledLeftSingularVectors.map(
      (column, i) => dotProduct(column, [...scaledResiduals, ...parameters.map(() => 0)]) / singularValues[i],
    )
    const weightedResiduals = multiplyElements(singularValues, projectedResiduals)
    const fromSingularBasis = (values: number[]) =>
      parameters.map((_, j) => values.reduce((sum, value, i) => sum + value * rightSingularVectors[i][j], 0))
    const quadraticModel = (p: number[]) =>
      0.5 *
        (dotProduct(
          scaledJacobian.map(row => dotProduct(row, p)),
          scaledJacobian.map(row => dotProduct(row, p)),
        ) +
          dotProduct(diagonalCorrection, multiplyElements(p, p))) +
      dotProduct(scaledGradient, p)
    const stepToBound = (point: number[], step: number[]) =>
      Math.min(
        ...step.map((value, i) =>
          value ? Math.max(-point[i] / value, (upperBounds[i] - point[i]) / value) : Infinity,
        ),
      )
    const minimizeAlongDirection = (origin: number[], direction: number[], lo: number, hi: number) => {
      const projected = scaledJacobian.map(row => dotProduct(row, direction))
      const a = 0.5 * (dotProduct(projected, projected) + dotProduct(diagonalCorrection, multiplyElements(direction, direction)))
      const b =
        dotProduct(scaledGradient, direction) +
        dotProduct(
          scaledJacobian.map(row => dotProduct(row, origin)),
          projected,
        ) +
        dotProduct(diagonalCorrection, multiplyElements(origin, direction))
      const stride = a > 0 ? Math.max(lo, Math.min(hi, -b / (2 * a))) : b < 0 ? hi : lo
      return addScaledVector(origin, direction, stride)
    }
    let stepAccepted = false
    while (evaluations < 300) {
      const hasFullRank = singularValues[parameterCount - 1] > epsilon * residuals.length * singularValues[0]
      let scaledStep = fromSingularBasis(projectedResiduals.map((value, i) => -value / singularValues[i]))
      if (!hasFullRank || vectorNorm(scaledStep) > trustRadius) {
        const phi = (a: number) => {
          const denominators = singularValues.map(value => value * value + a)
          const length = vectorNorm(weightedResiduals.map((value, i) => value / denominators[i]))
          return [
            length - trustRadius,
            -weightedResiduals.reduce((sum, value, i) => sum + (value * value) / denominators[i] ** 3, 0) /
              length,
          ]
        }
        let high = vectorNorm(weightedResiduals) / trustRadius
        let low = 0
        if (hasFullRank) {
          const [f0, derivative] = phi(0)
          low = -f0 / derivative
        }
        if (!hasFullRank && !damping) {
          damping = Math.max(0.001 * high, Math.sqrt(low * high))
        }
        for (let i = 0; i < 10; i++) {
          if (damping < low || damping > high) {
            damping = Math.max(0.001 * high, Math.sqrt(low * high))
          }
          const [value, derivative] = phi(damping)
          if (value < 0) {
            high = damping
          }
          const ratio = value / derivative
          low = Math.max(low, damping - ratio)
          damping -= ((value + trustRadius) * ratio) / trustRadius
          if (Math.abs(value) < 0.01 * trustRadius) {
            break
          }
        }
        scaledStep = fromSingularBasis(weightedResiduals.map((value, i) => -value / (singularValues[i] * singularValues[i] + damping)))
        scaledStep = scaledStep.map(value => (value * trustRadius) / vectorNorm(scaledStep))
      } else {
        damping = 0
      }
      let step = multiplyElements(parameterScale, scaledStep)
      if (parameters.some((value, i) => value + step[i] < 0 || value + step[i] > upperBounds[i])) {
        const stride = stepToBound(parameters, step)
        const theta = Math.max(0.995, 1 - gradientNorm)
        const reflected = scaledStep.map((value, i) =>
          Math.abs((step[i] > 0 ? upperBounds[i] - parameters[i] : -parameters[i]) / step[i] - stride) < 1e-12
            ? -value
            : value,
        )
        const original = scaledStep.map(value => value * stride)
        const atBound = addScaledVector(parameters, multiplyElements(parameterScale, original))
        const a = dotProduct(reflected, reflected)
        const b = dotProduct(original, reflected)
        const c = dotProduct(original, original) - trustRadius * trustRadius
        const toTrust = (-b + Math.sqrt(Math.max(0, b * b - a * c))) / a
        const toBound = stepToBound(atBound, multiplyElements(parameterScale, reflected))
        const maxStride = Math.min(toTrust, toBound)
        const lo = maxStride > 0 ? ((1 - theta) * stride) / maxStride : 0
        const hi = maxStride === toBound ? theta * toBound : toTrust
        const candidates = [original.map(value => value * theta)]
        if (lo <= hi && maxStride > 0) {
          candidates.push(minimizeAlongDirection(original, reflected, lo, hi))
        }
        const descentDirection = scaledGradient.map(value => -value)
        const descentLimit = Math.min(
          trustRadius / vectorNorm(descentDirection),
          theta * stepToBound(parameters, multiplyElements(parameterScale, descentDirection)),
        )
        candidates.push(
          minimizeAlongDirection(
            parameters.map(() => 0),
            descentDirection,
            0,
            descentLimit,
          ),
        )
        scaledStep = candidates.sort((a, b) => quadraticModel(a) - quadraticModel(b))[0]
        step = multiplyElements(parameterScale, scaledStep)
      }
      const next = addScaledVector(parameters, step).map((value, i) =>
        Math.max(
          Number.MIN_VALUE,
          Math.min(upperBounds[i] - epsilon * Math.max(upperBounds[i], Number.MIN_VALUE), value),
        ),
      )
      const nextResiduals = calculateResiduals(next)
      const nextCost = softL1Cost(nextResiduals)
      evaluations++
      const reduction = cost - nextCost
      const predictedReduction = -quadraticModel(scaledStep)
      const ratio =
        predictedReduction > 0 ? reduction / predictedReduction : predictedReduction === reduction && reduction === 0 ? 1 : 0
      const stepLength = vectorNorm(scaledStep)
      const nextTrustRadius =
        ratio < 0.25
          ? 0.25 * stepLength
          : ratio > 0.75 && stepLength > 0.95 * trustRadius
            ? 2 * trustRadius
            : trustRadius
      const stop = (reduction < 1e-8 * cost && ratio > 0.25) || vectorNorm(step) < 1e-8 * (1e-8 + vectorNorm(parameters))
      if (reduction > 0) {
        parameters = next
        residuals = nextResiduals
        cost = nextCost
        stepAccepted = true
      }
      if (stop) {
        return parameters
      }
      damping *= trustRadius / nextTrustRadius
      trustRadius = nextTrustRadius
      if (stepAccepted) {
        break
      }
    }
  }
  return parameters
}
