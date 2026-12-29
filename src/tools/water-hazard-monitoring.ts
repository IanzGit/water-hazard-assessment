import { authorizeTool } from '../../../../shared/runtime/authorization.ts'
import { saveToolResultOnce } from '../../../../shared/runtime/tools.ts'
import type { Execution } from '../../../../shared/plugin-contract.ts'
import { createMonitoringAccess, queryMonitoring, validateMonitoringQuery } from '../services/roof-water-warning/dynamic-assessment.ts'
import { loadMineDataContext, loadMonitoringStationRows, type RoofWarningSettings } from '../services/roof-water-warning/mine-data.ts'
import { MONITORING_TOOL_NAME, type WorkspaceTaskReceipt, type MonitoringQuery } from '../contracts.ts'

type MonitoringToolDelivery = { receipt: WorkspaceTaskReceipt; summary: string }
function presentationMeta(_: unknown, value: MonitoringToolDelivery) {
  return { waterWorkspace: value.receipt }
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
  async execute(ctx: any, config: RoofWarningSettings, job: MonitoringQuery, exec: Execution): Promise<MonitoringToolDelivery> {
    const owner = await authorizeTool(ctx.shellRuntime, exec, MONITORING_TOOL_NAME)
    const { session, run, task } = ctx.analysis.taskIdentity(exec.agent)
    if (owner.appId !== config.appId || owner.sessionId !== session || session !== task)
      throw Error('仅支持本应用的根会话')
    const mineContext = await loadMineDataContext(config, exec.signal)
    const stationCodes = (await loadMonitoringStationRows(mineContext)).map(row => row.fields.平台点号)
    const monitoringAccess = createMonitoringAccess(ctx, exec, MONITORING_TOOL_NAME)
    const snapshot = await queryMonitoring(mineContext.mine, stationCodes, job, monitoringAccess.read, exec.signal)
    await monitoringAccess.authorizeSources()
    await authorizeTool(ctx.shellRuntime, exec, MONITORING_TOOL_NAME)
    exec.signal.throwIfAborted()
    const receipt = ctx.coalWaterHazard.snapshots.publish(owner, run, snapshot)
    const validReadingCount = snapshot.readings.filter((r) => r.status === '有效').length
    const value = {
      receipt,
      summary:
        '水害监测查询已完成，' + snapshot.readings.length + ' 条记录中有效 '  + validReadingCount + ' 条。请在水害研判页面查看。',
    }
    await saveToolResultOnce(
      ctx.analysis,
      { ...exec, name: MONITORING_TOOL_NAME },
      { ...value, source: monitoringAccess.buildSource() },
      presentationMeta(job, value),
    )
    return value
  },
  presentationMeta,
  render(_: unknown, value: MonitoringToolDelivery) {
    return [{ type: 'text', text: value.summary }]
  },
}
