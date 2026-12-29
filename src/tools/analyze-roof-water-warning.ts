import { assessName } from '../services/workspace/contracts.ts'
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import type { Execution, ToolCapability } from '../../../../shared/plugin-contract.ts'
import {
  analyzeRoofWaterWarning, type RoofWarningArgs, type RoofWarningResult, type RoofWarningSettings,
} from '../services/roof-water-warning/index.ts'
import { WORKFACE_CODE_PATTERN } from '../services/roof-water-warning/config.ts'

const capability = {
  id: 'coal.water-hazard-assessment.analyze_roof_water_warning',
  name: assessName,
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
  capability,
  execute(ctx: any, config: RoofWarningSettings, args: RoofWarningArgs, exec: Execution) {
    return analyzeRoofWaterWarning(ctx, config, args, exec, {
      tool: capability.name,
      presentationMeta: value => presentationMeta(args, value),
    })
  },
  // 固定版本限制注册 schema 的关键字，声明保留完整参数约束供模型读取。
  validate(args: any): RoofWarningArgs {
    const errors = validateJsonSchemaValue(capability.inputSchema, args)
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
