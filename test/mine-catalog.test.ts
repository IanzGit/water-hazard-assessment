import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parseMineCatalog, resolveAssessmentTarget } from '../src/services/roof-water-warning/mine-catalog.ts'
import { analyzeDynamicWarnings } from '../src/services/roof-water-warning/dynamic-assessment.ts'
import { catalog, dynamicConfig, staticFiles } from './fixtures/mine-catalog.ts'
import { runtimeFixture } from './fixtures/runtime.ts'
import { csvFixture, face, facesCsv, fixtureSamples } from './fixtures/static-csv.ts'
import { dataTable, fixtureNow, roofMonitoringFixture, sampleDay } from './fixtures/water-hazard.ts'

const tool = 'analyze_roof_water_warning'
const secondFiles = { boundary: 'second/mine.csv', faces: 'second/faces.csv', richness: 'second/richness.csv' }
const secondFaceBoundary = 'second/face-1.csv'

function catalogWithSecondMine() {
  const mines = structuredClone(catalog.mines)
  const original = mines.hongliu
  const profile = original.ruleProfiles['roof-v1']
  const mine2Rain = {
    ...original.sharedPoints.rain, pointId: 28002, subSysId: 2026, code: 'mine2-face-rain',
  }
  mines.second = {
    name: '第二矿', aliases: ['二矿'], platformUnitId: 20001, staticData: { ...secondFiles }, seams: {},
    ruleProfiles: {
      'second-v1': { static: profile.static, dynamic: { rainfall: profile.dynamic!.rainfall, drainage: [50_000, 60_000, 70_000, 80_000] } },
    },
    sharedPoints: {
      drainage: { ...original.sharedPoints.drainage, pointId: 28001, subSysId: 2025, code: 'mine2-shared-drain', name: '第二矿排水' },
    },
    workfaces: {
      I040206: {
        ruleProfile: 'second-v1', boundaryFile: secondFaceBoundary, useSharedPoints: ['drainage'], points: { rain: mine2Rain },
      },
      'FACE-2': {
        ruleProfile: 'second-v1', useSharedPoints: ['drainage'],
        points: { rain: { ...mine2Rain, pointId: 28003, code: 'mine2-face2-rain' } },
      },
    },
  }
  return { schemaVersion: 1, mines }
}

test('矿井目录拒绝错误引用、重复绑定和跨矿共用静态文件', () => {
  const invalid = [
    (config: ReturnType<typeof catalogWithSecondMine>) => {
      config.mines.second.workfaces.I040206.useSharedPoints = ['j3']
      return /未定义的公共测点/
    },
    (config: ReturnType<typeof catalogWithSecondMine>) => {
      config.mines.second.sharedPoints.drainage.pointId = config.mines.hongliu.sharedPoints.drainage.pointId
      return /重复绑定平台 PointId/
    },
    (config: ReturnType<typeof catalogWithSecondMine>) => {
      config.mines.second.staticData!.faces = staticFiles.faces
      return /配置路径冲突/
    },
    (config: ReturnType<typeof catalogWithSecondMine>) => {
      config.mines.second.staticData!.faces = '../outside.csv'
      return /静态|相对路径/
    },
    (config: ReturnType<typeof catalogWithSecondMine>) => {
      config.mines.second.workfaces.i040206 = config.mines.second.workfaces.I040206
      return /工作面编号重复/
    },
  ]
  for (const mutate of invalid) {
    const config = catalogWithSecondMine()
    const expected = mutate(config)
    assert.throws(() => parseMineCatalog(JSON.stringify(config)), expected)
  }
  assert.throws(() => parseMineCatalog('schemaVersion: 1\nmines:\n  second: {}\n  second: {}\n'), /Map keys must be unique/)
})

