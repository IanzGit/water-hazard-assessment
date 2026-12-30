import { setImmediate as yieldTurn } from 'node:timers/promises'
import { ROOF_MAPS_VERSION, formatWarningGrade, type XY, type Bounds, type GridLayout, type StaticMapKind,
  type RoofMapDto, type RoofMapsDto, type StaticAssessmentResult, type BoreholeSelection,
  type WaterloggedAreaAssessment } from '../../contracts.ts'
import { asRecord, validateUniqueValues,
  calculatePolygonAreaM2, cross, isInsidePolygon, segmentsIntersect, isPointInPolygonOrOnBoundary,
  spatialIssue, type MineConfig, type AssessmentSpatialData } from './mine-data.ts'
import { FRACTURE_HEIGHT_RULE, STATIC_HAZARD_MATRIX, STATIC_PARTITION_RULES, WATERLOGGED_DISTANCE_RULE } from './assessment-rules.ts'

type SpecificCapacityPoint = { eastingM: number; northingM: number; specificCapacity: number }
type ThicknessSample = { eastingM: number; thicknessM: number }
type GradedCell = { index: number; grade: number }
type ZoneValue = { index: number; areaM2: number; value: number }
type StaticIndicatorKind = 'richness' | 'channel'

export async function analyzeStaticWaterHazard(
  mine: MineConfig, workface: string, spatial: AssessmentSpatialData, signal: AbortSignal,
): Promise<StaticAssessmentResult & { mapData: RoofMapsDto | null }> {
  const registeredWorkface = mine.workfaces[workface]
  const { fractureMiningRatio, protectionFactor, spacingM, aquifer } = registeredWorkface
  const { data, face, boundaryIssue } = spatial
  const richnessCells: (ZoneValue & GradedCell)[] = []
  const channelCells: (ZoneValue & GradedCell)[] = []
  const hazardCells: GradedCell[] = []
  let richnessGrid: GridLayout | null = null
  let workfaceGrid: GridLayout | null = null
  let coveredEastings: [number, number] | null = null
  let boreholeMarkers: RoofMapsDto['samples'] = []
  let predictSpecificCapacity: ReturnType<typeof buildRichnessModel> | undefined
  let richnessIssue = boundaryIssue
  let channelIssue = boundaryIssue

  if (data && face && boundaryIssue === null) {
    const { mineBoundary } = data
    const faceBoundary = face.boundary
    // 井田图按井田裁剪，代表值只按网格与工作面相交面积加权。
    try {
      const samples = data.specificCapacityPoints.map(({ id, xy, specificCapacity }) => {
        if (!id || !xy || specificCapacity === null || specificCapacity < STATIC_PARTITION_RULES.richness.minimumValidSpecificCapacity) throw new Error('钻孔编号、坐标或单位涌水量无效')
        const [eastingM, northingM] = xy
        return { id, eastingM, northingM, specificCapacity }
      })
      validateUniqueValues(samples.map(p => p.id), '钻孔编号')
      validateUniqueValues(samples.map(p => [p.eastingM, p.northingM].join(',')), '钻孔坐标')
      predictSpecificCapacity = buildRichnessModel(samples)
      boreholeMarkers = samples.map(sample => ({ id: sample.id, point: [sample.eastingM, sample.northingM] }))
      richnessGrid = buildGridLayout(calculateBounds(mineBoundary))
      const workfaceAreaByCellM2 = new Map((await buildClippedGridCells(richnessGrid, faceBoundary, signal))
        .map(cell => [cell.index, cell.clippedAreaM2]))
      for (const cell of await buildClippedGridCells(richnessGrid, mineBoundary, signal)) {
        const specificCapacity = predictSpecificCapacity(cell.calculationPoint)
        if (specificCapacity !== undefined) richnessCells.push({
          index: cell.index, areaM2: workfaceAreaByCellM2.get(cell.index) ?? 0, value: specificCapacity,
          grade: staticPartitionGrade('richness', specificCapacity),
        })
      }
    } catch (error) {
      richnessIssue = spatialIssue(error, signal)
      richnessCells.length = 0
    }

    // 静态危险性沿用导水通道网格，在相同点重新预测富水性。
    try {
      if (!positive(fractureMiningRatio) || !positive(protectionFactor) || typeof spacingM !== 'number' ||
          !Number.isFinite(spacingM) || spacingM < 0 || typeof aquifer !== 'string' || !aquifer.trim()) {
        throw new Error('请核对工作面的裂采比、保护对象、间距和保护层系数')
      }
      const samples = face.thicknessSamples.map(({ eastingM, thicknessM }) => {
        if (eastingM === null || thicknessM === null) throw new Error('煤厚样点的东坐标或煤厚无效')
        return { eastingM, thicknessM }
      }).sort((a, b) => a.eastingM - b.eastingM)
      validateUniqueValues(samples.map(p => p.eastingM), '煤厚东向坐标')
      if (samples.length < 2) throw new Error('煤厚至少需要两个有效位置')
      coveredEastings = [samples[0].eastingM, samples[samples.length - 1].eastingM]
      workfaceGrid = buildGridLayout(calculateBounds(faceBoundary), 10)
      if (workfaceGrid.columns * workfaceGrid.rows > 500_000) throw new Error('工作面网格超限，请核对边界坐标')
      const [minEastingM, maxEastingM] = coveredEastings
      const cells = await buildClippedGridCells(workfaceGrid, faceBoundary, signal, [
        ([eastingM]) => eastingM - minEastingM, ([eastingM]) => maxEastingM - eastingM,
      ])
      for (const { index, calculationPoint, coveredAreaM2: areaM2 } of cells) {
        if (areaM2 <= 1e-9) continue
        const coalThicknessM = interpolateCoalThicknessM(samples, calculationPoint[0])
        if (coalThicknessM === undefined) continue
        const marginM = protectionMarginM(coalThicknessM, fractureMiningRatio, spacingM, protectionFactor)
        if (marginM === undefined || !Number.isFinite(marginM)) continue
        const channelGrade = staticPartitionGrade('channel', marginM)
        channelCells.push({ index, areaM2, value: marginM, grade: channelGrade })
        const specificCapacity = predictSpecificCapacity?.(calculationPoint)
        if (specificCapacity === undefined) continue
        const richnessGrade = staticPartitionGrade('richness', specificCapacity)
        hazardCells.push({ index, grade: STATIC_HAZARD_MATRIX[richnessGrade - 1][channelGrade - 1] })
      }
    } catch (error) {
      channelIssue = spatialIssue(error, signal)
      channelCells.length = 0
      hazardCells.length = 0
    }
  }

  const richnessSummary = summarizeZone('richness', richnessCells, richnessIssue)
  const richnessGrade = richnessSummary.grade
  const richnessDescription = richnessGrade === null ? null
    : `基于${workface}工作面开采前的钻孔单位涌水量资料（疏放水前），绘制矿井富水性分区图并标定工作面位置。` +
      `经分析，该工作面整体富水性为${richnessGrade}级，划分为${STATIC_PARTITION_RULES.richness.levels[richnessGrade - 1].name}。` +
      '钻孔控制范围外的预测属于空间外推。'

  const channelSummary = summarizeZone('channel', channelCells, channelIssue)
  const channelGrade = channelSummary.grade
  const channelDescription = channelGrade === null ? null
    : `根据${workface}工作面回采方向各位置的煤厚及水文地质资料，计算导水裂隙带发育高度和保护层余量，` +
      `分析导水裂隙带与${aquifer}的潜在导通情况，绘制导水通道分区图。` +
      `经分析，该工作面导水通道代表等级为${channelGrade}级（${STATIC_PARTITION_RULES.channel.levels[channelGrade - 1].name}）。` +
      '本次模型试算以完整工作面设计边界为范围，' +
      `导水裂隙带高度公式适用于 ${FRACTURE_HEIGHT_RULE.minMiningHeightMInclusive}～${FRACTURE_HEIGHT_RULE.maxMiningHeightMInclusive} m 采高。`

  const hazardGrade = richnessGrade === null || channelGrade === null ? null
    : STATIC_HAZARD_MATRIX[richnessGrade - 1][channelGrade - 1]
  const hazardIssue = hazardGrade === null ? [
    richnessSummary.unavailableReason && `富水性代表等级缺项（${richnessSummary.unavailableReason}）`,
    channelSummary.unavailableReason && `导水通道代表等级缺项（${channelSummary.unavailableReason}）`,
  ].filter(Boolean).join('，') : null
  const hazardDescription = hazardGrade === null ? null
    : `基于顶板“三图”法，按危险性评价矩阵叠加富水性分区与导水通道分区。用 ${workface} 工作面的富水性代表等级 ${richnessGrade} 级与导水通道代表等级 ${channelGrade} 级查表，` +
      `判定整体静态危险性为 ${hazardGrade} 级（${STATIC_PARTITION_RULES.hazard.levels[hazardGrade - 1].name}）。` +
      (hazardCells.length
        ? '局部危险性图在同一网格位置查表，仅对两项等级均有效的位置着色，请结合图件查看局部高等级和未分级区域。'
        : '本次没有同时取得两项有效等级的网格，未形成局部危险性分区图。')

  const richnessMap = drawPartition('richness', richnessCells, richnessGrid, null)
  const channelMap = drawPartition('channel', channelCells, workfaceGrid, coveredEastings)
  const hazardMap = drawPartition('hazard', hazardCells, workfaceGrid, coveredEastings)
  const maps = [richnessMap, channelMap, hazardMap].filter(map => map !== null)
  const mapData: RoofMapsDto | null = data && face && maps.length ? {
    version: ROOF_MAPS_VERSION, // 前端校验的图件格式版本。
    workface, // 图件归属的工作面，页面据此核对研判结果。
    mineBoundary: data.mineBoundary, // 井田边界，限定富水性图的绘制范围。
    faceBoundary: face.boundary, // 目标工作面有效边界。
    roadwayPolylines: data.roadwayPolylines, // 独立巷道折线，仅用于绘图。
    samples: boreholeMarkers, // 富水性插值钻孔的编号和位置。
    maps, // 本次可绘制的富水性、导水通道及静态危险性分区图。
  } : null

  return {
    ruleParameters: {
      fractureMiningRatio: positive(fractureMiningRatio) ? fractureMiningRatio : null,
      protectionFactor: positive(protectionFactor) ? protectionFactor : null,
      spacingM: typeof spacingM === 'number' && Number.isFinite(spacingM) && spacingM >= 0 ? spacingM : null,
    },
    partitionResults: {
      waterRichness: {
        specificCapacity: richnessSummary.areaWeightedMean, // 有效网格的面积加权单位涌水量（L/(s·m)）。
        grade: richnessSummary.grade, // 富水性代表等级，作为综合评估的 C1。
        unavailableReason: richnessSummary.unavailableReason, // 富水性数据或分区计算的缺项原因。
      },
      waterConductingChannel: {
        protectionMarginM: channelSummary.areaWeightedMean, // 考虑导水裂隙带及所需保护层后的面积加权余量（m）。
        grade: channelSummary.grade, // 导水通道代表等级，作为综合评估的 C6。
        unavailableReason: channelSummary.unavailableReason, // 煤厚、保护参数或计算范围等缺项原因。
      },
      staticHazard: { grade: hazardGrade, unavailableReason: hazardIssue },
    },
    descriptions: {
      waterRichness: richnessDescription, // 工作面整体富水性分区结论及空间外推说明。
      waterConductingChannel: channelDescription, // 保护对象的潜在导通试算结论及适用范围。
      staticHazard: hazardDescription, // 顶板“三图”法静态危险性分区结论。
    },
    mapData, // 供聊天与报告绘制的分区数据，没有可绘制图件时为空。
  }
}

