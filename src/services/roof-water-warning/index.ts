import { isAbsolute, join } from 'node:path'
import type { DownloadRef } from '@dsh-industry/analysis-runtime/contracts/downloads'
import type { Artifact } from '@dsh-industry/analysis-runtime/runtime/artifacts'
import type { Execution } from '../../../../../shared/plugin-contract.ts'
import { authorizeTool } from '../../../../../shared/runtime/authorization.ts'
import type { Owner, RoofMapsStore } from '../../host.ts'
import { DEPLOYED_STATIC_CSV_DIR, DEPLOYED_MINE_CATALOG_FILE, MINE_ID_PATTERN, type AssessmentTable, type Bounds, type XY,
  type GridLayout, type StaticMapKind, type StaticZoneLevel, type ProtectionJudgment } from './config.ts'
import { loadMineCatalog, findAssessmentTarget, type TargetResolution } from './mine-catalog.ts'
import { analyzeStaticWaterHazard, type StaticAssessmentResult, type StaticDataGap, type StaticAssessmentMaps } from './static-assessment.ts'
import {
  analyzeAuthorizedMonitoring, buildUnavailableMonitoring, type DynamicAssessmentResult, type DynamicDataGap, type MonitoringPeriod,
} from './dynamic-assessment.ts'
import { assessComprehensiveWarning, type ComprehensiveAssessmentResult } from './comprehensive-assessment.ts'

export type RoofWarningSettings = {
  appId: string; pluginRoot: string; staticDataDir?: string; mineCatalogFile?: string; allowedMineIds?: readonly string[]
}
export type RoofWarningArgs = { mine?: string; workface: string; start_time?: string; end_time?: string; static_only?: boolean }

/** 无法进行顶板水害预警分析时的业务说明：只含业务数据类别，不含内部配置键、文件名、接口地址或点号。 */
export type RoofWarningExplanation = {
  总体说明: string
  具体原因: string[]
}

