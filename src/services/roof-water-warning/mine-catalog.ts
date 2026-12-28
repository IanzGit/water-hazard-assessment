import { createHash } from 'node:crypto'
import { readFile, realpath } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { parseDocument } from 'yaml'
import { z } from 'zod'
import { MINE_ID_PATTERN, WORKFACE_CODE_PATTERN } from './config.ts'

const REQUIRED_TEXT = z.string().trim().min(1)
const RELATIVE_CSV_PATH_SCHEMA = REQUIRED_TEXT.regex(/^(?:[^/\\:<>|?*"\u0000-\u001F]+\/)*[^/\\:<>|?*"\u0000-\u001F]+\.csv$/)
  .refine(file => file.split('/').every(part => part !== '.' && part !== '..' && !/[ .]$/.test(part)), 'CSV 须为资料目录内的相对路径')

export type Fields = Record<string, unknown>
export type MineCatalog = Fields & {
  mineId: string
  name: string
  workfaces: Record<string, Fields>
  revision: string
}

export function fields(value: unknown): Fields {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Fields : {}
}

// 目录只核对身份与登记关系。具体参数在选定工作面与分项后读取。
export function parseMineCatalog(yamlText: string): MineCatalog {
  const document = parseDocument(yamlText)
  if (document.errors.length) throw new Error('矿井配置格式无效或存在重复键')
  const raw = fields(document.toJS({ maxAliasCount: 0 }))
  const { mineId, name } = z.object({ mineId: z.string().regex(MINE_ID_PATTERN), name: REQUIRED_TEXT }).parse(raw)
  const workfaces: Record<string, Fields> = Object.create(null)
  for (const [id, workface] of Object.entries(fields(raw.workfaces))) {
    const key = id.trim().toUpperCase()
    if (!WORKFACE_CODE_PATTERN.test(key) || Object.hasOwn(workfaces, key)) throw new Error('工作面编号无效或重复')
    workfaces[key] = fields(workface)
  }
  if (!Object.keys(workfaces).length) throw new Error('未登记工作面')
  return { ...raw, mineId, name, workfaces, revision: createHash('sha256').update(yamlText).digest('hex') }
}

export async function loadMineCatalog(file: string, signal?: AbortSignal) {
  return parseMineCatalog(await readFile(file, { encoding: 'utf8', signal }))
}

export function findAssessmentTarget(
  catalog: MineCatalog, workface: string, mine?: string, allowedMineIds?: readonly string[],
) {
  if (allowedMineIds !== undefined && (!Array.isArray(allowedMineIds) || !allowedMineIds.includes(catalog.mineId))) {
    return { error: '本次部署未开放该矿井。' } as const
  }
  const selectors = [catalog.mineId, catalog.name]
  if (Number.isSafeInteger(catalog.platformUnitId)) selectors.push(String(catalog.platformUnitId))
  if (mine !== undefined && !selectors.some(id => id.toLowerCase() === mine.trim().toLowerCase())) {
    return { error: '指定矿井与本次部署不符。' } as const
  }
  const face = catalog.workfaces[workface]
  if (!face) return { error: '该工作面未在本矿登记。' } as const
  return { face }
}

// 构建时只收集打包需要的文件名，绝不从业务输入读取路径。
export function listCatalogCsvFiles(mine: MineCatalog): Set<string> {
  const files = [mine.mineBoundaryFile, mine.workfaceBoundaryFile, mine.specificCapacityFile, mine.waterloggedAreasFile,
    mine.monitoringCoordinatesFile,
    ...Object.values(mine.workfaces).map(face => face.thicknessFile)]
  return new Set(files.filter(file => file != null).map(file => RELATIVE_CSV_PATH_SCHEMA.parse(file)))
}

/** 静态资料允许分目录维护，但不跟随资料目录之外的符号链接。 */
export async function resolveCatalogCsvPath(directory: string, file: unknown): Promise<string> {
  const root = await realpath(directory)
  const target = await realpath(resolve(root, RELATIVE_CSV_PATH_SCHEMA.parse(file)))
  const subpath = relative(root, target)
  if (!subpath || subpath === '..' || subpath.startsWith(`..${sep}`) || isAbsolute(subpath)) {
    throw new Error('静态资料路径超出维护目录')
  }
  return target
}
