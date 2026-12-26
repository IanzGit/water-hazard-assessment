import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { setImmediate as yieldTurn } from 'node:timers/promises'
import {
  GRID_LIMITS, WORKFACE_CODE_PATTERN, type XY, type Bounds,
  type GridLayout, type StaticMapKind, type StaticZoneLevel, type ProtectionJudgment, type AssessmentStage, type AssessmentTable, type AssessmentRow,
} from './config.ts'
import {
  resolveCatalogCsvPath, type MiningAdvanceMapping, type WorkfaceConfig, type ProtectionObject,
  type SeamConfig, type StaticAssessmentConfig,
} from './mine-catalog.ts'

const STATIC_ZONE_NAMES = {
  richness: ['弱富水区', '较弱富水区', '一般富水区', '较强富水区', '富水区'],
  channel: ['1级', '2级', '3级', '4级', '5级'],
  hazard: ['相对安全区', '较安全区', '过渡区', '较危险区', '危险区'],
} as const

export type CsvSource = { file: string; sha256: string }
/** 单位涌水量 q 的单位由本矿 richnessUnit 指定，坐标一律按东、北顺序使用。 */
export type SpecificCapacityPoint = { eastingM: number; northingM: number; specificCapacity: number }
export type RichnessSample = SpecificCapacityPoint & { id: string }
export type WorkfaceBoundaries = { valid: { id: string; boundary: XY[] }[]; invalid: Map<string, string> }
export type ThicknessSample = { progressM: number; eastingM: number; coalThicknessM: number }
type CsvRow = { line: number; fields: Record<string, string> }

export type StaticObservations = {
  mineBoundary?: XY[]
  workfaceBoundaries?: WorkfaceBoundaries
  richnessSamples?: RichnessSample[]
  thicknessSamples?: ThicknessSample[]
  sources: CsvSource[]
  issues: string[]
}

export type RichnessPrediction = { specificCapacity: number; method: '球状 Kriging' | '反距离加权'; fallback?: string }
type RichnessModel = ReturnType<typeof buildRichnessModel>
export type AquiferProtectionAssessment = {
  aquifer: ProtectionObject
  remainingThicknessM: number
  protectionMarginM: number
  judgment: ProtectionJudgment
}
export type FractureAssessment = {
  empiricalHeightM: number
  ratioBasedHeightM: number
  controllingHeightM: number
  requiredProtectionThicknessM: number
  primaryProtection: AquiferProtectionAssessment
  auxiliaryProtection: AquiferProtectionAssessment[]
}
type AssessedRichnessSample = RichnessSample & { level?: StaticZoneLevel; isInsideMine?: boolean }
export type StaticZoneCell = {
  index: number
  calculationPoint: XY
  clippedAreaM2: number
  coveredAreaM2: number
  classifiedAreaM2: number
  level?: StaticZoneLevel
  specificCapacity?: number
  richnessLevel?: StaticZoneLevel
  channelLevel?: StaticZoneLevel
  hazardIndex?: number
  progressM?: number
  coalThicknessM?: number
  fracture?: FractureAssessment
  method?: RichnessPrediction['method']
  interpolationFallbackReason?: string
  unclassifiedReason?: string
}
export type StaticZoneMap = {
  kind: StaticMapKind
  title: string
  unit: string
  levels: readonly string[]
  criteria: string[]
  method: string
  grid: GridLayout
  calculationBoundary: XY[]
  coverageBoundary?: XY[]
  cells: StaticZoneCell[]
}
export type StaticAssessmentMaps = {
  workface: string
  mineName: string
  richnessUnit: string
  displayBounds: Bounds
  mineBoundary: XY[]
  workfaceBoundaries: { id: string; boundary: XY[] }[]
  protectionObjectNames: string[]
  richnessSamples: AssessedRichnessSample[]
  maps: StaticZoneMap[]
}

/** 业务级静态数据缺口类别：只表达缺哪类业务资料，不含文件名、行列号等内部诊断细节。 */
export type StaticDataGap =
  | 'static_config_missing'
  | 'mine_boundary_missing'
  | 'workface_boundary_missing'
  | 'richness_samples_missing'
  | 'static_params_missing'
  | 'seam_params_missing'
  | 'thickness_data_missing'
  | 'advance_mapping_missing'

export type StaticAssessmentResult = {
  stage: AssessmentStage
  gaps: StaticDataGap[]
  tables: AssessmentTable[]
  summaries: AssessmentTable[]
  sources: CsvSource[]
  mapData?: StaticAssessmentMaps
}

