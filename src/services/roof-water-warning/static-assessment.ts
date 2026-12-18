import { empirical, levelNames, staticConfig, type MiningAdvanceMapping, type WorkfaceConfig, type ProtectionObject } from './config.ts'
import { makeTable, type Row, type Stage, type Table } from './assessment-result.ts'
import { readStaticData, type StaticData, type CsvSource, type ThicknessSample, type RichnessSample } from './static-data.ts'
import { bounds, containedPolygon, contains, gridCells, gridLayout, polygonArea, clipPolygon, type XY, type Bounds, type GridLayout } from './geometry.ts'
import { createRichnessModel, type Prediction } from './richness-interpolation.ts'

type StaticConfig = typeof staticConfig
type Seam = StaticConfig['seams'][string]
type RichnessModel = ReturnType<typeof createRichnessModel>
export type ZoneLevel = 1 | 2 | 3 | 4 | 5
export type GeometryJudgment = '满足名义保护厚度' | '达到保护厚度临界值' | '保护层厚度不足' | '存在几何沟通条件'
export type ProtectionMargin = {
  object: ProtectionObject
  remainingThicknessM: number
  protectionMarginM: number
  judgment: GeometryJudgment
}
export type FractureResult = {
  empiricalHeightM: number
  ratioBasedHeightM: number
  controllingHeightM: number
  requiredProtectionThicknessM: number
  primaryProtection: ProtectionMargin
  auxiliaryProtection: ProtectionMargin[]
}
export type MapKind = 'richness' | 'channel' | 'hazard'
type AssessedRichnessSample = RichnessSample & { level?: ZoneLevel; insideMine?: boolean }
export type ZoneCell = {
  index: number
  calculationPoint: XY
  clippedAreaM2: number
  coveredAreaM2: number
  classifiedAreaM2: number
  level?: ZoneLevel
  q?: number
  richnessLevel?: ZoneLevel
  channelLevel?: ZoneLevel
  hazardIndex?: number
  progress?: number
  thickness?: number
  fracture?: FractureResult
  method?: Prediction['method']
  interpolationFallbackReason?: string
  unclassifiedReason?: string
}
export type StaticZoneMap = {
  kind: MapKind
  title: string
  unit: string
  levels: readonly string[]
  criteria: string[]
  method: string
  grid: GridLayout
  calculationBoundary: XY[]
  coverageBoundary?: XY[]
  cells: ZoneCell[]
}
export type StaticMaps = {
  workface: string
  mine: string
  richnessUnit: string
  displayBounds: Bounds
  mineBoundary: XY[]
  workfaces: { id: string; boundary: XY[] }[]
  protectionObjects: string[]
  samples: AssessedRichnessSample[]
  maps: StaticZoneMap[]
}

export type StaticStageResult = {
  stage: Stage
  tables: Table[]
  summaries: Table[]
  sources: CsvSource[]
  mapData?: StaticMaps
}

/** 输入、三图计算和阶段结果依次展开，任何一项资料缺失仍可交付其余结果。 */
export async function analyzeStaticRisk(
  workface: string, directory: string, signal: AbortSignal, config: StaticConfig = staticConfig,
): Promise<StaticStageResult> {
  const face = Object.hasOwn(config.workfaces, workface) ? config.workfaces[workface] : undefined
  const data = await readStaticData(directory, face?.thicknessFile, signal)
  return calculateStaticRisk(workface, data, signal, config)
}

