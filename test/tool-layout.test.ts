import test from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../src/agent.ts'
import { applyAgent, tools } from '../src/index.ts'
import type { RoofWarningResult } from '../src/services/roof-water-warning/index.ts'
import { roofWaterWarningTool } from '../src/tools/analyze-roof-water-warning.ts'
import { runtimeFixture } from './fixtures/runtime.ts'
import { csvFixture } from './fixtures/static-csv.ts'

const toolName = tools.analyzeRoofWaterWarning.capability.name

test('图件交付失败仍返回完整 CSV 和单份任务交付结果，CSV 来源为本地数据', async t => {
  assert.equal(applyAgent, apply)
  assert.equal(tools.analyzeRoofWaterWarning, roofWaterWarningTool)
  t.mock.method(globalThis, 'fetch', () => assert.fail('静态分析访问平台'))
  const runtime = await runtimeFixture(t, [toolName], { staticDataDir: await csvFixture(t) })
  t.mock.method(runtime.ctx.coalWaterHazard.roofMaps, 'publish', () => { throw new Error('存储不可用') })
  const value: RoofWarningResult = await runtime.call(toolName, { workface: 'I040206', static_only: true })
  assert.equal(value.roofMaps, undefined)
  assert.deepEqual(value.presentation_warnings, ['顶板静态分区图交付失败，业务计算结果仍保留。'])
  const records = await runtime.taskResults.list('root-1')
  assert.deepEqual(records.map(record => record.tool), [toolName])
  assert.deepEqual(records[0].value, value)
  const [body, json] = runtime.registry.get(toolName).output.render({}, value)
  assert.deepEqual(body.text.match(/^#{1,2} .+$/gm), [
    '# 红柳煤矿 I040206工作面顶板水害预警分析',
    '## 1. 顶板水害静态分区图', '## 2. 动态监测指标', '## 3. 综合预警',
  ])
  assert.deepEqual(JSON.parse(json.text).tables, value.tables)
  assert.ok(value.tables.every(table => value.downloads.some(download => download.id === table.artifact_id)))
  for (const table of value.tables.filter(table => table.title !== '分析阶段状态')) {
    const artifact = await runtime.artifacts.get('root-1', table.artifact_id)
    assert.equal(artifact?.source.system, 'local-csv')
    assert.equal(artifact.source.files.length, 4)
    assert.deepEqual(artifact.source.sourceTools, [toolName])
    assert.equal((await runtime.readRows(table)).length, table.row_count)
  }
})