function drawPartition(kind: StaticMapKind, cells: GradedCell[], grid: GridLayout | null, coveredEastings: [number, number] | null): RoofMapDto | null {
  if (!grid || !cells.length) return null // 缺少网格或分区值，无法交付本图。
  const grades = new Array<number>(grid.rows * grid.columns).fill(0)
  for (const { index, grade } of cells) grades[index] = grade
  const { name, levels } = STATIC_PARTITION_RULES[kind]
  return {
    kind, // 分区类型，供前端选择绘制范围。
    title: name + '分区图', // 图名，供图件切换按钮及报告使用。
    levels: levels.map(level => level.name), // 1～5 级图例名称，顺序与颜色索引一致。
    grid, // 网格原点、步长和行列数，供前端定位网格。
    grades, // 行优先排列的颜色索引，0 表示未分级。
    coveredEastings, // 煤厚资料适用的东向坐标范围，富水性图为空。
  }
}

// 积水区和长观孔空间关联

export function selectNearestBorehole(mine: MineConfig, spatial: AssessmentSpatialData): BoreholeSelection {
  const { data, face, boundaryIssue } = spatial
  const holes = asRecord(mine.boreholes)
  const ids = Object.keys(holes).sort()
  const skippedBoreholeIds: string[] = []
  let nearest: { boreholeId: string; distanceM: number } | null = null
  if (data && face && boundaryIssue === null) {
    // 平台点号对应 Code。同距按孔号排序，富水性样点和水位数据均不参与选孔。
    for (const boreholeId of ids) {
      const { code } = asRecord(holes[boreholeId])
      const matches = data.monitoringStations.filter(station => station.code !== null && station.code === code)
      const point = matches.length === 1 ? matches[0].xy : undefined
      if (!point) {
        skippedBoreholeIds.push(boreholeId)
        continue
      }
      const distanceM = pointToPolygonDistanceM(point, face.boundary)
      if (!Number.isFinite(distanceM)) {
        skippedBoreholeIds.push(boreholeId)
        continue
      }
      if (!nearest || distanceM < nearest.distanceM) nearest = { boreholeId, distanceM }
    }
  }
  const unavailableReason = boundaryIssue ?? (nearest ? null : ids.length
    ? '候选长观孔均缺少唯一有效的监测点坐标' : '未登记候选长观孔')
  return {
    boreholeId: nearest?.boreholeId ?? null, // 供动态阶段定位测点。
    distanceM: nearest?.distanceM ?? null, // 到目标工作面的最小平面距离。
    skippedBoreholeIds, // 坐标缺失或无法确定的候选孔，供结果说明。
    unavailableReason,
  }
}