export async function calculateStaticRisk(
  workface: string, data: StaticData, signal: AbortSignal, config: StaticConfig = staticConfig,
): Promise<StaticStageResult> {
  signal.throwIfAborted()
  const { mine, workfaces, thickness } = data
  const sources = [...data.sources].sort((a, b) => a.file.localeCompare(b.file))
  const issues = [...data.issues]
  const face = Object.hasOwn(config.workfaces, workface) ? config.workfaces[workface] : undefined
  const targets = workfaces?.valid.filter(item => item.id === workface) ?? []
  if (!face && !targets.length && !workfaces?.invalid.has(workface)) {
    return {
      stage: { stage: '静态指标', status: '未执行', reason: [`工作面 ${workface} 未列入${config.mine}本地静态资料`, ...issues].join('；') },
      tables: [], summaries: [], sources: [],
    }
  }
  function issue(label: string, error: unknown) {
    signal.throwIfAborted()
    issues.push(`${label}：${(error as Error).message}`)
  }
  const target = targets.length === 1 ? targets[0].boundary : undefined
  if (!target) {
    const reason = targets.length > 1 ? '有多个独立外环，需确认目标计算边界'
      : workfaces?.invalid.get(workface) ?? '在本地 CSV 中缺少真实边界'
    issues.push(`工作面 ${workface} ${reason}`)
  }
  for (const [id, issue] of workfaces?.invalid ?? []) {
    if (id !== workface) issues.push(`底图略去工作面 ${id || '（编号空）'}：${issue}`)
  }
  if (!face) issues.push(`工作面 ${workface} 未配置静态煤层与计算参数`)

  const maps: StaticZoneMap[] = []
  let richnessMap: StaticZoneMap | undefined
  let richnessBreaks: readonly number[] | undefined
  try {
    validateBreaks(config.levels.richness)
    if (!config.richnessUnit.trim()) throw new Error('单位涌水量单位未确认')
    richnessBreaks = config.levels.richness
  } catch (error) {
    issue('富水性规则', error)
  }
  const samples = data.samples?.map(sample => ({
    ...sample,
    level: richnessBreaks ? ascendingLevel(sample.value, richnessBreaks) : undefined,
    insideMine: mine && contains([sample.x, sample.y], mine),
  }))
  let model: RichnessModel | undefined
  if (samples && richnessBreaks && mine) {
    try {
      const { minimumSamples, variogramBins, idwPower } = config.interpolation
      if (!Number.isSafeInteger(minimumSamples) || minimumSamples < 3 ||
        !Number.isSafeInteger(variogramBins) || variogramBins < 2 ||
        !Number.isFinite(idwPower) || idwPower <= 0) throw new Error('插值参数无效')
      model = createRichnessModel(samples, config.interpolation)
    } catch (error) { issue('富水性插值', error) }
    if (model) {
      try {
        richnessMap = await calculateRichnessMap(mine, model, richnessBreaks, config, signal)
        maps.push(richnessMap)
      } catch (error) { issue('富水性网格', error) }
    }
  }

  let seam: Seam | undefined
  if (face) {
    try { seam = validateFace(config, face) }
    catch (error) { issue('静态工作面配置', error) }
  }
  let advance: MiningAdvanceMapping | undefined
  if (thickness && face) {
    try { advance = validateAdvance(face.advance, thickness) }
    catch (error) { issue('回采进尺坐标', error) }
  }
  let channelMap: StaticZoneMap | undefined
  let hazardMap: StaticZoneMap | undefined
  if (face && seam && advance && thickness && mine && target) {
    try {
      channelMap = await calculateFractureZoneMap(target, mine, thickness, advance, face, seam, config, signal)
      if (channelMap.cells.some(cell => cell.level)) maps.push(channelMap)
      else issues.push('目标工作面没有满足煤厚覆盖及经验公式适用条件的网格')
      if (model && richnessBreaks) {
        try {
          hazardMap = calculateHazardMap(channelMap, model, richnessBreaks, face, config)
          if (hazardMap.cells.some(cell => cell.level)) maps.push(hazardMap)
        } catch (error) { issue('危险性规则', error) }
      }
    } catch (error) { issue('工作面网格', error) }
  }

  const summaries = maps.map(calculateZoneAreaStatistics)
  const gaps = summaries.some(summary => summary.unclassifiedAreaM2 > 0)
  if (gaps) issues.push('工作面存在未分级面积，见分区面积统计')
  const names = face ? [face.primaryAquifer, ...face.auxiliaryAquifers].map(object => object.name) : []
  const areaTable = makeTable('静态分区面积统计', summaries.flatMap(summary => summary.rows), maps.length === 3 && !gaps)
  const tables = buildStaticAssessmentTables({
    workface, config, samples, thickness, face, seam, names, richnessMap, channelMap, hazardMap, sources, issues, areaTable,
  })
  const stage: Stage = {
    stage: '静态指标',
    status: maps.length === 3 && !gaps ? '成功' : maps.length || samples?.length || thickness?.length ? '部分完成' : '失败',
    reason: [`本地 CSV 试算生成${maps.length}张图，${samples?.length ?? 0}个富水性样点，${thickness?.length ?? 0}个煤厚位置`, ...issues].join('；'),
  }
  return {
    stage, tables, summaries: areaTable.rows.length ? [areaTable] : [], sources,
    ...(mine && maps.length ? {
      mapData: { workface, mine: config.mine, richnessUnit: config.richnessUnit, mineBoundary: mine, displayBounds: bounds(mine),
        workfaces: workfaces?.valid ?? [], protectionObjects: names, samples: samples ?? [], maps },
    } : {}),
  }
}