/** 支持本地 CSV 和已解析的离线业务数据，使用同一套三图计算。 */
export async function analyzeStaticWaterHazard(
  workface: string, staticInput: string | StaticObservations, signal: AbortSignal, config: StaticAssessmentConfig,
): Promise<StaticAssessmentResult> {
  signal.throwIfAborted()
  const workfaceConfig = config.workface
  const formula = config.fractureFormula
  const formulaRangeIssue = `煤厚超出经验公式 ${formula.minimum}～${formula.maximum} m 适用范围`
  const observations = typeof staticInput === 'string' ? await readStaticObservations(staticInput, workface, config, signal) : staticInput
  signal.throwIfAborted()
  const { mineBoundary, workfaceBoundaries, thicknessSamples } = observations
  const sources = [...observations.sources].sort((a, b) => a.file.localeCompare(b.file))
  const issues = [...observations.issues]
  const targetRings = workfaceBoundaries?.valid.filter(ring => ring.id === workface) ?? []
  if (!workfaceConfig && !targetRings.length && !workfaceBoundaries?.invalid.has(workface)) {
    return {
      stage: { stage: '静态指标', status: '未执行', reason: [`工作面 ${workface} 未列入${config.mineName}本地静态资料`, ...issues].join('；') },
      gaps: collectStaticGaps(observations, undefined, workfaceConfig, undefined, undefined),
      tables: [], summaries: [], sources: [],
    }
  }
  function recordIssue(label: string, error: unknown) {
    signal.throwIfAborted()
    issues.push(`${label}：${(error as Error).message}`)
  }
  const targetBoundary = targetRings.length === 1 ? targetRings[0].boundary : undefined
  if (!targetBoundary) {
    const reason = targetRings.length > 1 ? '有多个独立外环，需确认目标计算边界'
      : workfaceBoundaries?.invalid.get(workface) ?? '在本地 CSV 中缺少真实边界'
    issues.push(`工作面 ${workface} ${reason}`)
  }
  for (const [id, boundaryIssue] of workfaceBoundaries?.invalid ?? []) {
    if (id !== workface) issues.push(`底图略去工作面 ${id || '（编号空）'}：${boundaryIssue}`)
  }
  if (!workfaceConfig) issues.push(`工作面 ${workface} 未配置静态煤层与计算参数`)

  // 富水性模型也用于工作面同点预测。全矿网格失败时仍可复用已拟合的模型。
  const maps: StaticZoneMap[] = []
  let richnessMap: StaticZoneMap | undefined
  let richnessModel: RichnessModel | undefined
  let richnessThresholds: readonly number[] | undefined
  try {
    validateZoneThresholds(config.levels.richness)
    if (!config.richnessUnit.trim()) throw new Error('单位涌水量单位未确认')
    richnessThresholds = config.levels.richness
  } catch (error) {
    recordIssue('富水性规则', error)
  }
  const richnessSamples = observations.richnessSamples?.map(sample => ({
    ...sample,
    level: richnessThresholds ? classifyAscendingZoneLevel(sample.specificCapacity, richnessThresholds) : undefined,
    isInsideMine: mineBoundary && isPointInPolygonOrOnBoundary([sample.eastingM, sample.northingM], mineBoundary),
  }))
  if (richnessSamples && richnessThresholds && mineBoundary) {
    try {
      richnessModel = buildRichnessModel(richnessSamples, config.interpolation)
    } catch (error) { recordIssue('富水性插值', error) }
    if (richnessModel) {
      try {
        richnessMap = await calculateRichnessMap(mineBoundary, richnessModel, config, signal)
        maps.push(richnessMap)
      } catch (error) { recordIssue('富水性网格', error) }
    }
  }

  // 导水裂隙带：分别校核煤层和进尺换算。缺少边界时仍可试算煤厚样点。
  let seam: SeamConfig | undefined
  if (workfaceConfig) {
    try {
      const configuredSeam = config.seam
      if (!configuredSeam || [
        configuredSeam.fractureMiningRatio, configuredSeam.protectionFactor,
        workfaceConfig.width, workfaceConfig.length, workfaceConfig.designHeight, config.grid.faceSpacing,
      ].some(value => !Number.isFinite(value) || value <= 0)) {
        throw new Error('工作面、煤层或网格参数缺失或无效')
      }
      const aquifers = [workfaceConfig.primaryAquifer, ...workfaceConfig.auxiliaryAquifers]
      if (new Set(aquifers.map(aquifer => aquifer.name)).size !== aquifers.length ||
        aquifers.some(aquifer => !aquifer.name.trim() || !Number.isFinite(aquifer.spacing) || aquifer.spacing < 0)) {
        throw new Error('保护对象名称重复或参考间距无效')
      }
      seam = configuredSeam
    } catch (error) { recordIssue('静态工作面配置', error) }
  }
  let advance: MiningAdvanceMapping | undefined
  if (thicknessSamples && workfaceConfig) {
    try {
      const mapping = workfaceConfig.advance
      if (!mapping) throw new Error('缺少已确认的工作面推进方向与进尺坐标换算参数')
      if (![...mapping.origin, ...mapping.direction, mapping.metersPerCoordinate].every(Number.isFinite) ||
        mapping.metersPerCoordinate <= 0 || Math.abs(Math.hypot(...mapping.direction) - 1) > 1e-8) {
        throw new Error('推进方向或进尺坐标换算配置无效')
      }
      if (mapping.verifyCsvEasting && (mapping.direction[1] !== 0 || thicknessSamples.some(sample =>
        Math.abs(calculateMiningProgressM([sample.eastingM, mapping.origin[1]], mapping) - sample.progressM) > 0.01))) {
        throw new Error('煤厚 CSV 的横坐标与配置的回采进尺不一致')
      }
      advance = mapping
    } catch (error) { recordIssue('回采进尺坐标', error) }
  }
  let channelMap: StaticZoneMap | undefined
  if (workfaceConfig && seam && advance && thicknessSamples && mineBoundary && targetBoundary) {
    try {
      if (!isPolygonContained(targetBoundary, mineBoundary)) throw new Error('工作面真实边界超出井田边界，需核对坐标')
      channelMap = await calculateFractureMap(targetBoundary, thicknessSamples, advance, seam, workfaceConfig, config, signal)
      if (channelMap.cells.some(cell => cell.level)) maps.push(channelMap)
      else issues.push('目标工作面没有满足煤厚覆盖及经验公式适用条件的网格')
    } catch (error) { recordIssue('工作面网格', error) }
  }

  // 危险性沿用导水通道的网格、计算点和覆盖面积；无可分级网格时只保留明细。
  let hazardMap: StaticZoneMap | undefined
  if (channelMap && workfaceConfig && richnessModel && richnessThresholds) {
    try {
      hazardMap = calculateStaticHazardMap(channelMap, richnessModel, workfaceConfig.weights, config.levels)
      if (hazardMap.cells.some(cell => cell.level)) maps.push(hazardMap)
    } catch (error) { recordIssue('危险性规则', error) }
  }

  // 面积按真实边界统计，明细保留未分级网格和缺项原因。
  const areaStatistics = maps.map(calculateZoneAreaStatistics)
  const hasUnclassifiedArea = areaStatistics.some(summary => summary.unclassifiedAreaM2 > 0)
  if (hasUnclassifiedArea) issues.push('工作面存在未分级面积，见分区面积统计')
  const protectionObjectNames = workfaceConfig ? [workfaceConfig.primaryAquifer, ...workfaceConfig.auxiliaryAquifers].map(aquifer => aquifer.name) : []
  const areaTable = buildAssessmentTable('静态分区面积统计', areaStatistics.flatMap(summary => summary.rows), maps.length === 3 && !hasUnclassifiedArea)
  const tables: AssessmentTable[] = []
  const parameterRows: AssessmentRow[] = [
    { 项目: '资料来源', 取值: '本地 CSV', 依据: '煤厚文件位置横坐标 Y 为东向坐标；涌水量 CSV 的 Y 为东向、X 为北向；边界 CSV 的 X 为东向、Y 为北向' },
    { 项目: '富水性口径', 取值: config.richnessUnit, 依据: '沿用旧五级阈值试算，区间外归首尾两档；全部有效样点参与拟合，矿外样点在明细标记' },
    { 项目: '网格面积', 取值: '按物理面积统计', 依据: '真实边界与网格相交，按计算代表位置分级，以矿区或目标工作面总面积为占比分母' },
  ]
  if (richnessSamples) {
    tables.push(buildAssessmentTable('原始单位涌水量样点', richnessSamples.map(sample => ({
      编号: sample.id, '原表X/北向(m)': sample.northingM, '原表Y/东向(m)': sample.eastingM, q: sample.specificCapacity,
      单位: config.richnessUnit || null, 富水性等级: sample.level ?? null,
      井田内: sample.isInsideMine === undefined ? null : sample.isInsideMine ? '是' : '否',
    }))))
  }
  if (richnessMap) {
    tables.push(buildAssessmentTable('全矿富水性网格明细', richnessMap.cells.map(cell => ({
      网格编号: cell.index, '东向(m)': cell.calculationPoint[0], '北向(m)': cell.calculationPoint[1], '裁剪面积(m²)': cell.classifiedAreaM2,
      q: cell.specificCapacity ?? null, 单位: config.richnessUnit, 富水性等级: cell.level ?? null,
      实际方法: cell.method ?? null, 插值回退原因: cell.interpolationFallbackReason ?? null,
    }))))
  }
  if (workfaceConfig && seam) {
    parameterRows.push(
      { 项目: '工作面及煤层', 取值: `${workface} / ${workfaceConfig.seam}`, 依据: seam.basis },
      {
        项目: '设计走向、倾向及采高(m)', 取值: `${workfaceConfig.length} / ${workfaceConfig.width} / ${workfaceConfig.designHeight}`,
        依据: '实施方案；方案 A 使用局部煤厚计算裂隙高度与所需保护层',
      },
      { 项目: '裂采比及保护层系数', 取值: `${seam.fractureMiningRatio} / ${seam.protectionFactor}`, 依据: seam.basis },
      ...[workfaceConfig.primaryAquifer, ...workfaceConfig.auxiliaryAquifers].map(aquifer => ({
        项目: `${aquifer.name}参考间距(m)`, 取值: aquifer.spacing, 依据: aquifer.basis,
      })),
      { 项目: '富水性及导水通道权重', 取值: `${workfaceConfig.weights.richness} / ${workfaceConfig.weights.channel}`, 依据: '本次重构确认的加权指数试算规则' },
      { 项目: '进尺坐标换算', 取值: workfaceConfig.advance ? JSON.stringify(workfaceConfig.advance) : null, 依据: '工作面配置；同进尺位置采用相同煤厚' },
    )
  }
  if (thicknessSamples && workfaceConfig) {
    tables.push(buildAssessmentTable('回采进尺与煤厚样点试算', thicknessSamples.map(sample => {
      const fracture = seam && assessFractureAndProtection(sample.coalThicknessM, seam, workfaceConfig, formula)
      return {
        '回采进尺(m)': sample.progressM, '原表横坐标Y(m)': sample.eastingM, '煤厚(m)': sample.coalThicknessM,
        ...buildFractureColumns(protectionObjectNames, fracture),
        缺项: fracture ? null : seam ? formulaRangeIssue : '煤层或工作面配置无效',
      }
    }), Boolean(seam) && thicknessSamples.every(({ coalThicknessM }) => coalThicknessM >= formula.minimum && coalThicknessM <= formula.maximum)))
  }
  if (channelMap) {
    const rows = channelMap.cells.map((cell, i): AssessmentRow => {
      const hazardCell = hazardMap?.cells[i]
      return {
        网格编号: cell.index, '东向(m)': cell.calculationPoint[0], '北向(m)': cell.calculationPoint[1],
        '工作面裁剪面积(m²)': cell.clippedAreaM2, '煤厚资料覆盖面积(m²)': cell.coveredAreaM2, '已分级面积(m²)': cell.classifiedAreaM2,
        '回采进尺(m)': cell.progressM ?? null, '煤厚(m)': cell.coalThicknessM ?? null,
        ...buildFractureColumns(protectionObjectNames, cell.fracture),
        导水通道等级: cell.level ?? null, q: hazardCell?.specificCapacity ?? null, 富水性等级: hazardCell?.richnessLevel ?? null,
        危险性指数: hazardCell?.hazardIndex ?? null, 危险性等级: hazardCell?.level ?? null,
        富水性实际方法: hazardCell?.method ?? null, 插值回退原因: hazardCell?.interpolationFallbackReason ?? null,
        缺项: cell.unclassifiedReason ?? (hazardCell?.level ? null : '危险性所需富水性模型或参数缺失'),
      }
    })
    tables.push(buildAssessmentTable('工作面导水裂隙带与危险性同格计算明细', rows, rows.every(row =>
      row.缺项 === null && Math.abs(Number(row['工作面裁剪面积(m²)']) - Number(row['已分级面积(m²)'])) < 1e-6)))
  }
  parameterRows.push(...sources.map(source => ({
    项目: source.file, 取值: source.sha256, 依据: '本次实际读取文件 SHA-256',
  })))
  parameterRows.push(...issues.map(issue => ({ 项目: '资料或计算说明', 取值: issue, 依据: null })))
  tables.push(buildAssessmentTable('静态数据来源与计算参数', parameterRows))
  if (areaTable.rows.length) tables.push(areaTable)
  const stage: AssessmentStage = {
    stage: '静态指标',
    status: maps.length === 3 && !hasUnclassifiedArea ? '成功' : maps.length || richnessSamples?.length || thicknessSamples?.length ? '部分完成' : '失败',
    reason: [`本地 CSV 试算生成${maps.length}张图，${richnessSamples?.length ?? 0}个富水性样点，${thicknessSamples?.length ?? 0}个煤厚位置`, ...issues].join('；'),
  }
  return {
    stage, gaps: collectStaticGaps(observations, targetBoundary, workfaceConfig, seam, advance),
    tables, summaries: areaTable.rows.length ? [areaTable] : [], sources,
    ...(mineBoundary && maps.length ? {
      mapData: { workface, mineName: config.mineName, richnessUnit: config.richnessUnit, mineBoundary, displayBounds: calculateBounds(mineBoundary),
        workfaceBoundaries: workfaceBoundaries?.valid ?? [], protectionObjectNames, richnessSamples: richnessSamples ?? [], maps },
    } : {}),
  }
}

