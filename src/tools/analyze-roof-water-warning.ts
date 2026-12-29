import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import type { Execution, ToolCapability } from '../../../../shared/plugin-contract.ts'
import { authorizeTool } from '../../../../shared/runtime/authorization.ts'
import { saveToolResultOnce } from '../../../../shared/runtime/tools.ts'
import {
  ASSESSMENT_TOOL_NAME, WORKFACE_CODE_PATTERN, WARNING_NAMES, ASSESSMENT_SCORE_NAMES, WATER_SOURCE_FORMULA,
  type RoofWarningArgs, type RoofWarningResult, type ComprehensiveResult,
} from '../contracts.ts'
import type { RoofWarningSettings } from '../services/roof-water-warning/mine-data.ts'
import { analyzeRoofWaterWarning } from '../services/roof-water-warning/index.ts'
import { createMonitoringAccess } from '../services/roof-water-warning/dynamic-assessment.ts'
import { distanceWarningGrade } from '../services/roof-water-warning/comprehensive-assessment.ts'

const ASSESSMENT_CAPABILITY = {
  id: 'coal.water-hazard-assessment.analyze_roof_water_warning',
  name: ASSESSMENT_TOOL_NAME,
  title: '顶板水害研判',
  description: '对本矿一个登记工作面开展顶板水害研判。默认完整评估，交付静态、动态及综合预警结论。支持仅静态或仅动态。',
  inputSchema: {
    type: 'object' as const,
    properties: {
      workface: { type: 'string' as const, description: '工作面编号，例如 I040206。' },
      mine: { type: 'string' as const, description: '仅在用户指定矿井时提供正式名称、矿井 ID 或平台单位 ID，用于核对部署。' },
      scope: { type: 'string' as const, enum: ['full', 'static', 'dynamic'], description: '默认 full 完整评估。static 仅静态，dynamic 仅动态。' },
      assessment_time: { type: 'string' as const, description: '北京时间 YYYY-MM-DD HH:mm:ss 或 YYYY-MM-DD。省略时取本次开始时刻。' },
    },
    required: ['workface'],
    additionalProperties: false,
  },
} satisfies ToolCapability

function presentationMeta(_: unknown, { session, roofMaps, receipt }: RoofWarningResult) {
  return {
    ...(roofMaps ? { coalWaterHazard: { session, roofMaps } } : {}),
    ...(receipt ? { waterWorkspace: receipt } : {}),
  }
}

export const roofWaterWarningTool = {
  capability: ASSESSMENT_CAPABILITY,
  async execute(ctx: any, settings: RoofWarningSettings, args: RoofWarningArgs, exec: Execution): Promise<RoofWarningResult> {
    const startedAt = Date.now()
    const { signal } = exec
    const owner = await authorizeTool(ctx.shellRuntime, exec, ASSESSMENT_TOOL_NAME)
    const { session, run, task } = ctx.analysis.taskIdentity(exec.agent)
    if (owner.appId !== settings.appId || session !== owner.sessionId) throw new Error('水害工具应用或根会话不匹配')

    const { assessment, maps, blockedReason } = await analyzeRoofWaterWarning(
      settings, args, startedAt, signal, () => createMonitoringAccess(ctx, exec, ASSESSMENT_TOOL_NAME),
    )
    await authorizeTool(ctx.shellRuntime, exec, ASSESSMENT_TOOL_NAME)
    signal.throwIfAborted()
    const result: RoofWarningResult = { ...assessment, session, answer: '' }
    if (maps) {
      try {
        result.roofMaps = ctx.coalWaterHazard.roofMaps.publish(owner, maps)
      } catch {
        result.mapWarning = '静态图件交付失败，表中保留计算结果。'
      }
    }
    result.answer = blockedReason
      ? `**无法评估**　${blockedReason}缺项不代表无风险。`
      : renderAssessmentMarkdown(result)

    // 当前根会话的完整研判可在页面复读。页面快照独立保存图件。
    if (!blockedReason && result.scope === 'full' && args.assessment_time === undefined &&
        task === session && ctx.coalWaterHazard.snapshots) {
      const { roofMaps: _chatTicket, ...pageResult } = result
      result.receipt = ctx.coalWaterHazard.snapshots.publish(owner, run, {
        job: { mode: 'assessment', workface: result.workface }, result: pageResult, maps,
      })
    }
    await saveToolResultOnce(ctx.analysis, { ...exec, name: ASSESSMENT_TOOL_NAME }, result, presentationMeta(args, result))
    return result
  },
  // 固定版本限制注册 schema 的关键字，声明保留完整参数约束供模型读取。
  validate(args: any): RoofWarningArgs {
    const errors = validateJsonSchemaValue(ASSESSMENT_CAPABILITY.inputSchema, args)
    if (errors.length) throw new Error('工具参数无效：' + errors.join('，'))
    const workface = args.workface.trim()
    if (!WORKFACE_CODE_PATTERN.test(workface)) throw new Error('请输入合法工作面编号')
    if (args.mine !== undefined && !args.mine.trim()) throw new Error('矿井不能为空')
    if (args.assessment_time !== undefined && !/^\d{4}-\d{2}-\d{2}( \d{2}:\d{2}:\d{2})?$/.test(args.assessment_time)) {
      throw new Error('研判时间应为北京时间 YYYY-MM-DD 或 YYYY-MM-DD HH:mm:ss')
    }
    return { ...args, workface: workface.toUpperCase() }
  },
  render(_: unknown, value: RoofWarningResult) {
    return [{ type: 'text', text: value.answer }]
  },
  presentationMeta,
}