export function ascendingLevel(value: number, breaks: readonly number[]): ZoneLevel {
  return (1 + breaks.filter(threshold => value >= threshold).length) as ZoneLevel
}

async function calculateRichnessMap(mine: XY[], model: RichnessModel, breaks: readonly number[], config: StaticConfig, signal: AbortSignal): Promise<StaticZoneMap> {
  const nodes = config.grid.mineNodes
  if (!Number.isSafeInteger(nodes) || nodes < 2 || nodes > 700) throw new Error('矿区网格节点数无效')
  const grid = gridLayout(bounds(mine), nodes)
  const cells = (await gridCells(grid, mine, signal)).map(({ index, calculationPoint, clippedAreaM2, coveredAreaM2 }) => {
    const prediction = model.predict(calculationPoint)
    return { index, calculationPoint, clippedAreaM2, coveredAreaM2, classifiedAreaM2: clippedAreaM2,
      q: prediction.value, level: ascendingLevel(prediction.value, breaks), method: prediction.method,
      interpolationFallbackReason: prediction.fallback }
  })
  const fallbackCount = cells.filter(cell => cell.interpolationFallbackReason).length
  return {
    kind: 'richness', title: '顶板含水层富水性分区图', unit: config.richnessUnit,
    levels: levelNames.richness, criteria: mapCriteria('richness', breaks),
    method: model.fallback ? `${model.method}（回退：${model.fallback}）` : `${model.method}（${fallbackCount}格回退至反距离加权）`,
    grid, calculationBoundary: mine, cells,
  }
}

function zeroIfClose(value: number) {
  return Math.abs(value) < 1e-9 ? 0 : value
}

export function calculateProtectionMargin(object: ProtectionObject, controllingHeightM: number, requiredProtectionThicknessM: number): ProtectionMargin {
  const remainingThicknessM = zeroIfClose(object.spacing - controllingHeightM)
  const protectionMarginM = zeroIfClose(remainingThicknessM - requiredProtectionThicknessM)
  let judgment: GeometryJudgment = '满足名义保护厚度'
  if (remainingThicknessM <= 0) judgment = '存在几何沟通条件'
  else if (protectionMarginM < 0) judgment = '保护层厚度不足'
  else if (protectionMarginM === 0) judgment = '达到保护厚度临界值'
  return { object, remainingThicknessM, protectionMarginM, judgment }
}

/** 方案 A：试算时局部煤厚同时用于采厚与所需保护层；经验公式不可外推。 */
export function calculateFractureHeight(thickness: number, seam: Seam, face: WorkfaceConfig): FractureResult | undefined {
  if (!Number.isFinite(thickness) || thickness < empirical.minimum || thickness > empirical.maximum) return
  const empiricalHeightM = empirical.factor * (thickness < empirical.split ? Math.sqrt(thickness) : thickness) + empirical.offset
  const ratioBasedHeightM = seam.fractureMiningRatio * thickness
  const controllingHeightM = Math.max(empiricalHeightM, ratioBasedHeightM)
  const requiredProtectionThicknessM = seam.protectionFactor * thickness
  return {
    empiricalHeightM, ratioBasedHeightM, controllingHeightM, requiredProtectionThicknessM,
    primaryProtection: calculateProtectionMargin(face.primaryAquifer, controllingHeightM, requiredProtectionThicknessM),
    auxiliaryProtection: face.auxiliaryAquifers.map(object => calculateProtectionMargin(object, controllingHeightM, requiredProtectionThicknessM)),
  }
}