// CSV 与坐标规范化

function parseCsvRows(csvText: string, file: string, requiredColumns: string[]): CsvRow[] {
  const content = csvText.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  const token = /(?:"((?:[^"]|"")*)"|([^",\n]*))([,\n]|$)/y
  const records: { line: number; values: string[] }[] = []
  let line = 1
  let recordStartLine = 1
  let values: string[] = []
  while (token.lastIndex < content.length) {
    const match = token.exec(content)
    if (!match) throw new Error(`${file} 第${line}行 CSV 引号或分隔符无效`)
    const [, quoted, rawField, delimiter] = match
    values.push((quoted !== undefined ? quoted.replaceAll('""', '"') : rawField).trim())
    line += match[0].split('\n').length - 1
    if (delimiter !== ',') {
      if (values.length > 1 || values[0]) records.push({ line: recordStartLine, values })
      values = []
      recordStartLine = line
    }
  }
  if (values.length) records.push({ line: recordStartLine, values: [...values, ''] })
  const headers = records.shift()?.values
  if (!headers || headers.some(value => !value) || new Set(headers).size !== headers.length ||
    !requiredColumns.every(field => headers.includes(field))) {
    throw new Error(`${file} 表头无效，需要 ${requiredColumns.join('、')}`)
  }
  return records.map(({ line, values }) => {
    if (values.length !== headers.length) throw new Error(`${file} 第${line}行字段数量与表头不一致`)
    return { line, fields: Object.fromEntries(headers.map((field, index) => [field, values[index]])) }
  })
}

function parseCsvNumber(row: CsvRow, field: string): number {
  const value = row.fields[field]
  const parsedNumber = Number(value)
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(value) || !Number.isFinite(parsedNumber)) {
    throw new Error(`第${row.line}行 ${field} 缺失或不是有效数值`)
  }
  return parsedNumber
}

function parseCoordinates(row: CsvRow, eastColumn: string, northColumn: string): XY {
  return [parseCsvNumber(row, eastColumn), parseCsvNumber(row, northColumn)]
}

function parseBoundary(rows: CsvRow[], sequenceColumn: string): XY[] {
  const vertices = rows.map(row => ({ seq: parseCsvNumber(row, sequenceColumn), point: parseCoordinates(row, 'X', 'Y') }))
    .sort((a, b) => a.seq - b.seq)
  if (vertices.some(({ seq }, index) => !Number.isSafeInteger(seq) || seq < 1 || seq === vertices[index - 1]?.seq)) {
    throw new Error('边界顶点序号重复或无效')
  }
  const points = vertices.map(({ point }) => point)
  // 允许文件显式闭合，其他重复顶点、自交和零面积边界均拒绝。
  if (points.length > 1 && points[0].every((value, i) => value === points.at(-1)![i])) points.pop()
  if (!isValidPolygon(points)) throw new Error('边界顶点重复、边界自交或面积无效')
  return points
}

function validateUniqueValues<T>(values: T[], name: string) {
  if (new Set(values).size !== values.length) throw new Error(`${name}存在重复`)
}

/** 四类 CSV 独立读取和校验，异常只影响依赖该文件的计算。 */
async function readStaticObservations(
  directory: string, workface: string, { files, boundaryFile, workface: workfaceConfig }: StaticAssessmentConfig, signal: AbortSignal,
): Promise<StaticObservations> {
  const sources: CsvSource[] = []
  const issues: string[] = []
  async function readCsv(file: string, fields: string[]) {
    signal.throwIfAborted()
    let csvBytes: Buffer
    try {
      csvBytes = await readFile(await resolveCatalogCsvPath(directory, file), { signal })
    } catch (error) {
      signal.throwIfAborted()
      throw new Error((error as NodeJS.ErrnoException).code === 'ENOENT' ? `缺少本地 CSV ${file}` : `无法读取本地 CSV ${file}`)
    }
    sources.push({ file, sha256: createHash('sha256').update(csvBytes).digest('hex') })
    return parseCsvRows(csvBytes.toString('utf8'), file, fields)
  }

  let mineBoundary: XY[] | undefined
  let workfaceBoundaries: WorkfaceBoundaries | undefined
  let richnessSamples: RichnessSample[] | undefined
  let thicknessSamples: ThicknessSample[] | undefined
  function recordIssue(label: string, error: unknown) {
    signal.throwIfAborted()
    issues.push(`${label}：${(error as Error).message}`)
  }

  // 井田边界与工作面边界按原表序号校验，工作面允许多个独立外环作为底图。
  try {
    mineBoundary = parseBoundary(await readCsv(files.boundary, ['点号', 'X', 'Y']), '点号')
  } catch (error) { recordIssue('井田边界', error) }
  async function readWorkfaceBoundaries(file: string): Promise<WorkfaceBoundaries> {
    const rows = await readCsv(file, ['工作面编号', '顶点序号', 'X', 'Y'])
    const valid: { id: string; boundary: XY[] }[] = []
    const invalid = new Map<string, string>()
    const rowsByWorkface = new Map<string, CsvRow[]>()
    for (const row of rows) {
      const id = row.fields.工作面编号.toUpperCase()
      const workfaceRows = rowsByWorkface.get(id) ?? []
      workfaceRows.push(row)
      rowsByWorkface.set(id, workfaceRows)
    }
    for (const [id, workfaceRows] of rowsByWorkface) {
      try {
        if (!WORKFACE_CODE_PATTERN.test(id)) throw new Error(`第${workfaceRows[0].line}行工作面编号缺失或无效`)
        const vertexNumbers = workfaceRows.map(row => parseCsvNumber(row, '顶点序号'))
        let rings = [workfaceRows]
        if (new Set(vertexNumbers).size !== vertexNumbers.length) {
          // 原表同一编号的多个完整外环均从序号 1 重新编号。环内重复、交叠或缺项均报错。
          rings = []
          for (let i = 0; i < workfaceRows.length; i++) {
            if (vertexNumbers[i] === 1) rings.push([])
            const ring = rings.at(-1)
            if (!ring || vertexNumbers[i] !== ring.length + 1) throw new Error('重复的顶点序号无法组成独立边界')
            ring.push(workfaceRows[i])
          }
        }
        const polygons = rings.map(ring => parseBoundary(ring, '顶点序号'))
        if (polygons.some((ring, i) => polygons.slice(0, i).some(other => polygonsOverlap(ring, other)))) {
          throw new Error('同一工作面有重复或相互交叠的边界')
        }
        valid.push(...polygons.map(boundary => ({ id, boundary })))
      } catch (error) {
        invalid.set(id, (error as Error).message)
      }
    }
    return { valid, invalid }
  }
  try {
    workfaceBoundaries = await readWorkfaceBoundaries(files.faces)
  } catch (error) { recordIssue('工作面边界', error) }
  if (boundaryFile && boundaryFile !== files.faces) {
    workfaceBoundaries ??= { valid: [], invalid: new Map() }
    workfaceBoundaries.valid = workfaceBoundaries.valid.filter(ring => ring.id !== workface)
    workfaceBoundaries.invalid.delete(workface)
    try {
      const overrideBoundaries = await readWorkfaceBoundaries(boundaryFile)
      const rings = overrideBoundaries.valid.filter(ring => ring.id === workface)
      if (!rings.length) workfaceBoundaries.invalid.set(workface, overrideBoundaries.invalid.get(workface) ?? '独立边界资料缺少目标工作面')
      workfaceBoundaries.valid.push(...rings)
    } catch (error) {
      recordIssue('独立工作面边界', error)
      workfaceBoundaries.invalid.set(workface, '独立边界资料不可用')
    }
  }

  // 单位涌水量：校验样点编号、坐标和非负数值。
  try {
    const rows = await readCsv(files.richness, ['编号', 'X', 'Y', 'q'])
    richnessSamples = rows.map(row => {
      // 本文件 X 为纵坐标（北），Y 为横坐标（东），与两份边界文件的列名相反。
      const [eastingM, northingM] = parseCoordinates(row, 'Y', 'X')
      const id = row.fields.编号
      const specificCapacity = parseCsvNumber(row, 'q')
      if (!id || specificCapacity < 0) throw new Error(`第${row.line}行样点编号缺失或 q 为负值`)
      return { id, eastingM, northingM, specificCapacity }
    })
    validateUniqueValues(richnessSamples.map(({ id }) => id), '富水性样点编号')
    validateUniqueValues(richnessSamples.map(({ eastingM, northingM }) => `${eastingM},${northingM}`), '富水性样点坐标')
  } catch (error) {
    richnessSamples = undefined
    recordIssue('单位涌水量样点', error)
  }

  // 回采进尺与煤厚：仅在目标工作面配置了文件时读取。
  if (workfaceConfig) {
    try {
      const rows = await readCsv(workfaceConfig.thicknessFile, ['回采进尺(m)', '位置横坐标Y', '煤厚/采高(m)'])
      thicknessSamples = rows.map(row => {
        const progressM = parseCsvNumber(row, '回采进尺(m)')
        const coalThicknessM = parseCsvNumber(row, '煤厚/采高(m)')
        if (progressM < 0 || coalThicknessM <= 0) throw new Error(`第${row.line}行回采进尺或煤厚超出有效范围`)
        return { progressM, eastingM: parseCsvNumber(row, '位置横坐标Y'), coalThicknessM }
      }).sort((a, b) => a.progressM - b.progressM)
      validateUniqueValues(thicknessSamples.map(({ progressM }) => progressM), '回采进尺')
      validateUniqueValues(thicknessSamples.map(({ eastingM }) => eastingM), '煤厚横坐标')
      if (thicknessSamples.length < 2) throw new Error('回采进尺与煤厚至少需要两个有效采样位置')
    } catch (error) {
      thicknessSamples = undefined
      recordIssue('回采进尺与煤厚', error)
    }
  }
  return { mineBoundary, workfaceBoundaries, richnessSamples, thicknessSamples, sources, issues }
}

