import { isAbsolute, join } from 'node:path'
import type { DownloadRef } from '@dsh-industry/analysis-runtime/contracts/downloads'
import type { Artifact } from '@dsh-industry/analysis-runtime/runtime/artifacts'
import type { Execution } from '../../../../../shared/plugin-contract.ts'
import { authorizeTool } from '../../../../../shared/runtime/authorization.ts'
import type { Owner, RoofMapsStore } from '../../host.ts'
import { staticDataFolder, deployedMineCatalogFile, mineIdPattern, type Stage, type Table, type Bounds, type XY,
  type GridLayout, type MapKind, type ZoneLevel, type GeometryJudgment } from './config.ts'
import { loadMineCatalog, resolveAssessmentTarget } from './mine-catalog.ts'
import { analyzeStaticRisk, type StaticAssessmentResult, type StaticMaps } from './static-assessment.ts'
import { analyzeDynamicWarnings, createDataAccessReader, type DynamicAssessmentResult, type Period } from './dynamic-assessment.ts'
import { assessComprehensiveWarning } from './comprehensive-assessment.ts'

// ============================================================
// 一、业务入口参数、最终结果和图件协议
// ============================================================

export type RoofWarningSettings = {
  appId: string; pluginRoot: string; staticDataDir?: string; mineCatalogFile?: string; allowedMineIds?: readonly string[]
}
export type RoofWarningArgs = { mine?: string; workface: string; start_time?: string; end_time?: string; static_only?: boolean }
export type RoofWarningResult = {
  mineId: string
  workface: string
  title: string
  answer: string
  summaryTables: ReturnType<typeof summarizeTable>[]
  period?: Period
  session: string
  callId: string
  roofMaps?: string
  tables: { title: string; artifact_id: string; row_count: number; complete: boolean | null }[]
  datasets: []
  reports: []
  downloads: DownloadRef[]
  presentation_warnings: string[]
}

export type RoofWarningDelivery = {
  tool: string
  presentationMeta(value: RoofWarningResult): unknown
}

/** 图件 v2 传输协议，保留客户端和历史交付所依赖的字段。 */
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
  samples: StaticMaps['samples']
  maps: RoofMap[]
}

export type RoofMapsView = { session: string; roofMaps: string }

// ============================================================
// 二、顶板水害预警分析主流程
// ============================================================

