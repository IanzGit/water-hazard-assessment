import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { setImmediate as yieldTurn } from 'node:timers/promises'
import {
  gridLimits, levelNames, workfaceCodePattern, type XY, type Bounds,
  type GridLayout, type MapKind, type ZoneLevel, type GeometryJudgment, type Stage, type Table, type Row,
} from './config.ts'
import {
  resolveCatalogCsv, type MiningAdvanceMapping, type WorkfaceConfig, type ProtectionObject,
  type SeamConfig, type StaticAssessmentConfig,
} from './mine-catalog.ts'

// ============================================================
// 一、静态评估相关数据类型
// ============================================================

export type CsvSource = { file: string; sha256: string }
export type RichnessSample = { id: string; x: number; y: number; value: number }
export type WorkfaceBoundaries = { valid: { id: string; boundary: XY[] }[]; invalid: Map<string, string> }
export type ThicknessSample = { progress: number; easting: number; thickness: number }
type CsvRow = { line: number; fields: Record<string, string> }

export type StaticData = {
  mine?: XY[]
  workfaces?: WorkfaceBoundaries
  samples?: RichnessSample[]
  thickness?: ThicknessSample[]
  sources: CsvSource[]
  issues: string[]
}

type Seam = SeamConfig
type RichnessModel = ReturnType<typeof createWaterRichnessInterpolationModel>
export type ProtectionMargin = {
  object: ProtectionObject
  remainingThicknessM: number
  protectionMarginM: number
  judgment: GeometryJudgment
}
export type FractureResult = {
  empiricalHeightM: number
  ratioBasedHeightM: number
  controllingHeightM: number
  requiredProtectionThicknessM: number
  primaryProtection: ProtectionMargin
  auxiliaryProtection: ProtectionMargin[]
}
type AssessedRichnessSample = RichnessSample & { level?: ZoneLevel; insideMine?: boolean }
export type ZoneCell = {
  index: number
  calculationPoint: XY
  clippedAreaM2: number
  coveredAreaM2: number
  classifiedAreaM2: number
  level?: ZoneLevel
  q?: number
  richnessLevel?: ZoneLevel
  channelLevel?: ZoneLevel
  hazardIndex?: number
  progress?: number
  thickness?: number
  fracture?: FractureResult
  method?: Prediction['method']
  interpolationFallbackReason?: string
  unclassifiedReason?: string
}
export type StaticZoneMap = {
  kind: MapKind
  title: string
  unit: string
  levels: readonly string[]
  criteria: string[]
  method: string
  grid: GridLayout
  calculationBoundary: XY[]
  coverageBoundary?: XY[]
  cells: ZoneCell[]
}
export type StaticMaps = {
  workface: string
  mine: string
  richnessUnit: string
  displayBounds: Bounds
  mineBoundary: XY[]
  workfaces: { id: string; boundary: XY[] }[]
  protectionObjects: string[]
  samples: AssessedRichnessSample[]
  maps: StaticZoneMap[]
}

export type StaticAssessmentResult = {
  stage: Stage
  tables: Table[]
  summaries: Table[]
  sources: CsvSource[]
  mapData?: StaticMaps
}

export type SpatialPoint = { x: number; y: number; value: number }

export type Prediction = { value: number; method: '球状 Kriging' | '反距离加权'; fallback?: string }

// ============================================================
// 二、静态数据读取及校验
// ============================================================

function csvRows(input: string, file: string, required: string[]): CsvRow[] {
  const source = input.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  const token = /(?:"((?:[^"]|"")*)"|([^",\n]*))([,\n]|$)/y
  const records: { line: number; values: string[] }[] = []
  let line = 1
  let start = 1
  let values: string[] = []
  while (token.lastIndex < source.length) {
    const match = token.exec(source)
    if (!match) throw new Error(`${file} 第${line}行 CSV 引号或分隔符无效`)
    const [, quoted, raw, delimiter] = match
    values.push((quoted !== undefined ? quoted.replaceAll('""', '"') : raw).trim())
    line += match[0].split('\n').length - 1
    if (delimiter !== ',') {
      if (values.length > 1 || values[0]) records.push({ line: start, values })
      values = []
      start = line
    }
  }
  if (values.length) records.push({ line: start, values: [...values, ''] })
  const headers = records.shift()?.values
  if (!headers || headers.some(value => !value) || new Set(headers).size !== headers.length ||
    !required.every(field => headers.includes(field))) {
    throw new Error(`${file} 表头无效，需要 ${required.join('、')}`)
  }
  return records.map(({ line, values }) => {
    if (values.length !== headers.length) throw new Error(`${file} 第${line}行字段数量与表头不一致`)
    return { line, fields: Object.fromEntries(headers.map((field, index) => [field, values[index]])) }
  })
}

function numberAt(row: CsvRow, field: string): number {
  const value = row.fields[field]
  const number = Number(value)
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(value) || !Number.isFinite(number)) {
    throw new Error(`第${row.line}行 ${field} 缺失或不是有效数值`)
  }
  return number
}

function coord(row: CsvRow, eastColumn: string, northColumn: string): XY {
  return [numberAt(row, eastColumn), numberAt(row, northColumn)]
}

function boundary(rows: CsvRow[], order: string): XY[] {
  const vertices = rows.map(row => ({ seq: numberAt(row, order), point: coord(row, 'X', 'Y') }))
    .sort((a, b) => a.seq - b.seq)
  if (vertices.some(({ seq }, index) => !Number.isSafeInteger(seq) || seq < 1 || seq === vertices[index - 1]?.seq)) {
    throw new Error('边界顶点序号重复或无效')
  }
  const points = vertices.map(({ point }) => point)
  // 允许文件显式闭合，其他重复顶点、自交和零面积边界均拒绝。
  if (points.length > 1 && points[0].every((value, i) => value === points.at(-1)![i])) points.pop()
  if (!validPolygon(points)) throw new Error('边界顶点重复、边界自交或面积无效')
  return points
}

function unique<T>(values: T[], name: string) {
  if (new Set(values).size !== values.length) throw new Error(`${name}存在重复`)
}