// 富水性分区：井田内按裁剪后的全部面积分级。

async function calculateRichnessMap(
  mineBoundary: XY[], richnessModel: RichnessModel, config: StaticAssessmentConfig, signal: AbortSignal,
): Promise<StaticZoneMap> {
  const nodeCount = config.grid.mineNodes
  if (!Number.isSafeInteger(nodeCount) || nodeCount < 2 || nodeCount > GRID_LIMITS.mineNodes) throw new Error('矿区网格节点数无效')
  const grid = buildGridLayout(calculateBounds(mineBoundary), nodeCount)
  const clippedCells = await buildClippedGridCells(grid, mineBoundary, signal)
  const cells = clippedCells.map(cell => {
    const prediction = richnessModel.predict(cell.calculationPoint)
    return {
      ...cell, classifiedAreaM2: cell.clippedAreaM2,
      specificCapacity: prediction.specificCapacity,
      level: classifyAscendingZoneLevel(prediction.specificCapacity, config.levels.richness),
      method: prediction.method, interpolationFallbackReason: prediction.fallback,
    }
  })
  const fallbackCount = cells.filter(cell => cell.interpolationFallbackReason).length
  return {
    kind: 'richness', title: '顶板含水层富水性分区图', unit: config.richnessUnit,
    levels: STATIC_ZONE_NAMES.richness, criteria: buildZoneCriteria('richness', config.levels.richness),
    method: richnessModel.fallback ? `${richnessModel.method}（回退：${richnessModel.fallback}）` : `${richnessModel.method}（${fallbackCount}格回退至反距离加权）`,
    grid, calculationBoundary: mineBoundary, cells,
  }
}

export function classifyAscendingZoneLevel(value: number, thresholds: readonly number[]): StaticZoneLevel {
  return (1 + thresholds.filter(threshold => value >= threshold).length) as StaticZoneLevel
}

// 导水裂隙带分区：局部煤厚 → 控制高度 → 各保护对象余量 → 主保护对象的导水通道等级。

async function calculateFractureMap(
  targetBoundary: XY[], thicknessSamples: ThicknessSample[], advance: MiningAdvanceMapping, seam: SeamConfig,
  workfaceConfig: WorkfaceConfig, config: StaticAssessmentConfig, signal: AbortSignal,
): Promise<StaticZoneMap> {
  const formula = config.fractureFormula
  validateZoneThresholds(config.levels.channel, -1)
  const workfaceBounds = calculateBounds(targetBoundary)
  const grid = buildGridLayout(workfaceBounds, config.grid.mineNodes, config.grid.faceSpacing)
  if (grid.columns * grid.rows > GRID_LIMITS.workfaceCells) throw new Error('工作面网格过密，需核对坐标与分辨率')
  const lastThicknessSample = thicknessSamples[thicknessSamples.length - 1]
  if (lastThicknessSample.progressM > workfaceConfig.length) throw new Error('煤厚资料回采进尺超过工作面配置长度')
  const thicknessCoverage = buildProgressCoverage(workfaceBounds, advance, thicknessSamples[0].progressM, lastThicknessSample.progressM)
  const clippedCells = await buildClippedGridCells(grid, targetBoundary, signal, thicknessCoverage.sides)
  const cells = clippedCells.map((cell): StaticZoneCell => {
    const progressM = calculateMiningProgressM(cell.calculationPoint, advance)
    const coalThicknessM = cell.coveredAreaM2 > 1e-9 ? interpolateCoalThicknessM(thicknessSamples, progressM) : undefined
    const fracture = coalThicknessM === undefined ? undefined : assessFractureAndProtection(coalThicknessM, seam, workfaceConfig, formula)
    const primaryProtection = fracture?.primaryProtection
    const level = primaryProtection && classifyWaterChannelLevel(
      primaryProtection.remainingThicknessM, primaryProtection.protectionMarginM, config.levels.channel,
    )
    const unclassifiedReason = level ? undefined : coalThicknessM === undefined ? '超出煤厚资料覆盖范围' :
      `煤厚超出经验公式 ${formula.minimum}～${formula.maximum} m 适用范围`
    return {
      ...cell, classifiedAreaM2: level ? cell.coveredAreaM2 : 0,
      progressM, coalThicknessM, fracture, level, unclassifiedReason,
    }
  })
  return {
    grid, calculationBoundary: targetBoundary, coverageBoundary: thicknessCoverage.boundary,
    kind: 'channel', title: '顶板导水裂隙带分区图', unit: 'm',
    levels: STATIC_ZONE_NAMES.channel, criteria: buildZoneCriteria('channel', config.levels.channel),
    method: `进尺分段线性插值、方案 A 几何校核（${workfaceConfig.primaryAquifer.name}分区）`, cells,
  }
}

function zeroIfClose(value: number) {
  return Math.abs(value) < 1e-9 ? 0 : value
}

export function calculateProtectionMargin(
  aquifer: ProtectionObject, controllingHeightM: number, requiredProtectionThicknessM: number,
): AquiferProtectionAssessment {
  const remainingThicknessM = zeroIfClose(aquifer.spacing - controllingHeightM)
  const protectionMarginM = zeroIfClose(remainingThicknessM - requiredProtectionThicknessM)
  let judgment: ProtectionJudgment = '满足名义保护厚度'
  if (remainingThicknessM <= 0) judgment = '存在几何沟通条件'
  else if (protectionMarginM < 0) judgment = '保护层厚度不足'
  else if (protectionMarginM === 0) judgment = '达到保护厚度临界值'
  return { aquifer, remainingThicknessM, protectionMarginM, judgment }
}

/** 方案 A：试算时局部煤厚同时用于采厚与所需保护层；经验公式不可外推。 */
export function assessFractureAndProtection(
  thicknessM: number, seam: SeamConfig, workfaceConfig: WorkfaceConfig,
  { minimum, split, maximum, factor, offset }: StaticAssessmentConfig['fractureFormula'],
): FractureAssessment | undefined {
  if (!Number.isFinite(thicknessM) || thicknessM < minimum || thicknessM > maximum) return
  const empiricalHeightM = factor * (thicknessM < split ? Math.sqrt(thicknessM) : thicknessM) + offset
  const ratioBasedHeightM = seam.fractureMiningRatio * thicknessM
  // 经验公式与裂采比推算取控制高度，所需保护层按局部煤厚乘保护系数计算。
  const controllingHeightM = Math.max(empiricalHeightM, ratioBasedHeightM)
  const requiredProtectionThicknessM = seam.protectionFactor * thicknessM
  return {
    empiricalHeightM, ratioBasedHeightM, controllingHeightM, requiredProtectionThicknessM,
    primaryProtection: calculateProtectionMargin(workfaceConfig.primaryAquifer, controllingHeightM, requiredProtectionThicknessM),
    auxiliaryProtection: workfaceConfig.auxiliaryAquifers.map(aquifer =>
      calculateProtectionMargin(aquifer, controllingHeightM, requiredProtectionThicknessM)),
  }
}

export function calculateMiningProgressM([easting, northing]: XY, { origin, direction, metersPerCoordinate }: MiningAdvanceMapping): number {
  return ((easting - origin[0]) * direction[0] + (northing - origin[1]) * direction[1]) * metersPerCoordinate
}

function buildProgressCoverage(workfaceBounds: Bounds, advance: MiningAdvanceMapping, minimumProgressM: number, maximumProgressM: number) {
  const sides = [
    (point: XY) => calculateMiningProgressM(point, advance) - minimumProgressM,
    (point: XY) => maximumProgressM - calculateMiningProgressM(point, advance),
  ]
  const { xmin, ymin, xmax, ymax } = workfaceBounds
  const rectangle: XY[] = [[xmin, ymin], [xmax, ymin], [xmax, ymax], [xmin, ymax]]
  return { sides, boundary: sides.reduce(clipPolygon, rectangle) }
}

