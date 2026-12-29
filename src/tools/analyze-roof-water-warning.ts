import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import type { Execution, ToolCapability } from '../../../../shared/plugin-contract.ts'
import { authorizeTool } from '../../../../shared/runtime/authorization.ts'
import { saveToolResultOnce } from '../../../../shared/runtime/tools.ts'
import {
  ASSESSMENT_TOOL_NAME, WORKFACE_CODE_PATTERN, WARNING_NAMES, ASSESSMENT_SCORE_NAMES, MATRIX_SCORE_IDS, WATER_SOURCE_FORMULA, STATIC_ZONE_DEFINITIONS, GEOLOGY_TOOL_NAME,
  type RoofWarningArgs, type RoofWaterAssessmentResult, type RoofWarningToolResult, type ComprehensiveAssessmentResult,
} from '../contracts.ts'
import type { RoofWarningSettings } from '../services/roof-water-warning/mine-data.ts'
import { analyzeRoofWaterWarning } from '../services/roof-water-warning/index.ts'
import { createMonitoringAccess } from '../services/roof-water-warning/dynamic-assessment.ts'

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

function presentationMeta(_: unknown, { session, roofMaps, receipt }: RoofWarningToolResult) {
  return {
    ...(roofMaps ? { coalWaterHazard: { session, roofMaps } } : {}), // 聊天图件事件携带根会话与一次性票据。
    ...(receipt ? { waterWorkspace: receipt } : {}), // 工作台按任务回执读取对应快照。
  }
}

export const roofWaterWarningTool = {
  capability: ASSESSMENT_CAPABILITY,
  async execute(ctx: any, settings: RoofWarningSettings, args: RoofWarningArgs, exec: Execution): Promise<RoofWarningToolResult> {
    const startedAt = Date.now()
    const { signal } = exec
    const owner = await authorizeTool(ctx.shellRuntime, exec, ASSESSMENT_TOOL_NAME)
    const { session, run, task } = ctx.analysis.taskIdentity(exec.agent)
    if (owner.appId !== settings.appId || session !== owner.sessionId) throw new Error('水害工具应用或根会话不匹配')

    const { assessment, mapData } = await analyzeRoofWaterWarning(
      settings, args, startedAt, signal, () => createMonitoringAccess(ctx, exec, ASSESSMENT_TOOL_NAME),
    )
    await authorizeTool(ctx.shellRuntime, exec, ASSESSMENT_TOOL_NAME)
    if (assessment.sources.monitoringSources) await authorizeTool(ctx.shellRuntime, exec, GEOLOGY_TOOL_NAME)
    signal.throwIfAborted()
    const assessmentMarkdown = renderAssessmentMarkdown(assessment)
    let chatMapTicket: string | null = null
    let mapDeliveryWarning: string | null = null
    if (mapData) {
      try {
        chatMapTicket = ctx.coalWaterHazard.roofMaps.publish(owner, mapData)
      } catch {
        mapDeliveryWarning = '静态图件交付失败，表中保留计算结果。'
      }
    }

    // 当前根会话的完整研判可在页面复读。页面快照独立保存图件。
    const workspaceReceipt = !assessment.unavailableReason && assessment.assessmentScope === 'full' &&
      args.assessment_time === undefined && task === session && ctx.coalWaterHazard.snapshots
      ? ctx.coalWaterHazard.snapshots.publish(owner, run, {
        job: { mode: 'assessment', workface: assessment.workfaceCode }, // 工作台匹配回执所需的研判请求。
        session, // 快照归属的根会话。
        assessment, // 同一次计算产出的完整业务结果。
        maps: mapData, // 供页面独立读取、导出或打印的静态图件。
      })
      : null

    const toolResult: RoofWarningToolResult = {
      assessment, // 本次结构化研判结果，供任务记录与业务消费。
      answer: mapDeliveryWarning ? assessmentMarkdown + '\n\n' + mapDeliveryWarning : assessmentMarkdown, // 直接渲染到聊天的 Markdown。
      session, // 根会话标识，用于绑定聊天图件。
      roofMaps: chatMapTicket, // 聊天一次性领图票据，未发布时为空。
      mapWarning: mapDeliveryWarning, // 聊天图件发布失败时的提示。
      receipt: workspaceReceipt, // 工作台的研判快照回执，未发布快照时为空。
    }
    const presentationMetadata = presentationMeta(args, toolResult)
    await saveToolResultOnce(ctx.analysis, { ...exec, name: ASSESSMENT_TOOL_NAME }, toolResult, presentationMetadata)
    // DSH 任务保存与工具响应共用上面逐项定义的交付对象。
    return toolResult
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
    return {
      ...args, // 已通过工具入参模式校验的矿井、范围及研判时刻。
      workface: workface.toUpperCase(), // 去除首尾空格并统一大写的工作面编号。
    }
  },
  render(_: unknown, value: RoofWarningToolResult) {
    return [{
      type: 'text', // DSH 的文本结果块。
      text: value.answer, // 本次研判结果生成的 Markdown 正文。
    }]
  },
  presentationMeta,
}

