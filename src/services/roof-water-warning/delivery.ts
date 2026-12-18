import type { DownloadRef } from '@dsh-industry/analysis-runtime/contracts/downloads'
import type { Artifact } from '@dsh-industry/analysis-runtime/runtime/artifacts'
import type { SessionRuntime } from '@dsh-industry/analysis-runtime/runtime/session'
import type { Execution } from '../../../../../shared/plugin-contract.ts'
import { authorizeTool } from '../../../../../shared/runtime/authorization.ts'
import type { Owner, RoofMapsStore } from '../../host.ts'
import type { Stage, Table } from './assessment-result.ts'
import type { DynamicStageResult } from './dynamic-assessment.ts'
import type { StaticMaps, StaticStageResult } from './static-assessment.ts'
import type { RoofMapsData } from './map-protocol.ts'
import type { Period, openDynamicData } from './monitoring-data.ts'

export type RoofWarningResult = {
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

export type DynamicAssessmentDelivery = { result: DynamicStageResult; data?: ReturnType<typeof openDynamicData> }

/** 按 DSH 可信根会话交付，各阶段的来源与授权随制品保留。 */
export async function deliverAssessment(ctx: any, exec: Execution, delivery: RoofWarningDelivery, assessment: {
  owner: Owner
  task: ReturnType<SessionRuntime['taskIdentity']>
  workface: string
  statics: StaticStageResult
  dynamics: DynamicAssessmentDelivery
  overall: Stage
}): Promise<RoofWarningResult> {
  const { signal } = exec
  const { owner, task, workface, statics, dynamics, overall } = assessment
  const callId = String(exec.callId)
  const authorize = () => authorizeTool(ctx.shellRuntime, exec, delivery.tool)
  let dynamic = dynamics.result
  const tableRefs: RoofWarningResult['tables'] = []
  const artifacts: Artifact[] = []

  async function saveTable(table: Table, source: Record<string, unknown>) {
    await authorize()
    return ctx.analysis.artifacts.save(task.session, table.title, {
      columns: table.columns, rows: (async function* () { yield* table.rows })(),
    }, {
      kind: 'water-hazard-assessment', tool: delivery.tool, task: task.task, run: task.run,
      call: callId, lineageVersion: 1, complete: table.complete ?? null, ...source,
    }, signal) as Promise<Artifact>
  }

  function recordTable(table: Table, artifact: Artifact) {
    tableRefs.push({ title: table.title, artifact_id: artifact.id, row_count: artifact.row_count, complete: table.complete ?? null })
    artifacts.push(artifact)
  }

  const localSource = { system: 'local-csv', files: statics.sources, sourceTools: [delivery.tool], workface }
  for (const table of statics.tables) {
    if (table.columns.length) recordTable(table, await saveTable(table, localSource))
  }
  if (dynamics.data && dynamic.tables.length) {
    const dynamicData = dynamics.data
    try {
      const saved = []
      for (const table of dynamic.tables) {
        await dynamicData.authorize()
        saved.push({ table, artifact: await saveTable(table, dynamicData.source(dynamic.period)) })
      }
      await dynamicData.authorize()
      for (const { table, artifact } of saved) recordTable(table, artifact)
    } catch {
      signal.throwIfAborted()
      dynamic = { stage: { stage: '动态指标', status: '失败', reason: '动态结果保存失败或来源授权不可用' }, tables: [], ratedCount: 0 }
    }
  }

  const stages = [statics.stage, dynamic.stage, overall]
  const statusTable: Table = {
    title: '分析阶段状态', columns: ['阶段', '状态', '原因'],
    rows: stages.map(({ stage, status, reason }) => ({ 阶段: stage, 状态: status, 原因: reason })),
  }
  // 状态表只记录各阶段可交付状态，来源数据各自保留在静态与动态制品中。
  recordTable(statusTable, await saveTable(statusTable, { system: 'water-hazard-assessment', sourceTools: [delivery.tool], workface }))
  const { roofMaps, presentation_warnings } = await deliverRoofMaps(statics.mapData, {
    owner, authorize, pending: () => ctx.coalWaterHazard.roofMaps,
  }, signal)
  const title = `${workface}工作面顶板水害预警分析`
  const value: RoofWarningResult = {
    title,
    answer: buildRoofAnswer(title, statics, dynamic, overall),
    summaryTables: [...dynamic.tables, ...statics.summaries].map(summarizeTable),
    ...(dynamic.period ? { period: dynamic.period } : {}),
    session: task.session, callId, tables: tableRefs,
    downloads: artifacts.map(({ id, session, purpose, row_count, created_at, expires_at }) =>
      ({ id, session, purpose, row_count, created_at, expires_at })),
    datasets: [], reports: [], presentation_warnings, ...(roofMaps ? { roofMaps } : {}),
  }
  await authorize()
  await ctx.analysis.taskResults.save({
    ...task, call: callId, seq: exec.agent.session.seq, tool: delivery.tool,
    value, meta: delivery.presentationMeta(value),
  }, signal)
  return value
}

function buildRoofAnswer(
  title: string, statics: StaticStageResult, dynamic: DynamicStageResult, overall: Stage,
): string {
  const { period, ratedCount } = dynamic
  const maps = statics.mapData?.maps.map(({ title, method }) => `${title}（${method}）`).join('、')
  return [
    `# ${title}`,
    '## 1. 顶板水害静态分区图',
    `${inlineText(statics.stage.reason)}。${maps ? `已交付${maps}及计算明细。` : ''}静态分级和几何判定用于试算，正式应用须经专业核定。`,
    '## 2. 动态监测指标',
    `${period ? `红柳煤矿全矿动态监测周期为${period.start}至${period.end}（北京时间）。` : ''}动态监测${dynamic.stage.status}。${inlineText(dynamic.stage.reason)}。` +
      (dynamic.tables.length ? `有${ratedCount}个测点取得单项等级，最低等级、候选等级和缺项见监测动态指标状态表及逐日明细。` : ''),
    '## 3. 综合预警',
    `综合预警${overall.status}。${inlineText(overall.reason)}。`,
  ].join('\n\n')
}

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
