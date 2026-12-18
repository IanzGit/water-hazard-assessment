import { isAbsolute, join } from 'node:path'
import type { Execution } from '../../../../../shared/plugin-contract.ts'
import { authorizeTool } from '../../../../../shared/runtime/authorization.ts'
import { staticDataFolder, ROOF_MONITORING_SITE } from './config.ts'
import { analyzeStaticRisk } from './static-assessment.ts'
import { analyzeDynamicWarnings, type DynamicStageResult } from './dynamic-assessment.ts'
import { openDynamicData } from './monitoring-data.ts'
import { deliverAssessment, type DynamicAssessmentDelivery, type RoofWarningDelivery, type RoofWarningResult } from './delivery.ts'
import type { Stage } from './assessment-result.ts'

export type RoofWarningSettings = { appId: string; pluginRoot: string; staticDataDir?: string }
export type RoofWarningArgs = { workface: string; start_time?: string; end_time?: string; static_only?: boolean }
export type { RoofWarningResult } from './delivery.ts'

function dynamicStatus(status: Stage['status'], reason: string): DynamicStageResult {
  return { stage: { stage: '动态指标', status, reason }, tables: [], ratedCount: 0 }
}

async function dynamicAssessment(ctx: any, args: RoofWarningArgs, exec: Execution, session: string, tool: string): Promise<DynamicAssessmentDelivery> {
  if (args.static_only) return { result: dynamicStatus('未执行', '本次仅执行静态试算') }
  if (!ROOF_MONITORING_SITE.workfaces.includes(args.workface)) {
    return { result: dynamicStatus('未执行', `工作面 ${args.workface} 未配置红柳煤矿全矿动态监测`) }
  }
  try {
    const data = openDynamicData(ctx, exec, session, tool)
    const result = await analyzeDynamicWarnings(data.monitoring, args.workface, args.start_time ?? '', args.end_time ?? '', exec.signal)
    await data.authorize()
    return { result, data }
  } catch {
    exec.signal.throwIfAborted()
    return { result: dynamicStatus('失败', '动态数据服务或来源授权不可用') }
  }
}

export async function analyzeRoofWaterWarning(
  ctx: any, config: RoofWarningSettings, args: RoofWarningArgs, exec: Execution, delivery: RoofWarningDelivery,
): Promise<RoofWarningResult> {
  const { signal } = exec
  const owner = await authorizeTool(ctx.shellRuntime, exec, delivery.tool)
  const task = ctx.analysis.taskIdentity(exec.agent)
  if (owner.appId !== config.appId || task.session !== owner.sessionId) throw new Error('水害工具应用或根会话不匹配')
  const workface = args.workface.toUpperCase()
  const directory = config.staticDataDir ?? join(config.pluginRoot, staticDataFolder)
  if (!isAbsolute(directory)) throw new Error('部署配置的静态 CSV 目录须为绝对路径')

  const [statics, dynamics] = await Promise.all([
    analyzeStaticRisk(workface, directory, signal),
    dynamicAssessment(ctx, { ...args, workface }, exec, task.session, delivery.tool),
  ])
  const overall: Stage = { stage: '综合预警', status: '未执行', reason: '实施方案未提供静态分区与动态指标的综合判定规则' }
  return deliverAssessment(ctx, exec, delivery, { owner, task, workface, statics, dynamics, overall })
}
