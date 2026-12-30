import { test } from 'node:test'
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve, join } from 'node:path'
import { stageStaticData } from '../scripts/build.mjs'
import { STATIC_DATA_SOURCE_DIR, ROOF_MAPS_VERSION } from '../src/contracts.ts'
import {
  loadMineConfig, loadMineDataContext, loadAssessmentSpatialData, assessmentTargetIssue, parseMineConfig, resolveStaticDataPath, calculatePolygonAreaM2, isPointInPolygonOrOnBoundary,
} from '../src/services/roof-water-warning/mine-data.ts'
import {
  analyzeStaticWaterHazard, buildClippedGridCells, buildRichnessModel, interpolateCoalThicknessM,
  protectionMarginM, staticPartitionGrade, measureWaterloggedDistance, pointToPolygonDistanceM, polygonDistanceM,
  selectNearestBorehole, summarizeZone,
} from '../src/services/roof-water-warning/static-assessment.ts'
import type { XY } from '../src/contracts.ts'

const signal = new AbortController().signal
const source = resolve(STATIC_DATA_SOURCE_DIR)
const face = 'I040206'
const mine = await loadMineConfig('mines.yaml')
async function loadSpatialData(mineConfig = mine, directory = source, assessmentSignal = signal) {
  const context = await loadMineDataContext({
    appId: 'test', pluginRoot: process.cwd(), mineCatalogFile: resolve('mines.yaml'), staticDataDir: directory,
  }, assessmentSignal)
  return loadAssessmentSpatialData({ ...context, mine: mineConfig }, face)
}
async function runStaticAssessment(directory = source, assessmentSignal = signal) {
  return analyzeStaticWaterHazard(
    mine, face, await loadSpatialData(mine, directory, assessmentSignal), assessmentSignal,
  )
}
const close = (actual: number, expected: number) => assert.ok(Math.abs(actual - expected) < 1e-5, String(actual))

test('单矿部署只允许精确登记，禁止别名、跨矿和规范化后重名', () => {
  for (const id of ['10001', '红柳煤矿', 'hongliu', undefined]) assert.equal(assessmentTargetIssue(mine, face, id), null)
  for (const id of ['红柳', 'other']) assert.match(assessmentTargetIssue(mine, face, id)!, /部署不符/)
  assert.match(assessmentTargetIssue(mine, 'I040207')!, /未在本矿登记/)
  assert.throws(() => parseMineConfig('mineId: m\nname: M\nworkfaces: { f1: {}, F1: {} }'))
  assert.throws(() => parseMineConfig('mineId: m\nmineId: n\nname: M\nworkfaces: { F: {} }'))
})