export function interpolateCoalThicknessM(thicknessSamples: ThicknessSample[], progressM: number): number | undefined {
  let low = 0
  let high = thicknessSamples.length - 1
  if (!Number.isFinite(progressM) || progressM < thicknessSamples[low].progressM - 1e-8 || progressM > thicknessSamples[high].progressM + 1e-8) return
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2)
    if (thicknessSamples[middle].progressM <= progressM) low = middle
    else high = middle
  }
  const start = thicknessSamples[low]
  const end = thicknessSamples[high]
  const fraction = Math.max(0, Math.min(1, (progressM - start.progressM) / (end.progressM - start.progressM)))
  return start.coalThicknessM + fraction * (end.coalThicknessM - start.coalThicknessM)
}

export function classifyWaterChannelLevel(remainingThicknessM: number, protectionMarginM: number, thresholds: readonly number[]): StaticZoneLevel {
  return remainingThicknessM <= 0 ? 5 : (1 + thresholds.filter(threshold => protectionMarginM < threshold).length) as StaticZoneLevel
}

// 静态危险性分区：仅对有导水通道等级的网格进行同点加权。

function calculateStaticHazardMap(
  channelMap: StaticZoneMap, richnessModel: RichnessModel, weights: WorkfaceConfig['weights'],
  levels: StaticAssessmentConfig['levels'],
): StaticZoneMap {
  validateZoneThresholds(levels.hazard)
  const { richness, channel } = weights
  if (![richness, channel].every(n => Number.isFinite(n) && n >= 0 && n <= 1) ||
    Math.abs(richness + channel - 1) > 1e-12) throw new Error('危险性权重无效，两项之和须为 1')
  // 共享导水通道网格及其代表点，富水性在该点预测，绝不使用已渲染图的像素。
  const hazardCells = channelMap.cells.map((cell): StaticZoneCell => {
    if (!cell.level) return { ...cell }
    const prediction = richnessModel.predict(cell.calculationPoint)
    const richnessLevel = classifyAscendingZoneLevel(prediction.specificCapacity, levels.richness)
    const hazardIndex = calculateHazardIndex(richnessLevel, cell.level, weights)
    return { ...cell, level: classifyAscendingZoneLevel(hazardIndex, levels.hazard), specificCapacity: prediction.specificCapacity,
      richnessLevel, channelLevel: cell.level, hazardIndex, method: prediction.method,
      interpolationFallbackReason: prediction.fallback }
  })
  const fallbackCount = hazardCells.filter(cell => cell.method === '反距离加权').length
  return {
    ...channelMap, kind: 'hazard', title: '顶板水害危险性分区图', unit: '',
    levels: STATIC_ZONE_NAMES.hazard, criteria: buildZoneCriteria('hazard', levels.hazard),
    method: `同格加权叠加，复用富水性模型（${fallbackCount}格使用反距离加权）`, cells: hazardCells,
  }
}

export function calculateHazardIndex(richnessLevel: StaticZoneLevel, channelLevel: StaticZoneLevel, weights: WorkfaceConfig['weights']): number {
  // 避免二进制浮点运算使理论上等于分界的结果落入前一档。
  return Number((weights.richness * richnessLevel + weights.channel * channelLevel).toFixed(12))
}

// 分区判据、面积统计及制品字段

function validateZoneThresholds(thresholds: readonly number[], direction = 1) {
  if (thresholds.length !== 4 || thresholds.some((n, i) => !Number.isFinite(n) || (i > 0 && direction * (n - thresholds[i - 1]) <= 0))) {
    throw new Error('五级分档的四个边界值无效')
  }
}

function buildFractureColumns(aquiferNames: string[], fracture?: FractureAssessment): AssessmentRow {
  const protectionAssessments = fracture ? [fracture.primaryProtection, ...fracture.auxiliaryProtection] : []
  return {
    '经验高度(m)': fracture?.empiricalHeightM ?? null,
    '裂采比高度(m)': fracture?.ratioBasedHeightM ?? null,
    '控制高度(m)': fracture?.controllingHeightM ?? null,
    '所需保护层(m)': fracture?.requiredProtectionThicknessM ?? null,
    '所需总防护高度(m)': fracture ? fracture.controllingHeightM + fracture.requiredProtectionThicknessM : null,
    ...Object.fromEntries(aquiferNames.flatMap(name => {
      const protection = protectionAssessments.find(assessment => assessment.aquifer.name === name)
      return [
        [`${name}剩余厚度(m)`, protection?.remainingThicknessM ?? null],
        [`${name}最终余量(m)`, protection?.protectionMarginM ?? null],
        [`${name}几何判定`, protection?.judgment ?? null],
      ]
    })),
  }
}

function buildZoneCriteria(kind: StaticMapKind, thresholds: readonly number[]) {
  if (kind === 'channel') return [
    `ΔH ≥ ${thresholds[0]} m`,
    ...thresholds.slice(1).map((n, i) => `${n} ≤ ΔH < ${thresholds[i]} m`),
    `ΔH < ${thresholds[3]} m 或剩余厚度 ≤ 0 m`,
  ]
  const variable = kind === 'richness' ? 'q' : 'R'
  return [
    kind === 'richness' ? `${variable} < ${thresholds[0]}` : `1 ≤ ${variable} < ${thresholds[0]}`,
    ...thresholds.slice(1).map((n, i) => `${thresholds[i]} ≤ ${variable} < ${n}`),
    kind === 'richness' ? `${variable} ≥ ${thresholds[3]}` : `${thresholds[3]} ≤ ${variable} ≤ 5`,
  ]
}

function calculateZoneAreaStatistics(map: StaticZoneMap) {
  const totalClippedAreaM2 = calculatePolygonAreaM2(map.calculationBoundary)
  const classifiedAreaByLevelM2 = map.levels.map((_, i) => map.cells.reduce((sum, cell) => cell.level === i + 1 ? sum + cell.classifiedAreaM2 : sum, 0))
  const remainderM2 = totalClippedAreaM2 - classifiedAreaByLevelM2.reduce((sum, areaM2) => sum + areaM2, 0)
  const unclassifiedAreaM2 = remainderM2 > Math.max(1e-4, totalClippedAreaM2 * 1e-9) ? remainderM2 : 0
  const rows: AssessmentRow[] = [...classifiedAreaByLevelM2, unclassifiedAreaM2].map((areaM2, i) => ({
    分区图: map.title,
    等级: i < classifiedAreaByLevelM2.length ? i + 1 : null,
    分区: map.levels[i] ?? '未参与分级',
    判据: map.criteria[i] ?? (map.kind === 'richness' ? '无有效插值' : '煤厚超出资料覆盖或公式适用范围'),
    '面积(m²)': areaM2,
    '占计算范围面积(%)': areaM2 / totalClippedAreaM2 * 100,
    实际方法: map.method,
  }))
  return { unclassifiedAreaM2, rows }
}

function buildAssessmentTable(title: string, rows: AssessmentRow[], complete = true): AssessmentTable {
  return { title, columns: rows.length ? Object.keys(rows[0]) : [], rows, complete }
}

function collectStaticGaps(
  observations: StaticObservations, targetBoundary: XY[] | undefined, workfaceConfig: WorkfaceConfig | undefined,
  seam: SeamConfig | undefined, advance: MiningAdvanceMapping | undefined,
): StaticDataGap[] {
  const gaps: StaticDataGap[] = []
  if (!observations.mineBoundary?.length) gaps.push('mine_boundary_missing')
  if (!targetBoundary?.length) gaps.push('workface_boundary_missing')
  if (!observations.richnessSamples?.length) gaps.push('richness_samples_missing')
  if (!workfaceConfig) gaps.push('static_params_missing')
  else {
    if (!seam) gaps.push('seam_params_missing')
    if (!observations.thicknessSamples?.length) gaps.push('thickness_data_missing')
    if (!advance) gaps.push('advance_mapping_missing')
  }
  return gaps
}

// 几何裁剪与代表点

export function calculatePolygonAreaM2(points: XY[]): number {
  const origin = points[0]
  return Math.abs(points.reduce((sum, point, i) => sum + cross(origin, point, points[(i + 1) % points.length]), 0)) / 2
}

const cross = (a: XY, b: XY, c: XY) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
const isWithinSegmentBounds = (a: XY, b: XY, p: XY) =>
  Math.min(a[0], b[0]) - 1e-7 <= p[0] &&
  p[0] <= Math.max(a[0], b[0]) + 1e-7 &&
  Math.min(a[1], b[1]) - 1e-7 <= p[1] &&
  p[1] <= Math.max(a[1], b[1]) + 1e-7
