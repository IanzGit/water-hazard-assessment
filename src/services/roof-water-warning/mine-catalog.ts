import { createHash } from 'node:crypto'
import { readFile, realpath } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { parseDocument } from 'yaml'
import { z } from 'zod'
import { GRID_LIMITS, MINE_ID_PATTERN, WORKFACE_CODE_PATTERN } from './config.ts'

// 目录结构与字段约束。现场数值仅从 mines.yaml 读取。
const REQUIRED_TEXT = z.string().trim().min(1)
const POSITIVE_NUMBER = z.number().finite().positive()
const NONNEGATIVE_NUMBER = z.number().finite().nonnegative()
const PLATFORM_ID_SCHEMA = z.number().int().safe().positive()
const CATALOG_ID_SCHEMA = z.string().regex(MINE_ID_PATTERN)
const WORKFACE_CODE_SCHEMA = z.string().regex(WORKFACE_CODE_PATTERN)
const SEAM_ID_SCHEMA = z.string().min(1).refine(value => value.trim() === value, '煤层编号不能包含首尾空格')
const RELATIVE_CSV_PATH_SCHEMA = REQUIRED_TEXT.regex(/^(?:[^/\\:<>|?*"\u0000-\u001F]+\/)*[^/\\:<>|?*"\u0000-\u001F]+\.csv$/)
  .refine(file => file.split('/').every(part => part !== '.' && part !== '..' && !/[ .]$/.test(part)), 'CSV 须为资料目录内的相对路径')
const COORDINATE_PAIR_SCHEMA = z.tuple([z.number().finite(), z.number().finite()])
const AQUIFER_SCHEMA = z.object({ id: CATALOG_ID_SCHEMA, name: REQUIRED_TEXT, spacing: NONNEGATIVE_NUMBER, basis: REQUIRED_TEXT }).strict()
const ADVANCE_SCHEMA = z.object({
  origin: COORDINATE_PAIR_SCHEMA, direction: COORDINATE_PAIR_SCHEMA, metersPerCoordinate: POSITIVE_NUMBER, verifyCsvEasting: z.boolean().optional(),
}).strict().refine(value => Math.abs(Math.hypot(...value.direction) - 1) <= 1e-8, '推进方向须为单位向量')
const WORKFACE_STATIC_SCHEMA = z.object({
  seam: SEAM_ID_SCHEMA, thicknessFile: RELATIVE_CSV_PATH_SCHEMA, length: POSITIVE_NUMBER, width: POSITIVE_NUMBER, designHeight: POSITIVE_NUMBER,
  advance: ADVANCE_SCHEMA.optional(), primaryAquifer: AQUIFER_SCHEMA, auxiliaryAquifers: z.array(AQUIFER_SCHEMA),
  weights: z.object({ richness: NONNEGATIVE_NUMBER, channel: NONNEGATIVE_NUMBER }).strict(),
}).strict().refine(value => Math.abs(value.weights.richness + value.weights.channel - 1) <= 1e-12, '危险性权重之和须为 1')
const SEAM_SCHEMA = z.object({ fractureMiningRatio: POSITIVE_NUMBER, protectionFactor: POSITIVE_NUMBER, basis: REQUIRED_TEXT }).strict()
const STATIC_FILES_SCHEMA = z.object({
  boundary: RELATIVE_CSV_PATH_SCHEMA, faces: RELATIVE_CSV_PATH_SCHEMA, richness: RELATIVE_CSV_PATH_SCHEMA,
}).strict()

const isStrictlyIncreasing = (values: number[]) => values.every((value, index) => !index || value > values[index - 1])
const LEVEL_THRESHOLDS_SCHEMA = z.array(z.number().finite()).length(4)
const STATIC_RULES_SCHEMA = z.object({
  grid: z.object({ mineNodes: z.number().int().min(2).max(GRID_LIMITS.mineNodes), faceSpacing: POSITIVE_NUMBER }).strict(),
  interpolation: z.object({
    minimumSamples: z.number().int().min(3), variogramBins: z.number().int().min(2), idwPower: POSITIVE_NUMBER,
  }).strict(),
  fractureFormula: z.object({
    minimum: POSITIVE_NUMBER, split: POSITIVE_NUMBER, maximum: POSITIVE_NUMBER,
    factor: POSITIVE_NUMBER, offset: NONNEGATIVE_NUMBER,
  }).strict().refine(({ minimum, split, maximum }) => minimum < split && split < maximum, '经验公式的下限、分段点和上限须递增'),
  richnessUnit: REQUIRED_TEXT,
  levels: z.object({
    richness: LEVEL_THRESHOLDS_SCHEMA.refine(isStrictlyIncreasing, '富水性分界须递增'),
    channel: LEVEL_THRESHOLDS_SCHEMA.refine(values => isStrictlyIncreasing(values.map(value => -value)), '导水通道分界须递减'),
    hazard: LEVEL_THRESHOLDS_SCHEMA.refine(isStrictlyIncreasing, '危险性分界须递增'),
  }).strict(),
}).strict()
const DYNAMIC_RULES_SCHEMA = z.object({
  rainfall: z.array(z.tuple([z.number().int().min(1).max(168), POSITIVE_NUMBER])).length(4)
    .refine(values => values.every(([windowHours, rainfallMm], index) => {
      const previous = values[index - 1]
      return !previous || (windowHours <= previous[0] && rainfallMm >= previous[1] && (windowHours < previous[0] || rainfallMm > previous[1]))
    }), '降雨分级须缩短窗口或提高雨量阈值'),
  inflow: z.object({
    hours: z.number().int().min(1).max(168), baselineDays: z.number().int().min(1).max(365),
    thresholds: LEVEL_THRESHOLDS_SCHEMA.refine(values => values[0] > 0 && isStrictlyIncreasing(values), '涌水增幅阈值须为递增正数'),
  }).strict(),
  drainage: LEVEL_THRESHOLDS_SCHEMA.refine(values => values[0] > 0 && isStrictlyIncreasing(values), '排水量阈值须为递增正数'),
  borehole: z.object({
    baselineDays: z.number().int().min(1).max(365),
    thresholds: z.array(z.tuple([POSITIVE_NUMBER, POSITIVE_NUMBER])).length(4).refine(values => values.every(([multiple, minimumDropM], index) => {
      const previous = values[index - 1]
      return !previous || (multiple >= previous[0] && minimumDropM >= previous[1] && (multiple > previous[0] || minimumDropM > previous[1]))
    }), '长观孔分级须提高变幅倍数或最小降幅'),
  }).strict(),
}).strict()

const POINT_IDENTITY_SCHEMA = z.object({
  pointId: PLATFORM_ID_SCHEMA, subSysId: PLATFORM_ID_SCHEMA, code: REQUIRED_TEXT, name: REQUIRED_TEXT,
  valueTypeId: PLATFORM_ID_SCHEMA,
})
const POINT_DEFINITIONS_SCHEMA = z.record(CATALOG_ID_SCHEMA, z.discriminatedUnion('metric', [
  POINT_IDENTITY_SCHEMA.extend({
    metric: z.literal('rainfall'), unit: z.literal('mm'), sampling: z.literal('interval-increment'),
    incrementMinutes: z.number().int().positive().refine(value => 60 % value === 0, '降雨采样周期须整除 60 分钟').nullable(),
  }).strict(),
  POINT_IDENTITY_SCHEMA.extend({ metric: z.literal('inflow'), unit: z.literal('m³/min'), sampling: z.literal('hourly-mean-rate') }).strict(),
  POINT_IDENTITY_SCHEMA.extend({ metric: z.literal('drainage'), unit: z.literal('m³'), sampling: z.literal('daily-cumulative') }).strict(),
  POINT_IDENTITY_SCHEMA.extend({ metric: z.literal('borehole'), unit: z.literal('m'), sampling: z.literal('water-level') }).strict(),
]))
const WORKFACE_SCHEMA = z.object({
  ruleProfile: CATALOG_ID_SCHEMA,
  boundaryFile: RELATIVE_CSV_PATH_SCHEMA.optional(),
  static: WORKFACE_STATIC_SCHEMA.optional(),
  points: POINT_DEFINITIONS_SCHEMA.default({}),
  useSharedPoints: z.array(CATALOG_ID_SCHEMA).default([]),
}).strict()
const MINE_SCHEMA = z.object({
  name: REQUIRED_TEXT, aliases: z.array(REQUIRED_TEXT).default([]), platformUnitId: PLATFORM_ID_SCHEMA.optional(),
  staticData: STATIC_FILES_SCHEMA.optional(), seams: z.record(SEAM_ID_SCHEMA, SEAM_SCHEMA).default({}),
  ruleProfiles: z.record(CATALOG_ID_SCHEMA, z.object({
    static: STATIC_RULES_SCHEMA.optional(), dynamic: DYNAMIC_RULES_SCHEMA.partial().optional(),
  }).strict()),
  sharedPoints: POINT_DEFINITIONS_SCHEMA.default({}),
  workfaces: z.record(WORKFACE_CODE_SCHEMA, WORKFACE_SCHEMA),
}).strict()
const CATALOG_SCHEMA = z.object({ schemaVersion: z.literal(1), mines: z.record(CATALOG_ID_SCHEMA, MINE_SCHEMA) }).strict()

export type MiningAdvanceMapping = z.infer<typeof ADVANCE_SCHEMA>
export type ProtectionObject = z.infer<typeof AQUIFER_SCHEMA>
export type WorkfaceConfig = z.infer<typeof WORKFACE_STATIC_SCHEMA>
export type SeamConfig = z.infer<typeof SEAM_SCHEMA>
export type DynamicRules = z.infer<typeof DYNAMIC_RULES_SCHEMA>
type MonitoringPointDefinition = z.infer<typeof POINT_DEFINITIONS_SCHEMA>[string]
export type ResolvedMonitoringPoint = MonitoringPointDefinition & {
  id: string
  unitId: number
  scope: 'mine' | 'workface'
}
export type StaticAssessmentConfig = z.infer<typeof STATIC_RULES_SCHEMA> & {
  mineName: string
  files: z.infer<typeof STATIC_FILES_SCHEMA>
  boundaryFile?: string
  workface?: WorkfaceConfig
  seam?: SeamConfig
}
export type DynamicAssessmentConfig = { points: ResolvedMonitoringPoint[]; rules: Partial<DynamicRules> }
export type AssessmentTarget = {
  mineId: string; mineName: string; workface: string; ruleProfile: string; catalogRevision: string
  static?: StaticAssessmentConfig
  dynamic?: DynamicAssessmentConfig
}

export type MineCatalog = Pick<z.infer<typeof CATALOG_SCHEMA>, 'mines'> & { revision: string }

export async function loadMineCatalog(file: string, signal?: AbortSignal) {
  return parseMineCatalog(await readFile(file, { encoding: 'utf8', signal }))
}

export function parseMineCatalog(yamlText: string): MineCatalog {
  const document = parseDocument(yamlText)
  if (document.errors.length) throw new Error(`矿井目录无效：${document.errors[0].message}`)
  const catalog = CATALOG_SCHEMA.parse(document.toJS({ maxAliasCount: 0 }))
  validateMineCatalog(catalog.mines)
  return { mines: catalog.mines, revision: createHash('sha256').update(yamlText).digest('hex') }
}

// 历史接口只按 PointId 查询，点号须在整个部署内唯一。工作面编号在矿内统一为大写。
function validateMineCatalog(mines: MineCatalog['mines']) {
  const platformUnitIds = new Set<number>()
  const pointIds = new Set<number>()
  const scopedCodes = new Set<string>()
  const csvOwnersByPath = new Map<string, { mineId: string; file: string }>()
  const validateMonitoringPoints = (pointDefinitions: Record<string, MonitoringPointDefinition>, unitId: number | undefined, path: string) => {
    if (Object.keys(pointDefinitions).length && unitId === undefined) throw new Error(`${path} 缺少 platformUnitId`)
    for (const [pointKey, point] of Object.entries(pointDefinitions)) {
      if (pointIds.has(point.pointId)) throw new Error(`${path}.${pointKey} 重复绑定平台 PointId ${point.pointId}`)
      pointIds.add(point.pointId)
      const scopedCode = `${unitId}/${point.subSysId}/${point.code}`
      if (scopedCodes.has(scopedCode)) throw new Error(`${path}.${pointKey} 重复绑定平台测点编码`)
      scopedCodes.add(scopedCode)
    }
  }
  if (!Object.keys(mines).length) throw new Error('矿井目录未定义矿井')
  for (const [mineId, mine] of Object.entries(mines)) {
    if (mine.platformUnitId !== undefined) {
      if (platformUnitIds.has(mine.platformUnitId)) throw new Error(`${mineId} 重复绑定 platformUnitId ${mine.platformUnitId}`)
      platformUnitIds.add(mine.platformUnitId)
    }
    validateMonitoringPoints(mine.sharedPoints, mine.platformUnitId, `${mineId}.sharedPoints`)
    const workfacesByCode: typeof mine.workfaces = Object.create(null)
    for (const [configuredCode, workface] of Object.entries(mine.workfaces)) {
      const workfaceCode = configuredCode.toUpperCase()
      const path = `${mineId}.${workfaceCode}`
      if (findOwnEntry(workfacesByCode, workfaceCode)) throw new Error(`${path} 工作面编号重复`)
      const ruleProfile = findOwnEntry(mine.ruleProfiles, workface.ruleProfile)
      if (!ruleProfile) throw new Error(`${path} 引用了未定义的判据 ${workface.ruleProfile}`)
      if (workface.boundaryFile && (!mine.staticData || !ruleProfile.static)) {
        throw new Error(`${path} 的边界资料缺少矿井资料或静态判据`)
      }
      if (workface.static && (!mine.staticData || !ruleProfile.static || !findOwnEntry(mine.seams, workface.static.seam))) {
        throw new Error(`${path} 的静态评估缺少矿井资料、静态判据或煤层定义`)
      }
      validateMonitoringPoints(workface.points, mine.platformUnitId, `${path}.points`)
      if (new Set(workface.useSharedPoints).size !== workface.useSharedPoints.length) throw new Error(`${path} 重复引用公共测点`)
      const sharedPoints = workface.useSharedPoints.map(pointKey => {
        const point = findOwnEntry(mine.sharedPoints, pointKey)
        if (!point) throw new Error(`${path} 引用了未定义的公共测点 ${pointKey}`)
        return point
      })
      for (const { metric } of [...sharedPoints, ...Object.values(workface.points)]) {
        if (ruleProfile.dynamic?.[metric] === undefined) throw new Error(`${path} 缺少 ${metric} 隶属指标的动态判据`)
      }
      workfacesByCode[workfaceCode] = workface
    }
    mine.workfaces = workfacesByCode
    for (const file of listMineCsvFiles(mine)) {
      const normalizedPath = file.toLowerCase()
      const owner = csvOwnersByPath.get(normalizedPath)
      if (owner && (owner.mineId !== mineId || owner.file !== file)) {
        throw new Error(`静态资料 ${file} 在矿井 ${mineId} 与 ${owner.mineId} 的配置路径冲突`)
      }
      csvOwnersByPath.set(normalizedPath, { mineId, file })
    }
  }
}

function findOwnEntry<T>(record: Record<string, T>, key: string): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined
}

