import { createHash } from 'node:crypto'
import { readFile, realpath } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { parseDocument } from 'yaml'
import { z } from 'zod'
import { gridLimits, mineIdPattern, workfaceCodePattern } from './config.ts'

const text = z.string().trim().min(1)
const positive = z.number().finite().positive()
const nonnegative = z.number().finite().nonnegative()
const positiveId = z.number().int().safe().positive()
const catalogId = z.string().regex(mineIdPattern)
const faceCode = z.string().regex(workfaceCodePattern)
const seamId = z.string().min(1).refine(value => value.trim() === value, '煤层编号不能包含首尾空格')
const csv = text.regex(/^(?:[^/\\:<>|?*"\u0000-\u001F]+\/)*[^/\\:<>|?*"\u0000-\u001F]+\.csv$/)
  .refine(file => file.split('/').every(part => part !== '.' && part !== '..' && !/[ .]$/.test(part)), 'CSV 须为资料目录内的相对路径')
const xy = z.tuple([z.number().finite(), z.number().finite()])
const aquifer = z.object({ id: catalogId, name: text, spacing: nonnegative, basis: text }).strict()
const advance = z.object({
  origin: xy, direction: xy, metersPerCoordinate: positive, verifyCsvEasting: z.boolean().optional(),
}).strict().refine(value => Math.abs(Math.hypot(...value.direction) - 1) <= 1e-8, '推进方向须为单位向量')
const workfaceStatic = z.object({
  seam: seamId, thicknessFile: csv, length: positive, width: positive, designHeight: positive,
  advance: advance.optional(), primaryAquifer: aquifer, auxiliaryAquifers: z.array(aquifer),
  weights: z.object({ richness: nonnegative, channel: nonnegative }).strict(),
}).strict().refine(value => Math.abs(value.weights.richness + value.weights.channel - 1) <= 1e-12, '危险性权重之和须为 1')
const seam = z.object({ fractureMiningRatio: positive, protectionFactor: positive, basis: text }).strict()
const staticFiles = z.object({ boundary: csv, faces: csv, richness: csv }).strict()

const increasing = (values: number[]) => values.every((value, index) => !index || value > values[index - 1])
const levels = z.array(z.number().finite()).length(4)
const staticRules = z.object({
  grid: z.object({ mineNodes: z.number().int().min(2).max(gridLimits.mineNodes), faceSpacing: positive }).strict(),
  interpolation: z.object({
    minimumSamples: z.number().int().min(3), variogramBins: z.number().int().min(2), idwPower: positive,
  }).strict(),
  fractureFormula: z.object({ minimum: positive, split: positive, maximum: positive, factor: positive, offset: nonnegative })
    .strict().refine(({ minimum, split, maximum }) => minimum < split && split < maximum, '经验公式的下限、分段点和上限须递增'),
  richnessUnit: text,
  levels: z.object({
    richness: levels.refine(increasing, '富水性分界须递增'),
    channel: levels.refine(values => increasing(values.map(value => -value)), '导水通道分界须递减'),
    hazard: levels.refine(increasing, '危险性分界须递增'),
  }).strict(),
}).strict()
const dynamicRules = z.object({
  rainfall: z.array(z.tuple([z.number().int().min(1).max(168), positive])).length(4)
    .refine(values => values.every(([hours, threshold], index) => {
      const previous = values[index - 1]
      return !previous || (hours <= previous[0] && threshold >= previous[1] && (hours < previous[0] || threshold > previous[1]))
    }), '降雨分级须缩短窗口或提高雨量阈值'),
  inflow: z.object({
    hours: z.number().int().min(1).max(168), baselineDays: z.number().int().min(1).max(365),
    thresholds: levels.refine(values => values[0] > 0 && increasing(values), '涌水增幅阈值须为递增正数'),
  }).strict(),
  drainage: levels.refine(values => values[0] > 0 && increasing(values), '排水量阈值须为递增正数'),
  borehole: z.object({
    baselineDays: z.number().int().min(1).max(365),
    thresholds: z.array(z.tuple([positive, positive])).length(4).refine(values => values.every(([multiple, minimum], index) => {
      const previous = values[index - 1]
      return !previous || (multiple >= previous[0] && minimum >= previous[1] && (multiple > previous[0] || minimum > previous[1]))
    }), '长观孔分级须提高变幅倍数或最小降幅'),
  }).strict(),
}).strict()

const point = z.object({ pointId: positiveId, subSysId: positiveId, code: text, name: text, valueTypeId: positiveId })
const points = z.record(catalogId, z.discriminatedUnion('metric', [
  point.extend({
    metric: z.literal('rainfall'), unit: z.literal('mm'), sampling: z.literal('interval-increment'),
    incrementMinutes: z.number().int().positive().refine(value => 60 % value === 0, '降雨采样周期须整除 60 分钟').nullable(),
  }).strict(),
  point.extend({ metric: z.literal('inflow'), unit: z.literal('m³/min'), sampling: z.literal('hourly-mean-rate') }).strict(),
  point.extend({ metric: z.literal('drainage'), unit: z.literal('m³'), sampling: z.literal('daily-cumulative') }).strict(),
  point.extend({ metric: z.literal('borehole'), unit: z.literal('m'), sampling: z.literal('water-level') }).strict(),
]))
const workface = z.object({
  ruleProfile: catalogId,
  boundaryFile: csv.optional(),
  static: workfaceStatic.optional(),
  points: points.default({}),
  useSharedPoints: z.array(catalogId).default([]),
}).strict()
const mine = z.object({
  name: text, aliases: z.array(text).default([]), platformUnitId: positiveId.optional(),
  staticData: staticFiles.optional(), seams: z.record(seamId, seam).default({}),
  ruleProfiles: z.record(catalogId, z.object({ static: staticRules.optional(), dynamic: dynamicRules.partial().optional() }).strict()),
  sharedPoints: points.default({}),
  workfaces: z.record(faceCode, workface),
}).strict()
const catalog = z.object({ schemaVersion: z.literal(1), mines: z.record(catalogId, mine) }).strict()

export type MiningAdvanceMapping = z.infer<typeof advance>
export type ProtectionObject = z.infer<typeof aquifer>
export type WorkfaceConfig = z.infer<typeof workfaceStatic>
export type SeamConfig = z.infer<typeof seam>
export type StaticFiles = z.infer<typeof staticFiles>
export type StaticRules = z.infer<typeof staticRules>
export type DynamicRules = z.infer<typeof dynamicRules>
type Point = z.infer<typeof points>[string]
export type BoundPoint = Point & { id: string; unitId: number; scope: 'mine' | 'workface' }
export type StaticAssessmentConfig = StaticRules & {
  mine: string; files: StaticFiles; boundaryFile?: string; workface?: WorkfaceConfig; seam?: SeamConfig
}
export type DynamicAssessmentConfig = { points: BoundPoint[]; rules: Partial<DynamicRules> }
export type AssessmentTarget = {
  mineId: string; mineName: string; workface: string; ruleProfile: string; catalogRevision: string
  static?: StaticAssessmentConfig
  dynamic?: DynamicAssessmentConfig
}

type CatalogMines = z.infer<typeof catalog>['mines']
export type MineCatalog = { mines: CatalogMines; revision: string }

function own<T>(record: Record<string, T>, key: string): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined
}