export function advanceAt([x, y]: XY, { origin, direction, metersPerCoordinate }: MiningAdvanceMapping): number {
  return ((x - origin[0]) * direction[0] + (y - origin[1]) * direction[1]) * metersPerCoordinate
}

function progressClip(b: Bounds, advance: MiningAdvanceMapping, min: number, max: number) {
  const sides = [(p: XY) => advanceAt(p, advance) - min, (p: XY) => max - advanceAt(p, advance)]
  const rectangle: XY[] = [[b.xmin, b.ymin], [b.xmax, b.ymin], [b.xmax, b.ymax], [b.xmin, b.ymax]]
  return { sides, boundary: sides.reduce(clipPolygon, rectangle) }
}

export function interpolateThickness(samples: ThicknessSample[], progress: number): number | undefined {
  let low = 0
  let high = samples.length - 1
  if (!Number.isFinite(progress) || progress < samples[low].progress - 1e-8 || progress > samples[high].progress + 1e-8) return
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2)
    if (samples[middle].progress <= progress) low = middle
    else high = middle
  }
  const start = samples[low]
  const end = samples[high]
  const fraction = Math.max(0, Math.min(1, (progress - start.progress) / (end.progress - start.progress)))
  return start.thickness + fraction * (end.thickness - start.thickness)
}

export function channelLevel(remaining: number, margin: number, breaks: readonly number[]): ZoneLevel {
  return remaining <= 0 ? 5 : (1 + breaks.filter(threshold => margin < threshold).length) as ZoneLevel
}

async function calculateFractureZoneMap(target: XY[], mine: XY[], thickness: ThicknessSample[], advance: MiningAdvanceMapping,
  face: WorkfaceConfig, seam: Seam, config: StaticConfig, signal: AbortSignal): Promise<StaticZoneMap> {
  if (!containedPolygon(target, mine)) throw new Error('工作面真实边界超出井田边界，需核对坐标')
  validateBreaks(config.levels.channel, -1)
  const b = bounds(target)
  const grid = gridLayout(b, config.grid.mineNodes, config.grid.faceSpacing)
  if (grid.columns * grid.rows > 500_000) throw new Error('工作面网格过密，需核对坐标与分辨率')
  const last = thickness[thickness.length - 1]
  if (last.progress > face.length) throw new Error('煤厚资料回采进尺超过工作面配置长度')
  const coverage = progressClip(b, advance, thickness[0].progress, last.progress)
  const cells = (await gridCells(grid, target, signal, coverage.sides)).map(({ index, calculationPoint, clippedAreaM2, coveredAreaM2 }): ZoneCell => {
    const progress = advanceAt(calculationPoint, advance)
    const local = coveredAreaM2 > 1e-9 ? interpolateThickness(thickness, progress) : undefined
    const fracture = local === undefined ? undefined : calculateFractureHeight(local, seam, face)
    const primary = fracture?.primaryProtection
    const level = primary && channelLevel(primary.remainingThicknessM, primary.protectionMarginM, config.levels.channel)
    const unclassifiedReason = level ? undefined : local === undefined ? '超出煤厚资料覆盖范围' : '煤厚超出经验公式 1～10 m 适用范围'
    return { index, calculationPoint, clippedAreaM2, coveredAreaM2, classifiedAreaM2: level ? coveredAreaM2 : 0,
      progress, thickness: local, fracture, level, unclassifiedReason }
  })
  return {
    grid, calculationBoundary: target, coverageBoundary: coverage.boundary,
    kind: 'channel', title: '顶板导水裂隙带分区图', unit: 'm',
    levels: levelNames.channel, criteria: mapCriteria('channel', config.levels.channel),
    method: `进尺分段线性插值、方案 A 几何校核（${face.primaryAquifer.name}分区）`, cells,
  }
}

export function calculateHazardIndex(richness: ZoneLevel, channel: ZoneLevel, weights: WorkfaceConfig['weights']): number {
  // 避免二进制浮点运算使理论上等于分界的结果落入前一档。
  return Number((weights.richness * richness + weights.channel * channel).toFixed(12))
}

