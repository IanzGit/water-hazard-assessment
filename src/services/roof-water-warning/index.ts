import type { Receipt } from '../workspace/contracts.ts'
import { isAbsolute, join } from 'node:path'
import type { Execution } from '../../../../../shared/plugin-contract.ts'
import { authorizeTool } from '../../../../../shared/runtime/authorization.ts'
import { saveToolResultOnce } from '../../../../../shared/runtime/tools.ts'
import { DEPLOYED_STATIC_CSV_DIR, DEPLOYED_MINE_CATALOG_FILE, MINE_ID_PATTERN, type RoofMapsDto } from './config.ts'
import { loadMineCatalog, findAssessmentTarget } from './mine-catalog.ts'
import {
  analyzeStaticWaterHazard, loadAssessmentSpatialData, measureWaterloggedDistance, selectNearestBorehole,
  type StaticResult, type WaterloggedDistance,
} from './static-assessment.ts'
import {
  assessComprehensive, distanceWarningGrade, scoreNames, waterSourceFormula, type ComprehensiveResult,
} from './comprehensive-assessment.ts'
import {
  analyzeDynamicWarnings, createMonitoringAccess, formatPlatformCalendarTime, resolveAssessmentTime,
  unavailableMonitoring, warningNames, type DynamicIndicator,
} from './dynamic-assessment.ts'

export type RoofWarningSettings = {
  appId: string; pluginRoot: string; staticDataDir?: string; mineCatalogFile?: string; allowedMineIds?: readonly string[]
}
export type RoofWarningArgs = {
  workface: string; mine?: string; scope?: 'full' | 'static' | 'dynamic'; assessment_time?: string
}

export type RoofWarningResult = {
  session: string
  workface: string
  scope: NonNullable<RoofWarningArgs['scope']>
  mineId?: string
  mineName?: string
  catalogRevision?: string
  assessmentTime?: string
  status: '完成' | '部分完成' | '无法评估'
  answer: string
  static?: Omit<StaticResult, 'mapData'>
  dynamic?: DynamicIndicator[]
  distance?: WaterloggedDistance
  comprehensive?: ComprehensiveResult
  spatialSources?: StaticResult['sources']
  monitoringSource?: ReturnType<ReturnType<typeof createMonitoringAccess>['buildSource']>
  receipt?: Receipt
  roofMaps?: string
  mapWarning?: string
}