/** 本部署的历史接口只按 PointId 查询，绑定须在整个目录内唯一。 */
export function parseMineCatalog(input: string): MineCatalog {
  const document = parseDocument(input)
  if (document.errors.length) throw new Error(`矿井目录无效：${document.errors[0].message}`)
  const { mines } = catalog.parse(document.toJS({ maxAliasCount: 0 }))
  const unitIds = new Set<number>()
  const pointIds = new Set<number>()
  const scopedCodes = new Set<string>()
  const fileOwners = new Map<string, { mineId: string; file: string }>()
  const validatePoints = (definitions: Record<string, Point>, unitId: number | undefined, path: string) => {
    if (Object.keys(definitions).length && unitId === undefined) throw new Error(`${path} 缺少 platformUnitId`)
    for (const [id, definition] of Object.entries(definitions)) {
      if (pointIds.has(definition.pointId)) throw new Error(`${path}.${id} 重复绑定平台 PointId ${definition.pointId}`)
      pointIds.add(definition.pointId)
      const identity = `${unitId}/${definition.subSysId}/${definition.code}`
      if (scopedCodes.has(identity)) throw new Error(`${path}.${id} 重复绑定平台测点编码`)
      scopedCodes.add(identity)
    }
  }
  if (!Object.keys(mines).length) throw new Error('矿井目录未定义矿井')
  for (const [mineId, site] of Object.entries(mines)) {
    if (site.platformUnitId !== undefined) {
      if (unitIds.has(site.platformUnitId)) throw new Error(`${mineId} 重复绑定 platformUnitId ${site.platformUnitId}`)
      unitIds.add(site.platformUnitId)
    }
    validatePoints(site.sharedPoints, site.platformUnitId, `${mineId}.sharedPoints`)
    const normalized: typeof site.workfaces = Object.create(null)
    for (const [inputId, face] of Object.entries(site.workfaces)) {
      const id = inputId.toUpperCase()
      const path = `${mineId}.${id}`
      if (own(normalized, id)) throw new Error(`${path} 工作面编号重复`)
      const profile = own(site.ruleProfiles, face.ruleProfile)
      if (!profile) throw new Error(`${path} 引用了未定义的判据 ${face.ruleProfile}`)
      if (face.boundaryFile && (!site.staticData || !profile.static)) {
        throw new Error(`${path} 的边界资料缺少矿井资料或静态判据`)
      }
      if (face.static && (!site.staticData || !profile.static || !own(site.seams, face.static.seam))) {
        throw new Error(`${path} 的静态评估缺少矿井资料、静态判据或煤层定义`)
      }
      validatePoints(face.points, site.platformUnitId, `${path}.points`)
      if (new Set(face.useSharedPoints).size !== face.useSharedPoints.length) throw new Error(`${path} 重复引用公共测点`)
      const shared = face.useSharedPoints.map(id => {
        const point = own(site.sharedPoints, id)
        if (!point) throw new Error(`${path} 引用了未定义的公共测点 ${id}`)
        return point
      })
      for (const { metric } of [...shared, ...Object.values(face.points)]) {
        if (profile.dynamic?.[metric] === undefined) throw new Error(`${path} 缺少 ${metric} 隶属指标的动态判据`)
      }
      normalized[id] = face
    }
    site.workfaces = normalized
    for (const file of mineCsvFiles(site)) {
      const key = file.toLowerCase()
      const owner = fileOwners.get(key)
      if (owner && (owner.mineId !== mineId || owner.file !== file)) {
        throw new Error(`静态资料 ${file} 在矿井 ${mineId} 与 ${owner.mineId} 的配置路径冲突`)
      }
      fileOwners.set(key, { mineId, file })
    }
  }
  return { mines, revision: createHash('sha256').update(input).digest('hex') }
}