test('独立构建只交付当前登记文件，拒绝路径越界及目录链接越界', async t => {
  const root = await mkdtemp(join(tmpdir(), 'roof-stage-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const target = join(root, 'dist/static-data')
  await mkdir(target, { recursive: true })
  await writeFile(join(target, '旧矿.json'), 'old')
  await writeFile(join(root, 'dist/mines.yaml'), 'mines: []')
  await stageStaticData(root, source, resolve('mines.yaml'))
  assert.deepEqual(await readdir(target), [mine.spatialDataFile])
  assert.equal((await loadMineConfig(join(root, 'dist/mines.yaml'))).revision, mine.revision)
  await assert.rejects(stageStaticData(root, target, resolve('mines.yaml')))
  for (const f of ['../x.json', 'x/../../x.json', 'D:/x.json', 'x.txt']) await assert.rejects(resolveStaticDataPath(target, f))
  await symlink(source, join(target, 'outside'), 'junction')
  await assert.rejects(resolveStaticDataPath(target, 'outside/' + mine.spatialDataFile), /超出/)
  await assert.rejects(stageStaticData(root, source, resolve('mines.yaml')), /链接/)
})

test('静态分级临界值、经验公式适用范围、裂采比取大及煤厚不外推', () => {
  for (const [index, boundary] of [0.0906, 0.1112, 0.1319, 0.1526].entries()) {
    assert.deepEqual([-1e-8, 0, 1e-8].map(offset => staticPartitionGrade('richness', boundary + offset)),
      [index + 1, index + 2, index + 2])
  }
  for (const [index, boundary] of [15, 10, 5, 0].entries()) {
    assert.deepEqual([-1e-8, 0, 1e-8].map(offset => staticPartitionGrade('channel', boundary + offset)),
      [index + 2, index + 1, index + 1])
  }
  assert.equal(protectionMarginM(0.9, 19, 100, 7), undefined)
  assert.equal(protectionMarginM(10.1, 19, 100, 7), undefined)
  assert.equal(protectionMarginM(1, 19, 100, 7), 63)
  assert.equal(protectionMarginM(3, 19, 100, 7), 9)
  assert.equal(protectionMarginM(10, 25, 100, 7), -220)
  const samples = [{ eastingM: 0, thicknessM: 3 }, { eastingM: 6, thicknessM: 6 }]
  assert.equal(interpolateCoalThicknessM(samples, 2), 4)
  assert.equal(interpolateCoalThicknessM(samples, 7), undefined)
  assert.throws(() => buildRichnessModel([0, 1, 2].map(x => ({ eastingM: x, northingM: x, specificCapacity: x }))), /共线/)
})

test('边界裁剪后按有效面积对原始数值加权，保留零值', async () => {
  const cells = await buildClippedGridCells({ origin: [0,0], step: [10,10], columns: 2, rows: 1 },
    [[0,0],[19,0],[19,10],[0,10]], signal, [p => 15 - p[0]])
  assert.deepEqual(cells.map(c => [c.clippedAreaM2, c.coveredAreaM2]), [[100,100],[90,50]])
  const { areaWeightedMean, ...classification } = summarizeZone('richness', cells.map(c => ({
    index: c.index, areaM2: c.coveredAreaM2, value: c.index ? 0.3 : 0,
  })))
  close(areaWeightedMean!, 0.1)
  assert.deepEqual(classification, { grade: 2, unavailableReason: null })
  assert.deepEqual(summarizeZone('channel', []), {
    areaWeightedMean: null, grade: null, unavailableReason: '工作面内无有效计算面积',
  })
})

test('红柳当前 JSON 复算，井田图与两张工作面图分别使用约定网格', async () => {
  const spatial = await loadSpatialData()
  const { face: targetFace, boundaryIssue, spatialFiles } = spatial
  assert.equal(boundaryIssue, null)
  assert.equal(targetFace?.boundary.length, 4)
  close(calculatePolygonAreaM2(targetFace!.boundary), 561633.265952)
  const samples = targetFace!.thicknessSamples.map(p => [p.advanceM, p.eastingM, p.thicknessM])
  assert.equal(samples.length, 18)
  assert.equal(createHash('sha256').update(JSON.stringify(samples)).digest('hex'),
    '28b33ffdc4d6b14f8446a911ce35c6dfde2a5adb3a9784a8be7c8d03cdf6a6b6')
  const bytes = await readFile(join(source, String(mine.spatialDataFile)))
  assert.deepEqual(spatialFiles, [{ file: mine.spatialDataFile, sha256: createHash('sha256').update(bytes).digest('hex') }])
  const result = await analyzeStaticWaterHazard(mine, face, spatial, signal)
  const { partitionResults, descriptions, mapData } = result
  assert.deepEqual(Object.keys(result).sort(), ['descriptions', 'mapData', 'partitionResults', 'ruleParameters'])
  assert.deepEqual(Object.keys(mapData!).sort(), ['faceBoundary', 'maps', 'mineBoundary', 'roadwayPolylines', 'samples', 'version', 'workface'])
  assert.deepEqual(Object.keys(partitionResults).sort(), ['staticHazard', 'waterConductingChannel', 'waterRichness'])
  assert.deepEqual(mapData?.maps.map(map => map.kind), ['richness', 'channel', 'hazard'])
  // 98bc475 的原始网格布局及逐格等级（含所有未分级单元）。
  assert.deepEqual(mapData!.maps.map(map =>
    createHash('sha256').update(JSON.stringify([map.grid, map.grades])).digest('hex')), [
    'fa4889735464877bbae8421690f93e7c4646d840c5f343991bfa8c5da30c4064',
    '63bd6f2c33a1e5166b6faa329f63597475de23ea941bd3504d38ee19b7633d84',
    '63bd6f2c33a1e5166b6faa329f63597475de23ea941bd3504d38ee19b7633d84',
  ])
  assert.equal(mapData?.version, ROOF_MAPS_VERSION)
  assert.equal(mapData?.mineBoundary.length, 40)
  assert.equal(mapData?.roadwayPolylines.length, 540)
  assert.equal(mapData?.roadwayPolylines.flat().length, 3946)
  assert.deepEqual(mapData?.roadwayPolylines, JSON.parse(bytes.toString('utf8')).巷道节点列表)
  assert.equal(mapData?.samples.length, 13)
  assert.deepEqual(mapData!.samples.filter(({ point }) => !isPointInPolygonOrOnBoundary(point, mapData!.mineBoundary)).map(p => p.id), ['Z3', 'Z4', 'Z5', 'Z6'])
  const distance = measureWaterloggedDistance(spatial)
  assert.equal(distance.areaId, 'JSH-001')
  close(distance.distanceM!, 1362.951021)
  assert.equal(distance.warningGrade, 0)
  const borehole = selectNearestBorehole(mine, spatial)
  assert.equal(borehole.boreholeId, 'Z6')
  close(borehole.distanceM!, 337.402533)
  assert.equal(mapData?.maps[0].grades.length, 150 * 150)
  assert.deepEqual(mapData?.maps[1].grid.step, [10,10])
  assert.deepEqual(mapData?.maps[1].grid, mapData?.maps[2].grid)
  const { waterRichness, waterConductingChannel, staticHazard } = partitionResults
  assert.deepEqual(Object.keys(waterRichness).sort(), ['grade', 'specificCapacity', 'unavailableReason'])
  assert.deepEqual(Object.keys(waterConductingChannel).sort(), ['grade', 'protectionMarginM', 'unavailableReason'])
  assert.deepEqual(Object.keys(staticHazard).sort(), ['grade', 'unavailableReason'])
  close(waterRichness.specificCapacity!, 0.1591084000667563)
  close(waterConductingChannel.protectionMarginM!, -112.38558056955634)
  assert.deepEqual([waterRichness.grade, waterConductingChannel.grade, staticHazard.grade], [5,5,5])
  assert.match(descriptions.waterRichness!, /I040206工作面.*疏放水前.*5级，划分为富水区。.*空间外推/)
  assert.ok(descriptions.waterConductingChannel?.includes(`与${mine.workfaces[face].aquifer}的潜在导通情况`))
  assert.match(descriptions.waterConductingChannel!, /I040206工作面.*5级（极强导通）.*模型试算.*完整工作面设计边界/)
  assert.match(descriptions.staticHazard!, /顶板“三图”法.*I040206.*整体静态危险性为 5 级（危险区）/)
})

test('25 种代表等级与每个有效网格按危险性矩阵分区', async () => {
  const expected = [[1,1,2,2,3], [1,2,2,3,3], [2,2,3,4,5], [2,3,4,5,5], [3,4,5,5,5]]
  const spatial = await loadSpatialData()
  const mineBoundary: XY[] = [[0,0],[40,0],[40,40],[0,40]]
  const boundary: XY[] = [[5,5],[25,5],[25,25],[5,25]]
  const thicknessSamples = [5, 14].map(eastingM => ({ advanceM: null, eastingM, thicknessM: 1 }))
  for (const [row, capacity] of [0.06, 0.10, 0.12, 0.14, 0.17].entries()) {
    const specificCapacityPoints = mineBoundary.map((xy, index) => ({
      id: String(index), xy, specificCapacity: capacity + (index + 1) * 0.0002,
    }))
    for (const [column, margin] of [16, 12, 7, 2, -1].entries()) {
      const settings = { ...mine, workfaces: { [face]: { ...mine.workfaces[face], spacingM: 37 + margin } } }
      const result = await analyzeStaticWaterHazard(settings, face, {
        ...spatial, face: { ...spatial.face!, boundary, thicknessSamples },
        data: { ...spatial.data!, mineBoundary, specificCapacityPoints },
      }, signal)
      const { waterRichness, waterConductingChannel, staticHazard } = result.partitionResults
      assert.deepEqual([waterRichness.grade, waterConductingChannel.grade, staticHazard.grade],
        [row + 1, column + 1, expected[row][column]])
      const hazardMap = result.mapData!.maps.find(map => map.kind === 'hazard')!
      assert.deepEqual(hazardMap.grades, [expected[row][column], 0, expected[row][column], 0])
    }
  }

  // 混合网格既有低等级也有危险区，工作面仍由分项代表等级确定。
  const settings = { ...mine, workfaces: { [face]: { ...mine.workfaces[face], spacingM: 61 } } }
  const mixed = await analyzeStaticWaterHazard(settings, face, {
    ...spatial,
    face: { ...spatial.face!, boundary, thicknessSamples: [
      { advanceM: null, eastingM: 5, thicknessM: 1 },
      { advanceM: null, eastingM: 25, thicknessM: 3 },
    ] },
    data: { ...spatial.data!, mineBoundary, specificCapacityPoints: mineBoundary.map((xy, index) => ({
      id: String(index), xy, specificCapacity: 0.12 + (index + 1) * 0.0002,
    })) },
  }, signal)
  const { waterRichness, waterConductingChannel, staticHazard } = mixed.partitionResults
  assert.deepEqual([waterRichness.grade, waterConductingChannel.grade, staticHazard.grade], [3,3,3])
  assert.deepEqual(mixed.mapData!.maps.find(map => map.kind === 'hazard')!.grades, [2,5,2,5])
})

test('专业描述随钻孔资料和保护对象配置变化', async () => {
  const settings = {
    ...mine, workfaces: { ...mine.workfaces, [face]: { ...mine.workfaces[face], aquifer: '试算含水层', spacingM: 300 } },
  }
  const spatial = await loadSpatialData(settings)
  const { partitionResults, descriptions } = await analyzeStaticWaterHazard(settings, face, {
    ...spatial,
    data: {
      ...spatial.data!,
      specificCapacityPoints: spatial.data!.specificCapacityPoints.map(point => ({
        ...point, specificCapacity: point.specificCapacity! / 2,
      })),
    },
  }, signal)
  const { waterRichness, waterConductingChannel, staticHazard } = partitionResults
  assert.deepEqual([waterRichness.grade, waterConductingChannel.grade, staticHazard.grade], [1,1,1])
  assert.match(descriptions.waterRichness!, /1级，划分为弱富水区/)
  assert.match(descriptions.waterConductingChannel!, /试算含水层.*1级（无导通）/)
  assert.match(descriptions.staticHazard!, /整体静态危险性为 1 级（相对安全区）/)
})

test('坏孔或坏煤厚仅阻断依赖分项，取消信号向上传递', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'roof-json-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, String(mine.spatialDataFile))
  const original = await readFile(join(source, String(mine.spatialDataFile)), 'utf8')
  const spatialDoc = JSON.parse(original)
  spatialDoc.钻孔涌水量列表[0].单位涌水量q = null
  await writeFile(file, JSON.stringify(spatialDoc))
  const run = () => runStaticAssessment(dir)
  const first = await run()
  assert.deepEqual([first.partitionResults.waterRichness.grade, first.partitionResults.waterConductingChannel.grade, first.partitionResults.staticHazard.grade], [null,5,null])
  assert.match(first.partitionResults.waterRichness.unavailableReason!, /单位涌水量无效/)
  assert.equal(first.descriptions.waterRichness, null)
  assert.equal(first.descriptions.staticHazard, null)
  assert.match(first.partitionResults.staticHazard.unavailableReason!, /富水性代表等级缺项.*单位涌水量无效/)
  assert.ok(!first.mapData?.maps.some(map => map.kind === 'hazard'))
  assert.match(first.descriptions.waterConductingChannel!, /5级（极强导通）/)
  const withCoalIssue = JSON.parse(original)
  const thickness = withCoalIssue.工作面列表.find((row: { 工作面编号: string }) => row.工作面编号 === face).煤厚样点列表
  thickness[0].煤厚 = null
  await writeFile(file, JSON.stringify(withCoalIssue))
  const second = await run()
  assert.deepEqual([second.partitionResults.waterRichness.grade, second.partitionResults.waterConductingChannel.grade, second.partitionResults.staticHazard.grade], [5,null,null])
  assert.match(second.partitionResults.waterConductingChannel.unavailableReason!, /煤厚无效/)
  assert.equal(second.descriptions.waterConductingChannel, null)
  assert.equal(second.descriptions.staticHazard, null)
  assert.match(second.partitionResults.staticHazard.unavailableReason!, /导水通道代表等级缺项.*煤厚无效/)
  assert.ok(!second.mapData?.maps.some(map => map.kind === 'hazard'))
  for (const sample of thickness) sample.煤厚 = 0.5
  await writeFile(file, JSON.stringify(withCoalIssue))
  const noValidCells = await run()
  assert.equal(noValidCells.partitionResults.waterConductingChannel.unavailableReason, '工作面内无有效计算面积')
  assert.equal(noValidCells.descriptions.waterConductingChannel, null)
  assert.equal(noValidCells.descriptions.staticHazard, null)
  await assert.rejects(runStaticAssessment(dir, AbortSignal.abort()), { name: 'AbortError' })
})

const rectangle = (x0: number, y0: number, x1: number, y1: number): XY[] =>
  [[x0,y0],[x1,y0],[x1,y1],[x0,y1]]

test('区域最短距离涵盖包含、接触、边相交而顶点不在区域内和分离', () => {
  const face = rectangle(0,0,100,10)
  assert.equal(pointToPolygonDistanceM([2,3],face),0)
  assert.equal(pointToPolygonDistanceM([100,7],face),0)
  assert.equal(pointToPolygonDistanceM([60,40],face),30)
  assert.equal(polygonDistanceM(face,rectangle(2,3,4,5)),0)
  assert.equal(polygonDistanceM(face,rectangle(98,10,120,15)),0)
  assert.equal(polygonDistanceM(face,rectangle(60,-3,62,13)),0)
  assert.equal(polygonDistanceM(face,rectangle(20,40,23,45)),30)
})

test('坐标选择最近单孔，C5 取最近区域，两项使用各自必需的数据', async t => {
  const dir = await mkdtemp(join(tmpdir(),'roof-spatial-'))
  t.after(() => rm(dir,{ recursive:true,force:true }))
  const settings = { ...mine, spatialDataFile: 'fixture.json',
    boreholes: { end: { code: '101' }, center: { code: '102' }, same: { code: '103' } } }
  const document = {
    矿井边界顶点列表: rectangle(-100, -100, 200, 200),
    工作面列表: [{ 工作面编号: face, 顶点坐标列表: rectangle(0, 0, 100, 10) }],
    水文监测点列表: [
      { 平台点号: '101', 坐标: [2, 11] }, { 平台点号: '102', 坐标: [50, 14] }, { 平台点号: '103', 坐标: [2, -1] },
      { 平台点号: '104', 坐标: null }, { 平台点号: '105', 坐标: [4, 0] }, { 平台点号: '105', 坐标: [5, 0] },
      { 平台点号: null, 坐标: [4, 0] },
    ],
    积水区列表: [
      { 积水区编号: '远', 顶点坐标列表: rectangle(2, 70, 4, 76) },
      { 积水区编号: '近', 顶点坐标列表: rectangle(20, 40, 23, 45) },
    ],
  }
  const file = join(dir, settings.spatialDataFile)
  await writeFile(file, JSON.stringify(document))
  const spatial = await loadSpatialData(settings, dir)
  assert.deepEqual(selectNearestBorehole(settings,spatial),{ boreholeId:'end', distanceM:1, skippedBoreholeIds:[], unavailableReason:null })
  assert.deepEqual(selectNearestBorehole({
    ...settings,boreholes:{ ...settings.boreholes, missing:{ code:'unknown' }, blank:{ code:'104' }, duplicate:{ code:'105' } },
  },spatial), { boreholeId:'end', distanceM:1, skippedBoreholeIds:['blank','duplicate','missing'], unavailableReason:null })
  assert.match((selectNearestBorehole({ ...settings,boreholes:{ end:{ code:'unknown' } } },spatial )).unavailableReason!,/监测点坐标/)
  const { description, ...distance } = measureWaterloggedDistance(spatial)
  assert.deepEqual(distance,{ areaId:'近', distanceM:30, warningGrade:3, unavailableReason:null })
  assert.match(description!,/最近积水区为近.*最短平面距离为 30\.00 m.*橙色预警（II级）条件/)
  const withoutAreas = await loadSpatialData({ ...settings, spatialDataFile: '../outside.json' }, dir)
  const unavailable = measureWaterloggedDistance(withoutAreas)
  assert.match(unavailable.unavailableReason!, /路径/)
  assert.equal(unavailable.description, null)

  document.工作面列表[0].顶点坐标列表.push([0, 0])
  for (const [start, warningGrade, conclusion] of [[10, 4, '接触或重叠'], [40, 3, '橙色'], [130, 0, '未达到预警阈值']] as const) {
    document.积水区列表 = [{ 积水区编号: '模拟', 顶点坐标列表: [...rectangle(0, start, 5, start + 5), [0, start]] }]
    await writeFile(file, JSON.stringify(document))
    const { description, ...result } = measureWaterloggedDistance(await loadSpatialData(settings, dir))
    assert.deepEqual(result, { areaId: '模拟', distanceM: start - 10, warningGrade, unavailableReason: null })
    assert.ok(description?.includes(conclusion))
  }

  document.积水区列表 = []
  await writeFile(file, JSON.stringify(document))
  const missing = await loadSpatialData(settings, dir)
  assert.equal(measureWaterloggedDistance(missing).warningGrade, null)
  assert.equal(selectNearestBorehole(settings, missing).boreholeId, 'end')

  await writeFile(file, JSON.stringify({ ...document, 矿井标识: 'another-mine' }))
  const mismatched = await loadSpatialData(settings, dir)
  assert.equal(mismatched.data, null)
  assert.match(mismatched.boundaryIssue!, /所属矿井/)
  assert.equal(mismatched.spatialFiles.length, 1)
})
