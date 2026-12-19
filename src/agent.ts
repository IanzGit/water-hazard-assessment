import { registerTool } from '../../../shared/runtime/tools.ts'
import { skillDefinition, tools } from './index.ts'
import type { RoofWarningSettings } from './services/roof-water-warning/index.ts'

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
      && ctx.shellRuntime.rootOf(agent).skills?.includes(skillDefinition.name)
      && agent.ctx.tools.get(tools.analyzeRoofWaterWarning.capability.name, agent)
      ? `工作面顶板水害预警分析使用 ${skillDefinition.name}，按矿井和工作面调用；工作面不能唯一定位时先确认矿井。静态试算使用已配置的本地 CSV。全矿安全态势汇总中的水害专题按安全态势场景处理。`
      : '',
  })
}
