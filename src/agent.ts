import { registerTool } from '../../../shared/runtime/tools.ts'
import { getCurrentTime, WATER_HAZARD_GUIDE_NAME } from './contracts.ts'
import { roofWaterWarningTool } from './tools/analyze-roof-water-warning.ts'
import { monitoringTool } from './tools/water-hazard-monitoring.ts'
import type { RoofWarningSettings } from './services/roof-water-warning/mine-data.ts'

export const tools = { analyzeRoofWaterWarning: roofWaterWarningTool, monitoring: monitoringTool }

export const name = 'water-hazard-assessment-agent'
export const inject = ['analysis', 'coalWaterHazard', 'coalApplication', 'tools', 'shellRuntime', 'systemPrompt']

export function apply(ctx: any, config: RoofWarningSettings) {
  // 插件清单也公开此入口，在 DSH 调用时读取同一份工具集合。
  for (const tool of Object.values(tools)) {
    registerTool(ctx, tool.capability, (args, exec) => tool.execute(ctx, config, args, exec), tool)
  }
  ctx.systemPrompt.section({
    name: 'water-hazard-assessment:usage', order: 230, interpolate: false,
    text: ({ agent }: any) => agent?.ctx.tools.get('skill', agent)
      && ctx.shellRuntime.rootOf(agent).skills?.includes(WATER_HAZARD_GUIDE_NAME)
      && agent.ctx.tools.get(tools.analyzeRoofWaterWarning.capability.name, agent)
      ? `当前对话日期为 ${new Date(getCurrentTime()).toISOString().slice(0, 10)}。“今天”“当前”“现在”等相对日期均以当前对话日期为准。` +
        `用户指定绝对日期时严格使用该日期，未指定时同样以当前对话日期为准。` +
        `工作面顶板水害研判使用 ${WATER_HAZARD_GUIDE_NAME}，一次仅评估本矿一个已登记工作面。水害研判页面明确请求监测查询时，直接使用页面指定的只读监测工具和参数，成功后简短告知完成。完整研判按工具原文展示综合结论、分项结果和缺项。以工具判定为准，不另查接口补齐，不推荐追问。全矿安全态势汇总按安全态势场景处理。`
      : '',
  })
}
