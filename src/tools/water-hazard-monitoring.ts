import { authorizeTool } from '../../../../shared/runtime/authorization.ts'
import { saveToolResultOnce } from '../../../../shared/runtime/tools.ts'
import type { Execution } from '../../../../shared/plugin-contract.ts'
import { createMonitoringAccess, queryMonitoring, validateMonitoringQuery } from '../services/roof-water-warning/dynamic-assessment.ts'
import { loadMineDataContext, loadMonitoringStationRows, type RoofWarningSettings } from '../services/roof-water-warning/mine-data.ts'
import { MONITORING_TOOL_NAME, type MonitoringToolResult, type MonitoringQuery } from '../contracts.ts'

function presentationMeta(_: unknown, value: MonitoringToolResult) {
  return { waterWorkspace: value.receipt } // DSH 事件携带快照回执，供工作台匹配本次查询。
}
export const monitoringTool = {
  capability: {
    name: MONITORING_TOOL_NAME,
    id: 'coal.water-hazard-assessment.' + MONITORING_TOOL_NAME,
    title: '水害监测数据浏览',
    requires: ['coal.query.geology'],
    description:
      '水害研判页面只读查询。current 查询台账当前值，history 需要点号 code、北京时间 start 和 end、interval。结果由页面展示。',
    inputSchema: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['current', 'history'] },
        code: { type: 'string' },
        start: { type: 'string' },
        end: { type: 'string' },
        interval: { type: 'string', enum: ['raw', 'hourly'] },
      },
      required: ['mode'],
      additionalProperties: false,
    },
  },
  validate: validateMonitoringQuery,
  async execute(ctx: any, config: RoofWarningSettings, job: MonitoringQuery, exec: Execution): Promise<MonitoringToolResult> {
    const owner = await authorizeTool(ctx.shellRuntime, exec, MONITORING_TOOL_NAME)
    const { session, run, task } = ctx.analysis.taskIdentity(exec.agent)
    if (owner.appId !== config.appId || owner.sessionId !== session || session !== task)
      throw Error('仅支持本应用的根会话')
    const mineContext = await loadMineDataContext(config, exec.signal)
    const stationCodes = (await loadMonitoringStationRows(mineContext)).map(row => row.fields.平台点号)
    const monitoringAccess = createMonitoringAccess(ctx, exec, MONITORING_TOOL_NAME)
    const snapshot = await queryMonitoring(mineContext.mine, stationCodes, job, monitoringAccess.read, exec.signal)
    await authorizeTool(ctx.shellRuntime, exec, MONITORING_TOOL_NAME)
    await monitoringAccess.authorizeSources()
    exec.signal.throwIfAborted()
    const source = monitoringAccess.buildSource()
    if (!source) throw Error('监测查询缺少来源记录')
    const receipt = ctx.coalWaterHazard.snapshots.publish(owner, run, snapshot)
    const validReadingCount = snapshot.readings.filter((r) => r.status === '有效').length
    const toolResult: MonitoringToolResult = {
      receipt, // 工作台用此回执读取当前或历史监测快照。
      // 供聊天渲染的完成提示，包含记录总数和有效记录数。
      summary: `水害监测查询已完成，${snapshot.readings.length} 条记录中有效 ${validReadingCount} 条。请在水害研判页面查看。`,
      source, // 本次实际监测请求及完整性记录，供任务溯源。
    }
    await saveToolResultOnce(
      ctx.analysis, { ...exec, name: MONITORING_TOOL_NAME }, toolResult, presentationMeta(job, toolResult),
    )
    // DSH 任务保存与工具响应共用上面逐项定义的交付对象。
    return toolResult
  },
  presentationMeta,
  render(_: unknown, value: MonitoringToolResult) {
    return [{
      type: 'text', // DSH 的文本结果块。
      text: value.summary, // 聊天只显示查询摘要，测点读数由工作台读取。
    }]
  },
}