function segmentsIntersect(a: XY, b: XY, c: XY, d: XY): boolean {
  const ab1 = cross(a, b, c)
  const ab2 = cross(a, b, d)
  const cd1 = cross(c, d, a)
  const cd2 = cross(c, d, b)
  if (
    ((ab1 > 1e-7 && ab2 < -1e-7) || (ab1 < -1e-7 && ab2 > 1e-7)) &&
    ((cd1 > 1e-7 && cd2 < -1e-7) || (cd1 < -1e-7 && cd2 > 1e-7))
  ) {
    return true
  }
  return (
    (Math.abs(ab1) <= 1e-7 && isWithinSegmentBounds(a, b, c)) ||
    (Math.abs(ab2) <= 1e-7 && isWithinSegmentBounds(a, b, d)) ||
    (Math.abs(cd1) <= 1e-7 && isWithinSegmentBounds(c, d, a)) ||
    (Math.abs(cd2) <= 1e-7 && isWithinSegmentBounds(c, d, b))
  )
}
export function isValidPolygon(points: XY[]): boolean {
  if (
    points.length < 3 ||
    points.some(p => !Number.isFinite(p[0]) || !Number.isFinite(p[1])) ||
    calculatePolygonAreaM2(points) <= 1e-6
  ) {
    return false
  }
  if (new Set(points.map(p => p.join(','))).size !== points.length) {
    return false
  }
  for (let i = 0; i < points.length; i++) {
    for (let j = i + 1; j < points.length; j++) {
      if (j === i + 1 || (i === 0 && j === points.length - 1)) {
        continue
      }
      if (
        segmentsIntersect(
          points[i],
          points[(i + 1) % points.length],
          points[j],
          points[(j + 1) % points.length],
        )
      ) {
        return false
      }
    }
  }
  return true
}

export function isInsidePolygon(x: number, y: number, polygon: XY[]): boolean {
  let found = false
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [xi, yi] = polygon[i]
    const [xj, yj] = polygon[j]
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) {
      found = !found
    }
  }
  return found
}

export function calculateBounds(points: XY[]): Bounds {
  return points.reduce(({ xmin, xmax, ymin, ymax }, [x, y]) => ({
    xmin: Math.min(xmin, x), xmax: Math.max(xmax, x), ymin: Math.min(ymin, y), ymax: Math.max(ymax, y),
  }), { xmin: Infinity, xmax: -Infinity, ymin: Infinity, ymax: -Infinity })
}

export function isPointInPolygonOrOnBoundary(point: XY, polygon: XY[]): boolean {
  return isInsidePolygon(...point, polygon) || polygon.some((a, i) => {
    const b = polygon[(i + 1) % polygon.length]
    return Math.abs(cross(a, b, point)) <= 1e-7 && isWithinSegmentBounds(a, b, point)
  })
}

export function isPolygonContained(inner: XY[], outer: XY[]): boolean {
  return inner.every((a, i) => {
    const b = inner[(i + 1) % inner.length]
    return isPointInPolygonOrOnBoundary(a, outer) && isPointInPolygonOrOnBoundary([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], outer) &&
      !outer.some((c, j) => {
        const d = outer[(j + 1) % outer.length]
        return cross(a, b, c) * cross(a, b, d) < 0 && cross(c, d, a) * cross(c, d, b) < 0
      })
  })
}

export function polygonsOverlap(a: XY[], b: XY[]): boolean {
  return isPointInPolygonOrOnBoundary(a[0], b) || isPointInPolygonOrOnBoundary(b[0], a) ||
    a.some((p, i) => b.some((q, j) => segmentsIntersect(p, a[(i + 1) % a.length], q, b[(j + 1) % b.length])))
}

/** 用直线半平面裁剪。凹多边形分离时，裁剪线上的往返边在面积积分中相消。 */
export function clipPolygon(points: XY[], distance: (point: XY) => number): XY[] {
  const clipped: XY[] = []
  let previous = points.at(-1)
  if (!previous) return clipped
  let before = distance(previous)
  for (const point of points) {
    const after = distance(point)
    if ((before < 0) !== (after < 0)) {
      const fraction = before / (before - after)
      clipped.push([
        previous[0] + fraction * (point[0] - previous[0]),
        previous[1] + fraction * (point[1] - previous[1]),
      ])
    }
    if (after >= 0) clipped.push(point)
    previous = point
    before = after
  }
  return clipped
}

function findInteriorPoint(points: XY[], center: XY): XY {
  if (isInsidePolygon(...center, points)) return center
  // 边缘网格的中心可能在边界外。用位于截面交点之间的点作为计算位置。
  const ordinates = [...new Set(points.map(p => p[1]))].sort((a, b) => a - b)
  let longestWidthM = 0
  let calculationPoint = points[0]
  for (let j = 1; j < ordinates.length; j++) {
    const y = (ordinates[j - 1] + ordinates[j]) / 2
    const crossings: number[] = []
    for (let i = 0; i < points.length; i++) {
      const [a, b] = [points[i], points[(i + 1) % points.length]]
      if ((a[1] > y) !== (b[1] > y)) crossings.push(a[0] + (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1]))
    }
    crossings.sort((a, b) => a - b)
    for (let i = 1; i < crossings.length; i += 2) {
      const widthM = crossings[i] - crossings[i - 1]
      if (widthM > longestWidthM) {
        longestWidthM = widthM
        calculationPoint = [(crossings[i] + crossings[i - 1]) / 2, y]
      }
    }
  }
  return calculationPoint
}

export function buildGridLayout(extent: Bounds, nodeCount: number, spacingM?: number): GridLayout {
  const step: XY = spacingM === undefined
    ? [(extent.xmax - extent.xmin) / (nodeCount - 1), (extent.ymax - extent.ymin) / (nodeCount - 1)]
    : [spacingM, spacingM]
  return {
    origin: spacingM === undefined ? [extent.xmin - step[0] / 2, extent.ymin - step[1] / 2] : [extent.xmin, extent.ymin],
    step,
    columns: spacingM === undefined ? nodeCount : Math.ceil((extent.xmax - extent.xmin) / spacingM),
    rows: spacingM === undefined ? nodeCount : Math.ceil((extent.ymax - extent.ymin) / spacingM),
  }
}

export async function buildClippedGridCells(
  grid: GridLayout, boundary: XY[], signal: AbortSignal, coverageLimits: ((p: XY) => number)[] = [],
) {
  const { origin, step, columns, rows } = grid
  const cells: { index: number; calculationPoint: XY; clippedAreaM2: number; coveredAreaM2: number }[] = []
  for (let j = 0; j < rows; j++) {
    signal.throwIfAborted()
    const ymin = origin[1] + j * step[1]
    const ymax = origin[1] + (j + 1) * step[1]
    const strip = clipPolygon(clipPolygon(boundary, p => p[1] - ymin), p => ymax - p[1])
    for (let i = 0; i < columns && strip.length; i++) {
      const xmin = origin[0] + i * step[0]
      const xmax = origin[0] + (i + 1) * step[0]
      const clippedPolygon = clipPolygon(clipPolygon(strip, p => p[0] - xmin), p => xmax - p[0])
      const clippedAreaM2 = calculatePolygonAreaM2(clippedPolygon)
      if (clippedAreaM2 <= 1e-9) continue
      const coveredPolygon = coverageLimits.reduce(clipPolygon, clippedPolygon)
      const coveredAreaM2 = coverageLimits.length ? calculatePolygonAreaM2(coveredPolygon) : clippedAreaM2
      const center: XY = [(xmin + xmax) / 2, (ymin + ymax) / 2]
      cells.push({
        index: j * columns + i, clippedAreaM2, coveredAreaM2,
        calculationPoint: findInteriorPoint(coveredAreaM2 > 1e-9 ? coveredPolygon : clippedPolygon, center),
      })
    }
    await yieldTurn()
  }
  return cells
}

// 数值算法：球状 Kriging、反距离加权回退、变异函数拟合和线性求解。

