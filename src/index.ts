import { workspaceRoute } from './services/workspace/contracts.ts'
import { monitoringTool } from './tools/monitoring.ts'
import { readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import type { PluginDefinition } from '../../../shared/plugin-contract.ts'
import { ROOF_MAPS_ROUTE } from './services/roof-water-warning/config.ts'
import { roofWaterWarningTool } from './tools/analyze-roof-water-warning.ts'

export { apply as applyAgent } from './agent.ts'
export type { MonitoringMetric as RoofMetric, MonitoringPointConfig as SensorBinding, MonitoringMetric, MonitoringPointConfig } from './services/roof-water-warning/config.ts'

export const tools = { analyzeRoofWaterWarning: roofWaterWarningTool, monitoring: monitoringTool }

export const skillDefinition = {
  name: 'water-hazard-assessment-guide',
  title: '水害评估',
  description: '对本矿工作面开展顶板静态、动态及综合研判',
}

export async function createPlugin(root: string): Promise<PluginDefinition> {
  const directory = 'plugins/water-hazard-assessment'
  const file = `skills/${skillDefinition.name}/SKILL.md`
  const content = await readFile(join(root, directory, file))
  return {
    contractVersion: 1,
    id: 'water-hazard-assessment',
    name: '水害评估',
    version: '0.1.0',
    description: '工作面顶板水害研判',
    directory,
    resourceId: 'coal.plugin.water-hazard-assessment',
    dependencies: [
      { plugin: 'control-platform-access', services: ['control-platform-access.v1'] },
    ],
    tools: Object.values(tools).map(tool => tool.capability),
    skills: [{
      ...skillDefinition,
      id: 'coal.skill.' + skillDefinition.name,
      file,
      contentHash: createHash('sha256').update(content).digest('hex'),
    }],
    agent: 'dist/agent.js',
    host: 'dist/host.js',
    client: { id: '@coal/water-hazard-assessment', entry: 'dist/client.js' },
    routes: [`${ROOF_MAPS_ROUTE}/`, workspaceRoute + '/'],
  }
}