export function measureWaterloggedDistance(spatial: AssessmentSpatialData): WaterloggedAreaAssessment {
  const { data, face, boundaryIssue } = spatial
  let areaId: string | null = null
  let distanceM: number | null = null
  let unavailableReason = boundaryIssue ?? data?.waterloggedAreaIssue ?? null
  if (data && face && unavailableReason === null) {
    const distances = data.waterloggedAreas.map(({ areaId, polygon }) => ({
      areaId, distanceM: polygonDistanceM(face.boundary, polygon),
    }))
    const closest = distances.reduce((previous, area) => area.distanceM < previous.distanceM ? area : previous)
    if (Number.isFinite(closest.distanceM)) {
      areaId = closest.areaId
      distanceM = closest.distanceM
    } else {
      unavailableReason = '无法计算有效的积水区距离'
    }
  }
  const warningGrade = distanceM === null ? null : WATERLOGGED_DISTANCE_RULE.levels.findLast(level =>
    !('maxExclusive' in level) || distanceM < level.maxExclusive)!.grade
  const description = distanceM === null || warningGrade === null ? null
    : `根据工作面完整设计范围与积水区的空间位置关系，确定最近积水区为${areaId}，` +
      `最短平面距离为 ${distanceM.toFixed(2)} ${WATERLOGGED_DISTANCE_RULE.unit}${distanceM === 0 ? '（接触或重叠）' : ''}。` +
      (warningGrade === 0 ? `依据积水区距离预警判据，当前距离未达到预警阈值，判定为${formatWarningGrade(warningGrade)}。`
        : `依据积水区距离预警判据，该分项达到${formatWarningGrade(warningGrade)}条件。`)
  return {
    areaId, // 最近积水区的登记编号，供报告定位。
    distanceM, // 两区域之间的平面最短距离（m），相交时为 0。
    warningGrade, // 距离预警等级，供综合评估 C5 使用。
    unavailableReason, // 边界或距离计算的缺项原因。
    description, // 会话与报告共用的最近积水区距离研判。
  }
}