function calculateHazardMap(channelMap: StaticZoneMap, model: RichnessModel, richnessBreaks: readonly number[],
  face: WorkfaceConfig, config: StaticConfig): StaticZoneMap {
  validateBreaks(config.levels.hazard)
  const { richness, channel } = face.weights
  if (![richness, channel].every(n => Number.isFinite(n) && n >= 0 && n <= 1) ||
    Math.abs(richness + channel - 1) > 1e-12) throw new Error('危险性权重无效，两项之和须为 1')
  // 共享导水通道网格及其代表点，富水性在该点预测，绝不使用已渲染图的像素。
  const cells = channelMap.cells.map((cell): ZoneCell => {
    if (!cell.level) return { ...cell }
    const prediction = model.predict(cell.calculationPoint)
    const richnessLevel = ascendingLevel(prediction.value, richnessBreaks)
    const hazardIndex = calculateHazardIndex(richnessLevel, cell.level, face.weights)
    return { ...cell, level: ascendingLevel(hazardIndex, config.levels.hazard), q: prediction.value,
      richnessLevel, channelLevel: cell.level, hazardIndex, method: prediction.method,
      interpolationFallbackReason: prediction.fallback }
  })
  const fallbackCount = cells.filter(cell => cell.method === '反距离加权').length
  return {
    ...channelMap, kind: 'hazard', title: '顶板水害危险性分区图', unit: '',
    levels: levelNames.hazard, criteria: mapCriteria('hazard', config.levels.hazard),
    method: `同格加权叠加，复用富水性模型（${fallbackCount}格使用反距离加权）`, cells,
  }
}

function validateBreaks(breaks: readonly number[], direction = 1) {
  if (breaks.length !== 4 || breaks.some((n, i) => !Number.isFinite(n) || (i > 0 && direction * (n - breaks[i - 1]) <= 0))) {
    throw new Error('五级分档的四个边界值无效')
  }
}

function validateFace(config: StaticConfig, face: WorkfaceConfig): Seam {
  const seam = Object.hasOwn(config.seams, face.seam) ? config.seams[face.seam] : undefined
  if (!seam || [seam.fractureMiningRatio, seam.protectionFactor, face.width, face.length, face.designHeight, config.grid.faceSpacing]
    .some(n => !Number.isFinite(n) || n <= 0)) {
    throw new Error('工作面、煤层或网格参数缺失或无效')
  }
  const objects = [face.primaryAquifer, ...face.auxiliaryAquifers]
  if (new Set(objects.map(o => o.name)).size !== objects.length ||
    objects.some(o => !o.name.trim() || !Number.isFinite(o.spacing) || o.spacing < 0)) {
    throw new Error('保护对象名称重复或参考间距无效')
  }
  return seam
}

function validateAdvance(advance: MiningAdvanceMapping | undefined, samples: ThicknessSample[]) {
  if (!advance) throw new Error('缺少已确认的工作面推进方向与进尺坐标换算参数')
  if (![...advance.origin, ...advance.direction, advance.metersPerCoordinate].every(Number.isFinite) ||
    advance.metersPerCoordinate <= 0 || Math.abs(Math.hypot(...advance.direction) - 1) > 1e-8) {
    throw new Error('推进方向或进尺坐标换算配置无效')
  }
  if (advance.verifyCsvEasting && (advance.direction[1] !== 0 || samples.some(sample =>
    Math.abs(advanceAt([sample.easting, advance.origin[1]], advance) - sample.progress) > 0.01))) {
    throw new Error('煤厚 CSV 的横坐标与配置的回采进尺不一致')
  }
  return advance
}

function fractureColumns(names: string[], fracture?: FractureResult): Row {
  const protection = fracture ? [fracture.primaryProtection, ...fracture.auxiliaryProtection] : []
  return {
    '经验高度(m)': fracture?.empiricalHeightM ?? null,
    '裂采比高度(m)': fracture?.ratioBasedHeightM ?? null,
    '控制高度(m)': fracture?.controllingHeightM ?? null,
    '所需保护层(m)': fracture?.requiredProtectionThicknessM ?? null,
    '所需总防护高度(m)': fracture ? fracture.controllingHeightM + fracture.requiredProtectionThicknessM : null,
    ...Object.fromEntries(names.flatMap(name => {
      const result = protection.find(item => item.object.name === name)
      return [
        [`${name}剩余厚度(m)`, result?.remainingThicknessM ?? null],
        [`${name}最终余量(m)`, result?.protectionMarginM ?? null],
        [`${name}几何判定`, result?.judgment ?? null],
      ]
    })),
  }
}