/** 四类 CSV 独立读取和校验，异常只影响依赖该文件的计算。 */
async function readStaticData(
  directory: string, workface: string, { files, boundaryFile, workface: workfaceConfig }: StaticAssessmentConfig, signal: AbortSignal,
): Promise<StaticData> {
  const sources: CsvSource[] = []
  const issues: string[] = []
  async function read(file: string, fields: string[]) {
    signal.throwIfAborted()
    let value: Buffer
    try {
      value = await readFile(await resolveCatalogCsv(directory, file), { signal })
    } catch (error) {
      signal.throwIfAborted()
      throw new Error((error as NodeJS.ErrnoException).code === 'ENOENT' ? `缺少本地 CSV ${file}` : `无法读取本地 CSV ${file}`)
    }
    sources.push({ file, sha256: createHash('sha256').update(value).digest('hex') })
    return csvRows(value.toString('utf8'), file, fields)
  }

  let mine: XY[] | undefined
  let workfaces: WorkfaceBoundaries | undefined
  let samples: RichnessSample[] | undefined
  let thickness: ThicknessSample[] | undefined
  function recordIssue(label: string, error: unknown) {
    signal.throwIfAborted()
    issues.push(`${label}：${(error as Error).message}`)
  }

  // 井田边界与工作面边界按原表序号校验，工作面允许多个独立外环作为底图。
  try {
    mine = boundary(await read(files.boundary, ['点号', 'X', 'Y']), '点号')
  } catch (error) { recordIssue('井田边界', error) }
  async function readBoundaries(file: string): Promise<WorkfaceBoundaries> {
    const rows = await read(file, ['工作面编号', '顶点序号', 'X', 'Y'])
    const valid: { id: string; boundary: XY[] }[] = []
    const invalid = new Map<string, string>()
    const groups = new Map<string, CsvRow[]>()
    for (const row of rows) {
      const id = row.fields.工作面编号.toUpperCase()
      const group = groups.get(id) ?? []
      group.push(row)
      groups.set(id, group)
    }
    for (const [id, group] of groups) {
      try {
        if (!workfaceCodePattern.test(id)) throw new Error(`第${group[0].line}行工作面编号缺失或无效`)
        const order = group.map(row => numberAt(row, '顶点序号'))
        let rings = [group]
        if (new Set(order).size !== order.length) {
          // 原表同一编号的多个完整外环均从序号 1 重新编号。环内重复、交叠或缺项均报错。
          rings = []
          for (let i = 0; i < group.length; i++) {
            if (order[i] === 1) rings.push([])
            const ring = rings.at(-1)
            if (!ring || order[i] !== ring.length + 1) throw new Error('重复的顶点序号无法组成独立边界')
            ring.push(group[i])
          }
        }
        const polygons = rings.map(ring => boundary(ring, '顶点序号'))
        if (polygons.some((ring, i) => polygons.slice(0, i).some(other => polygonsOverlap(ring, other)))) {
          throw new Error('同一工作面有重复或相互交叠的边界')
        }
        valid.push(...polygons.map(boundary => ({ id, boundary })))
      } catch (error) {
        invalid.set(id, (error as Error).message)
      }
    }
    return { valid, invalid }
  }
  try {
    workfaces = await readBoundaries(files.faces)
  } catch (error) { recordIssue('工作面边界', error) }
  if (boundaryFile && boundaryFile !== files.faces) {
    workfaces ??= { valid: [], invalid: new Map() }
    workfaces.valid = workfaces.valid.filter(item => item.id !== workface)
    workfaces.invalid.delete(workface)
    try {
      const target = await readBoundaries(boundaryFile)
      const rings = target.valid.filter(item => item.id === workface)
      if (!rings.length) workfaces.invalid.set(workface, target.invalid.get(workface) ?? '独立边界资料缺少目标工作面')
      workfaces.valid.push(...rings)
    } catch (error) {
      recordIssue('独立工作面边界', error)
      workfaces.invalid.set(workface, '独立边界资料不可用')
    }
  }

  // 单位涌水量：校验样点编号、坐标和非负数值。
  try {
    const rows = await read(files.richness, ['编号', 'X', 'Y', 'q'])
    samples = rows.map(row => {
      // 本文件 X 为纵坐标（北），Y 为横坐标（东），与两份边界文件的列名相反。
      const [x, y] = coord(row, 'Y', 'X')
      const id = row.fields.编号
      const value = numberAt(row, 'q')
      if (!id || value < 0) throw new Error(`第${row.line}行样点编号缺失或 q 为负值`)
      return { id, x, y, value }
    })
    unique(samples.map(({ id }) => id), '富水性样点编号')
    unique(samples.map(({ x, y }) => `${x},${y}`), '富水性样点坐标')
  } catch (error) {
    samples = undefined
    recordIssue('单位涌水量样点', error)
  }

  // 回采进尺与煤厚：仅在目标工作面配置了文件时读取。
  if (workfaceConfig) {
    try {
      const rows = await read(workfaceConfig.thicknessFile, ['回采进尺(m)', '位置横坐标Y', '煤厚/采高(m)'])
      thickness = rows.map(row => {
        const progress = numberAt(row, '回采进尺(m)')
        const thickness = numberAt(row, '煤厚/采高(m)')
        if (progress < 0 || thickness <= 0) throw new Error(`第${row.line}行回采进尺或煤厚超出有效范围`)
        return { progress, easting: numberAt(row, '位置横坐标Y'), thickness }
      }).sort((a, b) => a.progress - b.progress)
      unique(thickness.map(({ progress }) => progress), '回采进尺')
      unique(thickness.map(({ easting }) => easting), '煤厚横坐标')
      if (thickness.length < 2) throw new Error('回采进尺与煤厚至少需要两个有效采样位置')
    } catch (error) {
      thickness = undefined
      recordIssue('回采进尺与煤厚', error)
    }
  }
  return { mine, workfaces, samples, thickness, sources, issues }
}

// ============================================================
// 三、空间几何与网格计算
// ============================================================

export function polygonArea(points: XY[]): number {
  const origin = points[0]
  return Math.abs(points.reduce((sum, point, i) => sum + cross(origin, point, points[(i + 1) % points.length]), 0)) / 2
}

export const cross = (a: XY, b: XY, c: XY) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
const onSegment = (a: XY, b: XY, p: XY) =>
  Math.min(a[0], b[0]) - 1e-7 <= p[0] &&
  p[0] <= Math.max(a[0], b[0]) + 1e-7 &&
  Math.min(a[1], b[1]) - 1e-7 <= p[1] &&
  p[1] <= Math.max(a[1], b[1]) + 1e-7
