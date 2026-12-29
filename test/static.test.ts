import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve, join } from 'node:path'
import { stageStaticData } from '../scripts/build.mjs'
import { STATIC_CSV_SOURCE_DIR } from '../src/contracts.ts'
import {
  loadMineConfig, loadMineDataContext, loadAssessmentSpatialData, assessmentTargetIssue, parseMineConfig, resolveStaticCsvPath, listConfiguredCsvFiles,
} from '../src/services/roof-water-warning/mine-data.ts'
import {
  analyzeStaticWaterHazard, buildClippedGridCells, buildRichnessModel, interpolateCoalThicknessM,
  measureWaterloggedDistance, pointToPolygonDistanceM, polygonDistanceM,
  protectionMarginM, selectNearestBorehole, summarizeZone, zoneGrade,
} from '../src/services/roof-water-warning/static-assessment.ts'
import type { XY } from '../src/contracts.ts'

const signal = new AbortController().signal
const source = resolve(STATIC_CSV_SOURCE_DIR)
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
  await writeFile(join(target, '旧矿.csv'), 'old')
  await writeFile(join(root, 'dist/mines.yaml'), 'mines: []')
  await stageStaticData(root, source, resolve('mines.yaml'))
  assert.deepEqual(new Set(await readdir(target)), listConfiguredCsvFiles(mine))
  assert.equal((await loadMineConfig(join(root, 'dist/mines.yaml'))).revision, mine.revision)
  await assert.rejects(stageStaticData(root, target, resolve('mines.yaml')))
  for (const f of ['../x.csv', 'x/../../x.csv', 'D:/x.csv', 'x.txt']) await assert.rejects(resolveStaticCsvPath(target, f))
  await symlink(source, join(target, 'outside'), 'junction')
  await assert.rejects(resolveStaticCsvPath(target, 'outside/' + mine.mineBoundaryFile), /超出/)
  await assert.rejects(stageStaticData(root, source, resolve('mines.yaml')), /链接/)
})