function mapCriteria(kind: MapKind, breaks: readonly number[]) {
  if (kind === 'channel') return [
    `ΔH ≥ ${breaks[0]} m`,
    ...breaks.slice(1).map((n, i) => `${n} ≤ ΔH < ${breaks[i]} m`),
    `ΔH < ${breaks[3]} m 或剩余厚度 ≤ 0 m`,
  ]
  const variable = kind === 'richness' ? 'q' : 'R'
  return [
    kind === 'richness' ? `${variable} < ${breaks[0]}` : `1 ≤ ${variable} < ${breaks[0]}`,
    ...breaks.slice(1).map((n, i) => `${breaks[i]} ≤ ${variable} < ${n}`),
    kind === 'richness' ? `${variable} ≥ ${breaks[3]}` : `${breaks[3]} ≤ ${variable} ≤ 5`,
  ]
}

function calculateZoneAreaStatistics(map: StaticZoneMap) {
  const totalClippedAreaM2 = polygonArea(map.calculationBoundary)
  const classifiedAreaByLevelM2 = map.levels.map((_, i) => map.cells.reduce((sum, cell) => cell.level === i + 1 ? sum + cell.classifiedAreaM2 : sum, 0))
  const remainder = totalClippedAreaM2 - classifiedAreaByLevelM2.reduce((sum, value) => sum + value, 0)
  const unclassifiedAreaM2 = remainder > Math.max(1e-4, totalClippedAreaM2 * 1e-9) ? remainder : 0
  const rows: Row[] = [...classifiedAreaByLevelM2, unclassifiedAreaM2].map((value, i) => ({
    分区图: map.title,
    等级: i < classifiedAreaByLevelM2.length ? i + 1 : null,
    分区: map.levels[i] ?? '未参与分级',
    判据: map.criteria[i] ?? (map.kind === 'richness' ? '无有效插值' : '煤厚超出资料覆盖或公式适用范围'),
    '面积(m²)': value,
    '占计算范围面积(%)': value / totalClippedAreaM2 * 100,
    实际方法: map.method,
  }))
  return { unclassifiedAreaM2, rows }
}