export async function loadMineCatalog(file: string, signal?: AbortSignal) {
  return parseMineCatalog(await readFile(file, { encoding: 'utf8', signal }))
}

export function resolveAssessmentTarget(
  catalog: MineCatalog, workface: string, mineSelector?: string, allowedMineIds?: readonly string[],
): AssessmentTarget {
  const faceId = workface.toUpperCase()
  const mines = Object.entries(catalog.mines).filter(([id]) => allowedMineIds === undefined || allowedMineIds.includes(id))
  const selector = mineSelector?.trim().toLowerCase()
  const exact = mines.find(([id]) => id === selector)
  const filtered = selector === undefined ? mines : exact ? [exact] : mines.filter(([, mine]) =>
    [mine.name, ...mine.aliases].some(value => value.toLowerCase() === selector))
  if (mineSelector !== undefined && filtered.length !== 1) {
    throw new Error(filtered.length ? `矿井名称 ${mineSelector} 不唯一，请指定矿井 ID` : `矿井 ${mineSelector} 未配置或不可用`)
  }
  const matches = filtered.filter(([, mine]) => own(mine.workfaces, faceId))
  if (!matches.length) throw new Error(`工作面 ${faceId} 未在${mineSelector === undefined ? '可用矿井' : `矿井 ${mineSelector}`}配置`)
  if (matches.length !== 1) {
    throw new Error(`工作面 ${faceId} 在多个矿井存在，请指定矿井 ID：${matches.map(([id, mine]) => `${mine.name}（${id}）`).join('、')}`)
  }
  const [[mineId, site]] = matches
  const face = site.workfaces[faceId]
  const profile = site.ruleProfiles[face.ruleProfile]
  const target: AssessmentTarget = {
    mineId, mineName: site.name, workface: faceId, ruleProfile: face.ruleProfile, catalogRevision: catalog.revision,
  }
  if (site.staticData && profile.static) {
    target.static = {
      ...profile.static, mine: site.name, files: site.staticData, boundaryFile: face.boundaryFile, workface: face.static,
      seam: face.static && site.seams[face.static.seam],
    }
  }
  if (profile.dynamic && site.platformUnitId !== undefined) {
    const unitId = site.platformUnitId
    const points: BoundPoint[] = [
      ...face.useSharedPoints.map(id => ({ ...site.sharedPoints[id], id, unitId, scope: 'mine' as const })),
      ...Object.entries(face.points).map(([id, point]) => ({ ...point, id, unitId, scope: 'workface' as const })),
    ]
    if (points.length) target.dynamic = { points, rules: profile.dynamic }
  }
  return target
}

function mineCsvFiles(mine: CatalogMines[string]): string[] {
  return [
    ...Object.values(mine.staticData ?? {}),
    ...Object.values(mine.workfaces).flatMap(face => [face.boundaryFile, face.static?.thicknessFile]
      .filter((file): file is string => file !== undefined)),
  ]
}

export function catalogCsvFiles({ mines }: MineCatalog): Set<string> {
  return new Set(Object.values(mines).flatMap(mineCsvFiles))
}

/** 静态资料允许分目录维护，但不跟随资料目录之外的符号链接。 */
export async function resolveCatalogCsv(directory: string, file: string): Promise<string> {
  const root = await realpath(directory)
  const target = await realpath(resolve(root, csv.parse(file)))
  const subpath = relative(root, target)
  if (!subpath || subpath === '..' || subpath.startsWith(`..${sep}`) || isAbsolute(subpath)) {
    throw new Error('静态资料路径超出维护目录')
  }
  return target
}
