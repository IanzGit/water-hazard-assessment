import { authorizeTool } from '../../../../shared/runtime/authorization.ts'
import { saveToolResultOnce } from '../../../../shared/runtime/tools.ts'
import type { Execution } from '../../../../shared/plugin-contract.ts'
import type { RoofWarningSettings } from '../services/roof-water-warning/index.ts'
import { createMonitoringAccess } from '../services/roof-water-warning/dynamic-assessment.ts'
import { openMine, stationRows } from '../services/workspace/catalog.ts'
import { queryMonitoring, validateQuery } from '../services/workspace/monitoring.ts'
import { monitorName, type Receipt, type Query } from '../services/workspace/contracts.ts'

type Delivery = { receipt: Receipt; summary: string }
function presentationMeta(_: unknown, value: Delivery) {
  return { waterWorkspace: value.receipt }
}
export const monitoringTool = {
  capability: {
    name: monitorName,
    id: 'coal.water-hazard-assessment.' + monitorName,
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
  validate: validateQuery,
  async execute(ctx: any, config: RoofWarningSettings, job: Query, exec: Execution): Promise<Delivery> {
    const owner = await authorizeTool(ctx.shellRuntime, exec, monitorName)
    const { session, run, task } = ctx.analysis.taskIdentity(exec.agent)
    if (owner.appId !== config.appId || owner.sessionId !== session || session !== task)
      throw Error('仅支持本应用的根会话')
    const source = await openMine(config, exec.signal)
    const codes = (await stationRows(source)).map((r) => r.fields.平台点号)
    const access = createMonitoringAccess(ctx, exec, monitorName)
    const data = await queryMonitoring(source.mine, codes, job, access.read, exec.signal)
    await access.authorizeSources()
    exec.signal.throwIfAborted()
    const receipt = ctx.coalWaterHazard.snapshots.publish(owner, run, data)
    const valid = data.readings.filter((r) => r.status === '有效').length
    const value = {
      receipt,
      summary:
        '水害监测查询已完成，' + data.readings.length + ' 条记录中有效 ' + valid + ' 条。请在水害研判页面查看。',
    }
    await saveToolResultOnce(
      ctx.analysis,
      { ...exec, name: monitorName },
      { ...value, source: access.buildSource() },
      presentationMeta(job, value),
    )
    return value
  },
  presentationMeta,
  render(_: unknown, value: Delivery) {
    return [{ type: 'text', text: value.summary }]
  },
}
