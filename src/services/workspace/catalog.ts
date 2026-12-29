import { readFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import type { RoofWarningSettings } from '../roof-water-warning/index.ts'
import { DEPLOYED_MINE_CATALOG_FILE, DEPLOYED_STATIC_CSV_DIR, type XY } from '../roof-water-warning/config.ts'
import { loadMineCatalog, resolveCatalogCsvPath, fields } from '../roof-water-warning/mine-catalog.ts'
import { parseBoundary, parseCsvRows, parseWaterloggedRing } from '../roof-water-warning/static-assessment.ts'
import type { Catalog, Layer, Row, Station } from './contracts.ts'

export async function openMine(config: RoofWarningSettings, signal: AbortSignal) {
  const file = config.mineCatalogFile ?? join(config.pluginRoot, DEPLOYED_MINE_CATALOG_FILE)
  const directory = config.staticDataDir ?? join(config.pluginRoot, DEPLOYED_STATIC_CSV_DIR)
  if (!isAbsolute(file) || !isAbsolute(directory)) throw Error('资料目录配置无效')
  const mine = await loadMineCatalog(file, signal)
  if (
    config.allowedMineIds !== undefined &&
    (!Array.isArray(config.allowedMineIds) || !config.allowedMineIds.includes(mine.mineId))
  )
    throw Error('矿井未开放')
  async function csv(path: unknown, columns: string[]) {
    return parseCsvRows(
      await readFile(await resolveCatalogCsvPath(directory, path), { signal, encoding: 'utf8' }),
      '静态资料',
      columns,
    )
  }
  return { mine, csv }
}
type Source = Awaited<ReturnType<typeof openMine>>
export async function stationRows({ mine, csv }: Source) {
  return (await csv(mine.monitoringCoordinatesFile, ['平台点号'])).filter((r) => r.fields.平台点号.trim())
}
function xy(r: Row): XY | undefined {
  if (r.X && r.Y && Number.isFinite(+r.X) && Number.isFinite(+r.Y)) return [+r.X, +r.Y]
}

export async function catalog(
  config: RoofWarningSettings,
  workface: string | null,
  signal: AbortSignal,
  detail?: string | null,
) {
  const source = await openMine(config, signal)
  const { mine, csv } = source
  const registered = Object.keys(mine.workfaces)
  const current = workface ?? registered[0]
  const face = mine.workfaces[current]
  const warnings: string[] = []
  const load = async (label: string, fn: () => ReturnType<typeof csv>) => {
    try {
      return await fn()
    } catch {
      signal.throwIfAborted()
      warnings.push(label + '不可用')
      return []
    }
  }
  const [boundary, faces, holes, areas, stations, coal] = await Promise.all([
    load('井田边界', () => csv(mine.mineBoundaryFile, ['点号', 'X', 'Y'])),
    load('工作面', () => csv(mine.workfaceBoundaryFile, ['工作面编号', '顶点序号', 'X', 'Y'])),
    load('钻孔', () => csv(mine.specificCapacityFile, ['编号', 'X', 'Y', 'q'])),
    load('积水区', () => csv(mine.waterloggedAreasFile, ['积水区编号'])),
    load('测点', () => stationRows(source)),
    face ? load('煤厚', () => csv(face.thicknessFile, ['位置横坐标Y', '煤厚/采高(m)'])) : [],
  ])
  const tables = { mine: boundary, faces, holes, areas, stations, coal }
  if (detail) {
    if (!Object.hasOwn(tables, detail)) throw Error('资料类型无效')
    return { rows: tables[detail as Layer].map((row) => row.fields) }
  }
  const unverified: string[] = []
  function polygons(rows: typeof faces, key: string) {
    const groups = new Map<string, typeof rows>()
    for (const row of rows) {
      const name = row.fields[key].toUpperCase()
      if (!groups.has(name)) groups.set(name, [])
      groups.get(name)!.push(row)
    }
    const shapes: Record<string, XY[]> = Object.create(null)
    for (const [name, group] of groups) {
      try {
        shapes[name] =
          group[0].fields.边界坐标 !== undefined
            ? parseWaterloggedRing(name, group)
            : parseBoundary(group, '顶点序号')
      } catch {
        // 原始折线仅用于核对，禁止把未通过几何校验的边界当成可研判多边形。
        const raw = group
          .slice()
          .sort((a, b) => Number(a.fields.顶点序号) - Number(b.fields.顶点序号))
          .map((r) => xy(r.fields))
        if (key === '工作面编号' && raw.length >= 2 && raw.every((p): p is XY => !!p)) {
          shapes[name] = raw
          unverified.push(name)
        } else warnings.push(name + ' 边界无效')
      }
    }
    return shapes
  }
  const polygonsByFace = polygons(faces, '工作面编号')
  const polygonsByArea = polygons(areas, '积水区编号')
  let ring: XY[] = []
  try {
    ring = parseBoundary(boundary, '点号')
  } catch {
    warnings.push('无法绘制井田边界')
  }
  const points: Station[] = stations.map(({ fields: r }) => ({
    code: r.平台点号,
    name: r.平台测点名称 || r.平台点号,
    kind: r.定义类型,
    unit: r.单位,
    xy: xy(r),
  }))
  const focus = [
    ['降雨', mine.rainfall],
    ['矿井涌水', mine.inflow],
    ['当日排水', mine.drainage],
    ...Object.entries(fields(mine.boreholes)).map(([id, p]) => [id + ' 水位', p]),
  ]
    .map(([name, p]) => ({ name: String(name), code: String(fields(p).code ?? '') }))
    .filter((f) => points.some((p) => p.code === f.code))
  return {
    unverified,
    name: mine.name,
    revision: mine.revision,
    registered,
    current,
    aquifer: String(face?.aquifer ?? ''),
    warnings,
    counts: {
      mine: ring.length,
      faces: Object.keys(polygonsByFace).length,
      areas: Object.keys(polygonsByArea).length,
      stations: points.length,
      holes: holes.length,
      coal: coal.length,
    },
    mine: ring,
    faces: polygonsByFace,
    areas: polygonsByArea,
    stations: points,
    focus,
    coal: coal.map((r) => r.fields),
    holes: holes.flatMap(({ fields: r }) => {
      const point = xy(r)
      return point ? [{ name: r.编号, xy: point }] : []
    }),
  } satisfies Catalog
}