export async function analyzeRoofWaterWarning(
  ctx: any, config: RoofWarningSettings, args: RoofWarningArgs, exec: Execution, delivery: RoofWarningDelivery,
): Promise<RoofWarningResult> {
  // -------------------- 步骤 1：可信工具授权、应用、会话及参数校验 --------------------
  // 工具入口已按公开 schema 校验输入，此处确认可信应用、根会话与部署目录。
  const { signal } = exec
  const owner = await authorizeTool(ctx.shellRuntime, exec, delivery.tool)
  const task = ctx.analysis.taskIdentity(exec.agent)
  if (owner.appId !== config.appId || task.session !== owner.sessionId) throw new Error('水害工具应用或根会话不匹配')
  const directory = config.staticDataDir ?? join(config.pluginRoot, staticDataFolder)
  const catalogFile = config.mineCatalogFile ?? join(config.pluginRoot, deployedMineCatalogFile)
  if (!isAbsolute(directory) || !isAbsolute(catalogFile)) throw new Error('部署配置的静态 CSV 目录与矿井目录须为绝对路径')
  if (config.allowedMineIds !== undefined && (!Array.isArray(config.allowedMineIds) ||
    config.allowedMineIds.some(id => typeof id !== 'string' || !mineIdPattern.test(id)))) {
    throw new Error('部署配置的 allowedMineIds 须为矿井 ID 列表')
  }
  const catalog = await loadMineCatalog(catalogFile, signal)
  const { mineId, mineName, workface, ruleProfile, catalogRevision, static: staticConfig, dynamic } =
    resolveAssessmentTarget(catalog, args.workface, args.mine, config.allowedMineIds)
  const targetSource = { mineId, mineName, workface, ruleProfile, catalogRevision }

  // -------------------- 步骤 2：静态三图与动态监测独立并行 --------------------
  let dataAccessReader: ReturnType<typeof createDataAccessReader> | undefined
  const staticEvaluation: Promise<StaticAssessmentResult> | StaticAssessmentResult =
    staticConfig ? analyzeStaticRisk(workface, directory, signal, staticConfig) : {
      stage: { stage: '静态指标', status: '未执行', reason: '工作面未配置静态资料或判据' }, tables: [], summaries: [], sources: [],
    }
  const dynamicEvaluation = (async (): Promise<DynamicAssessmentResult> => {
    const unavailable = (status: Stage['status'], reason: string): DynamicAssessmentResult => ({
      stage: { stage: '动态指标', status, reason }, tables: [], ratedCount: 0, assessments: [],
    })
    if (args.static_only) return unavailable('未执行', '本次仅执行静态试算')
    if (!dynamic) return unavailable('未执行', `工作面 ${workface} 未配置动态监测`)
    try {
      dataAccessReader = createDataAccessReader(ctx, exec, delivery.tool)
      const result = await analyzeDynamicWarnings(dataAccessReader.read, dynamic, args.start_time ?? '', args.end_time ?? '', signal)
      await dataAccessReader.authorize()
      return result
    } catch {
      signal.throwIfAborted()
      dataAccessReader = undefined
      return unavailable('失败', '动态数据服务或来源授权不可用')
    }
  })()
  const [staticResult, evaluatedDynamicResult] = await Promise.all([staticEvaluation, dynamicEvaluation])
  let dynamicResult = evaluatedDynamicResult

  // -------------------- 步骤 3：保存分项完整制品及其可信来源 --------------------
  const callId = String(exec.callId)
  const authorize = () => authorizeTool(ctx.shellRuntime, exec, delivery.tool)
  const tableRefs: RoofWarningResult['tables'] = []
  const artifacts: Artifact[] = []

  async function saveTable(table: Table, source: Record<string, unknown>) {
    await authorize()
    return ctx.analysis.artifacts.save(task.session, table.title, {
      columns: table.columns, rows: (async function* () { yield* table.rows })(),
    }, {
      kind: 'water-hazard-assessment', tool: delivery.tool, task: task.task, run: task.run,
      call: callId, lineageVersion: 1, complete: table.complete ?? null, ...targetSource, ...source,
    }, signal) as Promise<Artifact>
  }

  function recordTable(table: Table, artifact: Artifact) {
    tableRefs.push({ title: table.title, artifact_id: artifact.id, row_count: artifact.row_count, complete: table.complete ?? null })
    artifacts.push(artifact)
  }

  const localSource = { system: 'local-csv', files: staticResult.sources, sourceTools: [delivery.tool] }
  for (const table of staticResult.tables) {
    if (table.columns.length) recordTable(table, await saveTable(table, localSource))
  }
  if (dataAccessReader && dynamicResult.tables.length) {
    const dynamicData = dataAccessReader
    try {
      const saved = []
      for (const table of dynamicResult.tables) {
        await dynamicData.authorize()
        saved.push({ table, artifact: await saveTable(table, dynamicData.source(dynamicResult.period)) })
      }
      await dynamicData.authorize()
      for (const { table, artifact } of saved) recordTable(table, artifact)
    } catch {
      signal.throwIfAborted()
      dynamicResult = { stage: { stage: '动态指标', status: '失败', reason: '动态结果保存失败或来源授权不可用' }, tables: [], ratedCount: 0, assessments: [] }
    }
  }

  // -------------------- 步骤 4：根据可交付的静态、动态结果执行综合评估 --------------------
  const comprehensiveResult = assessComprehensiveWarning(staticResult, dynamicResult)

  // -------------------- 步骤 5：汇总分析状态及静态分区图交付 --------------------
  const stages = [staticResult.stage, dynamicResult.stage, comprehensiveResult]
  const statusTable: Table = {
    title: '分析阶段状态', columns: ['阶段', '状态', '原因'],
    rows: stages.map(({ stage, status, reason }) => ({ 阶段: stage, 状态: status, 原因: reason })),
  }
  // 状态表只记录各阶段可交付状态，来源数据各自保留在静态与动态制品中。
  recordTable(statusTable, await saveTable(statusTable, { system: 'water-hazard-assessment', sourceTools: [delivery.tool] }))
  const { roofMaps, presentation_warnings } = await deliverRoofMaps(staticResult.mapData, {
    owner, authorize, pending: () => ctx.coalWaterHazard.roofMaps,
  }, signal)
  const title = `${mineName} ${workface}工作面顶板水害预警分析`
  const { period, ratedCount } = dynamicResult
  const hasFacePoints = dynamicResult.assessments.some(({ point }) => point.scope === 'workface')
  const hasSharedPoints = dynamicResult.assessments.some(({ point }) => point.scope === 'mine')
  const monitoringScope = hasFacePoints
    ? (hasSharedPoints ? '工作面及引用的矿井公共测点' : '工作面测点')
    : '矿井公共测点'
  const maps = staticResult.mapData?.maps.map(({ title, method }) => `${title}（${method}）`).join('、')
  const answer = [
    `# ${title}`,
    '## 1. 顶板水害静态分区图',
    `${inlineText(staticResult.stage.reason)}。${maps ? `已交付${maps}及计算明细。` : ''}静态分级和几何判定用于试算，正式应用须经专业核定。`,
    '## 2. 动态监测指标',
    `${period ? `${monitoringScope}的动态监测周期为${period.start}至${period.end}（北京时间）。` : ''}动态监测${dynamicResult.stage.status}。${inlineText(dynamicResult.stage.reason)}。` +
      (dynamicResult.tables.length ? `有${ratedCount}个测点取得单项等级，最低等级、候选等级和缺项见监测动态指标状态表及逐日明细。` : ''),
    '## 3. 综合预警',
    `综合预警${comprehensiveResult.status}。${inlineText(comprehensiveResult.reason)}。`,
  ].join('\n\n')
  const value: RoofWarningResult = {
    mineId,
    workface,
    title,
    answer,
    summaryTables: [...dynamicResult.tables, ...staticResult.summaries].map(summarizeTable),
    ...(dynamicResult.period ? { period: dynamicResult.period } : {}),
    session: task.session, callId, tables: tableRefs,
    downloads: artifacts.map(({ id, session, purpose, row_count, created_at, expires_at }) =>
      ({ id, session, purpose, row_count, created_at, expires_at })),
    datasets: [], reports: [], presentation_warnings, ...(roofMaps ? { roofMaps } : {}),
  }
  // -------------------- 步骤 6：保存 DSH 任务结果并返回 --------------------
  await authorize()
  await ctx.analysis.taskResults.save({
    ...task, call: callId, seq: exec.agent.session.seq, tool: delivery.tool,
    value, meta: delivery.presentationMeta(value),
  }, signal)
  return value
}

