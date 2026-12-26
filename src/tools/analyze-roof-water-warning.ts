import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import type { Execution, ToolCapability } from '../../../../shared/plugin-contract.ts'
import {
  analyzeRoofWaterWarning, type RoofWarningArgs, type RoofWarningResult, type RoofWarningSettings,
} from '../services/roof-water-warning/index.ts'
import { WORKFACE_CODE_PATTERN } from '../services/roof-water-warning/config.ts'

const capability = {
  id: 'coal.water-hazard-assessment.analyze_roof_water_warning',
  name: 'analyze_roof_water_warning',
  title: '顶板水害预警分析',
  description:
    '按矿井和工作面分析静态分区以及配置的动态测点。工作面跨矿重名时必须指定矿井。工作面缺少评估资料或配置时返回总体说明与具体缺数原因。',
  inputSchema: {
    type: 'object' as const,
    properties: {
      mine: {
        type: 'string' as const,
        minLength: 1,
        description: '矿井 ID（平台 UnitId 或目录 ID）、名称或别名；只有工作面能唯一定位时才可省略。',
      },
      workface: {
        type: 'string' as const,
        pattern: WORKFACE_CODE_PATTERN.source,
        description: '采煤工作面编号（字母或数字，可含连字符或下划线），例如 I040206；不要传带“工作面”等汉字的全称。',
      },
      static_only: { type: 'boolean' as const, description: '仅执行本地 CSV 静态试算。' },
      start_time: {
        type: 'string' as const,
        description:
          '开始日期 YYYY-MM-DD，与 end_time 成对提供，含首尾。两项省略时评估北京时间当天。',
      },
      end_time: {
        type: 'string' as const,
        description: '结束日期 YYYY-MM-DD，与 start_time 成对提供。',
      },
    },
    required: ['workface'],
    additionalProperties: false,
  },
} satisfies ToolCapability

function presentationMeta(_: unknown, { session, roofMaps, reports, downloads }: RoofWarningResult) {
  return {
    ...(roofMaps ? { coalWaterHazard: { session, roofMaps } } : {}),
    analysisReports: reports,
    analysisDownloads: downloads,
  }
}

export const roofWaterWarningTool = {
  capability,
  execute(ctx: any, config: RoofWarningSettings, args: RoofWarningArgs, exec: Execution) {
    return analyzeRoofWaterWarning(ctx, config, args, exec, {
      tool: capability.name,
      presentationMeta: value => presentationMeta(args, value),
    })
  },
  // 固定版本限制注册 schema 的关键字，声明保留完整参数约束供模型读取。
  validate(args: any) {
    const errors = validateJsonSchemaValue(capability.inputSchema, args)
    if (errors.length) throw new Error('工具参数无效：' + errors.join('; '))
    if (!WORKFACE_CODE_PATTERN.test(args.workface)) {
      throw new Error('工具参数无效：请输入工作面编号')
    }
    if (args.mine !== undefined && !args.mine.trim()) {
      throw new Error('工具参数无效：矿井不能为空')
    }
    return args
  },
  render(_: unknown, value: RoofWarningResult) {
    // 只把业务交付所需字段发给模型；内部目录 ID、callId 等留在任务结果内部，不进入对话上下文。
    const summary: Record<string, unknown> = {
      available: value.available, workface: value.workface, tables: value.tables,
    }
    if (value.explanation) summary.explanation = value.explanation
    if (value.summaryTables.length) summary.summaryTables = value.summaryTables
    if (value.period) summary.period = value.period
    if (value.presentation_warnings.length) summary.presentation_warnings = value.presentation_warnings
    return [{ type: 'text', text: value.answer }, { type: 'text', text: JSON.stringify(summary) }]
  },
  presentationMeta,
}