function buildStaticAssessmentTables({
  workface, config, samples, thickness, face, seam, names, richnessMap, channelMap, hazardMap, sources, issues, areaTable,
}: {
  workface: string
  config: StaticConfig
  samples?: AssessedRichnessSample[]
  thickness?: ThicknessSample[]
  face?: WorkfaceConfig
  seam?: Seam
  names: string[]
  richnessMap?: StaticZoneMap
  channelMap?: StaticZoneMap
  hazardMap?: StaticZoneMap
  sources: CsvSource[]
  issues: string[]
  areaTable: Table
}): Table[] {
  const tables: Table[] = []
  const parameterRows: Row[] = [
    { 项目: '资料来源', 取值: '本地 CSV', 依据: '煤厚文件位置横坐标 Y 为东向坐标；涌水量 CSV 的 Y 为东向、X 为北向；边界 CSV 的 X 为东向、Y 为北向' },
    { 项目: '富水性口径', 取值: config.richnessUnit, 依据: '沿用旧五级阈值试算，区间外归首尾两档；全部有效样点参与拟合，矿外样点在明细标记' },
    { 项目: '网格面积', 取值: '按物理面积统计', 依据: '真实边界与网格相交，按计算代表位置分级，以矿区或目标工作面总面积为占比分母' },
  ]
  if (samples) tables.push(makeTable('原始单位涌水量样点', samples.map(sample => ({
      编号: sample.id, '原表X/北向(m)': sample.y, '原表Y/东向(m)': sample.x, q: sample.value,
      单位: config.richnessUnit || null, 富水性等级: sample.level ?? null,
      井田内: sample.insideMine === undefined ? null : sample.insideMine ? '是' : '否',
    }))))
  if (richnessMap) tables.push(makeTable('全矿富水性网格明细', richnessMap.cells.map(cell => ({
    网格编号: cell.index, '东向(m)': cell.calculationPoint[0], '北向(m)': cell.calculationPoint[1], '裁剪面积(m²)': cell.classifiedAreaM2,
    q: cell.q ?? null, 单位: config.richnessUnit, 富水性等级: cell.level ?? null, 实际方法: cell.method ?? null, 插值回退原因: cell.interpolationFallbackReason ?? null,
  }))))
  if (face && seam) {
    parameterRows.push(
      { 项目: '工作面及煤层', 取值: `${workface} / ${face.seam}`, 依据: seam.basis },
      { 项目: '设计走向、倾向及采高(m)', 取值: `${face.length} / ${face.width} / ${face.designHeight}`, 依据: '实施方案；方案 A 使用局部煤厚计算裂隙高度与所需保护层' },
      { 项目: '裂采比及保护层系数', 取值: `${seam.fractureMiningRatio} / ${seam.protectionFactor}`, 依据: seam.basis },
      ...[face.primaryAquifer, ...face.auxiliaryAquifers].map(object => ({
        项目: `${object.name}参考间距(m)`, 取值: object.spacing, 依据: object.basis,
      })),
      { 项目: '富水性及导水通道权重', 取值: `${face.weights.richness} / ${face.weights.channel}`, 依据: '本次重构确认的加权指数试算规则' },
      { 项目: '进尺坐标换算', 取值: face.advance ? JSON.stringify(face.advance) : null, 依据: '工作面配置；同进尺位置采用相同煤厚' },
    )
  }
  if (thickness && face) {
    tables.push(makeTable('回采进尺与煤厚样点试算', thickness.map(sample => {
      const fracture = seam && calculateFractureHeight(sample.thickness, seam, face)
      return {
        '回采进尺(m)': sample.progress, '原表横坐标Y(m)': sample.easting, '煤厚(m)': sample.thickness,
        ...fractureColumns(names, fracture),
        缺项: fracture ? null : seam ? '煤厚超出经验公式 1～10 m 适用范围' : '煤层或工作面配置无效',
      }
    }), Boolean(seam) && thickness.every(({ thickness }) => thickness >= empirical.minimum && thickness <= empirical.maximum)))
  }
  if (channelMap) {
    const rows = channelMap.cells.map((cell, i): Row => {
      const hazard = hazardMap?.cells[i]
      return {
        网格编号: cell.index, '东向(m)': cell.calculationPoint[0], '北向(m)': cell.calculationPoint[1],
        '工作面裁剪面积(m²)': cell.clippedAreaM2, '煤厚资料覆盖面积(m²)': cell.coveredAreaM2, '已分级面积(m²)': cell.classifiedAreaM2,
        '回采进尺(m)': cell.progress ?? null, '煤厚(m)': cell.thickness ?? null,
        ...fractureColumns(names, cell.fracture),
        导水通道等级: cell.level ?? null, q: hazard?.q ?? null, 富水性等级: hazard?.richnessLevel ?? null,
        危险性指数: hazard?.hazardIndex ?? null, 危险性等级: hazard?.level ?? null,
        富水性实际方法: hazard?.method ?? null, 插值回退原因: hazard?.interpolationFallbackReason ?? null,
        缺项: cell.unclassifiedReason ?? (hazard?.level ? null : '危险性所需富水性模型或参数缺失'),
      }
    })
    tables.push(makeTable('工作面导水裂隙带与危险性同格计算明细', rows, rows.every(row =>
      row.缺项 === null && Math.abs(Number(row['工作面裁剪面积(m²)']) - Number(row['已分级面积(m²)'])) < 1e-6)))
  }
  parameterRows.push(...sources.map(source => ({
    项目: source.file, 取值: source.sha256, 依据: '本次实际读取文件 SHA-256',
  })))
  parameterRows.push(...issues.map(issue => ({ 项目: '资料或计算说明', 取值: issue, 依据: null })))
  tables.push(makeTable('静态数据来源与计算参数', parameterRows))
  if (areaTable.rows.length) tables.push(areaTable)
  return tables
}