export async function analyzeRoofWaterWarning(
  ctx: any, config: RoofWarningSettings, args: RoofWarningArgs, exec: Execution,
  delivery: { tool: string; presentationMeta(value: RoofWarningResult): unknown },
): Promise<RoofWarningResult> {
  const startedAt = Date.now()
  const { signal } = exec
  const authorize = () => authorizeTool(ctx.shellRuntime, exec, delivery.tool)
  const owner = await authorize()
  const { session, run, task } = ctx.analysis.taskIdentity(exec.agent)
  if (owner.appId !== config.appId || session !== owner.sessionId) throw new Error('水害工具应用或根会话不匹配')
  const { scope = 'full' } = args
  const { workface } = args
  const time = scope === 'static' ? undefined : resolveAssessmentTime(args.assessment_time, startedAt)
  const result: RoofWarningResult = { session, workface, scope, status: '无法评估', answer: '' }
  if (time !== undefined) result.assessmentTime = formatPlatformCalendarTime(time)

  async function deliver(message?: string, maps?: RoofMapsDto) {
    await authorize()
    signal.throwIfAborted()
    result.answer = message ? `**无法评估**　${message}缺项不代表无风险。` : buildAnswer(result)
    // 页面复读与聊天的一次性取图隔离。历史复盘和子任务不作为当前页面的回执。
    if (!message && scope === 'full' && args.assessment_time === undefined &&
        task === session && ctx.coalWaterHazard.snapshots) {
      const { roofMaps: _chat, ...view } = result
      result.receipt = ctx.coalWaterHazard.snapshots.publish(owner, run, {
        job: { mode: 'assessment', workface }, result: view, maps,
      })
    }
    await saveToolResultOnce(ctx.analysis, { ...exec, name: delivery.tool }, result, delivery.presentationMeta(result))
    return result
  }

  const file = config.mineCatalogFile ?? join(config.pluginRoot, DEPLOYED_MINE_CATALOG_FILE)
  if (!isAbsolute(file)) throw new Error('矿井配置须使用绝对路径')
  if (config.allowedMineIds !== undefined && (!Array.isArray(config.allowedMineIds) ||
      config.allowedMineIds.some(id => typeof id !== 'string' || !MINE_ID_PATTERN.test(id)))) throw new Error('矿井部署范围无效')
  const mine = await loadMineCatalog(file, signal).catch(() => {
    signal.throwIfAborted()
    return undefined
  })
  if (!mine) return deliver('无法读取本矿配置，请检查配置文件与工作面登记。')
  const target = findAssessmentTarget(mine, workface, args.mine, config.allowedMineIds)
  if (target.error) return deliver(target.error)
  result.mineId = mine.mineId
  result.mineName = mine.name
  result.catalogRevision = mine.revision
  const directory = config.staticDataDir ?? join(config.pluginRoot, DEPLOYED_STATIC_CSV_DIR)
  if (!isAbsolute(directory)) throw new Error('静态资料目录须使用绝对路径')
  const spatial = await loadAssessmentSpatialData(mine, workface, directory, signal)
  if (scope === 'dynamic') result.spatialSources = spatial.sources

  const runStatic = async () => {
    if (scope === 'dynamic') return
    const { mapData, ...assessment } = await analyzeStaticWaterHazard(mine, workface, directory, signal, spatial)
    result.static = assessment
    return mapData
  }
  const runDynamic = async () => {
    if (time === undefined) return
    const borehole = await selectNearestBorehole(mine, spatial)
    try {
      const access = createMonitoringAccess(ctx, exec, delivery.tool)
      const currentAssessment = time === resolveAssessmentTime(undefined, startedAt)
      result.dynamic = await analyzeDynamicWarnings(access.read, mine, borehole, time, signal, currentAssessment)
      return { access, borehole }
    } catch {
      signal.throwIfAborted()
      result.dynamic = unavailableMonitoring(mine, borehole, '动态数据服务不可用')
    }
  }

  const [maps, monitoring, distance] = await Promise.all([
    runStatic(), runDynamic(), scope === 'full' ? measureWaterloggedDistance(mine, spatial) : undefined,
  ])
  if (maps) {
    await authorize()
    signal.throwIfAborted()
    try {
      result.roofMaps = ctx.coalWaterHazard.roofMaps.publish(owner, maps)
    } catch {
      result.mapWarning = '静态图件交付失败，表中保留计算结果。'
    }
  }
  if (monitoring) {
    try {
      await monitoring.access.authorizeSources()
      result.monitoringSource = monitoring.access.buildSource()
    } catch {
      signal.throwIfAborted()
      result.dynamic = unavailableMonitoring(mine, monitoring.borehole, '动态来源未获授权')
    }
  }
  if (distance) {
    result.distance = distance
    const [richness, channel, hazard] = result.static!.indicators
    const monitorInput = (metric: DynamicIndicator['metric']) => {
      const item = result.dynamic!.find(i => i.metric === metric)!
      return { grade: item.grade, value: item.value, reason: item.evidence }
    }
    result.comprehensive = assessComprehensive({
      C1: richness, C3: hazard, C4: monitorInput('borehole'),
      C5: distance.value ? { grade: distanceWarningGrade(distance.value.distanceM) } : { reason: distance.reason },
      C6: channel, inflow: monitorInput('inflow'),
    })
  }
  const completed = [
    ...(result.static?.indicators.map(item => item.value !== undefined) ?? []),
    ...(result.dynamic?.map(item => item.value !== undefined) ?? []),
    ...(result.comprehensive ? [Boolean(result.distance?.value), result.comprehensive.method !== 'unavailable'] : []),
  ]
  result.status = !completed.some(Boolean) ? '无法评估' : completed.every(Boolean) ? '完成' : '部分完成'
  return deliver(undefined, maps)
}

