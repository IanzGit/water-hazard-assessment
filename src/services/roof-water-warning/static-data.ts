import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { staticFiles, workfaceCodePattern } from './config.ts'
import { polygonsOverlap, validPolygon, type XY } from './geometry.ts'

export type CsvSource = { file: string; sha256: string }
export type RichnessSample = { id: string; x: number; y: number; value: number }
export type WorkfaceBoundaries = { valid: { id: string; boundary: XY[] }[]; invalid: Map<string, string> }
export type ThicknessSample = { progress: number; easting: number; thickness: number }
type CsvRow = { line: number; fields: Record<string, string> }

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

function openStaticData(directory: string, signal: AbortSignal) {
  const sources: CsvSource[] = []
  async function read(file: string, fields: string[]) {
    signal.throwIfAborted()
    if (file !== basename(file) || !file.endsWith('.csv')) throw new Error('静态数据文件名配置无效')
    let value: Buffer
    try {
      value = await readFile(join(directory, file), { signal })
    } catch (error) {
      signal.throwIfAborted()
      throw new Error((error as NodeJS.ErrnoException).code === 'ENOENT' ? `缺少本地 CSV ${file}` : `无法读取本地 CSV ${file}`)
    }
    sources.push({ file, sha256: createHash('sha256').update(value).digest('hex') })
    return csvRows(value.toString('utf8'), file, fields)
  }

  return {
    sources,
    async mine() {
      return boundary(await read(staticFiles.boundary, ['点号', 'X', 'Y']), '点号')
    },
    async workfaces(): Promise<WorkfaceBoundaries> {
      const rows = await read(staticFiles.faces, ['工作面编号', '顶点序号', 'X', 'Y'])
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
    },
    async richness(): Promise<RichnessSample[]> {
      const rows = await read(staticFiles.richness, ['编号', 'X', 'Y', 'q'])
      const samples = rows.map(row => {
        // 本文件 X 为纵坐标（北），Y 为横坐标（东），与两份边界文件的列名相反。
        const [x, y] = coord(row, 'Y', 'X')
        const id = row.fields.编号
        const value = numberAt(row, 'q')
        if (!id || value < 0) throw new Error(`第${row.line}行样点编号缺失或 q 为负值`)
        return { id, x, y, value }
      })
      unique(samples.map(({ id }) => id), '富水性样点编号')
      unique(samples.map(({ x, y }) => `${x},${y}`), '富水性样点坐标')
      return samples
    },
    async thickness(file: string): Promise<ThicknessSample[]> {
      const rows = await read(file, ['回采进尺(m)', '位置横坐标Y', '煤厚/采高(m)'])
      const samples = rows.map(row => {
        const progress = numberAt(row, '回采进尺(m)')
        const thickness = numberAt(row, '煤厚/采高(m)')
        if (progress < 0 || thickness <= 0) throw new Error(`第${row.line}行回采进尺或煤厚超出有效范围`)
        return { progress, easting: numberAt(row, '位置横坐标Y'), thickness }
      }).sort((a, b) => a.progress - b.progress)
      unique(samples.map(({ progress }) => progress), '回采进尺')
      unique(samples.map(({ easting }) => easting), '煤厚横坐标')
      if (samples.length < 2) throw new Error('回采进尺与煤厚至少需要两个有效采样位置')
      return samples
    },
  }
}

export type StaticData = {
  mine?: XY[]
  workfaces?: WorkfaceBoundaries
  samples?: RichnessSample[]
  thickness?: ThicknessSample[]
  sources: CsvSource[]
  issues: string[]
}

/** 四类文件独立读取，异常只影响依赖该文件的计算。 */
export async function readStaticData(directory: string, thicknessFile: string | undefined, signal: AbortSignal): Promise<StaticData> {
  const input = openStaticData(directory, signal)
  const issues: string[] = []
  function recordIssue(label: string, error: unknown) {
    signal.throwIfAborted()
    issues.push(`${label}：${(error as Error).message}`)
    return undefined
  }
  const [mine, workfaces, samples, thickness] = await Promise.all([
    input.mine().catch(error => recordIssue('井田边界', error)),
    input.workfaces().catch(error => recordIssue('工作面边界', error)),
    input.richness().catch(error => recordIssue('单位涌水量样点', error)),
    thicknessFile === undefined ? undefined : input.thickness(thicknessFile).catch(error => recordIssue('回采进尺与煤厚', error)),
  ])
  return { mine, workfaces, samples, thickness, sources: input.sources, issues }
}