export function summarizeZone(kind: StaticIndicatorKind, cells: ZoneValue[], issue: string | null = null): {
  areaWeightedMean: number | null; grade: number | null; unavailableReason: string | null
} {
  let covered = 0
  let mean = 0
  for (const { value, areaM2: area } of cells) {
    if (area <= 0) continue
    covered += area
    mean += (value - mean) * (area / covered)
  }
  const hasValidArea = covered > 0 && Number.isFinite(covered) && Number.isFinite(mean)
  return {
    areaWeightedMean: hasValidArea ? mean : null, // 仅按工作面内有效面积加权的原始指标值。
    grade: hasValidArea ? staticPartitionGrade(kind, mean) : null, // 用代表值重新判级。
    unavailableReason: hasValidArea ? null : issue ?? '工作面内无有效计算面积', // 无法形成有效分区时的具体原因。
  }
}

export function staticPartitionGrade(kind: StaticIndicatorKind, value: number) {
  return kind === 'channel'
    ? STATIC_PARTITION_RULES.channel.levels.findLast(level => !('maxExclusive' in level) || value < level.maxExclusive)!.grade
    : STATIC_PARTITION_RULES.richness.levels.findLast(level => !('minInclusive' in level) || value >= level.minInclusive)!.grade
}

export function protectionMarginM(heightM: number, fractureMiningRatio: number, spacingM: number, protectionFactor: number) {
  const { minMiningHeightMInclusive, maxMiningHeightMInclusive, linearFromHeightM, empiricalMultiplier, empiricalOffsetM } = FRACTURE_HEIGHT_RULE
  if (heightM < minMiningHeightMInclusive || heightM > maxMiningHeightMInclusive) return undefined
  const empiricalHeightM = empiricalMultiplier * (heightM < linearFromHeightM ? Math.sqrt(heightM) : heightM) + empiricalOffsetM
  const fractureHeightM = Math.max(empiricalHeightM, fractureMiningRatio * heightM)
  return spacingM - fractureHeightM - protectionFactor * heightM
}

