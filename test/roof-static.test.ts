import test from 'node:test'
import assert from 'node:assert/strict'
import { unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { staticConfig, staticFiles } from '../src/services/roof-water-warning/config.ts'
import {
  analyzeStaticRisk, calculateMiningProgress, calculateAscendingRiskLevel, calculateFractureHeight,
  calculateWaterChannelRiskLevel, interpolateThickness, calculateHazardIndex, bounds, contains,
  gridCells, gridLayout, polygonArea, createWaterRichnessInterpolationModel,
} from '../src/services/roof-water-warning/static-assessment.ts'
import { serializeRoofMaps } from '../src/services/roof-water-warning/index.ts'
import { csvFixture, easting, face, facesCsv, fixtureSamples, mine, thicknessFile } from './fixtures/static-csv.ts'

const signal = () => new AbortController().signal
const params = staticConfig.workfaces.I040206
const seam = staticConfig.seams[params.seam]
const tiling = { ...staticConfig, grid: { ...staticConfig.grid, mineNodes: 35 } }
const close = (actual: number, expected: number) =>
  assert.ok(Math.abs(actual - expected) < 1e-6, `${actual} 与 ${expected} 不一致`)

test('经验公式的分段端点、裂采比控制、方案 A 及几何判定', () => {
  const calc = (thickness: number) => calculateFractureHeight(thickness, seam, params)
  for (const invalid of [0.99999, 10.00001, NaN, Infinity]) assert.equal(calc(invalid), undefined)
  close(calc(1)!.empiricalHeightM, 30)
  close(calc(2.999)!.empiricalHeightM, 20 * Math.sqrt(2.999) + 10)
  close(calc(3)!.empiricalHeightM, 70)
  close(calc(10)!.empiricalHeightM, 210)
  close(calc(2.77)!.controllingHeightM, 19.04 * 2.77)
  const result = calc(5.07)!
  close(result.empiricalHeightM, 111.4)
  close(result.requiredProtectionThicknessM, 35.49)
  close(result.primaryProtection.remainingThicknessM, 17.6)
  close(result.primaryProtection.protectionMarginM, -17.89)
  close(result.auxiliaryProtection[0].remainingThicknessM, -106.47)
  close(result.auxiliaryProtection[0].protectionMarginM, -141.96)
  assert.deepEqual([result.primaryProtection, ...result.auxiliaryProtection].map(p => p.judgment), ['保护层厚度不足', '存在几何沟通条件'])
  assert.equal(calc(3)!.primaryProtection.judgment, '满足名义保护厚度')
  const atCritical = calculateFractureHeight(5, seam, { ...params, primaryAquifer: { ...params.primaryAquifer, spacing: 145 } })!
  assert.equal(atCritical.primaryProtection.judgment, '达到保护厚度临界值')
  const atConnection = calculateFractureHeight(5, seam, { ...params, primaryAquifer: { ...params.primaryAquifer, spacing: 110 } })!
  assert.equal(atConnection.primaryProtection.judgment, '存在几何沟通条件')
})

test('旧富水性区间、余量边界与危险性分档', () => {
  const { richness, channel, hazard } = staticConfig.levels
  assert.deepEqual([0.00964, 0.0906, 0.1112, 0.1319, 0.1526, 0.248].map(q => calculateAscendingRiskLevel(q, richness)), [1, 2, 3, 4, 5, 5])
  assert.deepEqual([15, 14.999, 10, 9.999, 5, 4.999, 0, -0.001].map(delta => calculateWaterChannelRiskLevel(1, delta, channel)), [1, 2, 2, 3, 3, 4, 4, 5])
  assert.equal(calculateWaterChannelRiskLevel(0, 0, channel), 5)
  assert.deepEqual([1, 1.3999, 1.4, 2.4, 3.4, 4.4, 5].map(r => calculateAscendingRiskLevel(r, hazard)), [1, 1, 2, 3, 4, 5, 5])
  assert.equal(calculateHazardIndex(2, 1, params.weights), 1.4)
  assert.equal(calculateAscendingRiskLevel(calculateHazardIndex(1, 5, params.weights), hazard), 4)
})

test('横坐标换算、一维插值和资料覆盖范围', () => {
  const advance = params.advance!
  assert.equal(calculateMiningProgress([easting, 4_200_000], advance), 0)
  assert.equal(calculateMiningProgress([easting - 1660, 4_190_000], advance), 1660)
  assert.equal(calculateMiningProgress([easting - 1660, 4_191_000], advance), 1660)
  const samples = [{ progress: 0, thickness: 2, easting }, { progress: 100, thickness: 4, easting: easting - 100 }]
  for (const p of [-0.01, 100.01]) assert.equal(interpolateThickness(samples, p), undefined)
  assert.deepEqual([0, 25, 100].map(p => interpolateThickness(samples, p)), [2, 2.5, 4])
})

test('完整离线三图、样点坐标转换、同格加权和裁剪面积', async t => {
  t.mock.method(globalThis, 'fetch', () => assert.fail('静态试算访问了网络'))
  const skewed = [face[0], [easting + 5, face[1][1] + 2], face[2], face[3]]
  const directory = await csvFixture(t, {
    [staticFiles.faces]: facesCsv('I040206', skewed),
    [staticFiles.richness]: fixtureSamples.replace('A,', '"A,引号""校验",'),
  })
  const result = await analyzeStaticRisk('I040206', directory, signal(), tiling)
  assert.equal(result.stage.status, '部分完成')
  assert.equal(result.sources.length, 4)
  assert.ok(result.sources.every(source => /^[a-f0-9]{64}$/.test(source.sha256)))
  const data = serializeRoofMaps(result.mapData!)
  assert.equal(data.samples[0].id, 'A,引号"校验')
  assert.equal(data.samples[0].x, easting - 100)
  assert.deepEqual(data.displayBounds, bounds(mine))
  const [rich, channel, hazard] = data.maps
  assert.deepEqual(data.maps.map(map => map.kind), ['richness', 'channel', 'hazard'])
  assert.equal(rich.grid.columns, 35)
  assert.equal(channel.grid.step[0], 10)
  assert.deepEqual(channel.grid, hazard.grid)
  assert.deepEqual(channel.calculationBoundary, skewed)
  const model = createWaterRichnessInterpolationModel(data.samples, staticConfig.interpolation)
  for (const [i, c] of channel.cells.entries()) {
    const h = hazard.cells[i]
    assert.deepEqual(h.at, c.at)
    assert.equal(h.index, c.index)
    assert.ok(contains(c.at, skewed))
    assert.equal(h.area, c.area)
    if (c.level) {
      assert.ok(c.progress! >= -1e-8 && c.progress! <= 80 + 1e-8)
      assert.equal(h.q, model.predict(c.at).value)
      assert.equal(h.channelLevel, c.level)
      assert.equal(h.risk, calculateHazardIndex(h.richnessLevel!, c.level, params.weights))
      assert.deepEqual(h.fracture, c.fracture)
    }
  }
  for (const map of data.maps) {
    const summary = result.summaries[0].rows.filter(row => row.分区图 === map.title)
    close(summary.reduce((sum, row) => sum + Number(row['面积(m²)']), 0), polygonArea(map.calculationBoundary))
    close(summary.reduce((sum, row) => sum + Number(row['占计算范围面积(%)']), 0), 100)
  }
  assert.ok(result.summaries[0].rows.some(row => row.分区图 === channel.title && row.等级 === null && Number(row['面积(m²)']) > 0))
  assert.equal(result.tables.find(table => table.title === '回采进尺与煤厚样点试算')!.rows.length, 3)
})

test('凹多边形内部与多个分离裁剪片的面积守恒', async () => {
  const polygon: [number, number][] = [[0, 0], [8, 0], [8, 9], [6, 9], [6, 3], [2, 3], [2, 9], [0, 9]]
  const cells = await gridCells(gridLayout(bounds(polygon), 0, 5), polygon, signal())
  close(cells.reduce((sum, cell) => sum + cell.clippedAreaM2, 0), 48)
  assert.ok(cells.every(cell => contains(cell.calculationPoint, polygon)))
})

test('同编号独立外环可展示，重复或叠加边界不进入计算', async t => {
  const left = [[easting + 51, 4199950], [easting + 60, 4199950], [easting + 60, 4199960], [easting + 51, 4199960]]
  const extra = left.map((point, index) => ['OTHER', index + 1, ...point].join(',')).join('\n')
  const directory = await csvFixture(t, { [staticFiles.faces]: facesCsv() + '\n' + extra })
  const result = await analyzeStaticRisk('I040206', directory, signal(), tiling)
  assert.equal(result.mapData?.workfaces.filter(item => item.id === 'OTHER').length, 2)
  const duplicate = left.map((point, index) => ['OTHER', index + 1, ...point].join(',')).join('\n')
  const invalid = await csvFixture(t, { [staticFiles.faces]: facesCsv() + '\n' + extra + '\n' + duplicate })
  const checked = await analyzeStaticRisk('I040206', invalid, signal(), tiling)
  assert.match(checked.stage.reason, /OTHER.*交叠/)
})

test('缺失边界和重复样点明确部分交付，新增工作面仅需配置和数据', async t => {
  const directory = await csvFixture(t, { [staticFiles.faces]: facesCsv('NEW-1') })
  const missing = await analyzeStaticRisk('I040206', directory, signal(), tiling)
  assert.match(missing.stage.reason, /缺少真实边界/)
  assert.deepEqual(missing.mapData?.maps.map(map => map.kind), ['richness'])
  const expanded = { ...tiling, workfaces: { ...tiling.workfaces, 'NEW-1': params } }
  const added = await analyzeStaticRisk('NEW-1', directory, signal(), expanded)
  assert.equal(added.mapData?.maps.length, 3)
  assert.equal(added.stage.status, '成功')
  await unlink(join(directory, staticFiles.richness))
  const noRichness = await analyzeStaticRisk('NEW-1', directory, signal(), expanded)
  assert.deepEqual(noRichness.mapData?.maps.map(map => map.kind), ['channel'])
  assert.match(noRichness.stage.reason, /缺少本地 CSV/)

  const invalid = await csvFixture(t, {
    [staticFiles.richness]: fixtureSamples + '\nA,4199999,36390220,0.11',
    [thicknessFile]: '回采进尺(m),位置横坐标Y,煤厚/采高(m)\n0,1,2\n80,2,4',
  })
  const rejected = await analyzeStaticRisk('I040206', invalid, signal(), tiling)
  assert.match(rejected.stage.reason, /样点编号存在重复/)
  assert.match(rejected.stage.reason, /横坐标与配置的回采进尺不一致/)
  assert.equal(rejected.mapData, undefined)
  assert.ok(rejected.tables.some(table => table.title === '回采进尺与煤厚样点试算'))
})

test('异常模型报告 IDW 回退，静态计算支持在途取消', async t => {
  const points = [0, 1, 2].map(x => ({ x, y: 0, value: x + 1 }))
  const model = createWaterRichnessInterpolationModel(points, staticConfig.interpolation)
  assert.equal(model.method, '反距离加权')
  assert.match(model.fallback!, /共线/)
  assert.equal(model.predict([1, 0]).value, 2)
  const directory = await csvFixture(t)
  const controller = new AbortController()
  const run = analyzeStaticRisk('I040206', directory, controller.signal)
  setImmediate(() => controller.abort())
  await assert.rejects(run, /abort/i)
})


test('普通业务数据可直接计算三图，明确保护对象、回退原因和未分级面积', async () => {
  const result = await analyzeStaticRisk('I040206', {
    mine: mine.map(([x, y]) => [x, y]),
    workfaces: { valid: [{ id: 'I040206', boundary: face.map(([x, y]) => [x, y]) }], invalid: new Map() },
    samples: [0, 1, 2].map(i => ({ id: String(i), x: easting - i * 10, y: 4_200_000, value: 0.1 + i * 0.01 })),
    thickness: [{ progress: 0, easting, thickness: 5 }, { progress: 80, easting: easting - 80, thickness: 11 }],
    sources: [], issues: [],
  }, signal(), tiling)
  const [rich, channel, hazard] = result.mapData!.maps
  assert.deepEqual([rich.kind, channel.kind, hazard.kind], ['richness', 'channel', 'hazard'])
  assert.ok(rich.cells.every(cell => cell.interpolationFallbackReason && !cell.unclassifiedReason))
  assert.ok(channel.cells.some(cell => cell.unclassifiedReason?.includes('适用范围') && cell.classifiedAreaM2 === 0 && cell.coveredAreaM2 > 0))
  assert.ok(channel.cells.some(cell => cell.fracture?.primaryProtection.object.id === 'quaternary'))
  assert.ok(channel.cells.some(cell => cell.fracture?.auxiliaryProtection[0].object.id === 'ziluo'))
  for (const [i, cell] of channel.cells.entries()) {
    assert.deepEqual(hazard.cells[i].calculationPoint, cell.calculationPoint)
    assert.equal(hazard.cells[i].classifiedAreaM2, cell.classifiedAreaM2)
  }
  close(channel.cells.reduce((area, cell) => area + cell.clippedAreaM2, 0), polygonArea(channel.calculationBoundary))
  assert.equal(result.stage.status, '部分完成')
})