function intersects(a: XY, b: XY, c: XY, d: XY): boolean {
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
    (Math.abs(ab1) <= 1e-7 && onSegment(a, b, c)) ||
    (Math.abs(ab2) <= 1e-7 && onSegment(a, b, d)) ||
    (Math.abs(cd1) <= 1e-7 && onSegment(c, d, a)) ||
    (Math.abs(cd2) <= 1e-7 && onSegment(c, d, b))
  )
}
export function validPolygon(points: XY[]): boolean {
  if (
    points.length < 3 ||
    points.some(p => !Number.isFinite(p[0]) || !Number.isFinite(p[1])) ||
    polygonArea(points) <= 1e-6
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
        intersects(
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

export function inside(x: number, y: number, polygon: XY[]): boolean {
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

export function bounds(points: XY[]): Bounds {
  return points.reduce(({ xmin, xmax, ymin, ymax }, [x, y]) => ({
    xmin: Math.min(xmin, x), xmax: Math.max(xmax, x), ymin: Math.min(ymin, y), ymax: Math.max(ymax, y),
  }), { xmin: Infinity, xmax: -Infinity, ymin: Infinity, ymax: -Infinity })
}

export function contains(point: XY, polygon: XY[]): boolean {
  return inside(...point, polygon) || polygon.some((a, i) => {
    const b = polygon[(i + 1) % polygon.length]
    return Math.abs(cross(a, b, point)) <= 1e-7 && onSegment(a, b, point)
  })
}

export function containedPolygon(inner: XY[], outer: XY[]): boolean {
  return inner.every((a, i) => {
    const b = inner[(i + 1) % inner.length]
    return contains(a, outer) && contains([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], outer) &&
      !outer.some((c, j) => {
        const d = outer[(j + 1) % outer.length]
        return cross(a, b, c) * cross(a, b, d) < 0 && cross(c, d, a) * cross(c, d, b) < 0
      })
  })
}

export function polygonsOverlap(a: XY[], b: XY[]): boolean {
  return contains(a[0], b) || contains(b[0], a) ||
    a.some((p, i) => b.some((q, j) => intersects(p, a[(i + 1) % a.length], q, b[(j + 1) % b.length])))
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

function interiorPoint(points: XY[], center: XY): XY {
  if (inside(...center, points)) return center
  // 边缘网格的中心可能在边界外。用位于截面交点之间的点作为计算位置。
  const ordinates = [...new Set(points.map(p => p[1]))].sort((a, b) => a - b)
  let longest = 0
  let at = points[0]
  for (let j = 1; j < ordinates.length; j++) {
    const y = (ordinates[j - 1] + ordinates[j]) / 2
    const crossings: number[] = []
    for (let i = 0; i < points.length; i++) {
      const [a, b] = [points[i], points[(i + 1) % points.length]]
      if ((a[1] > y) !== (b[1] > y)) crossings.push(a[0] + (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1]))
    }
    crossings.sort((a, b) => a - b)
    for (let i = 1; i < crossings.length; i += 2) {
      const width = crossings[i] - crossings[i - 1]
      if (width > longest) {
        longest = width
        at = [(crossings[i] + crossings[i - 1]) / 2, y]
      }
    }
  }
  return at
}

export function gridLayout(b: Bounds, nodes: number, spacing?: number): GridLayout {
  const step: XY = spacing === undefined
    ? [(b.xmax - b.xmin) / (nodes - 1), (b.ymax - b.ymin) / (nodes - 1)]
    : [spacing, spacing]
  return {
    origin: spacing === undefined ? [b.xmin - step[0] / 2, b.ymin - step[1] / 2] : [b.xmin, b.ymin],
    step,
    columns: spacing === undefined ? nodes : Math.ceil((b.xmax - b.xmin) / spacing),
    rows: spacing === undefined ? nodes : Math.ceil((b.ymax - b.ymin) / spacing),
  }
}

export async function gridCells(
  grid: GridLayout, boundary: XY[], signal: AbortSignal, coverage: ((p: XY) => number)[] = [],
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
      const shape = clipPolygon(clipPolygon(strip, p => p[0] - xmin), p => xmax - p[0])
      const area = polygonArea(shape)
      if (area <= 1e-9) continue
      const covered = coverage.reduce(clipPolygon, shape)
      const coveredArea = coverage.length ? polygonArea(covered) : area
      const center: XY = [(xmin + xmax) / 2, (ymin + ymax) / 2]
      cells.push({
        index: j * columns + i, clippedAreaM2: area, coveredAreaM2: coveredArea,
        calculationPoint: interiorPoint(coveredArea > 1e-9 ? covered : shape, center),
      })
    }
    await yieldTurn()
  }
  return cells
}

// ============================================================
// 四、富水性空间插值算法
// ============================================================

/** 原模型使用的线性方程和三参数有界稳健拟合。 */
const dot = (a: number[], b: number[]) => a.reduce((sum, value, i) => sum + value * b[i], 0)

const norm = (a: number[]) => Math.sqrt(dot(a, a))

const mul = (a: number[], b: number[]) => a.map((value, i) => value * b[i])

/** 单侧 Jacobi SVD，避免 JᵀJ 在近奇异拟合中丢失精度。 */
function svd(matrix: number[][]) {
  const n = matrix[0].length
  const a = matrix.map(row => [...row])
  const v = Array.from({ length: n }, (_, i) =>
    Array.from({ length: n }, (_, j) => Number(i === j)),
  )
  for (let sweep = 0; sweep < 60; sweep++) {
    let changed = false
    for (let p = 0; p < n; p++) {
      for (let q = p + 1; q < n; q++) {
        const x = a.map(row => row[p])
        const y = a.map(row => row[q])
        const aa = dot(x, x)
        const bb = dot(y, y)
        const ab = dot(x, y)
        if (Math.abs(ab) <= Number.EPSILON * Math.sqrt(aa * bb)) {
          continue
        }
        changed = true
        const tau = (bb - aa) / (2 * ab)
        const t = (tau >= 0 ? 1 : -1) / (Math.abs(tau) + Math.sqrt(1 + tau * tau))
        const c = 1 / Math.sqrt(1 + t * t)
        const s = c * t
        for (const row of [...a, ...v]) {
          const left = row[p]
          row[p] = c * left - s * row[q]
          row[q] = s * left + c * row[q]
        }
      }
    }
    if (!changed) {
      break
    }
  }
  const order = Array.from({ length: n }, (_, i) => i).sort(
    (i, j) => norm(a.map(row => row[j])) - norm(a.map(row => row[i])),
  )
  return {
    s: order.map(i => norm(a.map(row => row[i]))),
    v: order.map(i => v.map(row => row[i])),
    columns: order.map(i => a.map(row => row[i])),
  }
}

const add = (a: number[], b: number[], scale = 1) =>
  a.map((value, i) => value + b[i] * scale)

/** Trust-region reflective + soft-L1；范围、差分和终止条件与原模型相同。 */
function boundedFit(
  fun: (x: number[]) => number[],
  initial: number[],
  upper: number[],
): number[] {
  const n = initial.length
  const eps = Number.EPSILON
  let x = initial.map((value, i) =>
    Math.min(upper[i] - 1e-10 * Math.max(1, upper[i]), Math.max(1e-10, value)),
  )
  let raw = fun(x)
  let alpha = 0
  let evaluations = 1
  const costOf = (f: number[]) =>
    f.reduce((sum, value) => sum + Math.sqrt(1 + value * value) - 1, 0)
  let cost = costOf(raw)
  let delta = 0
  for (let iteration = 0; evaluations < 300; iteration++) {
    const jac = raw.map(() => Array<number>(n).fill(0))
    for (let i = 0; i < n; i++) {
      let h = Math.sqrt(eps) * Math.max(1, Math.abs(x[i]))
      if (x[i] + h > upper[i]) {
        h = x[i] - h >= 0 ? -h : upper[i] - x[i] >= x[i] ? upper[i] - x[i] : -x[i]
      }
      const point = [...x]
      point[i] += h
      h = point[i] - x[i]
      const f = fun(point)
      raw.forEach((value, row) => {
        jac[row][i] = (f[row] - value) / h
      })
    }
    const f = raw.map((value, i) => {
      const scale = Math.sqrt(Math.max(eps, (1 + value * value) ** -1.5))
      jac[i] = jac[i].map(item => item * scale)
      return (value * (1 + value * value) ** -0.5) / scale
    })
    const g = x.map((_, i) =>
      dot(
        jac.map(row => row[i]),
        f,
      ),
    )
    const v = x.map((value, i) => (g[i] < 0 ? upper[i] - value : g[i] > 0 ? value : 1))
    const dv = g.map(value => (value < 0 ? -1 : value > 0 ? 1 : 0))
    const gnorm = Math.max(...g.map((value, i) => Math.abs(value * v[i])))
    if (gnorm < 1e-8) {
      break
    }
    if (!iteration) {
      delta = norm(x.map((value, i) => value / Math.sqrt(v[i]))) || 1
    }
    const d = v.map(Math.sqrt)
    const gh = mul(g, d)
    const diag = mul(g, dv)
    const jh = jac.map(row => mul(row, d))
    const augmented = [
      ...jh,
      ...diag.map((value, i) => x.map((_, j) => (i === j ? Math.sqrt(value) : 0))),
    ]
    const decomposition = svd(augmented)
    const s = decomposition.s
    const vectors = decomposition.v
    const uf = decomposition.columns.map(
      (column, i) => dot(column, [...f, ...x.map(() => 0)]) / s[i],
    )
    const suf = mul(s, uf)
    const transform = (values: number[]) =>
      x.map((_, j) => values.reduce((sum, value, i) => sum + value * vectors[i][j], 0))
    const quadratic = (p: number[]) =>
      0.5 *
        (dot(
          jh.map(row => dot(row, p)),
          jh.map(row => dot(row, p)),
        ) +
          dot(diag, mul(p, p))) +
      dot(gh, p)
    const bound = (point: number[], step: number[]) =>
      Math.min(
        ...step.map((value, i) =>
          value ? Math.max(-point[i] / value, (upper[i] - point[i]) / value) : Infinity,
        ),
      )
    const minimize = (origin: number[], direction: number[], lo: number, hi: number) => {
      const projected = jh.map(row => dot(row, direction))
      const a = 0.5 * (dot(projected, projected) + dot(diag, mul(direction, direction)))
      const b =
        dot(gh, direction) +
        dot(
          jh.map(row => dot(row, origin)),
          projected,
        ) +
        dot(diag, mul(origin, direction))
      const stride = a > 0 ? Math.max(lo, Math.min(hi, -b / (2 * a))) : b < 0 ? hi : lo
      return add(origin, direction, stride)
    }
    let accepted = false
    while (evaluations < 300) {
      const fullRank = s[n - 1] > eps * raw.length * s[0]
      let ph = transform(uf.map((value, i) => -value / s[i]))
      if (!fullRank || norm(ph) > delta) {
        const phi = (a: number) => {
          const denominators = s.map(value => value * value + a)
          const length = norm(suf.map((value, i) => value / denominators[i]))
          return [
            length - delta,
            -suf.reduce((sum, value, i) => sum + (value * value) / denominators[i] ** 3, 0) /
              length,
          ]
        }
        let high = norm(suf) / delta
        let low = 0
        if (fullRank) {
          const [f0, derivative] = phi(0)
          low = -f0 / derivative
        }
        if (!fullRank && !alpha) {
          alpha = Math.max(0.001 * high, Math.sqrt(low * high))
        }
        for (let i = 0; i < 10; i++) {
          if (alpha < low || alpha > high) {
            alpha = Math.max(0.001 * high, Math.sqrt(low * high))
          }
          const [value, derivative] = phi(alpha)
          if (value < 0) {
            high = alpha
          }
          const ratio = value / derivative
          low = Math.max(low, alpha - ratio)
          alpha -= ((value + delta) * ratio) / delta
          if (Math.abs(value) < 0.01 * delta) {
            break
          }
        }
        ph = transform(suf.map((value, i) => -value / (s[i] * s[i] + alpha)))
        ph = ph.map(value => (value * delta) / norm(ph))
      } else {
        alpha = 0
      }
      let step = mul(d, ph)
      if (x.some((value, i) => value + step[i] < 0 || value + step[i] > upper[i])) {
        const stride = bound(x, step)
        const theta = Math.max(0.995, 1 - gnorm)
        const reflected = ph.map((value, i) =>
          Math.abs((step[i] > 0 ? upper[i] - x[i] : -x[i]) / step[i] - stride) < 1e-12
            ? -value
            : value,
        )
        const original = ph.map(value => value * stride)
        const atBound = add(x, mul(d, original))
        const a = dot(reflected, reflected)
        const b = dot(original, reflected)
        const c = dot(original, original) - delta * delta
        const toTrust = (-b + Math.sqrt(Math.max(0, b * b - a * c))) / a
        const toBound = bound(atBound, mul(d, reflected))
        const maxStride = Math.min(toTrust, toBound)
        const lo = maxStride > 0 ? ((1 - theta) * stride) / maxStride : 0
        const hi = maxStride === toBound ? theta * toBound : toTrust
        const candidates = [original.map(value => value * theta)]
        if (lo <= hi && maxStride > 0) {
          candidates.push(minimize(original, reflected, lo, hi))
        }
        const ag = gh.map(value => -value)
        const agLimit = Math.min(delta / norm(ag), theta * bound(x, mul(d, ag)))
        candidates.push(
          minimize(
            x.map(() => 0),
            ag,
            0,
            agLimit,
          ),
        )
        ph = candidates.sort((a, b) => quadratic(a) - quadratic(b))[0]
        step = mul(d, ph)
      }
      const next = add(x, step).map((value, i) =>
        Math.max(
          Number.MIN_VALUE,
          Math.min(upper[i] - eps * Math.max(upper[i], Number.MIN_VALUE), value),
        ),
      )
      const nextRaw = fun(next)
      const nextCost = costOf(nextRaw)
      evaluations++
      const reduction = cost - nextCost
      const predicted = -quadratic(ph)
      const ratio =
        predicted > 0 ? reduction / predicted : predicted === reduction && reduction === 0 ? 1 : 0
      const stepLength = norm(ph)
      const nextDelta =
        ratio < 0.25
          ? 0.25 * stepLength
          : ratio > 0.75 && stepLength > 0.95 * delta
            ? 2 * delta
            : delta
      const stop = (reduction < 1e-8 * cost && ratio > 0.25) || norm(step) < 1e-8 * (1e-8 + norm(x))
      if (reduction > 0) {
        x = next
        raw = nextRaw
        cost = nextCost
        accepted = true
      }
      if (stop) {
        return x
      }
      alpha *= delta / nextDelta
      delta = nextDelta
      if (accepted) {
        break
      }
    }
  }
  return x
}

const spherical = (distance: number, p: number[]) =>
  distance <= p[1]
    ? p[0] * ((1.5 * distance) / p[1] - 0.5 * (distance / p[1]) ** 3) + p[2]
    : p[0] + p[2]

export function fitVariogram(points: SpatialPoint[], bins: number): number[] {
  const distances: number[] = []
  const variances: number[] = []
  for (let i = 0; i < points.length; i++) {
    for (let j = i + 1; j < points.length; j++) {
      distances.push(Math.hypot(points[i].x - points[j].x, points[i].y - points[j].y))
      variances.push(0.5 * (points[i].value - points[j].value) ** 2)
    }
  }
  const min = Math.min(...distances)
  const max = Math.max(...distances)
  const width = (max - min) / bins
  const lags: number[] = []
  const semivariances: number[] = []
  for (let bin = 0; bin < bins; bin++) {
    const selected = distances
      .map((d, i) => ({ d, v: variances[i] }))
      .filter(
        ({ d }) =>
          d >= min + bin * width && d < (bin === bins - 1 ? max + 0.001 : min + (bin + 1) * width),
      )
    if (selected.length) {
      lags.push(selected.reduce((sum, item) => sum + item.d, 0) / selected.length)
      semivariances.push(selected.reduce((sum, item) => sum + item.v, 0) / selected.length)
    }
  }
  const highest = Math.max(...semivariances)
  const lowest = Math.min(...semivariances)
  const range = Math.max(...lags)
  if (!Number.isFinite(range) || highest <= 0) {
    throw new Error('变差模型缺少有效变化')
  }
  return boundedFit(
    p => lags.map((lag, i) => spherical(lag, p) - semivariances[i]),
    [highest - lowest, range * 0.25, lowest],
    [10 * highest, range, highest],
  )
}

function solve(matrix: number[][], target: number[]): number[] {
  const a = matrix.map((row, i) => [...row, target[i]])
  const n = a.length
  for (let i = 0; i < n; i++) {
    let pivot = i
    for (let j = i + 1; j < n; j++) {
      if (Math.abs(a[j][i]) > Math.abs(a[pivot][i])) {
        pivot = j
      }
    }
    if (Math.abs(a[pivot][i]) < 1e-20) {
      throw new Error('插值矩阵奇异')
    }
    ;[a[i], a[pivot]] = [a[pivot], a[i]]
    const divisor = a[i][i]
    for (let j = i; j <= n; j++) {
      a[i][j] /= divisor
    }
    for (let k = 0; k < n; k++) {
      if (k !== i) {
        const factor = a[k][i]
        for (let j = i; j <= n; j++) {
          a[k][j] -= factor * a[i][j]
        }
      }
    }
  }
  return a.map(row => row[n])
}

export function createWaterRichnessInterpolationModel(
  points: SpatialPoint[],
  settings: { minimumSamples: number; variogramBins: number; idwPower: number },
) {
  if (points.length < settings.minimumSamples) {
    throw new Error(`富水性插值至少需${settings.minimumSamples}个有效样点，实际${points.length}个`)
  }
  const { x, y } = points[0]
  const next = points.find(point => point.x !== x || point.y !== y)
  let fallback: string | undefined
  let kriging: ((distances: number[]) => number) | undefined
  if (!next || !points.some(p => Math.abs(cross([x, y], [next.x, next.y], [p.x, p.y])) > 1e-7)) {
    fallback = '样点共线，无法拟合二维球状 Kriging'
  } else {
    try {
      const parameters = fitVariogram(points, settings.variogramBins)
      if (!parameters.every(Number.isFinite) || parameters[1] <= 0) throw new Error('球状变异参数无效')
      const n = points.length
      const matrix = Array.from({ length: n + 1 }, (_, i) =>
        Array.from({ length: n + 1 }, (_, j) =>
          i === n && j === n ? 0 : i === n || j === n ? 1 : i === j ? 0
            : -spherical(Math.hypot(points[i].x - points[j].x, points[i].y - points[j].y), parameters),
        ),
      )
      // 克里金矩阵对称，预先求出观测值对应的系数，每个网格点复用。
      const coefficients = solve(matrix, [...points.map(point => point.value), 0])
      if (!coefficients.every(Number.isFinite)) throw new Error('插值矩阵求解结果无效')
      kriging = distances => coefficients[n] + distances.reduce((sum, distance, i) =>
        sum - coefficients[i] * spherical(distance, parameters), 0)
    } catch (error) {
      fallback = error instanceof Error ? error.message : '球状 Kriging 拟合失败'
    }
  }
  const method = kriging ? '球状 Kriging' : '反距离加权'
  function predict([px, py]: XY): Prediction {
    const distances = points.map(p => Math.hypot(p.x - px, p.y - py))
    const exact = distances.findIndex(distance => distance <= 1e-8)
    if (exact >= 0) return { value: points[exact].value, method, fallback }
    const estimate = kriging?.(distances)
    if (estimate !== undefined && Number.isFinite(estimate) && estimate >= 0) return { value: estimate, method }
    // 以最短距离归一化，避免距离过小时权重溢出。
    const minimum = Math.min(...distances)
    const weights = distances.map(distance => (minimum / distance) ** settings.idwPower)
    return {
      value: dot(weights, points.map(point => point.value)) / weights.reduce((sum, weight) => sum + weight, 0),
      method: '反距离加权',
      fallback: fallback ?? '该位置 Kriging 估值为负或非有限值',
    }
  }
  return { method, fallback, predict }
}

// ============================================================
// 五、独立计算公式、分区判据与共用统计
// ============================================================

export function calculateAscendingRiskLevel(value: number, breaks: readonly number[]): ZoneLevel {
  return (1 + breaks.filter(threshold => value >= threshold).length) as ZoneLevel
}

function zeroIfClose(value: number) {
  return Math.abs(value) < 1e-9 ? 0 : value
}

export function calculateProtectionMargin(object: ProtectionObject, controllingHeightM: number, requiredProtectionThicknessM: number): ProtectionMargin {
  const remainingThicknessM = zeroIfClose(object.spacing - controllingHeightM)
  const protectionMarginM = zeroIfClose(remainingThicknessM - requiredProtectionThicknessM)
  let judgment: GeometryJudgment = '满足名义保护厚度'
  if (remainingThicknessM <= 0) judgment = '存在几何沟通条件'
  else if (protectionMarginM < 0) judgment = '保护层厚度不足'
  else if (protectionMarginM === 0) judgment = '达到保护厚度临界值'
  return { object, remainingThicknessM, protectionMarginM, judgment }
}

/** 方案 A：试算时局部煤厚同时用于采厚与所需保护层；经验公式不可外推。 */
export function calculateFractureHeight(
  thicknessM: number, seam: Seam, workfaceConfig: WorkfaceConfig,
  { minimum, split, maximum, factor, offset }: StaticAssessmentConfig['fractureFormula'],
): FractureResult | undefined {
  if (!Number.isFinite(thicknessM) || thicknessM < minimum || thicknessM > maximum) return
  const empiricalHeightM = factor * (thicknessM < split ? Math.sqrt(thicknessM) : thicknessM) + offset
  const ratioBasedHeightM = seam.fractureMiningRatio * thicknessM
  // 经验公式与裂采比推算取控制高度，所需保护层按局部煤厚乘保护系数计算。
  const controllingHeightM = Math.max(empiricalHeightM, ratioBasedHeightM)
  const requiredProtectionThicknessM = seam.protectionFactor * thicknessM
  return {
    empiricalHeightM, ratioBasedHeightM, controllingHeightM, requiredProtectionThicknessM,
    primaryProtection: calculateProtectionMargin(workfaceConfig.primaryAquifer, controllingHeightM, requiredProtectionThicknessM),
    auxiliaryProtection: workfaceConfig.auxiliaryAquifers.map(object => calculateProtectionMargin(object, controllingHeightM, requiredProtectionThicknessM)),
  }
}

export function calculateMiningProgress([easting, northing]: XY, { origin, direction, metersPerCoordinate }: MiningAdvanceMapping): number {
  return ((easting - origin[0]) * direction[0] + (northing - origin[1]) * direction[1]) * metersPerCoordinate
}

function progressClip(b: Bounds, advance: MiningAdvanceMapping, min: number, max: number) {
  const sides = [(p: XY) => calculateMiningProgress(p, advance) - min, (p: XY) => max - calculateMiningProgress(p, advance)]
  const rectangle: XY[] = [[b.xmin, b.ymin], [b.xmax, b.ymin], [b.xmax, b.ymax], [b.xmin, b.ymax]]
  return { sides, boundary: sides.reduce(clipPolygon, rectangle) }
}

export function interpolateThickness(samples: ThicknessSample[], progress: number): number | undefined {
  let low = 0
  let high = samples.length - 1
  if (!Number.isFinite(progress) || progress < samples[low].progress - 1e-8 || progress > samples[high].progress + 1e-8) return
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2)
    if (samples[middle].progress <= progress) low = middle
    else high = middle
  }
  const start = samples[low]
  const end = samples[high]
  const fraction = Math.max(0, Math.min(1, (progress - start.progress) / (end.progress - start.progress)))
  return start.thickness + fraction * (end.thickness - start.thickness)
}