// ============================================================
// 三、结果交付所需的图件转换及共用格式处理
// ============================================================

/** 字段作为行内文字插入正文，避免意外生成 Markdown 标记。 */
function inlineText(value: string): string {
  return value.replace(/\s+/g, ' ').trim().replace(/[\\<>`*_\[\]&~#]/g, '\\$&')
}

function summarizeTable({ title, columns, rows }: Table) {
  return {
    title, columns, row_count: rows.length,
    rows: rows.slice(0, 20).map(row => Object.fromEntries(columns.map(column => {
      const value = row[column] ?? null
      if (typeof value !== 'string') return [column, value]
      const text = value.replace(/\s+/g, ' ').trim()
      return [column, text.length > 160 ? `${text.slice(0, 160)}…` : text]
    }))),
  }
}

export async function deliverRoofMaps(
  data: StaticMaps | undefined,
  access: { owner: Owner; authorize(): Promise<unknown>; pending(): Pick<RoofMapsStore, 'publish'> },
  signal: AbortSignal,
): Promise<Pick<RoofWarningResult, 'roofMaps' | 'presentation_warnings'>> {
  if (data) {
    try {
      await access.authorize()
      signal.throwIfAborted()
      const roofMaps = access.pending().publish(access.owner, serializeRoofMaps(data))
      return { roofMaps, presentation_warnings: [] }
    } catch {
      signal.throwIfAborted()
      return { presentation_warnings: ['顶板静态分区图交付失败，业务计算结果仍保留。'] }
    }
  }
  return { presentation_warnings: [] }
}

/** 图件 v2 的既有短字段仅在交付边界转换。业务模型保留保护对象身份及不同面积、原因。 */
export function serializeRoofMaps(data: StaticMaps): RoofMapsData {
  return {
    ...data, version: 2,
    maps: data.maps.map(map => ({
      ...map,
      cells: map.cells.map(cell => {
        const { fracture } = cell
        return {
          index: cell.index, at: cell.calculationPoint, area: cell.classifiedAreaM2,
          level: cell.level, q: cell.q, richnessLevel: cell.richnessLevel, channelLevel: cell.channelLevel,
          risk: cell.hazardIndex, progress: cell.progress, thickness: cell.thickness, method: cell.method,
          gap: map.kind === 'richness' ? cell.interpolationFallbackReason : cell.unclassifiedReason,
          fracture: fracture && {
            empirical: fracture.empiricalHeightM, ratio: fracture.ratioBasedHeightM,
            control: fracture.controllingHeightM, required: fracture.requiredProtectionThicknessM,
            protection: [fracture.primaryProtection, ...fracture.auxiliaryProtection].map(result => ({
              remaining: result.remainingThicknessM, margin: result.protectionMarginM, judgment: result.judgment,
            })),
          },
        }
      }),
    })),
  }
}