// 聊天正文使用本次结构化研判结果。

const labels = { full: '完整评估', static: '仅静态评估', dynamic: '仅动态评估' }
const clean = (text: string) => text.replace(/[\r\n|]/g, ' ').replace(/([\\*_[\]<>`])/g, '\\$1')
const percent = (fraction: number) => (fraction * 100).toFixed(2) + '%'

function renderAssessmentMarkdown(assessment: RoofWaterAssessmentResult): string {
  const { workfaceCode, assessmentScope, assessmentStatus, assessmentTime, staticAssessment, dynamicAssessment,
    comprehensiveAssessment, waterloggedAreaAssessment, unavailableReason } = assessment
  if (unavailableReason) return `**无法评估**　${clean(unavailableReason)}缺项不代表无风险。`
  const lines = [`## ${clean(assessment.mineName ?? '')} · ${clean(workfaceCode)} 工作面顶板水害研判`,
    '', `**${labels[assessmentScope]} · ${assessmentStatus}**` + (assessmentTime ? `　研判时刻 ${assessmentTime}（北京时间）` : '')]
  if (assessmentStatus !== '完成') lines.push('', '缺项不代表无风险。')
  if (comprehensiveAssessment) appendComprehensive(lines, comprehensiveAssessment)
  if (staticAssessment) {
    const { partitionResults: { waterRichness, waterConductingChannel, staticHazard }, workfaceAreaM2, descriptions } = staticAssessment
    const rows = [
      { definition: STATIC_ZONE_DEFINITIONS.richness, title: '富水性 · 单位涌水量', mean: waterRichness.specificCapacity, precision: 6, partition: waterRichness },
      { definition: STATIC_ZONE_DEFINITIONS.channel, title: '导水通道 · 保护层余量', mean: waterConductingChannel.protectionMarginM, precision: 4, partition: waterConductingChannel },
      { definition: STATIC_ZONE_DEFINITIONS.hazard, title: '静态危险性指数', mean: staticHazard.hazardIndex, precision: 4, partition: staticHazard },
    ]
    lines.push('', '### 静态试算', '', '采用当前本矿边界、钻孔和煤厚资料。参考间距、保护层系数及分级判据待专业核定，试算等级不能证明现场实际导通。',
      '', '| 工作面指标 | 面积加权均值 | 等级 | 说明 |', '|---|---:|---|---|')
    for (const { definition, title, mean, precision, partition } of rows) {
      const representativeValue = mean === null ? '—' : `${mean.toFixed(precision)} ${definition.unit}`.trimEnd()
      const grade = partition.grade === null ? '—' : `${partition.grade} 级 · ${definition.levels[partition.grade - 1]}`
      lines.push(`| ${title} | ${representativeValue} | ${grade} | ${clean(partition.unavailableReason ?? '')} |`)
    }
    if (workfaceAreaM2 !== null) {
      lines.push('', `工作面总面积 ${workfaceAreaM2.toFixed(2)} m²，以下各格为面积（m²）及占工作面比例。`,
        '', '| 分区 | 1 级 | 2 级 | 3 级 | 4 级 | 5 级 |', '|---|---:|---:|---:|---:|---:|')
      for (const { definition, partition } of rows) {
        const areas = partition.areaByGradeM2?.map(area => area.toFixed(2) + '（' + percent(area / workfaceAreaM2) + '）')
        lines.push(`| ${definition.title} | ${areas?.join(' | ') ?? '— | — | — | — | —'} |`)
      }
    }
    for (const description of [descriptions.waterRichness, descriptions.waterConductingChannel, descriptions.staticHazard]) {
      if (description) lines.push('', clean(description))
    }
  }
  if (waterloggedAreaAssessment?.distanceM != null && waterloggedAreaAssessment.warningGrade !== null) {
    const { areaId, distanceM, warningGrade } = waterloggedAreaAssessment
    lines.push('', `最近积水区 ${clean(areaId ?? '')}，距工作面设计范围 ${distanceM.toFixed(2)} m，${WARNING_NAMES[warningGrade]}。`)
  }
  if (dynamicAssessment) {
    const { rainfall3h, rainfall6h, rainfall12h, inflow, drainage, boreholeWaterLevel } = dynamicAssessment
    const rows = [
      { title: '3 h 累计降雨量', reading: rainfall3h, amount: rainfall3h.cumulativeRainfallMm, unit: 'mm', grade: rainfallGradeText(rainfall3h.rainfallCondition) },
      { title: '6 h 累计降雨量', reading: rainfall6h, amount: rainfall6h.cumulativeRainfallMm, unit: 'mm', grade: rainfallGradeText(rainfall6h.rainfallCondition) },
      { title: '12 h 累计降雨量', reading: rainfall12h, amount: rainfall12h.cumulativeRainfallMm, unit: 'mm', grade: rainfallGradeText(rainfall12h.rainfallCondition) },
      { title: '涌水量增幅', reading: inflow, amount: inflow.increasePercent, unit: '%', grade: warningGradeText(inflow.warningGrade) },
      { title: '当日累计排水量', reading: drainage, amount: drainage.dailyDrainageM3, unit: 'm³', grade: warningGradeText(drainage.warningGrade) },
      { title: (boreholeWaterLevel.boreholeId ? boreholeWaterLevel.boreholeId + ' ' : '') + '24 h 水位降幅',
        reading: boreholeWaterLevel, amount: boreholeWaterLevel.waterLevelDropM, unit: 'm', grade: warningGradeText(boreholeWaterLevel.warningGrade) },
    ]
    lines.push('', '### 动态评估', '')
    if (rows.every(row => row.amount === null)) lines.push('动态指标均无法评估。', '')
    lines.push('| 指标 | 测点 | 代表值 | 判定 | 统计依据及缺项 |', '|---|---|---:|---|---|')
    for (const { title, reading, amount, unit, grade } of rows) {
      const representativeValue = amount === null ? '—' : `${Number(amount.toFixed(6))} ${unit}`
      const details = [reading.description, reading.unavailableReason].filter(Boolean).join('，')
      lines.push(`| ${clean(title)} | ${clean(reading.pointCode ?? '—')} | ${representativeValue} | ${grade} | ${clean(details)} |`)
    }
    lines.push('', '长观孔采用矿井暂行判据，正降幅表示水位下降。')
  }
  return lines.join('\n')
}

function rainfallGradeText(condition: number | null): string {
  return condition === null ? '—' : condition === 0 ? '未达雨量阈值' : WARNING_NAMES[condition] + '雨量条件'
}

function warningGradeText(grade: number | null): string {
  return grade === null ? '—' : WARNING_NAMES[grade]
}

function appendComprehensive(lines: string[], assessment: ComprehensiveAssessmentResult): void {
  const { emergencyRule, matrixResult, warningGrade, monitoringComposite, missingIndicators, uncheckedRules, description } = assessment
  lines.push('', '### 工作面综合预警', '')
  if (emergencyRule) {
    lines.push(`**红色预警 · ${emergencyRule.id}**`, clean(description))
  } else {
    const { warningGrade: compositeGrade, minimumWarningGrade } = monitoringComposite
    const monitoringStatus = compositeGrade !== null ? WARNING_NAMES[compositeGrade] :
      minimumWarningGrade !== null ? '未确定，至少' + WARNING_NAMES[minimumWarningGrade] : '未确定'
    lines.push('监测复合预警 ' + monitoringStatus + '。', '')
    if (matrixResult && warningGrade !== null) {
      lines.push(`**${WARNING_NAMES[warningGrade]}预警 · 乘积矩阵**`, description,
        '', WATER_SOURCE_FORMULA, '', '| 评分项 | 分项等级 | 评分 | 用途 |', '|---|---|---:|---|')
      for (const id of MATRIX_SCORE_IDS) {
        const { originalGrade, score, role } = matrixResult.scores[id]
        const gradeText = id === 'C4' || id === 'C5' ? WARNING_NAMES[originalGrade] : originalGrade + ' 级'
        lines.push(`| ${id} ${ASSESSMENT_SCORE_NAMES[id]} | ${gradeText} | ${score} | ${role} |`)
      }
    } else lines.push(`**${description}**`)
    if (uncheckedRules.length) lines.push('', `因缺项未能完整核查 ${uncheckedRules.join('、')}。`)
  }
  if (missingIndicators.length) lines.push('', '综合评估缺项', '', ...missingIndicators.map(({ id, unavailableReason }) =>
    '- ' + ASSESSMENT_SCORE_NAMES[id] + '：' + clean(unavailableReason)))
}