export function calculateWaterChannelRiskLevel(remainingThicknessM: number, protectionMarginM: number, breaks: readonly number[]): ZoneLevel {
  return remainingThicknessM <= 0 ? 5 : (1 + breaks.filter(threshold => protectionMarginM < threshold).length) as ZoneLevel
}

export function calculateHazardIndex(richness: ZoneLevel, channel: ZoneLevel, weights: WorkfaceConfig['weights']): number {
  // 避免二进制浮点运算使理论上等于分界的结果落入前一档。
  return Number((weights.richness * richness + weights.channel * channel).toFixed(12))
}

function validateBreaks(breaks: readonly number[], direction = 1) {
  if (breaks.length !== 4 || breaks.some((n, i) => !Number.isFinite(n) || (i > 0 && direction * (n - breaks[i - 1]) <= 0))) {
    throw new Error('五级分档的四个边界值无效')
  }
}

function fractureColumns(names: string[], fracture?: FractureResult): Row {
  const protection = fracture ? [fracture.primaryProtection, ...fracture.auxiliaryProtection] : []
  return {
    '经验高度(m)': fracture?.empiricalHeightM ?? null,
    '裂采比高度(m)': fracture?.ratioBasedHeightM ?? null,
    '控制高度(m)': fracture?.controllingHeightM ?? null,
    '所需保护层(m)': fracture?.requiredProtectionThicknessM ?? null,
    '所需总防护高度(m)': fracture ? fracture.controllingHeightM + fracture.requiredProtectionThicknessM : null,
    ...Object.fromEntries(names.flatMap(name => {
      const result = protection.find(item => item.object.name === name)
      return [
        [`${name}剩余厚度(m)`, result?.remainingThicknessM ?? null],
        [`${name}最终余量(m)`, result?.protectionMarginM ?? null],
        [`${name}几何判定`, result?.judgment ?? null],
      ]
    })),
  }
}