export function buildRichnessModel(
  richnessSamples: SpecificCapacityPoint[],
  settings: StaticAssessmentConfig['interpolation'],
) {
  const { minimumSamples, variogramBins, idwPower } = settings
  if (!Number.isSafeInteger(minimumSamples) || minimumSamples < 3 ||
    !Number.isSafeInteger(variogramBins) || variogramBins < 2 ||
    !Number.isFinite(idwPower) || idwPower <= 0) throw new Error('插值参数无效')
  if (richnessSamples.length < minimumSamples) {
    throw new Error(`富水性插值至少需${minimumSamples}个有效样点，实际${richnessSamples.length}个`)
  }
  const { eastingM, northingM } = richnessSamples[0]
  const secondPoint = richnessSamples.find(point => point.eastingM !== eastingM || point.northingM !== northingM)
  let fallback: string | undefined
  let predictKriging: ((distances: number[]) => number) | undefined
  const hasNonCollinearSamples = secondPoint && richnessSamples.some(sample =>
    Math.abs(cross([eastingM, northingM], [secondPoint.eastingM, secondPoint.northingM], [sample.eastingM, sample.northingM])) > 1e-7)
  if (!hasNonCollinearSamples) {
    fallback = '样点共线，无法拟合二维球状 Kriging'
  } else {
    try {
      const parameters = fitSphericalVariogram(richnessSamples, variogramBins)
      if (!parameters.every(Number.isFinite) || parameters[1] <= 0) throw new Error('球状变异参数无效')
      const n = richnessSamples.length
      const matrix = Array.from({ length: n + 1 }, (_, i) =>
        Array.from({ length: n + 1 }, (_, j) =>
          i === n && j === n ? 0 : i === n || j === n ? 1 : i === j ? 0
            : -sphericalSemivariance(sampleDistanceM(richnessSamples[i], richnessSamples[j]), parameters),
        ),
      )
      // 克里金矩阵对称，预先求出观测值对应的系数，每个网格点复用。
      const coefficients = solveLinearSystem(matrix, [...richnessSamples.map(point => point.specificCapacity), 0])
      if (!coefficients.every(Number.isFinite)) throw new Error('插值矩阵求解结果无效')
      predictKriging = distances => coefficients[n] + distances.reduce((sum, distance, i) =>
        sum - coefficients[i] * sphericalSemivariance(distance, parameters), 0)
    } catch (error) {
      fallback = error instanceof Error ? error.message : '球状 Kriging 拟合失败'
    }
  }
  const method = predictKriging ? '球状 Kriging' : '反距离加权'
  function predict([targetEastingM, targetNorthingM]: XY): RichnessPrediction {
    const distances = richnessSamples.map(p => Math.hypot(p.eastingM - targetEastingM, p.northingM - targetNorthingM))
    const exactIndex = distances.findIndex(distance => distance <= 1e-8)
    if (exactIndex >= 0) return { specificCapacity: richnessSamples[exactIndex].specificCapacity, method, fallback }
    const krigingEstimate = predictKriging?.(distances)
    if (krigingEstimate !== undefined && Number.isFinite(krigingEstimate) && krigingEstimate >= 0) return { specificCapacity: krigingEstimate, method }
    // 以最短距离归一化，避免距离过小时权重溢出。
    const minDistance = Math.min(...distances)
    const weights = distances.map(distance => (minDistance / distance) ** idwPower)
    return {
      specificCapacity: dotProduct(weights, richnessSamples.map(point => point.specificCapacity)) / weights.reduce((sum, weight) => sum + weight, 0),
      method: '反距离加权',
      fallback: fallback ?? '该位置 Kriging 估值为负或非有限值',
    }
  }
  return { method, fallback, predict }
}

function sampleDistanceM(first: SpecificCapacityPoint, second: SpecificCapacityPoint) {
  return Math.hypot(first.eastingM - second.eastingM, first.northingM - second.northingM)
}

function sphericalSemivariance(distanceM: number, [partialSill, rangeM, nugget]: number[]) {
  return distanceM <= rangeM
    ? partialSill * ((1.5 * distanceM) / rangeM - 0.5 * (distanceM / rangeM) ** 3) + nugget
    : partialSill + nugget
}

export function fitSphericalVariogram(richnessSamples: SpecificCapacityPoint[], bins: number): number[] {
  const distances: number[] = []
  const variances: number[] = []
  for (let i = 0; i < richnessSamples.length; i++) {
    for (let j = i + 1; j < richnessSamples.length; j++) {
      distances.push(sampleDistanceM(richnessSamples[i], richnessSamples[j]))
      variances.push(0.5 * (richnessSamples[i].specificCapacity - richnessSamples[j].specificCapacity) ** 2)
    }
  }
  const min = Math.min(...distances)
  const max = Math.max(...distances)
  const width = (max - min) / bins
  const lags: number[] = []
  const semivariances: number[] = []
  for (let bin = 0; bin < bins; bin++) {
    const selected = distances
      .map((distance, i) => ({ distance, semivariance: variances[i] }))
      .filter(
        ({ distance }) =>
          distance >= min + bin * width && distance < (bin === bins - 1 ? max + 0.001 : min + (bin + 1) * width),
      )
    if (selected.length) {
      lags.push(selected.reduce((sum, pair) => sum + pair.distance, 0) / selected.length)
      semivariances.push(selected.reduce((sum, pair) => sum + pair.semivariance, 0) / selected.length)
    }
  }
  const highest = Math.max(...semivariances)
  const lowest = Math.min(...semivariances)
  const range = Math.max(...lags)
  if (!Number.isFinite(range) || highest <= 0) {
    throw new Error('变差模型缺少有效变化')
  }
  return fitBoundedLeastSquares(
    p => lags.map((lag, i) => sphericalSemivariance(lag, p) - semivariances[i]),
    [highest - lowest, range * 0.25, lowest],
    [10 * highest, range, highest],
  )
}

function solveLinearSystem(matrix: number[][], target: number[]): number[] {
  const augmentedMatrix = matrix.map((row, i) => [...row, target[i]])
  const size = augmentedMatrix.length
  for (let i = 0; i < size; i++) {
    let pivotRow = i
    for (let j = i + 1; j < size; j++) {
      if (Math.abs(augmentedMatrix[j][i]) > Math.abs(augmentedMatrix[pivotRow][i])) {
        pivotRow = j
      }
    }
    if (Math.abs(augmentedMatrix[pivotRow][i]) < 1e-20) {
      throw new Error('插值矩阵奇异')
    }
    ;[augmentedMatrix[i], augmentedMatrix[pivotRow]] = [augmentedMatrix[pivotRow], augmentedMatrix[i]]
    const divisor = augmentedMatrix[i][i]
    for (let j = i; j <= size; j++) {
      augmentedMatrix[i][j] /= divisor
    }
    for (let k = 0; k < size; k++) {
      if (k !== i) {
        const factor = augmentedMatrix[k][i]
        for (let j = i; j <= size; j++) {
          augmentedMatrix[k][j] -= factor * augmentedMatrix[i][j]
        }
      }
    }
  }
  return augmentedMatrix.map(row => row[size])
}

/** 原模型使用的线性方程和三参数有界稳健拟合。 */
const dotProduct = (a: number[], b: number[]) => a.reduce((sum, value, i) => sum + value * b[i], 0)

const vectorNorm = (a: number[]) => Math.sqrt(dotProduct(a, a))

const multiplyElements = (a: number[], b: number[]) => a.map((value, i) => value * b[i])

/** 单侧 Jacobi SVD，避免 JᵀJ 在近奇异拟合中丢失精度。 */
function calculateJacobiSvd(matrix: number[][]) {
  const columnCount = matrix[0].length
  const rotatedMatrix = matrix.map(row => [...row])
  const rightSingularVectors = Array.from({ length: columnCount }, (_, i) =>
    Array.from({ length: columnCount }, (_, j) => Number(i === j)),
  )
  for (let sweep = 0; sweep < 60; sweep++) {
    let changed = false
    for (let leftIndex = 0; leftIndex < columnCount; leftIndex++) {
      for (let rightIndex = leftIndex + 1; rightIndex < columnCount; rightIndex++) {
        const leftColumn = rotatedMatrix.map(row => row[leftIndex])
        const rightColumn = rotatedMatrix.map(row => row[rightIndex])
        const leftNormSquared = dotProduct(leftColumn, leftColumn)
        const rightNormSquared = dotProduct(rightColumn, rightColumn)
        const columnProduct = dotProduct(leftColumn, rightColumn)
        if (Math.abs(columnProduct) <= Number.EPSILON * Math.sqrt(leftNormSquared * rightNormSquared)) {
          continue
        }
        changed = true
        const tau = (rightNormSquared - leftNormSquared) / (2 * columnProduct)
        const tangent = (tau >= 0 ? 1 : -1) / (Math.abs(tau) + Math.sqrt(1 + tau * tau))
        const cosine = 1 / Math.sqrt(1 + tangent * tangent)
        const sine = cosine * tangent
        for (const row of [...rotatedMatrix, ...rightSingularVectors]) {
          const left = row[leftIndex]
          row[leftIndex] = cosine * left - sine * row[rightIndex]
          row[rightIndex] = sine * left + cosine * row[rightIndex]
        }
      }
    }
    if (!changed) {
      break
    }
  }
  const descendingOrder = Array.from({ length: columnCount }, (_, i) => i).sort(
    (i, j) => vectorNorm(rotatedMatrix.map(row => row[j])) - vectorNorm(rotatedMatrix.map(row => row[i])),
  )
  return {
    singularValues: descendingOrder.map(i => vectorNorm(rotatedMatrix.map(row => row[i]))),
    rightSingularVectors: descendingOrder.map(i => rightSingularVectors.map(row => row[i])),
    scaledLeftSingularVectors: descendingOrder.map(i => rotatedMatrix.map(row => row[i])),
  }
}

const addScaledVector = (a: number[], b: number[], scale = 1) =>
  a.map((value, i) => value + b[i] * scale)