export type RoofWarningResult = {
  available: boolean
  explanation?: RoofWarningExplanation
  mineId?: string
  workface: string
  title: string
  answer: string
  summaryTables: ReturnType<typeof buildTablePreview>[]
  period?: MonitoringPeriod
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

export async function analyzeRoofWaterWarning(
  ctx: any, config: RoofWarningSettings, args: RoofWarningArgs, exec: Execution, delivery: RoofWarningDelivery,
): Promise<RoofWarningResult> {
  // 工具入口已按公开 schema 校验输入，此处确认可信应用、根会话与部署目录。
  const { signal } = exec
  const owner = await authorizeTool(ctx.shellRuntime, exec, delivery.tool)
  const task = ctx.analysis.taskIdentity(exec.agent)
  if (owner.appId !== config.appId || task.session !== owner.sessionId) throw new Error('水害工具应用或根会话不匹配')
  const staticCsvDirectory = config.staticDataDir ?? join(config.pluginRoot, DEPLOYED_STATIC_CSV_DIR)
  const catalogFile = config.mineCatalogFile ?? join(config.pluginRoot, DEPLOYED_MINE_CATALOG_FILE)
  if (!isAbsolute(staticCsvDirectory) || !isAbsolute(catalogFile)) throw new Error('部署配置的静态 CSV 目录与矿井目录须为绝对路径')
  if (config.allowedMineIds !== undefined && (!Array.isArray(config.allowedMineIds) ||
    config.allowedMineIds.some(id => typeof id !== 'string' || !MINE_ID_PATTERN.test(id)))) {
    throw new Error('部署配置的 allowedMineIds 须为矿井 ID 列表')
  }

  // 定位失败也要保存一次任务结果，供父任务读取业务原因。
  const catalog = await loadMineCatalog(catalogFile, signal)
  const callId = String(exec.callId)
  const authorize = () => authorizeTool(ctx.shellRuntime, exec, delivery.tool)
  const resolution = findAssessmentTarget(catalog, args.workface, args.mine, config.allowedMineIds)
  if (!resolution.ok) {
    return saveTaskResult(buildUnavailableResult(
      task.session, callId, args.workface.trim().toUpperCase(), resolution.mineId, resolution.mineName, buildTargetGapReasons(resolution),
    ))
  }
  const { mineId, mineName, workface, ruleProfile, catalogRevision, static: staticConfig, dynamic } = resolution.target
  const assessmentSource = { mineId, mineName, workface, ruleProfile, catalogRevision }

  // 静态试算与动态监测并行；静态专用模式不创建数据服务连接。
  const staticAnalysis: Promise<StaticAssessmentResult> | StaticAssessmentResult =
    staticConfig ? analyzeStaticWaterHazard(workface, staticCsvDirectory, signal, staticConfig) : {
      stage: { stage: '静态指标', status: '未执行', reason: '工作面未配置静态资料或判据' },
      gaps: ['static_config_missing'], tables: [], summaries: [], sources: [],
    }
  const monitoringAnalysis = args.static_only
    ? { assessment: buildUnavailableMonitoring('未执行', '本次仅执行静态试算', ['static_only']), access: undefined }
    : dynamic
      ? analyzeAuthorizedMonitoring(ctx, exec, delivery.tool, dynamic, args.start_time ?? '', args.end_time ?? '')
      : {
          assessment: buildUnavailableMonitoring('未执行', `工作面 ${workface} 未配置动态监测`, ['points_unconfigured']),
          access: undefined,
        }
  const [staticAssessmentResult, monitoring] = await Promise.all([staticAnalysis, monitoringAnalysis])
  let dynamicAssessmentResult = monitoring.assessment
  const hasStaticResults = staticAssessmentResult.stage.status === '成功' || staticAssessmentResult.stage.status === '部分完成'
  const hasDynamicResults = dynamicAssessmentResult.stage.status === '成功' || dynamicAssessmentResult.stage.status === '部分完成'
  if (!hasStaticResults && !hasDynamicResults) {
    const reasons = [
      ...staticAssessmentResult.gaps.map(gap => STATIC_GAP_REASONS[gap]),
      ...dynamicAssessmentResult.gaps.filter(gap => gap !== 'static_only').map(gap => DYNAMIC_GAP_REASONS[gap]),
    ]
    return saveTaskResult(buildUnavailableResult(task.session, callId, workface, mineId, mineName, reasons))
  }

  // 静态制品各自可交付。动态制品只有全部保存并通过最后一次来源复核才进入交付清单。
  const savedTables: SavedAssessmentTable[] = []
  const localSource = { system: 'local-csv', files: staticAssessmentResult.sources, sourceTools: [delivery.tool] }
  for (const table of staticAssessmentResult.tables) {
    if (table.columns.length) savedTables.push(await saveAssessmentTable(table, localSource))
  }
  const { access } = monitoring
  if (access && dynamicAssessmentResult.tables.length) {
    try {
      const pendingMonitoringTables: SavedAssessmentTable[] = []
      for (const table of dynamicAssessmentResult.tables) {
        await access.authorizeSources()
        pendingMonitoringTables.push(await saveAssessmentTable(table, access.buildSource(dynamicAssessmentResult.period)))
      }
      await access.authorizeSources()
      savedTables.push(...pendingMonitoringTables)
    } catch {
      signal.throwIfAborted()
      dynamicAssessmentResult = buildUnavailableMonitoring('失败', '动态结果保存失败或来源授权不可用', ['service_unavailable'])
    }
  }

  // 综合评估和正文使用同一份通过交付复核的分项状态。
  const comprehensiveResult = assessComprehensiveWarning(staticAssessmentResult, dynamicAssessmentResult)
  const stages = [staticAssessmentResult.stage, dynamicAssessmentResult.stage, comprehensiveResult]
  const statusTable: AssessmentTable = {
    title: '分析阶段状态', columns: ['阶段', '状态', '原因'],
    rows: stages.map(({ stage, status, reason }) => ({ 阶段: stage, 状态: status, 原因: reason })),
  }
  savedTables.push(await saveAssessmentTable(statusTable, {
    system: 'water-hazard-assessment', sourceTools: [delivery.tool],
  }))
  const { roofMaps, presentation_warnings } = await deliverRoofMaps(staticAssessmentResult.mapData, {
    owner, authorize, pending: () => ctx.coalWaterHazard.roofMaps,
  }, signal)
  const title = `${mineName} ${workface}工作面顶板水害预警分析`
  return saveTaskResult({
    available: true, mineId, workface, title,
    answer: buildAssessmentAnswer(title, staticAssessmentResult, dynamicAssessmentResult, comprehensiveResult),
    summaryTables: [...dynamicAssessmentResult.tables, ...staticAssessmentResult.summaries].map(buildTablePreview),
    ...(dynamicAssessmentResult.period ? { period: dynamicAssessmentResult.period } : {}),
    session: task.session, callId,
    tables: savedTables.map(saved => saved.reference),
    downloads: savedTables.map(saved => saved.download),
    datasets: [], reports: [], presentation_warnings, ...(roofMaps ? { roofMaps } : {}),
  })

  // DSH 持久化统一使用本次工具的可信任务身份，每次写入前重新授权。
  async function saveAssessmentTable(table: AssessmentTable, source: Record<string, unknown>): Promise<SavedAssessmentTable> {
    await authorize()
    const artifact: Artifact = await ctx.analysis.artifacts.save(task.session, table.title, {
      columns: table.columns, rows: (async function* () { yield* table.rows })(),
    }, {
      kind: 'water-hazard-assessment', tool: delivery.tool, task: task.task, run: task.run,
      call: callId, lineageVersion: 1, complete: table.complete ?? null, ...assessmentSource, ...source,
    }, signal)
    const { id, session, purpose, row_count, created_at, expires_at } = artifact
    return {
      reference: { title: table.title, artifact_id: id, row_count, complete: table.complete ?? null },
      download: { id, session, purpose, row_count, created_at, expires_at },
    }
  }

  async function saveTaskResult(assessment: RoofWarningResult) {
    await authorize()
    await ctx.analysis.taskResults.save({
      ...task, call: callId, seq: exec.agent.session.seq, tool: delivery.tool,
      value: assessment, meta: delivery.presentationMeta(assessment),
    }, signal)
    return assessment
  }
}

// 正文、缺项说明与表格预览

type SavedAssessmentTable = { reference: RoofWarningResult['tables'][number]; download: DownloadRef }

function buildAssessmentAnswer(
  title: string, staticAssessmentResult: StaticAssessmentResult, dynamicAssessmentResult: DynamicAssessmentResult,
  comprehensiveResult: ComprehensiveAssessmentResult,
) {
  const { period, pointsWithRatedDays } = dynamicAssessmentResult
  const hasFacePoints = dynamicAssessmentResult.assessments.some(({ point }) => point.scope === 'workface')
  const hasSharedPoints = dynamicAssessmentResult.assessments.some(({ point }) => point.scope === 'mine')
  const monitoringScope = hasFacePoints
    ? (hasSharedPoints ? '工作面及引用的矿井公共测点' : '工作面测点')
    : '矿井公共测点'
  const mapSummary = staticAssessmentResult.mapData?.maps.map(({ title, method }) => `${title}（${method}）`).join('、')
  const staticSummary = staticAssessmentResult.stage.status === '成功' ? '静态分区试算完成'
    : staticAssessmentResult.mapData?.maps.length ? '静态分区试算部分完成' : '静态基础资料部分可用'
  const staticGaps = [...new Set(staticAssessmentResult.gaps.map(gap => STATIC_GAP_REASONS[gap]))]
  const dynamicGaps = [...new Set(dynamicAssessmentResult.gaps.map(gap => DYNAMIC_GAP_REASONS[gap]))]
  const dynamicStatus = dynamicAssessmentResult.stage.status === '成功'
    ? '动态监测分析已完成。'
    : `动态监测${dynamicAssessmentResult.stage.status}。${dynamicGaps.length ? `${dynamicGaps.join('；')}。` : ''}`
  return [
    `# ${title}`,
    '## 1. 顶板水害静态分区图',
    `${escapeInlineMarkdown(`${staticSummary}${staticGaps.length ? `；缺少的数据与参数：${staticGaps.join('；')}` : ''}`)}。` +
      `${mapSummary ? `已交付${mapSummary}及计算明细。` : ''}静态分级和几何判定用于试算，正式应用须经专业核定。`,
    '## 2. 动态监测指标',
    `${period ? `${monitoringScope}的动态监测周期为${period.start}至${period.end}（北京时间）。` : ''}${dynamicStatus}` +
      (dynamicAssessmentResult.tables.length ? `有${pointsWithRatedDays}个测点取得单项等级，最低等级、候选等级和缺项见监测动态指标状态表及逐日明细。` : ''),
    '## 3. 综合预警',
    `综合预警${comprehensiveResult.status}。${escapeInlineMarkdown(comprehensiveResult.reason)}。`,
  ].join('\n\n')
}

function buildUnavailableResult(
  session: string, callId: string, targetWorkface: string, targetMineId: string | undefined,
  targetMineName: string | undefined, reasons: readonly string[],
): RoofWarningResult {
  const targetLabel = `${targetMineName ? `${targetMineName} ` : ''}${targetWorkface}工作面`
  const cleanReasons = [...new Set(reasons.map(reason => `${reason.replace(/。+$/, '')}。`))]
  const explanation: RoofWarningExplanation = {
    总体说明: `当前工作面无法进行顶板水害预警分析（分析对象：${targetLabel}）。`,
    具体原因: cleanReasons,
  }
  const title = `${targetLabel}顶板水害预警分析`
  const answer = [
    `# ${escapeInlineMarkdown(title)}`,
    `总体说明：${escapeInlineMarkdown(explanation.总体说明)}`,
    `具体原因：\n${cleanReasons.map((reason, index) => `${index + 1}. ${escapeInlineMarkdown(reason)}`).join('\n')}`,
    '说明：缺少上述数据或配置不等于该工作面无水害风险，不能据此判定为“无预警”。请补齐相应资料与评估配置后再分析。',
  ].join('\n\n')
  return {
    available: false,
    explanation,
    ...(targetMineId ? { mineId: targetMineId } : {}),
    workface: targetWorkface,
    title,
    answer,
    summaryTables: [],
    session,
    callId,
    tables: [],
    datasets: [],
    reports: [],
    downloads: [],
    presentation_warnings: [],
  }
}

/** 字段作为行内文字插入正文，避免意外生成 Markdown 标记。 */
function escapeInlineMarkdown(value: string): string {
  return value.replace(/\s+/g, ' ').trim().replace(/[\\<>`*_\[\]&~#]/g, '\\$&')
}

/** 业务缺口类别到对外说明的白名单映射：不使用正则清洗内部报错串，从源头保证不含文件名、接口路径、点号或内部键。 */
const STATIC_GAP_REASONS: Record<StaticDataGap, string> = {
  static_config_missing: '缺少该矿井或工作面的静态评估资料与判据配置',
  mine_boundary_missing: '缺少井田边界几何资料',
  workface_boundary_missing: '缺少目标工作面有效的边界几何资料',
  richness_samples_missing: '缺少单位涌水量等含水层富水性样点资料',
  static_params_missing: '缺少该工作面的静态评估参数（煤层、保护对象间距及权重等）配置',
  seam_params_missing: '缺少所属煤层的裂采比与保护层计算参数',
  thickness_data_missing: '缺少该工作面有效的回采进尺与煤厚资料',
  advance_mapping_missing: '缺少工作面推进方向与进尺坐标换算参数',
}

const DYNAMIC_GAP_REASONS: Record<DynamicDataGap, string> = {
  static_only: '本次仅执行静态试算',
  points_unconfigured: '未配置该工作面的水文动态监测测点（降雨量、矿井涌水量、排水量、长观孔水位等）',
  rules_missing: '已配置的监测指标缺少对应的动态分级判据',
  period_invalid: '日期必须为有效 YYYY-MM-DD 格式的日历日期，起止日期须成对提供且不能晚于北京时间当天',
  service_unavailable: '水文监测数据服务不可用或当前缺少查询授权，未能取得动态监测数据',
  points_unmatched: '监测点目录中缺少与评估配置相符的水文测点，无法确认测点身份与计量单位',
  history_missing: '分析时段内缺少足够的有效监测历史数据或基期数据，部分或全部测点无法完成评级',
  caliber_pending: '部分监测指标（如降雨量）的采样周期或持续性口径尚未核定，暂只能给出候选结果',
}

function buildTargetGapReasons(resolution: Exclude<TargetResolution, { ok: true }>): string[] {
  switch (resolution.kind) {
    case 'mine_unavailable':
      return ['目标矿井不在本部署可用的顶板水害评估范围内，缺少该矿井的顶板水害评估基础资料与判据配置']
    case 'mine_ambiguous':
      return [`所选矿井条件匹配到多个矿井（${(resolution.candidateMineNames ?? []).join('、')}），缺少唯一明确的矿井标识，请明确具体矿井名称`]
    case 'workface_ambiguous':
      return [`工作面编号在多个矿井存在（${(resolution.candidateMineNames ?? []).join('、')}），缺少明确的所属矿井，请补充矿井名称后重新分析`]
    case 'workface_unconfigured':
      return [
        '缺少该工作面顶板水害评估的判据与参数配置，尚未确定适用于该工作面的静态分级与动态异常判据',
        '缺少该工作面的静态基础资料（煤层赋存、回采进尺与煤厚、含水层保护间距及计算权重等），无法开展导水裂隙带与顶板危险性分区计算',
        '缺少该工作面的水文动态监测评估范围配置，降雨量、矿井涌水量、排水量、长观孔水位等监测数据未与本工作面建立评估关联，无法开展动态异常分析',
      ]
  }
}

/** 面向模型的表格预览：隐藏内部测点号，去掉接口路径等内部定位信息。 */
function buildTablePreview({ title, columns, rows }: AssessmentTable) {
  const visibleColumns = columns.filter(column => column !== '点号')
  return {
    title, columns: visibleColumns, row_count: rows.length,
    rows: rows.slice(0, 20).map(row => Object.fromEntries(visibleColumns.map(column => {
      const value = row[column] ?? null
      if (typeof value !== 'string') return [column, value]
      const text = value.replace(/(?:\/[A-Za-z0-9_-]+){2,}/g, '').replace(/\s+/g, ' ').trim()
      return [column, text.length > 160 ? `${text.slice(0, 160)}…` : text]
    }))),
  }
}

/** 图件 v2 传输协议，保留客户端和历史交付所依赖的字段。 */
export type RoofMapProtectionDto = {
  remaining: number
  margin: number
  judgment: ProtectionJudgment
}

export type RoofMapFractureDto = {
  empirical: number
  ratio: number
  control: number
  required: number
  protection: RoofMapProtectionDto[]
}

export type RoofMapCellDto = {
  index: number
  at: XY
  area: number
  level?: StaticZoneLevel
  q?: number
  richnessLevel?: StaticZoneLevel
  channelLevel?: StaticZoneLevel
  risk?: number
  progress?: number
  thickness?: number
  fracture?: RoofMapFractureDto
  method?: string
  gap?: string
}

export type RoofMapDto = {
  kind: StaticMapKind
  title: string
  unit: string
  levels: readonly string[]
  criteria: string[]
  method: string
  grid: GridLayout
  calculationBoundary: XY[]
  /** 额外裁去进尺资料未覆盖的区域。 */
  coverageBoundary?: XY[]
  cells: RoofMapCellDto[]
}

export type RoofMapsDto = {
  version: 2
  workface: string
  mine: string
  richnessUnit: string
  displayBounds: Bounds
  mineBoundary: XY[]
  workfaces: { id: string; boundary: XY[] }[]
  protectionObjects: string[]
  samples: { id: string; x: number; y: number; value: number; level?: StaticZoneLevel; insideMine?: boolean }[]
  maps: RoofMapDto[]
}

export type RoofMapsView = { session: string; roofMaps: string }

export async function deliverRoofMaps(
  staticMaps: StaticAssessmentMaps | undefined,
  access: { owner: Owner; authorize(): Promise<unknown>; pending(): Pick<RoofMapsStore, 'publish'> },
  signal: AbortSignal,
): Promise<Pick<RoofWarningResult, 'roofMaps' | 'presentation_warnings'>> {
  if (staticMaps) {
    try {
      await access.authorize()
      signal.throwIfAborted()
      const roofMaps = access.pending().publish(access.owner, serializeRoofMaps(staticMaps))
      return { roofMaps, presentation_warnings: [] }
    } catch {
      signal.throwIfAborted()
      return { presentation_warnings: ['顶板静态分区图交付失败，业务计算结果仍保留。'] }
    }
  }
  return { presentation_warnings: [] }
}

/** 图件 v2 的既有短字段仅在交付边界转换。业务模型保留保护对象身份及不同面积、原因。 */
export function serializeRoofMaps(staticMaps: StaticAssessmentMaps): RoofMapsDto {
  return {
    version: 2,
    workface: staticMaps.workface,
    mine: staticMaps.mineName,
    richnessUnit: staticMaps.richnessUnit,
    displayBounds: staticMaps.displayBounds,
    mineBoundary: staticMaps.mineBoundary,
    workfaces: staticMaps.workfaceBoundaries,
    protectionObjects: staticMaps.protectionObjectNames,
    samples: staticMaps.richnessSamples.map(sample => ({
      id: sample.id, x: sample.eastingM, y: sample.northingM, value: sample.specificCapacity,
      level: sample.level, insideMine: sample.isInsideMine,
    })),
    maps: staticMaps.maps.map(map => ({
      ...map,
      cells: map.cells.map(cell => {
        const { fracture } = cell
        return {
          index: cell.index, at: cell.calculationPoint, area: cell.classifiedAreaM2,
          level: cell.level, q: cell.specificCapacity, richnessLevel: cell.richnessLevel, channelLevel: cell.channelLevel,
          risk: cell.hazardIndex, progress: cell.progressM, thickness: cell.coalThicknessM, method: cell.method,
          gap: map.kind === 'richness' ? cell.interpolationFallbackReason : cell.unclassifiedReason,
          fracture: fracture && {
            empirical: fracture.empiricalHeightM, ratio: fracture.ratioBasedHeightM,
            control: fracture.controllingHeightM, required: fracture.requiredProtectionThicknessM,
            protection: [fracture.primaryProtection, ...fracture.auxiliaryProtection].map(protection => ({
              remaining: protection.remainingThicknessM, margin: protection.protectionMarginM, judgment: protection.judgment,
            })),
          },
        }
      }),
    })),
  }
}