test('静态分级临界值、经验公式适用范围、裂采比取大及煤厚不外推', () => {
  assert.deepEqual([0, 0.0906, 0.1112, 0.1319, 0.1526].map(v => zoneGrade('richness', v)), [1,2,3,4,5])
  assert.deepEqual([15,10,5,0,-0.01].map(v => zoneGrade('channel', v)), [1,2,3,4,5])
  assert.deepEqual([1,1.5,2.5,3.5,4.5].map(v => zoneGrade('hazard', v)), [1,2,3,4,5])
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

test('红柳当前 CSV 复算，井田图与两张工作面图分别使用约定网格', async () => {
  const result = await runStaticAssessment()
  const { partitionResults, descriptions, mapData } = result
  assert.deepEqual(Object.keys(result).sort(), ['descriptions', 'mapData', 'partitionResults'])
  assert.deepEqual(Object.keys(mapData!).sort(), ['faceBoundary', 'maps', 'mineBoundary', 'samples', 'version', 'workface'])
  assert.deepEqual(Object.keys(partitionResults).sort(), ['staticHazard', 'waterConductingChannel', 'waterRichness'])
  assert.deepEqual(mapData?.maps.map(map => map.kind), ['richness', 'channel', 'hazard'])
  assert.equal(mapData?.samples.length, 13)
  assert.equal(mapData?.maps[0].grades.length, 150 * 150)
  assert.deepEqual(mapData?.maps[1].grid.step, [10,10])
  assert.deepEqual(mapData?.maps[1].grid, mapData?.maps[2].grid)
  const { waterRichness, waterConductingChannel, staticHazard } = partitionResults
  assert.deepEqual(Object.keys(waterRichness).sort(), ['grade', 'specificCapacity', 'unavailableReason'])
  assert.deepEqual(Object.keys(waterConductingChannel).sort(), ['grade', 'protectionMarginM', 'unavailableReason'])
  assert.deepEqual(Object.keys(staticHazard).sort(), ['grade', 'hazardIndex', 'unavailableReason'])
  close(waterRichness.specificCapacity!, 0.15938275)
  close(waterConductingChannel.protectionMarginM!, -111.10822329)
  close(staticHazard.hazardIndex!, 5)
  assert.deepEqual([waterRichness.grade, waterConductingChannel.grade, staticHazard.grade], [5,5,5])
  assert.match(descriptions.waterRichness!, /I040206工作面.*疏放水前.*5级，划分为富水区。.*空间外推/)
  assert.ok(descriptions.waterConductingChannel?.includes(`与${mine.workfaces[face].aquifer}的潜在导通情况`))
  assert.match(descriptions.waterConductingChannel!, /I040206工作面.*5级（极强导通）.*模型试算.*完整工作面设计边界/)
  assert.match(descriptions.staticHazard!, /I040206工作面.*顶板“三图”法.*5级，划分为危险区/)
})

test('专业描述随钻孔资料和保护对象配置变化', async () => {
  const settings = {
    ...mine, workfaces: { ...mine.workfaces, [face]: { ...mine.workfaces[face], aquifer: '试算含水层', spacingM: 300 } },
  }
  const spatial = await loadSpatialData(settings)
  const { partitionResults, descriptions } = await analyzeStaticWaterHazard(settings, face, {
    ...spatial,
    async csv(file, label, columns) {
      const rows = await spatial.csv(file, label, columns)
      if (file !== settings.specificCapacityFile) return rows
      return rows.map(row => ({ ...row, fields: { ...row.fields, q: String(Number(row.fields.q) / 2) } }))
    },
  }, signal)
  const { waterRichness, waterConductingChannel, staticHazard } = partitionResults
  assert.deepEqual([waterRichness.grade, waterConductingChannel.grade, staticHazard.grade], [1,1,1])
  assert.match(descriptions.waterRichness!, /1级，划分为弱富水区/)
  assert.match(descriptions.waterConductingChannel!, /试算含水层.*1级（无导通）/)
  assert.match(descriptions.staticHazard!, /1级，划分为相对安全区/)
})

test('坏孔或坏煤厚仅阻断依赖分项，取消信号向上传递', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'roof-csv-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await cp(source, dir, { recursive: true })
  const rich = join(dir, String(mine.specificCapacityFile))
  const q = await readFile(rich, 'utf8')
  await writeFile(rich, q.replace('0.172', ''))
  const run = () => runStaticAssessment(dir)
  const first = await run()
  assert.deepEqual([first.partitionResults.waterRichness.grade, first.partitionResults.waterConductingChannel.grade, first.partitionResults.staticHazard.grade], [null,5,null])
  assert.match(first.partitionResults.waterRichness.unavailableReason!, /第2行/)
  assert.equal(first.descriptions.waterRichness, null)
  assert.equal(first.descriptions.staticHazard, null)
  assert.match(first.descriptions.waterConductingChannel!, /5级（极强导通）/)
  await writeFile(rich, q)
  const thickness = join(dir, String(mine.workfaces[face].thicknessFile))
  await writeFile(thickness, '位置横坐标Y,煤厚/采高(m)\n36390233.9,5\n36389833.9,\n36387000,5')
  const second = await run()
  assert.deepEqual([second.partitionResults.waterRichness.grade, second.partitionResults.waterConductingChannel.grade, second.partitionResults.staticHazard.grade], [5,null,null])
  assert.match(second.partitionResults.waterConductingChannel.unavailableReason!, /第3行/)
  assert.equal(second.descriptions.waterConductingChannel, null)
  assert.equal(second.descriptions.staticHazard, null)
  await writeFile(thickness, '位置横坐标Y,煤厚/采高(m)\n36390233.9,0.5\n36387000,0.5')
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
  const settings = { ...mine, mineBoundaryFile:'mine.csv', workfaceBoundaryFile:'face.csv',
    specificCapacityFile:'drills.csv', waterloggedAreasFile:'water.csv', monitoringCoordinatesFile:'monitoring.csv',
    boreholes:{ end:{ code:'101' }, center:{ code:'102' }, same:{ code:'103' } } }
  const vertices = (polygon: XY[]) => polygon.map(([x,y],i) => [i+1,x,y])
  const withId = (id: string, polygon: XY[]) => vertices(polygon).map(row => [id,...row])
  const csv = (rows: (string | number)[][]) => rows.map(row => row.join(',')).join('\n') + '\n'
  await Promise.all([
    writeFile(join(dir,'mine.csv'),csv([['点号','X','Y'],...vertices(rectangle(-100,-100,200,200))])),
    writeFile(join(dir,'face.csv'),csv([['工作面编号','顶点序号','X','Y'],...withId(face,rectangle(0,0,100,10))])),
    writeFile(join(dir,'drills.csv'),csv([['编号','X','Y','q'],['101',2,11,''],['102',50,14,0.1],['103',2,-1,0.2]])),
    writeFile(join(dir,'monitoring.csv'),csv([['平台点号','X','Y'],['101',2,11],['102',50,14],['103',2,-1],
      ['104','',0],['105',4,0],['105',5,0]])),
    writeFile(join(dir,'water.csv'),csv([['积水区编号','顶点序号','X','Y'],
      ...withId('远',rectangle(2,70,4,76)),...withId('近',rectangle(20,40,23,45))])),
  ])
  const spatial = await loadSpatialData(settings, dir)
  assert.deepEqual(await selectNearestBorehole(settings,spatial),{ boreholeId:'end', distanceM:1, skippedBoreholeIds:[], unavailableReason:null })
  assert.deepEqual(await selectNearestBorehole({
    ...settings,boreholes:{ ...settings.boreholes, missing:{ code:'unknown' }, blank:{ code:'104' }, duplicate:{ code:'105' } },
  },spatial), { boreholeId:'end', distanceM:1, skippedBoreholeIds:['blank','duplicate','missing'], unavailableReason:null })
  assert.match((await selectNearestBorehole({ ...settings,boreholes:{ end:{ code:'unknown' } } },spatial )).unavailableReason!,/监测点坐标/)
  const { description, ...distance } = await measureWaterloggedDistance(settings,spatial)
  assert.deepEqual(distance,{ areaId:'近', distanceM:30, warningGrade:3, unavailableReason:null })
  assert.match(description!,/最近积水区为近.*最短平面距离为 30\.00 m.*橙色预警条件/)
  assert.ok(listConfiguredCsvFiles(settings).has('water.csv'))
  assert.ok(listConfiguredCsvFiles(settings).has('monitoring.csv'))
  const unavailable = await measureWaterloggedDistance({ ...settings, waterloggedAreasFile:'../outside.csv' }, spatial)
  assert.match(unavailable.unavailableReason!,/路径/)
  assert.equal(unavailable.description, null)
})

test('每个积水区一行，读取边界坐标 JSON 和闭合顶点', async () => {
  const loaded = await loadSpatialData()
  const rectangleRing = rectangle(0,0,80,10)
  for (const [start, warningGrade, conclusion] of [[10, 4, '接触或重叠'], [40, 3, '橙色'], [130, 0, '未达到预警阈值']] as const) {
    const { description, ...result } = await measureWaterloggedDistance(mine,{
      ...loaded,
      boundaries: { value: { faceBoundary:rectangleRing, mineBoundary:rectangle(-100,-100,200,200) } },
      csv: async () => [{
        line:2, fields: { 积水区编号:'模拟', 边界坐标:JSON.stringify([[[0,start],[5,start],[5,start+5],[0,start+5],[0,start]]]) },
      }],
    })
    assert.deepEqual(result,{ areaId:'模拟', distanceM:start-10, warningGrade, unavailableReason:null })
    assert.ok(description?.includes(conclusion))
  }
})