const indicatorNames = { richness: '富水性 · 单位涌水量', channel: '导水通道 · 保护层余量', hazard: '静态危险性指数' }
const labels = { full: '完整评估', static: '仅静态评估', dynamic: '仅动态评估' }
const clean = (text: string) => text.replace(/[\r\n|]/g, ' ').replace(/([\\*_[\]<>`])/g, '\\$1')
const percent = (fraction: number) => (fraction * 100).toFixed(2) + '%'

function buildAnswer(result: RoofWarningResult) {
  const { workface, scope, status, assessmentTime, dynamic } = result
  const lines = [`## ${clean(result.mineName!)} · ${clean(workface)} 工作面顶板水害研判`,
    '', `**${labels[scope]} · ${status}**` + (assessmentTime ? `　研判时刻 ${assessmentTime}（北京时间）` : '')]
  if (status !== '完成') lines.push('', '缺项不代表无风险。')
  if (result.comprehensive) appendComprehensive(lines, result.comprehensive)
  if (result.static) {
    const { indicators, areaM2, basis } = result.static
    lines.push('', '### 静态试算', '', '采用当前本矿边界、钻孔和煤厚资料。参考间距、保护层系数及分级判据待专业核定，试算等级不能证明现场实际导通。',
      '', '| 工作面指标 | 面积加权均值 | 等级 | 有效覆盖率 | 说明 |', '|---|---:|---|---:|---|')
    for (const item of indicators) {
      const mean = item.value === undefined ? '—' : `${item.value.toFixed(item.kind === 'richness' ? 6 : 4)} ${item.unit}`
      const grade = item.grade ? `${item.grade} 级 · ${item.levels[item.grade - 1]}` : '—'
      lines.push(`| ${indicatorNames[item.kind]} | ${mean} | ${grade} | ${areaM2 ? percent(item.coverage) : '—'} | ${clean(item.reason ?? '')} |`)
    }
    if (areaM2) {
      lines.push('', `工作面总面积 ${areaM2.toFixed(2)} m²，以下各格为面积（m²）及占工作面比例。`,
        '', '| 分区 | 1 级 | 2 级 | 3 级 | 4 级 | 5 级 | 未分级 |', '|---|---:|---:|---:|---:|---:|---:|')
      for (const item of indicators) {
        const areas = [...item.areaByGradeM2, item.missingAreaM2]
        lines.push(`| ${item.title} | ${areas.map(a => a.toFixed(2) + '（' + percent(a / areaM2) + '）').join(' | ')} |`)
      }
    }
    for (const description of basis) lines.push('', clean(description))
    if (result.mapWarning) lines.push('', result.mapWarning)
  }
  if (result.distance?.value) {
    const { id, distanceM } = result.distance.value
    lines.push('', `最近积水区 ${clean(id)}，距工作面设计范围 ${distanceM.toFixed(2)} m，${warningNames[distanceWarningGrade(distanceM)]}。`)
  }
  if (dynamic) {
    lines.push('', '### 动态评估', '')
    if (!dynamic.some(item => item.value !== undefined)) lines.push('动态指标均无法评估。', '')
    lines.push('| 指标 | 测点 | 代表值 | 判定 | 统计依据及缺项 |', '|---|---|---:|---|---|')
    for (const item of dynamic) {
      const value = item.value === undefined ? '—' : `${Number(item.value.toFixed(6))} ${item.unit}`
      const grade = item.grade !== undefined ? warningNames[item.grade] :
        item.rainBand ? warningNames[item.rainBand] + '雨量条件' : item.rainBand === 0 ? '未达雨量阈值' : '—'
      lines.push(`| ${clean(item.title)} | ${clean(item.pointName || '—')} | ${value} | ${grade} | ${clean(item.evidence)} |`)
    }
    lines.push('', '长观孔采用矿井暂行判据，正降幅表示水位下降。')
  }
  return lines.join('\n')
}

function appendComprehensive(lines: string[], result: ComprehensiveResult) {
  lines.push('', '### 工作面综合预警', '')
  if (result.method === 'emergency') {
    lines.push(`**红色预警 · ${result.rule}**`, clean(result.evidence) + '。已满足紧急规则，跳过乘积矩阵。')
  } else {
    const { monitoring } = result
    const status = monitoring.grade !== undefined ? warningNames[monitoring.grade] :
      monitoring.minimum ? '未确定，至少' + warningNames[monitoring.minimum] : '未确定'
    lines.push('监测复合预警 ' + status + '。', '')
    if (result.method === 'matrix') {
      lines.push(`**${warningNames[result.grade]}预警 · 乘积矩阵**`,
        `水源危险性指数 S1 = ${result.waterSourceIndex.toFixed(3)}，对应 ${result.waterSourceLevel} 级。通道为 ${result.channelLevel} 级，乘积 ${result.risk} 分。`,
        '', waterSourceFormula,
        '', '| 评分项 | 分项等级 | 评分 | 用途 |', '|---|---|---:|---|')
      for (const { id, grade, score, role } of result.scores) {
        const gradeText = id === 'C1' || id === 'C3' || id === 'C6' ? grade + ' 级' : warningNames[grade]
        lines.push(`| ${id} ${scoreNames[id]} | ${gradeText} | ${score} | ${role} |`)
      }
    } else lines.push('**综合等级无法确定。**')
    if (result.uncheckedRules.length) lines.push('', `因缺项未能完整核查 ${result.uncheckedRules.join('、')}。`)
  }
  if (result.missing.length) lines.push('', '综合评估缺项', '', ...result.missing.map(m => '- ' + clean(m)))
}