/** Trust-region reflective + soft-L1；范围、差分和终止条件与原模型相同。 */
function fitBoundedLeastSquares(
  calculateResiduals: (parameters: number[]) => number[],
  initial: number[],
  upperBounds: number[],
): number[] {
  const parameterCount = initial.length
  const epsilon = Number.EPSILON
  let parameters = initial.map((value, i) =>
    Math.min(upperBounds[i] - 1e-10 * Math.max(1, upperBounds[i]), Math.max(1e-10, value)),
  )
  let residuals = calculateResiduals(parameters)
  let damping = 0
  let evaluations = 1
  const softL1Cost = (values: number[]) =>
    values.reduce((sum, value) => sum + Math.sqrt(1 + value * value) - 1, 0)
  let cost = softL1Cost(residuals)
  let trustRadius = 0
  for (let iteration = 0; evaluations < 300; iteration++) {
    const jacobian = residuals.map(() => Array<number>(parameterCount).fill(0))
    for (let i = 0; i < parameterCount; i++) {
      let differenceStep = Math.sqrt(epsilon) * Math.max(1, Math.abs(parameters[i]))
      if (parameters[i] + differenceStep > upperBounds[i]) {
        const roomAbove = upperBounds[i] - parameters[i]
        differenceStep = parameters[i] - differenceStep >= 0
          ? -differenceStep
          : roomAbove >= parameters[i] ? roomAbove : -parameters[i]
      }
      const point = [...parameters]
      point[i] += differenceStep
      differenceStep = point[i] - parameters[i]
      const perturbedResiduals = calculateResiduals(point)
      residuals.forEach((value, row) => {
        jacobian[row][i] = (perturbedResiduals[row] - value) / differenceStep
      })
    }
    const scaledResiduals = residuals.map((value, i) => {
      const scale = Math.sqrt(Math.max(epsilon, (1 + value * value) ** -1.5))
      jacobian[i] = jacobian[i].map(coefficient => coefficient * scale)
      return (value * (1 + value * value) ** -0.5) / scale
    })
    const gradient = parameters.map((_, i) =>
      dotProduct(
        jacobian.map(row => row[i]),
        scaledResiduals,
      ),
    )
    const distanceToBound = parameters.map((value, i) => (gradient[i] < 0 ? upperBounds[i] - value : gradient[i] > 0 ? value : 1))
    const scaleDerivative = gradient.map(value => (value < 0 ? -1 : value > 0 ? 1 : 0))
    const gradientNorm = Math.max(...gradient.map((value, i) => Math.abs(value * distanceToBound[i])))
    if (gradientNorm < 1e-8) {
      break
    }
    if (!iteration) {
      trustRadius = vectorNorm(parameters.map((value, i) => value / Math.sqrt(distanceToBound[i]))) || 1
    }
    const parameterScale = distanceToBound.map(Math.sqrt)
    const scaledGradient = multiplyElements(gradient, parameterScale)
    const diagonalCorrection = multiplyElements(gradient, scaleDerivative)
    const scaledJacobian = jacobian.map(row => multiplyElements(row, parameterScale))
    const augmented = [
      ...scaledJacobian,
      ...diagonalCorrection.map((value, i) => parameters.map((_, j) => (i === j ? Math.sqrt(value) : 0))),
    ]
    const { singularValues, rightSingularVectors, scaledLeftSingularVectors } = calculateJacobiSvd(augmented)
    const projectedResiduals = scaledLeftSingularVectors.map(
      (column, i) => dotProduct(column, [...scaledResiduals, ...parameters.map(() => 0)]) / singularValues[i],
    )
    const weightedResiduals = multiplyElements(singularValues, projectedResiduals)
    const fromSingularBasis = (values: number[]) =>
      parameters.map((_, j) => values.reduce((sum, value, i) => sum + value * rightSingularVectors[i][j], 0))
    const quadraticModel = (p: number[]) =>
      0.5 *
        (dotProduct(
          scaledJacobian.map(row => dotProduct(row, p)),
          scaledJacobian.map(row => dotProduct(row, p)),
        ) +
          dotProduct(diagonalCorrection, multiplyElements(p, p))) +
      dotProduct(scaledGradient, p)
    const stepToBound = (point: number[], step: number[]) =>
      Math.min(
        ...step.map((value, i) =>
          value ? Math.max(-point[i] / value, (upperBounds[i] - point[i]) / value) : Infinity,
        ),
      )
    const minimizeAlongDirection = (origin: number[], direction: number[], lo: number, hi: number) => {
      const projected = scaledJacobian.map(row => dotProduct(row, direction))
      const a = 0.5 * (dotProduct(projected, projected) + dotProduct(diagonalCorrection, multiplyElements(direction, direction)))
      const b =
        dotProduct(scaledGradient, direction) +
        dotProduct(
          scaledJacobian.map(row => dotProduct(row, origin)),
          projected,
        ) +
        dotProduct(diagonalCorrection, multiplyElements(origin, direction))
      const stride = a > 0 ? Math.max(lo, Math.min(hi, -b / (2 * a))) : b < 0 ? hi : lo
      return addScaledVector(origin, direction, stride)
    }
    let stepAccepted = false
    while (evaluations < 300) {
      const hasFullRank = singularValues[parameterCount - 1] > epsilon * residuals.length * singularValues[0]
      let scaledStep = fromSingularBasis(projectedResiduals.map((value, i) => -value / singularValues[i]))
      if (!hasFullRank || vectorNorm(scaledStep) > trustRadius) {
        const phi = (a: number) => {
          const denominators = singularValues.map(value => value * value + a)
          const length = vectorNorm(weightedResiduals.map((value, i) => value / denominators[i]))
          return [
            length - trustRadius,
            -weightedResiduals.reduce((sum, value, i) => sum + (value * value) / denominators[i] ** 3, 0) /
              length,
          ]
        }
        let high = vectorNorm(weightedResiduals) / trustRadius
        let low = 0
        if (hasFullRank) {
          const [f0, derivative] = phi(0)
          low = -f0 / derivative
        }
        if (!hasFullRank && !damping) {
          damping = Math.max(0.001 * high, Math.sqrt(low * high))
        }
        for (let i = 0; i < 10; i++) {
          if (damping < low || damping > high) {
            damping = Math.max(0.001 * high, Math.sqrt(low * high))
          }
          const [value, derivative] = phi(damping)
          if (value < 0) {
            high = damping
          }
          const ratio = value / derivative
          low = Math.max(low, damping - ratio)
          damping -= ((value + trustRadius) * ratio) / trustRadius
          if (Math.abs(value) < 0.01 * trustRadius) {
            break
          }
        }
        scaledStep = fromSingularBasis(weightedResiduals.map((value, i) => -value / (singularValues[i] * singularValues[i] + damping)))
        scaledStep = scaledStep.map(value => (value * trustRadius) / vectorNorm(scaledStep))
      } else {
        damping = 0
      }
      let step = multiplyElements(parameterScale, scaledStep)
      if (parameters.some((value, i) => value + step[i] < 0 || value + step[i] > upperBounds[i])) {
        const stride = stepToBound(parameters, step)
        const theta = Math.max(0.995, 1 - gradientNorm)
        const reflected = scaledStep.map((value, i) =>
          Math.abs((step[i] > 0 ? upperBounds[i] - parameters[i] : -parameters[i]) / step[i] - stride) < 1e-12
            ? -value
            : value,
        )
        const original = scaledStep.map(value => value * stride)
        const atBound = addScaledVector(parameters, multiplyElements(parameterScale, original))
        const a = dotProduct(reflected, reflected)
        const b = dotProduct(original, reflected)
        const c = dotProduct(original, original) - trustRadius * trustRadius
        const toTrust = (-b + Math.sqrt(Math.max(0, b * b - a * c))) / a
        const toBound = stepToBound(atBound, multiplyElements(parameterScale, reflected))
        const maxStride = Math.min(toTrust, toBound)
        const lo = maxStride > 0 ? ((1 - theta) * stride) / maxStride : 0
        const hi = maxStride === toBound ? theta * toBound : toTrust
        const candidates = [original.map(value => value * theta)]
        if (lo <= hi && maxStride > 0) {
          candidates.push(minimizeAlongDirection(original, reflected, lo, hi))
        }
        const descentDirection = scaledGradient.map(value => -value)
        const descentLimit = Math.min(
          trustRadius / vectorNorm(descentDirection),
          theta * stepToBound(parameters, multiplyElements(parameterScale, descentDirection)),
        )
        candidates.push(
          minimizeAlongDirection(
            parameters.map(() => 0),
            descentDirection,
            0,
            descentLimit,
          ),
        )
        scaledStep = candidates.sort((a, b) => quadraticModel(a) - quadraticModel(b))[0]
        step = multiplyElements(parameterScale, scaledStep)
      }
      const next = addScaledVector(parameters, step).map((value, i) =>
        Math.max(
          Number.MIN_VALUE,
          Math.min(upperBounds[i] - epsilon * Math.max(upperBounds[i], Number.MIN_VALUE), value),
        ),
      )
      const nextResiduals = calculateResiduals(next)
      const nextCost = softL1Cost(nextResiduals)
      evaluations++
      const reduction = cost - nextCost
      const predictedReduction = -quadraticModel(scaledStep)
      const ratio =
        predictedReduction > 0 ? reduction / predictedReduction : predictedReduction === reduction && reduction === 0 ? 1 : 0
      const stepLength = vectorNorm(scaledStep)
      const nextTrustRadius =
        ratio < 0.25
          ? 0.25 * stepLength
          : ratio > 0.75 && stepLength > 0.95 * trustRadius
            ? 2 * trustRadius
            : trustRadius
      const stop = (reduction < 1e-8 * cost && ratio > 0.25) || vectorNorm(step) < 1e-8 * (1e-8 + vectorNorm(parameters))
      if (reduction > 0) {
        parameters = next
        residuals = nextResiduals
        cost = nextCost
        stepAccepted = true
      }
      if (stop) {
        return parameters
      }
      damping *= trustRadius / nextTrustRadius
      trustRadius = nextTrustRadius
      if (stepAccepted) {
        break
      }
    }
  }
  return parameters
}