function positive(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

export function interpolateCoalThicknessM(thicknessSamples: ThicknessSample[], eastingM: number): number | undefined {
  let low = 0
  let high = thicknessSamples.length - 1
  if (!Number.isFinite(eastingM) || eastingM < thicknessSamples[low].eastingM - 1e-8 || eastingM > thicknessSamples[high].eastingM + 1e-8) return
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2)
    if (thicknessSamples[middle].eastingM <= eastingM) low = middle
    else high = middle
  }
  const start = thicknessSamples[low]
  const end = thicknessSamples[high]
  const fraction = Math.max(0, Math.min(1, (eastingM - start.eastingM) / (end.eastingM - start.eastingM)))
  return start.thicknessM + fraction * (end.thicknessM - start.thicknessM)
}

// 几何裁剪与代表点

export function calculateBounds(points: XY[]): Bounds {
  return points.reduce(({ xmin, xmax, ymin, ymax }, [x, y]) => ({
    xmin: Math.min(xmin, x), xmax: Math.max(xmax, x), ymin: Math.min(ymin, y), ymax: Math.max(ymax, y),
  }), { xmin: Infinity, xmax: -Infinity, ymin: Infinity, ymax: -Infinity })
}

function pointToSegmentDistanceM([x, y]: XY, [ax, ay]: XY, [bx, by]: XY) {
  const dx = bx - ax, dy = by - ay
  const projection = ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy)
  const t = Math.max(0, Math.min(1, projection))
  return Math.hypot(x - (ax + t * dx), y - (ay + t * dy))
}