function mapCriteria(kind: MapKind, breaks: readonly number[]) {
  if (kind === 'channel') return [
    `ΔH ≥ ${breaks[0]} m`,
    ...breaks.slice(1).map((n, i) => `${n} ≤ ΔH < ${breaks[i]} m`),
    `ΔH < ${breaks[3]} m 或剩余厚度 ≤ 0 m`,
  ]
  const variable = kind === 'richness' ? 'q' : 'R'
  return [
    kind === 'richness' ? `${variable} < ${breaks[0]}` : `1 ≤ ${variable} < ${breaks[0]}`,
    ...breaks.slice(1).map((n, i) => `${breaks[i]} ≤ ${variable} < ${n}`),
    kind === 'richness' ? `${variable} ≥ ${breaks[3]}` : `${breaks[3]} ≤ ${variable} ≤ 5`,
  ]
}

function calculateZoneAreaStatistics(map: StaticZoneMap) {
  const totalClippedAreaM2 = polygonArea(map.calculationBoundary)
  const classifiedAreaByLevelM2 = map.levels.map((_, i) => map.cells.reduce((sum, cell) => cell.level === i + 1 ? sum + cell.classifiedAreaM2 : sum, 0))
  const remainder = totalClippedAreaM2 - classifiedAreaByLevelM2.reduce((sum, value) => sum + value, 0)
  const unclassifiedAreaM2 = remainder > Math.max(1e-4, totalClippedAreaM2 * 1e-9) ? remainder : 0
  const rows: Row[] = [...classifiedAreaByLevelM2, unclassifiedAreaM2].map((value, i) => ({
    分区图: map.title,
    等级: i < classifiedAreaByLevelM2.length ? i + 1 : null,
    分区: map.levels[i] ?? '未参与分级',
    判据: map.criteria[i] ?? (map.kind === 'richness' ? '无有效插值' : '煤厚超出资料覆盖或公式适用范围'),
    '面积(m²)': value,
    '占计算范围面积(%)': value / totalClippedAreaM2 * 100,
    实际方法: map.method,
  }))
  return { unclassifiedAreaM2, rows }
}

