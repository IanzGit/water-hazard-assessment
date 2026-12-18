import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { createPlugin, tools } from '../src/index.ts'
import { inject } from '../src/agent.ts'
import { validatePlugins, pluginResources } from '../../../shared/catalog.ts'
import { commonCapabilities } from '../../../application/common.ts'
import { runtimeFixture } from './fixtures/runtime.ts'
import { fixtureNow, roofMonitoringFixture, sampleDay } from './fixtures/water-hazard.ts'
import { csvFixture } from './fixtures/static-csv.ts'
import type { RoofMapsData } from '../src/services/roof-water-warning/index.ts'

const roofTool = tools.analyzeRoofWaterWarning.capability.name
const roofArgs = { workface: 'I040206' }

test('插件注册一个顶板工具和一个 Skill，Skill 只依赖所属插件和读取工具', async () => {
  const root = resolve(import.meta.dirname, '../../..')
  const definition = await createPlugin(root)
  assert.equal(definition.directory, 'plugins/water-hazard-assessment')
  assert.equal(definition.id, 'water-hazard-assessment')
  assert.equal(definition.client?.id, '@coal/water-hazard-assessment')
  assert.deepEqual(definition.routes, ['/api/water-hazard-assessment/roof-maps/'])
  assert.equal(definition.skills.length, 1)
  assert.deepEqual(definition.tools.map(tool => tool.name), [roofTool])
  const [skill] = definition.skills
  assert.equal(skill.name, 'water-hazard-assessment-guide')
  assert.equal(skill.id, 'coal.skill.water-hazard-assessment-guide')
  assert.equal(skill.requires, undefined)
  assert.equal(inject.includes('systemPrompt'), true)
  const dataAccess: any = {
    contractVersion: 1,
    id: 'control-platform-access',
    name: '数据接入',
    version: '1',
    description: '',
    directory: 'plugins/control-platform-access',
    resourceId: 'coal.plugin.control-platform-access',
    tools: [{ id: 'coal.query.mine', name: 'mcp__control-platform__mine' },
      { id: 'coal.query.geology', name: 'mcp__control-platform__geology' }],
    skills: [],
    services: [{ id: 'control-platform-access.v1', version: 1, methods: ['execute'] }],
  }
  const query: any = {
    contractVersion: 1,
    id: 'query',
    name: '智能查数',
    version: '1',
    description: '',
    directory: 'plugins/query',
    resourceId: 'coal.plugin.query',
    tools: [{ id: 'coal.query.export-data', name: 'query_export_data' }],
    skills: [],
    services: [{ id: 'query.v1', version: 1, methods: ['exportData'] }],
  }
  assert.deepEqual(definition.dependencies, [
    { plugin: 'control-platform-access', services: ['control-platform-access.v1'] },
    { plugin: 'query', services: ['query.v1'] },
  ])
  assert.deepEqual(validatePlugins([definition, dataAccess, query], commonCapabilities), [dataAccess, query, definition])
  const resources = pluginResources([definition], root, root, 'coal', 'revision')
  assert.deepEqual(resources.find(resource => resource.id === definition.resourceId).publicMetadata.memberIds, [
    'coal.water-hazard-assessment.analyze_roof_water_warning',
    'coal.skill.water-hazard-assessment-guide',
  ])
  const resource = resources.find(resource => resource.id === skill.id)
  assert.deepEqual(resource.publicMetadata.requires, ['coal.plugin.water-hazard-assessment', 'shell.skill'])

  const content = await readFile(resolve(root, definition.directory, skill.file))
  assert.equal(skill.contentHash, createHash('sha256').update(content).digest('hex'))
  const text = content.toString()
  assert.match(text, /^---\nname: water-hazard-assessment-guide\n/)
  assert.deepEqual([...text.matchAll(/^## (.+)$/gm)].map(match => match[1]), ['工作面顶板水害预警分析'])
  assert.match(text, /I040206/)
  assert.doesNotMatch(text, /get_hydrological_locations|location_call_id/)
  const roofResource = resources.find(resource => resource.id === tools.analyzeRoofWaterWarning.capability.id)
  assert.deepEqual(roofResource.publicMetadata.requires, [
    'coal.plugin.water-hazard-assessment',
  ])
})

test('本地静态只需顶板工具授权，仍拒绝跨应用、缩权子任务及实时撤权', async t => {
  t.mock.method(globalThis, 'fetch', () => assert.fail('请求了动态平台'))
  const fixture = await runtimeFixture(t, [roofTool], { staticDataDir: await csvFixture(t) })
  const other = { ...fixture.agent, binding: { ...fixture.binding, appId: 'other' } }
  await assert.rejects(fixture.call(roofTool, roofArgs, other), /应用或根会话不匹配/)
  const child = { ...fixture.agent, task: 'child', binding: { ...fixture.binding, tools: [] } }
  await assert.rejects(fixture.call(roofTool, roofArgs, child), /未获准/)
  fixture.revoked.add(roofTool)
  await assert.rejects(fixture.call(roofTool, roofArgs), /已撤权/)
  fixture.revoked.delete(roofTool)
  const value = await fixture.call(roofTool, { ...roofArgs, static_only: true })
  assert.ok(value.roofMaps)
  assert.match(value.answer, /本次仅执行静态试算/)
})

test('顶板工具在访问资料之前校验编号、类型和参数集合', async t => {
  const fixture = await runtimeFixture(t, [roofTool], { staticDataDir: await csvFixture(t) })
  assert.equal(fixture.registry.get(roofTool).parameters, tools.analyzeRoofWaterWarning.capability.inputSchema)
  for (const args of [
    {}, { workface: 200103 }, { workface: '../I040206' }, { workface: '工作面 I040206' },
    { ...roofArgs, start_time: 1.5 }, { ...roofArgs, static_only: 'true' },
    { ...roofArgs, userId: 'admin' }, { ...roofArgs, location_call_id: 'old-call' },
  ]) {
    await assert.rejects(fixture.call(roofTool, args), /参数无效/)
  }
})

test('动态数据授权失败或日期无效时仍交付静态图，静态专用模式跳过平台', async t => {
  const upstream = roofMonitoringFixture()
  t.mock.method(globalThis, 'fetch', upstream.fetcher)
  const staticDataDir = await csvFixture(t)
  const fixture = await runtimeFixture(t, undefined, { staticDataDir })
  fixture.revoked.add('mcp__control-platform__geology')
  const denied = await fixture.call(roofTool, roofArgs)
  assert.ok(denied.roofMaps)
  assert.match(denied.answer, /动态监测失败/)
  assert.match(denied.answer, /综合预警未执行/)
  assert.equal(denied.tables.some((table: any) => table.title === '监测动态指标状态表'), false)
  fixture.revoked.delete('mcp__control-platform__geology')
  const badDates = await fixture.call(roofTool, { ...roofArgs, start_time: 'bad', end_time: sampleDay })
  assert.ok(badDates.roofMaps)
  assert.match(badDates.answer, /日期必须为有效/)
  const offline = await fixture.call(roofTool, { ...roofArgs, static_only: true })
  assert.ok(offline.roofMaps)
  assert.match(offline.answer, /本次仅执行静态试算/)
  assert.equal(upstream.requests.length, 0)
})

test('I040206 同时交付静态图、红柳全矿监测评分及制品来源', async t => {
  t.mock.method(Date, 'now', () => fixtureNow)
  const upstream = roofMonitoringFixture()
  t.mock.method(globalThis, 'fetch', upstream.fetcher)
  const fixture = await runtimeFixture(t, undefined, { staticDataDir: await csvFixture(t) })
  const value = await fixture.call(roofTool, { ...roofArgs, start_time: sampleDay, end_time: sampleDay })
  assert.ok(value.roofMaps)
  assert.match(value.answer, /有8个测点取得单项等级/)
  assert.match(value.answer, /全矿动态监测/)
  // 即使存在红色动态预警和静态分区，也不能自行推导综合等级。
  assert.match(value.answer, /综合预警未执行。实施方案未提供静态分区与动态指标的综合判定规则/)
  const stages = await fixture.readRows(value.tables.find((table: any) => table.title === '分析阶段状态'))
  assert.deepEqual(stages.find((row: any) => row.阶段 === '综合预警'), {
    阶段: '综合预警', 状态: '未执行', 原因: '实施方案未提供静态分区与动态指标的综合判定规则',
  })
  const ref = value.tables.find((table: any) => table.title === '监测动态指标状态表')
  assert.equal((await fixture.readRows(ref)).length, 10)
  const artifact = await fixture.artifacts.get('root-1', ref.artifact_id)
  assert.equal(artifact?.source.system, 'control-platform')
  assert.deepEqual(artifact?.source.sourceTools.toSorted(), [roofTool, 'mcp__control-platform__geology', 'query_export_data'])
  assert.ok(upstream.requests.every(request => /GetPointInfo|QueryChartData|GetPointRealData2/.test(request.path)))
  assert.ok(artifact?.source.requests.some((request: { params: Record<string, unknown>; complete: boolean }) =>
    request.params.startTime === '2026-07-09 00:00:00' && request.complete))

  // 核验实际发布图件与当前调用的完整 CSV 制品，模型预览不参与比较。
  assert.equal(fixture.ctx.coalWaterHazard.roofMaps.take({ ...fixture.binding, appId: 'other' }, value.roofMaps), undefined)
  const mapData: RoofMapsData = fixture.ctx.coalWaterHazard.roofMaps.take(fixture.binding, value.roofMaps)
  const [richness, channel, hazard] = mapData.maps
  const richnessRows = await fixture.readRows(value.tables.find((table: any) => table.title === '全矿富水性网格明细'))
  const channelRows = await fixture.readRows(value.tables.find((table: any) => table.title === '工作面导水裂隙带与危险性同格计算明细'))
  assert.equal(richnessRows.length, richness.cells.length)
  assert.equal(channelRows.length, channel.cells.length)
  for (const [index, cell] of richness.cells.entries()) {
    const row = richnessRows[index]
    assert.equal(row.网格编号, cell.index)
    assert.deepEqual([row['东向(m)'], row['北向(m)']], cell.at)
    assert.equal(row.q, cell.q)
    assert.equal(row.富水性等级, cell.level)
    assert.equal(row['裁剪面积(m²)'], cell.area)
  }
  for (const [index, cell] of channel.cells.entries()) {
    const row = channelRows[index]
    const risk = hazard.cells[index]
    assert.equal(row.网格编号, cell.index)
    assert.deepEqual([row['东向(m)'], row['北向(m)']], cell.at)
    assert.deepEqual(risk.at, cell.at)
    assert.equal(row['已分级面积(m²)'], cell.area)
    assert.equal(row.导水通道等级, cell.level ?? null)
    assert.equal(row['控制高度(m)'], cell.fracture?.control ?? null)
    assert.equal(row['第四系最终余量(m)'], cell.fracture?.protection[0].margin ?? null)
    assert.equal(row.危险性指数, risk.risk ?? null)
    assert.equal(row.危险性等级, risk.level ?? null)
    assert.equal(row.q, risk.q ?? null)
  }
})
