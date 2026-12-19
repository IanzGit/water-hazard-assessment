import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, cp, mkdir, readFile, symlink, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { buildPlugin } from '../scripts/build.mjs'
import { mineCatalogFile, staticSourceFolder } from '../src/services/roof-water-warning/config.ts'
import { catalog, staticFiles } from './fixtures/mine-catalog.ts'
import { csvFixture, thicknessFile } from './fixtures/static-csv.ts'
import { runtimeFixture } from './fixtures/runtime.ts'

async function buildFixture(t: { after(callback: () => Promise<void>): void }) {
  const source = resolve(import.meta.dirname, '..')
  const temporary = await mkdtemp(join(tmpdir(), '煤矿 水害交付-'))
  t.after(() => rm(temporary, { recursive: true, force: true }))
  const root = join(temporary, 'applications/coal-project')
  const target = join(root, 'plugins/water-hazard-assessment')
  await mkdir(target, { recursive: true })
  const junction = process.platform === 'win32' ? 'junction' : 'dir'
  // 源码独立复制并排除现场数据，确保默认目录与缺数测试不会读写仓库中的真实 CSV。
  await cp(join(source, 'src'), join(target, 'src'), {
    recursive: true,
    filter: path => resolve(path) !== resolve(source, staticSourceFolder),
  })
  await symlink(resolve(source, '../../shared'), join(root, 'shared'), junction)
  await symlink(resolve(source, '../../node_modules'), join(root, 'node_modules'), junction)
  await symlink(join(source, 'node_modules'), join(target, 'node_modules'), junction)
  for (const path of ['skills', 'package.json', mineCatalogFile]) {
    await cp(join(source, path), join(target, path), { recursive: true })
  }
  return { root, target }
}

async function buildFromDefaultData(target: string) {
  const configuredSource = process.env.WATER_HAZARD_STATIC_DATA_DIR
  try {
    delete process.env.WATER_HAZARD_STATIC_DATA_DIR
    await buildPlugin(target)
  } finally {
    if (configuredSource === undefined) delete process.env.WATER_HAZARD_STATIC_DATA_DIR
    else process.env.WATER_HAZARD_STATIC_DATA_DIR = configuredSource
  }
}

test('构建默认从插件内 data 复制 CSV，独立检出无需实施方案目录', async t => {
  const { target } = await buildFixture(t)
  const source = join(target, staticSourceFolder)
  await cp(await csvFixture(t), source, { recursive: true })
  await buildFromDefaultData(target)
  for (const file of [...Object.values(staticFiles), thicknessFile]) {
    assert.deepEqual(await readFile(join(target, 'dist/static-data', file)), await readFile(join(source, file)))
  }
})

test('构建按矿井目录复制分目录资料，并替换改名后的旧副本', async t => {
  const { target } = await buildFixture(t)
  const staticDataDir = await csvFixture(t)
  await buildPlugin(target, { staticDataDir })
  const mines = structuredClone(catalog.mines)
  const relativeFile = 'hongliu/richness.csv'
  await mkdir(join(staticDataDir, 'hongliu'))
  await cp(join(staticDataDir, staticFiles.richness), join(staticDataDir, relativeFile))
  mines.hongliu.staticData!.richness = relativeFile
  const updated = JSON.stringify({ schemaVersion: 1, mines })
  await writeFile(join(target, mineCatalogFile), updated)
  await buildPlugin(target, { staticDataDir })
  const dist = join(target, 'dist')
  assert.equal(await readFile(join(dist, mineCatalogFile), 'utf8'), updated)
  assert.deepEqual(await readFile(join(dist, 'static-data', relativeFile)), await readFile(join(staticDataDir, relativeFile)))
  await assert.rejects(readFile(join(dist, 'static-data', staticFiles.richness)), { code: 'ENOENT' })
})

test('中文空格路径的构建插件随包加载静态 CSV，脱离维护源离线交付三图', async t => {
  const { root, target } = await buildFixture(t)
  const staticDataDir = await csvFixture(t)
  await buildPlugin(target, { staticDataDir })
  for (const file of [...Object.values(staticFiles), thicknessFile]) {
    assert.deepEqual(await readFile(join(target, 'dist/static-data', file)), await readFile(join(staticDataDir, file)))
  }
  await rm(staticDataDir, { recursive: true, force: true })

  const bundled = await import(pathToFileURL(join(target, 'dist/index.js')).href)
  assert.deepEqual(Object.keys(bundled).sort(), ['applyAgent', 'createPlugin'])
  const definition = await bundled.createPlugin(root)
  assert.deepEqual(definition.skills.map((skill: { name: string }) => skill.name), ['water-hazard-assessment-guide'])
  t.mock.method(globalThis, 'fetch', () => assert.fail('离线部署插件访问了网络'))
  const toolName = 'analyze_roof_water_warning'
  const runtime = await runtimeFixture(t, [toolName], { pluginRoot: target })
  const agent = await import(pathToFileURL(join(target, 'dist/agent.js')).href)
  agent.apply(runtime.ctx, { appId: 'coal', definition, pluginRoot: target })
  const roof = await runtime.call(toolName, { workface: 'i040206' })
  assert.match(roof.answer, /I040206工作面/)
  assert.ok(roof.roofMaps)
  const maps = runtime.ctx.coalWaterHazard.roofMaps.take(runtime.binding, roof.roofMaps)
  assert.equal(maps.version, 2)
  assert.deepEqual(maps.maps.map((map: { kind: string }) => map.kind), ['richness', 'channel', 'hazard'])
  assert.equal(runtime.ctx.coalWaterHazard.roofMaps.take(runtime.binding, roof.roofMaps), undefined)
  const saved = (await runtime.taskResults.list('root-1')).find(record => record.tool === toolName)
  assert.deepEqual(saved?.value, roof)

  const client = await readFile(join(target, 'dist/client.js'), 'utf8')
  assert.doesNotMatch(client, /require\(["'](?:node:|mssql|@deepseek-ai\/dsh-tools)|FROM dbo\./)
  for (const entry of ['agent', 'host', 'index']) {
    const server = await readFile(join(target, `dist/${entry}.js`), 'utf8')
    assert.doesNotMatch(server, /from ["'](?:react(?:\/|["'])|d3-contour["']|mssql["'])|FROM dbo\./)
  }
})

test('重复构建时缺失的维护资料不会沿用旧 CSV，其他文件保持原样', async t => {
  const { target } = await buildFixture(t)
  const source = await csvFixture(t)
  const output = join(target, 'dist/static-data')
  await buildPlugin(target, { staticDataDir: source })
  await writeFile(join(output, 'site-note.txt'), '独立维护说明')
  const warnings: string[] = []
  t.mock.method(console, 'warn', message => warnings.push(String(message)))

  await rm(join(source, staticFiles.richness))
  await buildPlugin(target, { staticDataDir: source })
  await assert.rejects(readFile(join(output, staticFiles.richness)), { code: 'ENOENT' })
  assert.deepEqual(await readFile(join(output, staticFiles.boundary)), await readFile(join(source, staticFiles.boundary)))
  assert.ok(warnings.some(message => message.includes(staticFiles.richness)))

  // 关闭环境覆盖，模拟独立检出目录中已不存在默认维护源的后续构建。
  await buildFromDefaultData(target)
  for (const file of [...Object.values(staticFiles), thicknessFile]) {
    await assert.rejects(readFile(join(output, file)), { code: 'ENOENT' })
  }
  assert.ok(warnings.some(message => message.includes('未找到静态 CSV 维护目录')))
  assert.equal(await readFile(join(output, 'site-note.txt'), 'utf8'), '独立维护说明')
})