function listMineCsvFiles(mine: MineCatalog['mines'][string]): string[] {
  return [
    ...Object.values(mine.staticData ?? {}),
    ...Object.values(mine.workfaces).flatMap(face => [face.boundaryFile, face.static?.thicknessFile]
      .filter((file): file is string => file !== undefined)),
  ]
}

export function listCatalogCsvFiles({ mines }: MineCatalog): Set<string> {
  return new Set(Object.values(mines).flatMap(listMineCsvFiles))
}

/** 静态资料允许分目录维护，但不跟随资料目录之外的符号链接。 */
export async function resolveCatalogCsvPath(directory: string, file: string): Promise<string> {
  const root = await realpath(directory)
  const target = await realpath(resolve(root, RELATIVE_CSV_PATH_SCHEMA.parse(file)))
  const subpath = relative(root, target)
  if (!subpath || subpath === '..' || subpath.startsWith(`..${sep}`) || isAbsolute(subpath)) {
    throw new Error('静态资料路径超出维护目录')
  }
  return target
}

// 先按部署范围过滤，再依次用目录 ID / UnitId、名称或别名、工作面编号定位。
export type TargetResolution =
  | { ok: true; target: AssessmentTarget }
  | {
    ok: false
    kind: 'mine_unavailable' | 'mine_ambiguous' | 'workface_unconfigured' | 'workface_ambiguous'
    mineId?: string
    mineName?: string
    candidateMineNames?: string[]
  }