test('同编号工作面按矿井隔离资料、监测点、判据和制品来源', async t => {
  const input = JSON.stringify(catalogWithSecondMine())
  const sites = parseMineCatalog(input)
  const second = resolveAssessmentTarget(sites, 'i040206', '二矿')
  const secondFace = resolveAssessmentTarget(sites, 'face-2', 'second')
  assert.deepEqual(second.dynamic!.points.map(point => [point.pointId, point.scope]), [[28001, 'mine'], [28002, 'workface']])
  assert.deepEqual(secondFace.dynamic!.points.map(point => [point.pointId, point.scope]), [[28001, 'mine'], [28003, 'workface']])

  const movedBoundary = face.map(([x, y]) => [x, y + 5])
  const directory = await csvFixture(t, {
    [secondFiles.boundary]: '点号,X,Y\n' + face.map((point, index) => [index + 1, ...point].join(',')).join('\n'),
    [secondFiles.faces]: facesCsv('I040206'),
    [secondFiles.richness]: fixtureSamples.replace('A,', 'SECOND-A,'),
    [secondFaceBoundary]: facesCsv('I040206', movedBoundary),
  })
  const mineCatalogFile = join(directory, 'mines.yaml')
  await writeFile(mineCatalogFile, input)
  const upstream = roofMonitoringFixture(undefined, [...dynamicConfig.points, ...second.dynamic!.points])
  t.mock.method(Date, 'now', () => fixtureNow)
  t.mock.method(globalThis, 'fetch', upstream.fetcher)
  const runtime = await runtimeFixture(t, undefined, { staticDataDir: directory, mineCatalogFile })
  const args = { workface: 'i040206', start_time: sampleDay, end_time: sampleDay }

  await assert.rejects(runtime.call(tool, args), /多个矿井.*hongliu.*second/)
  await assert.rejects(runtime.call(tool, { ...args, mine: '未配置矿井' }), /未配置或不可用/)
  assert.equal(upstream.requests.length, 0)

  const restricted = await runtimeFixture(t, undefined, { staticDataDir: directory, mineCatalogFile, allowedMineIds: ['hongliu'] })
  await assert.rejects(restricted.call(tool, { ...args, mine: 'second' }), /未配置或不可用/)
  const defaultMine = await restricted.call(tool, { ...args, static_only: true })
  assert.equal(defaultMine.mineId, 'hongliu')
  assert.equal(upstream.requests.length, 0)

  const result = await runtime.call(tool, { ...args, mine: '二矿' })
  assert.equal(result.mineId, 'second')
  assert.match(result.answer, /第二矿 I040206工作面/)
  const maps = runtime.ctx.coalWaterHazard.roofMaps.take(runtime.binding, result.roofMaps)
  assert.equal(maps.mine, '第二矿')
  assert.equal(maps.samples[0].id, 'SECOND-A')
  assert.deepEqual(maps.workfaces.find(item => item.id === 'I040206').boundary, movedBoundary)
  const staticTable = result.tables.find(table => table.title === '全矿富水性网格明细')
  const staticArtifact = await runtime.artifacts.get('root-1', staticTable.artifact_id)
  assert.ok(staticArtifact?.source.files.every((file: { file: string }) => file.file.startsWith('second/')))
  const ref = result.tables.find(table => table.title === '监测动态指标状态表')
  const rows = await runtime.readRows(ref)
  assert.deepEqual(rows.map(row => [row.点号, row.测点归属]), [[28001, '矿井公共测点'], [28002, '工作面测点']])
  assert.equal(rows[0].计算值, 47186)
  assert.equal(rows[0].预警等级, '正常（无预警）')
  const artifact = await runtime.artifacts.get('root-1', ref.artifact_id)
  assert.equal(artifact?.source.mineId, 'second')
  assert.equal(artifact?.source.workface, 'I040206')
  assert.equal(artifact?.source.ruleProfile, 'second-v1')
  assert.equal(artifact?.source.catalogRevision, sites.revision)
  assert.deepEqual(artifact?.source.pointIds, [28001, 28002])
  assert.deepEqual(upstream.requests.filter(request => request.path.endsWith('/GetPointInfo'))
    .map(request => request.form.get('subSysId')), ['2025', '2026'])
  assert.ok(upstream.requests.every(request =>
    (request.form.get('pointIds') ?? '').split(',').every(id => ['', '28001', '28002'].includes(id))))
})

test('历史返回其他矿井身份时拒绝用该数据评级', async () => {
  const target = resolveAssessmentTarget(parseMineCatalog(JSON.stringify(catalogWithSecondMine())), 'I040206', 'second')
  const upstream = roofMonitoringFixture(({ path }, rows) =>
    path.includes('/Dev_HisStaRecord/') ? dataTable(rows.map(row => ({ ...row, UnitId: 10001 }))) : undefined, target.dynamic!.points)
  const result = await analyzeDynamicWarnings(upstream.api, target.dynamic!, sampleDay, sampleDay, AbortSignal.timeout(5000), { now: fixtureNow })
  assert.equal(result.ratedCount, 0)
  assert.match(String(result.tables[0].rows.find(row => row.点号 === 28001)?.说明), /历史数据矿井.*不符/)
})