function makeTable(title: string, rows: Row[], complete = true): Table {
  return { title, columns: rows.length ? Object.keys(rows[0]) : [], rows, complete }
}

// ============================================================
// 六、顶板水害静态指标评估主流程
// ============================================================

/** 支持本地 CSV 和已解析的离线业务数据，使用同一套三图计算。 */
export async function analyzeStaticRisk(
  workface: string, directory: string | StaticData, signal: AbortSignal, config: StaticAssessmentConfig,
): Promise<StaticAssessmentResult> {
  // -------------------- 步骤 1：读取并校验静态 CSV --------------------
  signal.throwIfAborted()
  const workfaceConfig = config.workface
  const formula = config.fractureFormula
  const outsideFormula = `煤厚超出经验公式 ${formula.minimum}～${formula.maximum} m 适用范围`
  const data = typeof directory === 'string' ? await readStaticData(directory, workface, config, signal) : directory
  signal.throwIfAborted()
  // -------------------- 步骤 2：确定井田和目标工作面边界 --------------------
  const { mine, workfaces, thickness } = data
  const sources = [...data.sources].sort((a, b) => a.file.localeCompare(b.file))
  const issues = [...data.issues]
  const targets = workfaces?.valid.filter(item => item.id === workface) ?? []
  if (!workfaceConfig && !targets.length && !workfaces?.invalid.has(workface)) {
    return {
      stage: { stage: '静态指标', status: '未执行', reason: [`工作面 ${workface} 未列入${config.mine}本地静态资料`, ...issues].join('；') },
      tables: [], summaries: [], sources: [],
    }
  }
  function issue(label: string, error: unknown) {
    signal.throwIfAborted()
    issues.push(`${label}：${(error as Error).message}`)
  }
  const target = targets.length === 1 ? targets[0].boundary : undefined
  if (!target) {
    const reason = targets.length > 1 ? '有多个独立外环，需确认目标计算边界'
      : workfaces?.invalid.get(workface) ?? '在本地 CSV 中缺少真实边界'
    issues.push(`工作面 ${workface} ${reason}`)
  }
  for (const [id, issue] of workfaces?.invalid ?? []) {
    if (id !== workface) issues.push(`底图略去工作面 ${id || '（编号空）'}：${issue}`)
  }
  if (!workfaceConfig) issues.push(`工作面 ${workface} 未配置静态煤层与计算参数`)

  // -------------------- 步骤 3：构建富水性模型并计算全矿富水性分区 --------------------
  const maps: StaticZoneMap[] = []
  let richnessMap: StaticZoneMap | undefined
  let richnessBreaks: readonly number[] | undefined
  try {
    validateBreaks(config.levels.richness)
    if (!config.richnessUnit.trim()) throw new Error('单位涌水量单位未确认')
    richnessBreaks = config.levels.richness
  } catch (error) {
    issue('富水性规则', error)
  }
  const samples = data.samples?.map(sample => ({
    ...sample,
    level: richnessBreaks ? calculateAscendingRiskLevel(sample.value, richnessBreaks) : undefined,
    insideMine: mine && contains([sample.x, sample.y], mine),
  }))
  let model: RichnessModel | undefined
  if (samples && richnessBreaks && mine) {
    try {
      const { minimumSamples, variogramBins, idwPower } = config.interpolation
      if (!Number.isSafeInteger(minimumSamples) || minimumSamples < 3 ||
        !Number.isSafeInteger(variogramBins) || variogramBins < 2 ||
        !Number.isFinite(idwPower) || idwPower <= 0) throw new Error('插值参数无效')
      model = createWaterRichnessInterpolationModel(samples, config.interpolation)
    } catch (error) { issue('富水性插值', error) }
    if (model) {
      try {
        const richnessModel = model
        const nodes = config.grid.mineNodes
        if (!Number.isSafeInteger(nodes) || nodes < 2 || nodes > gridLimits.mineNodes) throw new Error('矿区网格节点数无效')
        const grid = gridLayout(bounds(mine), nodes)
        const cells = (await gridCells(grid, mine, signal)).map(({ index, calculationPoint, clippedAreaM2, coveredAreaM2 }) => {
          const prediction = richnessModel.predict(calculationPoint)
          return { index, calculationPoint, clippedAreaM2, coveredAreaM2, classifiedAreaM2: clippedAreaM2,
            q: prediction.value, level: calculateAscendingRiskLevel(prediction.value, richnessBreaks), method: prediction.method,
            interpolationFallbackReason: prediction.fallback }
        })
        const fallbackCount = cells.filter(cell => cell.interpolationFallbackReason).length
        richnessMap = {
          kind: 'richness', title: '顶板含水层富水性分区图', unit: config.richnessUnit,
          levels: levelNames.richness, criteria: mapCriteria('richness', richnessBreaks),
          method: model.fallback ? `${model.method}（回退：${model.fallback}）` : `${model.method}（${fallbackCount}格回退至反距离加权）`,
          grid, calculationBoundary: mine, cells,
        }
        maps.push(richnessMap)
      } catch (error) { issue('富水性网格', error) }
    }
  }

  // -------------------- 步骤 4：校验采厚、煤层与进尺换算配置 --------------------
  let seam: Seam | undefined
  if (workfaceConfig) {
    try {
      const configuredSeam = config.seam
      if (!configuredSeam || [configuredSeam.fractureMiningRatio, configuredSeam.protectionFactor, workfaceConfig.width, workfaceConfig.length, workfaceConfig.designHeight, config.grid.faceSpacing]
        .some(n => !Number.isFinite(n) || n <= 0)) {
        throw new Error('工作面、煤层或网格参数缺失或无效')
      }
      const objects = [workfaceConfig.primaryAquifer, ...workfaceConfig.auxiliaryAquifers]
      if (new Set(objects.map(o => o.name)).size !== objects.length ||
        objects.some(o => !o.name.trim() || !Number.isFinite(o.spacing) || o.spacing < 0)) {
        throw new Error('保护对象名称重复或参考间距无效')
      }
      seam = configuredSeam
    } catch (error) { issue('静态工作面配置', error) }
  }
  let advance: MiningAdvanceMapping | undefined
  if (thickness && workfaceConfig) {
    try {
      const mapping = workfaceConfig.advance
      if (!mapping) throw new Error('缺少已确认的工作面推进方向与进尺坐标换算参数')
      if (![...mapping.origin, ...mapping.direction, mapping.metersPerCoordinate].every(Number.isFinite) ||
        mapping.metersPerCoordinate <= 0 || Math.abs(Math.hypot(...mapping.direction) - 1) > 1e-8) {
        throw new Error('推进方向或进尺坐标换算配置无效')
      }
      if (mapping.verifyCsvEasting && (mapping.direction[1] !== 0 || thickness.some(sample =>
        Math.abs(calculateMiningProgress([sample.easting, mapping.origin[1]], mapping) - sample.progress) > 0.01))) {
        throw new Error('煤厚 CSV 的横坐标与配置的回采进尺不一致')
      }
      advance = mapping
    } catch (error) { issue('回采进尺坐标', error) }
  }
  let channelMap: StaticZoneMap | undefined
  let hazardMap: StaticZoneMap | undefined
  if (workfaceConfig && seam && advance && thickness && mine && target) {
    try {
      // -------------------- 步骤 5：导水裂隙带与保护层分区 --------------------
      if (!containedPolygon(target, mine)) throw new Error('工作面真实边界超出井田边界，需核对坐标')
      validateBreaks(config.levels.channel, -1)
      const workfaceBounds = bounds(target)
      const grid = gridLayout(workfaceBounds, config.grid.mineNodes, config.grid.faceSpacing)
      if (grid.columns * grid.rows > gridLimits.workfaceCells) throw new Error('工作面网格过密，需核对坐标与分辨率')
      const last = thickness[thickness.length - 1]
      if (last.progress > workfaceConfig.length) throw new Error('煤厚资料回采进尺超过工作面配置长度')
      const coverage = progressClip(workfaceBounds, advance, thickness[0].progress, last.progress)
      const cells = (await gridCells(grid, target, signal, coverage.sides)).map(({ index, calculationPoint, clippedAreaM2, coveredAreaM2 }): ZoneCell => {
        const progressM = calculateMiningProgress(calculationPoint, advance)
        const localThicknessM = coveredAreaM2 > 1e-9 ? interpolateThickness(thickness, progressM) : undefined
        const fracture = localThicknessM === undefined ? undefined : calculateFractureHeight(localThicknessM, seam, workfaceConfig, formula)
        const primary = fracture?.primaryProtection
        const level = primary && calculateWaterChannelRiskLevel(primary.remainingThicknessM, primary.protectionMarginM, config.levels.channel)
        const unclassifiedReason = level ? undefined : localThicknessM === undefined ? '超出煤厚资料覆盖范围' :
          outsideFormula
        return { index, calculationPoint, clippedAreaM2, coveredAreaM2, classifiedAreaM2: level ? coveredAreaM2 : 0,
          progress: progressM, thickness: localThicknessM, fracture, level, unclassifiedReason }
      })
      channelMap = {
        grid, calculationBoundary: target, coverageBoundary: coverage.boundary,
        kind: 'channel', title: '顶板导水裂隙带分区图', unit: 'm',
        levels: levelNames.channel, criteria: mapCriteria('channel', config.levels.channel),
        method: `进尺分段线性插值、方案 A 几何校核（${workfaceConfig.primaryAquifer.name}分区）`, cells,
      }
      if (channelMap.cells.some(cell => cell.level)) maps.push(channelMap)
      else issues.push('目标工作面没有满足煤厚覆盖及经验公式适用条件的网格')
      if (model && richnessBreaks) {
        try {
          // -------------------- 步骤 6：在同一工作面网格叠加静态危险性 --------------------
          validateBreaks(config.levels.hazard)
          const { richness, channel } = workfaceConfig.weights
          if (![richness, channel].every(n => Number.isFinite(n) && n >= 0 && n <= 1) ||
            Math.abs(richness + channel - 1) > 1e-12) throw new Error('危险性权重无效，两项之和须为 1')
          // 共享导水通道网格及其代表点，富水性在该点预测，绝不使用已渲染图的像素。
          const hazardCells = channelMap.cells.map((cell): ZoneCell => {
            if (!cell.level) return { ...cell }
            const prediction = model.predict(cell.calculationPoint)
            const richnessLevel = calculateAscendingRiskLevel(prediction.value, richnessBreaks)
            const hazardIndex = calculateHazardIndex(richnessLevel, cell.level, workfaceConfig.weights)
            return { ...cell, level: calculateAscendingRiskLevel(hazardIndex, config.levels.hazard), q: prediction.value,
              richnessLevel, channelLevel: cell.level, hazardIndex, method: prediction.method,
              interpolationFallbackReason: prediction.fallback }
          })
          const fallbackCount = hazardCells.filter(cell => cell.method === '反距离加权').length
          hazardMap = {
            ...channelMap, kind: 'hazard', title: '顶板水害危险性分区图', unit: '',
            levels: levelNames.hazard, criteria: mapCriteria('hazard', config.levels.hazard),
            method: `同格加权叠加，复用富水性模型（${fallbackCount}格使用反距离加权）`, cells: hazardCells,
          }
          if (hazardMap.cells.some(cell => cell.level)) maps.push(hazardMap)
        } catch (error) { issue('危险性规则', error) }
      }
    } catch (error) { issue('工作面网格', error) }
  }

  // -------------------- 步骤 7：统计面积及占比，整理计算明细和来源 --------------------
  const summaries = maps.map(calculateZoneAreaStatistics)
  const gaps = summaries.some(summary => summary.unclassifiedAreaM2 > 0)
  if (gaps) issues.push('工作面存在未分级面积，见分区面积统计')
  const names = workfaceConfig ? [workfaceConfig.primaryAquifer, ...workfaceConfig.auxiliaryAquifers].map(object => object.name) : []
  const areaTable = makeTable('静态分区面积统计', summaries.flatMap(summary => summary.rows), maps.length === 3 && !gaps)
  const tables: Table[] = []
  const parameterRows: Row[] = [
    { 项目: '资料来源', 取值: '本地 CSV', 依据: '煤厚文件位置横坐标 Y 为东向坐标；涌水量 CSV 的 Y 为东向、X 为北向；边界 CSV 的 X 为东向、Y 为北向' },
    { 项目: '富水性口径', 取值: config.richnessUnit, 依据: '沿用旧五级阈值试算，区间外归首尾两档；全部有效样点参与拟合，矿外样点在明细标记' },
    { 项目: '网格面积', 取值: '按物理面积统计', 依据: '真实边界与网格相交，按计算代表位置分级，以矿区或目标工作面总面积为占比分母' },
  ]
  if (samples) tables.push(makeTable('原始单位涌水量样点', samples.map(sample => ({
      编号: sample.id, '原表X/北向(m)': sample.y, '原表Y/东向(m)': sample.x, q: sample.value,
      单位: config.richnessUnit || null, 富水性等级: sample.level ?? null,
      井田内: sample.insideMine === undefined ? null : sample.insideMine ? '是' : '否',
    }))))
  if (richnessMap) tables.push(makeTable('全矿富水性网格明细', richnessMap.cells.map(cell => ({
    网格编号: cell.index, '东向(m)': cell.calculationPoint[0], '北向(m)': cell.calculationPoint[1], '裁剪面积(m²)': cell.classifiedAreaM2,
    q: cell.q ?? null, 单位: config.richnessUnit, 富水性等级: cell.level ?? null, 实际方法: cell.method ?? null, 插值回退原因: cell.interpolationFallbackReason ?? null,
  }))))
  if (workfaceConfig && seam) {
    parameterRows.push(
      { 项目: '工作面及煤层', 取值: `${workface} / ${workfaceConfig.seam}`, 依据: seam.basis },
      { 项目: '设计走向、倾向及采高(m)', 取值: `${workfaceConfig.length} / ${workfaceConfig.width} / ${workfaceConfig.designHeight}`, 依据: '实施方案；方案 A 使用局部煤厚计算裂隙高度与所需保护层' },
      { 项目: '裂采比及保护层系数', 取值: `${seam.fractureMiningRatio} / ${seam.protectionFactor}`, 依据: seam.basis },
      ...[workfaceConfig.primaryAquifer, ...workfaceConfig.auxiliaryAquifers].map(object => ({
        项目: `${object.name}参考间距(m)`, 取值: object.spacing, 依据: object.basis,
      })),
      { 项目: '富水性及导水通道权重', 取值: `${workfaceConfig.weights.richness} / ${workfaceConfig.weights.channel}`, 依据: '本次重构确认的加权指数试算规则' },
      { 项目: '进尺坐标换算', 取值: workfaceConfig.advance ? JSON.stringify(workfaceConfig.advance) : null, 依据: '工作面配置；同进尺位置采用相同煤厚' },
    )
  }
  if (thickness && workfaceConfig) {
    tables.push(makeTable('回采进尺与煤厚样点试算', thickness.map(sample => {
      const fracture = seam && calculateFractureHeight(sample.thickness, seam, workfaceConfig, formula)
      return {
        '回采进尺(m)': sample.progress, '原表横坐标Y(m)': sample.easting, '煤厚(m)': sample.thickness,
        ...fractureColumns(names, fracture),
        缺项: fracture ? null : seam ? outsideFormula : '煤层或工作面配置无效',
      }
    }), Boolean(seam) && thickness.every(({ thickness }) => thickness >= formula.minimum && thickness <= formula.maximum)))
  }
  if (channelMap) {
    const rows = channelMap.cells.map((cell, i): Row => {
      const hazard = hazardMap?.cells[i]
      return {
        网格编号: cell.index, '东向(m)': cell.calculationPoint[0], '北向(m)': cell.calculationPoint[1],
        '工作面裁剪面积(m²)': cell.clippedAreaM2, '煤厚资料覆盖面积(m²)': cell.coveredAreaM2, '已分级面积(m²)': cell.classifiedAreaM2,
        '回采进尺(m)': cell.progress ?? null, '煤厚(m)': cell.thickness ?? null,
        ...fractureColumns(names, cell.fracture),
        导水通道等级: cell.level ?? null, q: hazard?.q ?? null, 富水性等级: hazard?.richnessLevel ?? null,
        危险性指数: hazard?.hazardIndex ?? null, 危险性等级: hazard?.level ?? null,
        富水性实际方法: hazard?.method ?? null, 插值回退原因: hazard?.interpolationFallbackReason ?? null,
        缺项: cell.unclassifiedReason ?? (hazard?.level ? null : '危险性所需富水性模型或参数缺失'),
      }
    })
    tables.push(makeTable('工作面导水裂隙带与危险性同格计算明细', rows, rows.every(row =>
      row.缺项 === null && Math.abs(Number(row['工作面裁剪面积(m²)']) - Number(row['已分级面积(m²)'])) < 1e-6)))
  }
  parameterRows.push(...sources.map(source => ({
    项目: source.file, 取值: source.sha256, 依据: '本次实际读取文件 SHA-256',
  })))
  parameterRows.push(...issues.map(issue => ({ 项目: '资料或计算说明', 取值: issue, 依据: null })))
  tables.push(makeTable('静态数据来源与计算参数', parameterRows))
  if (areaTable.rows.length) tables.push(areaTable)
  // -------------------- 步骤 8：记录计算缺项和可交付状态 --------------------
  const stage: Stage = {
    stage: '静态指标',
    status: maps.length === 3 && !gaps ? '成功' : maps.length || samples?.length || thickness?.length ? '部分完成' : '失败',
    reason: [`本地 CSV 试算生成${maps.length}张图，${samples?.length ?? 0}个富水性样点，${thickness?.length ?? 0}个煤厚位置`, ...issues].join('；'),
  }
  return {
    stage, tables, summaries: areaTable.rows.length ? [areaTable] : [], sources,
    ...(mine && maps.length ? {
      mapData: { workface, mine: config.mine, richnessUnit: config.richnessUnit, mineBoundary: mine, displayBounds: bounds(mine),
        workfaces: workfaces?.valid ?? [], protectionObjects: names, samples: samples ?? [], maps },
    } : {}),
  }
}