export function findAssessmentTarget(
  catalog: MineCatalog, workface: string, mineSelector?: string, allowedMineIds?: readonly string[],
): TargetResolution {
  const workfaceCode = workface.trim().toUpperCase()
  const allowedMines = Object.entries(catalog.mines).filter(([id]) => !allowedMineIds || allowedMineIds.includes(id))
  let candidateMines = allowedMines
  if (mineSelector !== undefined) {
    const selector = mineSelector.trim().toLowerCase()
    candidateMines = allowedMines.filter(([id, mine]) => id === selector ||
      (mine.platformUnitId !== undefined && String(mine.platformUnitId) === selector))
    if (!candidateMines.length) {
      candidateMines = allowedMines.filter(([, mine]) =>
        [mine.name, ...mine.aliases].some(name => name.toLowerCase() === selector))
    }
    if (!candidateMines.length) return { ok: false, kind: 'mine_unavailable' }
    if (candidateMines.length > 1) {
      return { ok: false, kind: 'mine_ambiguous', candidateMineNames: [...new Set(candidateMines.map(([, mine]) => mine.name))] }
    }
  }
  const matches = candidateMines.filter(([, mine]) => findOwnEntry(mine.workfaces, workfaceCode))
  if (!matches.length) {
    return mineSelector !== undefined && candidateMines.length === 1
      ? { ok: false, kind: 'workface_unconfigured', mineId: candidateMines[0][0], mineName: candidateMines[0][1].name }
      : { ok: false, kind: 'workface_unconfigured' }
  }
  if (matches.length !== 1) {
    return {
      ok: false, kind: 'workface_ambiguous',
      candidateMineNames: [...new Set(matches.map(([, mine]) => mine.name))],
    }
  }
  const [[mineId, mine]] = matches

  // 只在已定位的矿井内解引用判据、煤层和公共测点。
  const workfaceConfig = mine.workfaces[workfaceCode]
  const ruleProfile = mine.ruleProfiles[workfaceConfig.ruleProfile]
  const target: AssessmentTarget = {
    mineId, mineName: mine.name, workface: workfaceCode, ruleProfile: workfaceConfig.ruleProfile, catalogRevision: catalog.revision,
  }
  if (mine.staticData && ruleProfile.static) {
    target.static = {
      ...ruleProfile.static, mineName: mine.name, files: mine.staticData, boundaryFile: workfaceConfig.boundaryFile, workface: workfaceConfig.static,
      seam: workfaceConfig.static && mine.seams[workfaceConfig.static.seam],
    }
  }
  if (ruleProfile.dynamic && mine.platformUnitId !== undefined) {
    const unitId = mine.platformUnitId
    const points: ResolvedMonitoringPoint[] = [
      ...workfaceConfig.useSharedPoints.map(id => ({ ...mine.sharedPoints[id], id, unitId, scope: 'mine' as const })),
      ...Object.entries(workfaceConfig.points).map(([id, point]) => ({ ...point, id, unitId, scope: 'workface' as const })),
    ]
    if (points.length) target.dynamic = { points, rules: ruleProfile.dynamic }
  }
  return { ok: true, target }
}

/** 离线核验脚本要求对象确定；工具使用结构化的失败原因。 */
export function resolveAssessmentTarget(
  catalog: MineCatalog, workface: string, mineSelector?: string, allowedMineIds?: readonly string[],
): AssessmentTarget {
  const resolution = findAssessmentTarget(catalog, workface, mineSelector, allowedMineIds)
  if (resolution.ok) return resolution.target
  const workfaceCode = workface.trim().toUpperCase()
  switch (resolution.kind) {
    case 'mine_unavailable': throw new Error('目标矿井不在本部署可用的顶板水害评估范围内')
    case 'mine_ambiguous': throw new Error('矿井名称不唯一，请指定矿井 ID')
    case 'workface_unconfigured':
      throw new Error(`工作面 ${workfaceCode} 未在${resolution.mineName ? `矿井 ${resolution.mineName}` : '可用矿井'}的顶板水害评估目录中`)
    case 'workface_ambiguous':
      throw new Error(`工作面 ${workfaceCode} 在多个矿井存在，请指定所属矿井：${(resolution.candidateMineNames ?? []).join('、')}`)
  }
}