export function pointToPolygonDistanceM(point: XY, polygon: XY[]) {
  if (isPointInPolygonOrOnBoundary(point, polygon)) return 0
  return polygon.reduce((distance, a, i) =>
    Math.min(distance, pointToSegmentDistanceM(point, a, polygon[(i + 1) % polygon.length])), Infinity)
}

export function polygonDistanceM(first: XY[], second: XY[]) {
  if (isPointInPolygonOrOnBoundary(first[0], second) || isPointInPolygonOrOnBoundary(second[0], first)) return 0
  let distance = Infinity
  for (const [i, a] of first.entries()) {
    const b = first[(i + 1) % first.length]
    for (const [j, c] of second.entries()) {
      const d = second[(j + 1) % second.length]
      if (segmentsIntersect(a, b, c, d)) return 0
      distance = Math.min(distance, pointToSegmentDistanceM(a, c, d), pointToSegmentDistanceM(c, a, b))
    }
  }
  return distance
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

function buildGridLayout(extent: Bounds, spacingM?: number): GridLayout {
  const nodeCount = 150
  const step: XY = spacingM === undefined
    ? [(extent.xmax - extent.xmin) / (nodeCount - 1), (extent.ymax - extent.ymin) / (nodeCount - 1)]
    : [spacingM, spacingM]
  return {
    // 网格西南角。默认节点模式向外平移半个网格，使最外层网格的中心落在范围边缘。
    origin: spacingM === undefined ? [extent.xmin - step[0] / 2, extent.ymin - step[1] / 2] : [extent.xmin, extent.ymin],
    step, // 东向和北向的网格宽度（m）。
    columns: spacingM === undefined ? nodeCount : Math.ceil((extent.xmax - extent.xmin) / spacingM), // 东向网格数。
    rows: spacingM === undefined ? nodeCount : Math.ceil((extent.ymax - extent.ymin) / spacingM), // 北向网格数。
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
  // 每个网格保留行优先索引、边界内面积、资料覆盖面积及覆盖范围内的计算点。
  return cells
}

// 球状克里金的拟合和求解只运行一次，所有预测点共用系数。
export function buildRichnessModel(richnessSamples: SpecificCapacityPoint[]) {
  if (richnessSamples.length < 3) throw new Error('克里金插值至少需要三个钻孔')
  const [a, b] = richnessSamples
  const nonCollinear = richnessSamples.some(p =>
    Math.abs(cross([a.eastingM, a.northingM], [b.eastingM, b.northingM], [p.eastingM, p.northingM])) > 1e-7)
  if (!nonCollinear) throw new Error('钻孔共线，无法拟合二维克里金模型')
  const parameters = fitSphericalVariogram(richnessSamples, 6)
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
  return ([x, y]: XY): number | undefined => {
    let estimate = coefficients[n]
    for (const [i, sample] of richnessSamples.entries()) {
      const distance = Math.hypot(sample.eastingM - x, sample.northingM - y)
      if (distance <= 1e-8) return sample.specificCapacity
      estimate -= coefficients[i] * sphericalSemivariance(distance, parameters)
    }
    return Number.isFinite(estimate) && estimate >= STATIC_PARTITION_RULES.richness.minimumValidSpecificCapacity ? estimate : undefined
  }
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
    singularValues: descendingOrder.map(i => vectorNorm(rotatedMatrix.map(row => row[i]))), // 由大到小排列的奇异值。
    rightSingularVectors: descendingOrder.map(i => rightSingularVectors.map(row => row[i])), // 与奇异值同序的右奇异向量。
    scaledLeftSingularVectors: descendingOrder.map(i => rotatedMatrix.map(row => row[i])), // 乘过对应奇异值的左奇异向量。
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
