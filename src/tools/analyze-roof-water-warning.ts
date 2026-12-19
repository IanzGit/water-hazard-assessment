import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import type { Execution, ToolCapability } from '../../../../shared/plugin-contract.ts'
import {
  analyzeRoofWaterWarning, type RoofWarningArgs, type RoofWarningResult, type RoofWarningSettings,
} from '../services/roof-water-warning/index.ts'
import { workfaceCodePattern } from '../services/roof-water-warning/config.ts'

const capability = {
  id: 'coal.water-hazard-assessment.analyze_roof_water_warning',
  name: 'analyze_roof_water_warning',
  title: '顶板水害预警分析',
  description:
    '按矿井和工作面分析静态分区以及配置的动态测点。工作面跨矿重名时必须指定矿井。',
  inputSchema: {
    type: 'object' as const,
    properties: {
      mine: {
        type: 'string' as const,
        minLength: 1,
        description: '矿井 ID、名称或别名；优先提供 ID。只有工作面能唯一定位时才可省略。',
      },
      workface: {
        type: 'string' as const,
        pattern: workfaceCodePattern.source,
        description: '采煤工作面编号，例如 I040206。',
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
    if (!workfaceCodePattern.test(args.workface)) {
      throw new Error('工具参数无效：请输入工作面编号')
    }
    if (args.mine !== undefined && !args.mine.trim()) {
      throw new Error('工具参数无效：矿井不能为空')
    }
    return args
  },
  render(_: unknown, { answer, reports, downloads, session, roofMaps, ...result }: RoofWarningResult) {
    return [{ type: 'text', text: answer }, { type: 'text', text: JSON.stringify(result) }]
  },
  presentationMeta,
}
