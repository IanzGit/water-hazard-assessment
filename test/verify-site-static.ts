/** 默认复验插件内 data/ 的现场 CSV，也可传入构建产物目录；不输出坐标或原始数据。 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { serializeRoofMaps } from '../src/services/roof-water-warning/index.ts'
import { resolve } from 'node:path'
import { analyzeStaticRisk, calculateMiningProgress, polygonArea } from '../src/services/roof-water-warning/static-assessment.ts'
import { mineCatalogFile, staticSourceFolder } from '../src/services/roof-water-warning/config.ts'
import { loadMineCatalog, resolveAssessmentTarget } from '../src/services/roof-water-warning/mine-catalog.ts'

const source = process.argv[2] ?? process.env.WATER_HAZARD_STATIC_DATA_DIR ?? resolve(import.meta.dirname, '..', staticSourceFolder)
const catalog = await loadMineCatalog(process.argv[3] ?? resolve(import.meta.dirname, '..', mineCatalogFile))
const { static: staticConfig } = resolveAssessmentTarget(catalog, 'I040206', 'hongliu')
assert.ok(staticConfig?.workface?.advance)
const result = await analyzeStaticRisk('I040206', resolve(source), AbortSignal.timeout(20_000), staticConfig)
const samples = result.tables.find(table => table.title === '回采进尺与煤厚样点试算')?.rows ?? []
const expectedProgress = [...Array.from({ length: 17 }, (_, i) => i * 100), 1660]
assert.deepEqual(samples.map(row => row['回采进尺(m)']), expectedProgress, result.stage.reason)
const close = (actual: unknown, value: number, epsilon = 1e-8) =>
  assert.ok(typeof actual === 'number' && Math.abs(actual - value) < epsilon, `${actual} 与 ${value} 不一致`)
for (const row of samples) {
  const progress = Number(row['回采进尺(m)'])
  const m = Number(row['煤厚(m)'])
  close(calculateMiningProgress([Number(row['原表横坐标Y(m)']), 0], staticConfig.workface.advance), progress)
  const empirical = m < 3 ? 20 * Math.sqrt(m) + 10 : 20 * m + 10
  const ratio = 19.04 * m
  const control = Math.max(empirical, ratio)
  for (const [column, value] of Object.entries({
    '经验高度(m)': empirical, '裂采比高度(m)': ratio, '控制高度(m)': control, '所需保护层(m)': 7 * m,
    '所需总防护高度(m)': control + 7 * m,
    '第四系剩余厚度(m)': 129 - control, '第四系最终余量(m)': 129 - control - 7 * m,
    '直罗组下段含水层剩余厚度(m)': 4.93 - control, '直罗组下段含水层最终余量(m)': 4.93 - control - 7 * m,
  })) close(row[column], value)
  assert.equal(row.直罗组下段含水层几何判定, '存在几何沟通条件')
  const remaining = 129 - control
  const margin = remaining - 7 * m
  assert.equal(row.第四系几何判定, remaining <= 0 ? '存在几何沟通条件' : margin < 0 ? '保护层厚度不足' : '满足名义保护厚度')
}
const documentation = [
  [0, 111.4, 96.5, 111.4, 35.5, -106.5, 17.6, -17.9],
  [300, 43.3, 52.7, 52.7, 19.4, -47.8, 76.3, 56.9],
  [400, 38.6, 39.0, 39.0, 14.3, -34.1, 90.0, 75.7],
  [1660, 92.6, 78.6, 92.6, 28.9, -87.7, 36.4, 7.5],
]
for (const [progress, ...values] of documentation) {
  const row = samples.find(sample => sample['回采进尺(m)'] === progress)!
  for (const [i, column] of [
    '经验高度(m)', '裂采比高度(m)', '控制高度(m)', '所需保护层(m)', '直罗组下段含水层剩余厚度(m)', '第四系剩余厚度(m)',
  ].entries()) close(row[column], values[i], 0.051)
  // 原试算表的最后一列明确按已显示的一位小数相减，对应全精度可相差至 0.1 m。
  close(values[5] - values[3], values[6])
}

const data = serializeRoofMaps(result.mapData!)
assert.equal(data.workfaces.find(face => face.id === 'I040206')?.boundary.length, 51)
assert.equal(data.workfaces.length, 52)
assert.equal(data.samples.length, 13)
assert.deepEqual(data.maps.map(map => map.kind), ['richness', 'channel', 'hazard'], result.stage.reason)
assert.match(data.maps[0].method, /球状 Kriging/)
const [rich, channel, hazard] = data.maps
close(rich.cells.reduce((area, cell) => area + cell.area, 0), polygonArea(data.mineBoundary), 1e-3)
for (const [i, cell] of hazard.cells.entries()) {
  assert.equal(cell.index, channel.cells[i].index)
  if (cell.level) close(cell.risk, 0.4 * cell.richnessLevel! + 0.6 * channel.cells[i].level!)
}
const unclassified = result.summaries[0].rows.find(row => row.分区图 === channel.title && row.等级 === null)
assert.ok(Number(unclassified?.['面积(m²)']) > 0)
// 排序对象字段以排除序列化属性顺序的影响；保留数组顺序与全部数值精度。
const sha256 = (value: unknown) => createHash('sha256').update(JSON.stringify(value, (_, entry) =>
  entry && typeof entry === 'object' && !Array.isArray(entry)
    ? Object.fromEntries(Object.entries(entry).sort(([a], [b]) => a.localeCompare(b)))
    : entry,
)).digest('hex')
const fingerprints = Object.fromEntries(Object.entries({ ...result, mapData: data }).map(([name, value]) => [name, sha256(value)]))
console.log(JSON.stringify({
  fingerprints,
  samples: data.samples.length, thickness: samples.length, maps: data.maps.map(map => map.kind),
  kriging: rich.method, unclassifiedAreaM2: Number(unclassified?.['面积(m²)']).toFixed(2),
  unclassifiedPercent: Number(unclassified?.['占计算范围面积(%)']).toFixed(3),
}))