// 聊天正文使用本次结构化研判结果。

const indicatorNames = { richness: '富水性 · 单位涌水量', channel: '导水通道 · 保护层余量', hazard: '静态危险性指数' }
const labels = { full: '完整评估', static: '仅静态评估', dynamic: '仅动态评估' }
const clean = (text: string) => text.replace(/[\r\n|]/g, ' ').replace(/([\\*_[\]<>`])/g, '\\$1')
const percent = (fraction: number) => (fraction * 100).toFixed(2) + '%'

function renderAssessmentMarkdown(result: RoofWarningResult) {
  const { workface, scope, status, assessmentTime, dynamic } = result
  const lines = [`## ${clean(result.mineName ?? '')} · ${clean(workface)} 工作面顶板水害研判`,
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
    lines.push('', `最近积水区 ${clean(id)}，距工作面设计范围 ${distanceM.toFixed(2)} m，${WARNING_NAMES[distanceWarningGrade(distanceM)]}。`)
  }
  if (dynamic) {
    lines.push('', '### 动态评估', '')
    if (!dynamic.some(item => item.value !== undefined)) lines.push('动态指标均无法评估。', '')
    lines.push('| 指标 | 测点 | 代表值 | 判定 | 统计依据及缺项 |', '|---|---|---:|---|---|')
    for (const item of dynamic) {
      const value = item.value === undefined ? '—' : `${Number(item.value.toFixed(6))} ${item.unit}`
      const grade = item.grade !== undefined ? WARNING_NAMES[item.grade] :
        item.rainBand ? WARNING_NAMES[item.rainBand] + '雨量条件' : item.rainBand === 0 ? '未达雨量阈值' : '—'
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
    const status = monitoring.grade !== undefined ? WARNING_NAMES[monitoring.grade] :
      monitoring.minimum ? '未确定，至少' + WARNING_NAMES[monitoring.minimum] : '未确定'
    lines.push('监测复合预警 ' + status + '。', '')
    if (result.method === 'matrix') {
      lines.push(`**${WARNING_NAMES[result.grade]}预警 · 乘积矩阵**`,
        `水源危险性指数 S1 = ${result.waterSourceIndex.toFixed(3)}，对应 ${result.waterSourceLevel} 级。通道为 ${result.channelLevel} 级，乘积 ${result.risk} 分。`,
        '', WATER_SOURCE_FORMULA,
        '', '| 评分项 | 分项等级 | 评分 | 用途 |', '|---|---|---:|---|')
      for (const { id, grade, score, role } of result.scores) {
        const gradeText = id === 'C1' || id === 'C3' || id === 'C6' ? grade + ' 级' : WARNING_NAMES[grade]
        lines.push(`| ${id} ${ASSESSMENT_SCORE_NAMES[id]} | ${gradeText} | ${score} | ${role} |`)
      }
    } else lines.push('**综合等级无法确定。**')
    if (result.uncheckedRules.length) lines.push('', `因缺项未能完整核查 ${result.uncheckedRules.join('、')}。`)
  }
  if (result.missing.length) lines.push('', '综合评估缺项', '', ...result.missing.map(m => '- ' + clean(m)))
}
