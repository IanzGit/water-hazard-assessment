// 业务依据编号见插件 docs/requirements.md。静态及依赖静态的综合结论属于试算。
/** 修改本文件的专业判据、计算口径或等级名称时递增。历史快照只有版本一致时才展示本文件的规则。 */
export const ASSESSMENT_RULES_REVISION = 'roof-water-warning.v2'

export const WARNING_LEVELS = {
  none: { grade: 0, name: '无预警', rainfallCondition: '未达雨量阈值' },
  blue: { grade: 1, name: '蓝色预警（IV级）', rainfallCondition: '蓝色雨量条件' },
  yellow: { grade: 2, name: '黄色预警（III级）', rainfallCondition: '黄色雨量条件' },
  orange: { grade: 3, name: '橙色预警（II级）', rainfallCondition: '橙色雨量条件' },
  red: { grade: 4, name: '红色预警（I级）', rainfallCondition: '红色雨量条件' },
} as const

const { none, blue, yellow, orange, red } = WARNING_LEVELS

function warningLevelForGrade(grade: number) {
  return Object.values(WARNING_LEVELS).find(level => level.grade === grade)
}

export function warningGradeName(grade: number) {
  return warningLevelForGrade(grade)?.name ?? ''
}

// 下限含等号，上限不含等号。各表按等级由低到高排列，无边界的一档兜底。
function gradeAtLeast(levels: readonly { grade: number; minInclusive?: number }[], value: number) {
  return levels.findLast(level => level.minInclusive === undefined || value >= level.minInclusive)!.grade
}

function gradeBelow(levels: readonly { grade: number; maxExclusive?: number }[], value: number) {
  return levels.findLast(level => level.maxExclusive === undefined || value < level.maxExclusive)!.grade
}

// ── 静态评估 ──────────────────────────────────────────────────────────────

export const STATIC_TRIAL_NOTE = '本矿静态参数与分级判据尚待专业核定。试算等级不能证明现场实际导通。'

export const STATIC_REPRESENTATIVE_BASIS = '在工作面边界内按各分项网格的有效相交面积加权原始指标值，再用同一分区表重新判级。无有效计算面积时不判级。'

export const STATIC_PARTITION_RULES = {
  // Q11、Q62～Q64、Q94～Q96。原始钻孔 q 要求非负，沿用既有预测及分区口径。
  richness: {
    name: '富水性', metric: '单位涌水量', unit: 'L/(s·m)', ruleTitle: '富水性等级',
    minimumValidSpecificCapacity: 0,
    basis: '采用疏放水前全部有效钻孔单位涌水量。井田内进行普通克里金插值，任何钻孔记录无效时停止整批拟合。',
    extrapolationNote: '钻孔控制范围外的预测属于空间外推。',
    levels: [
      { grade: 1, name: '弱富水区' },
      { grade: 2, name: '较弱富水区', minInclusive: 0.0906 },
      { grade: 3, name: '一般富水区', minInclusive: 0.1112 },
      { grade: 4, name: '较强富水区', minInclusive: 0.1319 },
      { grade: 5, name: '富水区', minInclusive: 0.1526 },
    ],
  },
  // Q92、Q93。按试算保护层余量判潜在导通，余量恰为零归强导通。
  channel: {
    name: '导水通道', metric: '保护层余量', unit: 'm', ruleTitle: '保护层厚度等级',
    levels: [
      { grade: 1, name: '无导通' },
      { grade: 2, name: '弱导通', maxExclusive: 15 },
      { grade: 3, name: '中等导通', maxExclusive: 10 },
      { grade: 4, name: '强导通', maxExclusive: 5 },
      { grade: 5, name: '极强导通', maxExclusive: 0 },
    ],
  },
  // Q59、Q60、Q62。顶板“三图”法试算，权重取该工作面的配置。
  hazard: {
    name: '静态危险性', metric: '静态危险性指数', unit: '', ruleTitle: '危险性等级',
    basis: '以顶板“三图”法为理论基础，按同一工作面网格位置的富水性等级和导水通道等级加权。两项权重均须为正且合计为 1。',
    levels: [
      { grade: 1, name: '相对安全区' },
      { grade: 2, name: '较安全区', minInclusive: 1.5 },
      { grade: 3, name: '过渡区', minInclusive: 2.5 },
      { grade: 4, name: '较危险区', minInclusive: 3.5 },
      { grade: 5, name: '危险区', minInclusive: 4.5 },
    ],
  },
} as const

export function staticPartitionGrade(kind: keyof typeof STATIC_PARTITION_RULES, value: number) {
  return kind === 'channel'
    ? gradeBelow(STATIC_PARTITION_RULES.channel.levels, value)
    : gradeAtLeast(STATIC_PARTITION_RULES[kind].levels, value)
}

export function staticPartitionName(kind: keyof typeof STATIC_PARTITION_RULES, grade: number) {
  return STATIC_PARTITION_RULES[kind].levels.find(level => level.grade === grade)?.name ?? ''
}

// Q92～Q94。局部煤厚作为采高 H，适用范围包含两个端点；分段连接处沿用既有跳变。
export const FRACTURE_HEIGHT_RULE = {
  minMiningHeightMInclusive: 1, maxMiningHeightMInclusive: 10, linearFromHeightM: 3,
  empiricalMultiplier: 20, empiricalOffsetM: 10,
  selection: '取裂采比 × 采高与经验高度中的较大值。',
  marginFormula: '保护层余量 = 层间距 − 导水裂隙带高度 − 保护层系数 × 采高。',
} as const

export function fractureHeightApplicability() {
  return `导水裂隙带高度公式适用于 ${FRACTURE_HEIGHT_RULE.minMiningHeightMInclusive}～${FRACTURE_HEIGHT_RULE.maxMiningHeightMInclusive} m 采高。`
}

export function fractureHeightBasis() {
  const { linearFromHeightM, empiricalMultiplier, empiricalOffsetM, selection } = FRACTURE_HEIGHT_RULE
  return `导水裂隙带高度${selection}采高 H < ${linearFromHeightM} m 时，经验高度为 ${empiricalMultiplier}√H + ${empiricalOffsetM} m，其余适用采高为 ${empiricalMultiplier}H + ${empiricalOffsetM} m。`
}

export function protectionMarginM(heightM: number, fractureMiningRatio: number, spacingM: number, protectionFactor: number) {
  const { minMiningHeightMInclusive, maxMiningHeightMInclusive, linearFromHeightM, empiricalMultiplier, empiricalOffsetM } = FRACTURE_HEIGHT_RULE
  if (heightM < minMiningHeightMInclusive || heightM > maxMiningHeightMInclusive) return undefined
  const empiricalHeightM = empiricalMultiplier * (heightM < linearFromHeightM ? Math.sqrt(heightM) : heightM) + empiricalOffsetM
  const fractureHeightM = Math.max(empiricalHeightM, fractureMiningRatio * heightM)
  return spacingM - fractureHeightM - protectionFactor * heightM
}

export function validStaticHazardWeights(richnessWeight: number, channelWeight: number) {
  return richnessWeight > 0 && channelWeight > 0 && Math.abs(richnessWeight + channelWeight - 1) < 1e-12
}

export function staticHazardIndex(richnessGrade: number, channelGrade: number, richnessWeight: number, channelWeight: number) {
  return richnessWeight * richnessGrade + channelWeight * channelGrade
}

// ── 动态评估 ──────────────────────────────────────────────────────────────

// 红柳模型第 2 节，Q25、Q29、Q50 及后续降雨口径修订。三个累计量独立交付，
// rainfallCondition 是该窗所达雨量条件档位。持续降雨及正式发布预警不在此判定。
export const RAINFALL_RULE = {
  name: '降雨量', metric: '累计雨量', unit: 'mm', intensityUnit: 'mm/min',
  sampleStepMinutes: 1, realtimeZeroMaxAgeMinutes: 1, initialReadingSearchHours: 12,
  windows: {
    rainfall3h: { hours: 3, levels: [{ grade: none.grade }, { grade: orange.grade, minInclusive: 50 }, { grade: red.grade, minInclusive: 100 }] },
    rainfall6h: { hours: 6, levels: [{ grade: none.grade }, { grade: yellow.grade, minInclusive: 50 }] },
    rainfall12h: { hours: 12, levels: [{ grade: none.grade }, { grade: blue.grade, minInclusive: 50 }] },
  },
} as const

export function rainfallBasis() {
  const { sampleStepMinutes, realtimeZeroMaxAgeMinutes } = RAINFALL_RULE
  return `各窗口以研判时刻为截止，按 ${sampleStepMinutes} 分钟步长沿用各步起点最近有效雨强并积分。窗口起点沿用最近有效读数，起点缺值时可向前回溯已查全区间。当前研判在窗口内无有效历史、历史已查全且起点无冲突时，可用 ${realtimeZeroMaxAgeMinutes} 分钟内的有效实时零值推定零雨量。下表是累计雨量条件档位，降雨持续性需另行确认。`
}

export function rainfallConditionName(condition: number) {
  return warningLevelForGrade(condition)?.rainfallCondition ?? ''
}

export function rainfallConditionGrade(window: (typeof RAINFALL_RULE.windows)[keyof typeof RAINFALL_RULE.windows], rainfallMm: number) {
  return gradeAtLeast(window.levels, rainfallMm)
}

// 红柳模型第 2 节，Q25、Q107 及涌水量历史口径。整点为右开截止，最近不完整小时不纳入。
export const INFLOW_WARNING_RULE = {
  name: '矿井涌水量', metric: '涌水量增幅', unit: '%', volumeUnit: 'm³', flowRateUnit: 'm³/min',
  observationHours: 24, baselineDays: 7, minimumBaselineExclusiveM3: 0,
  increasePrecision: 14,
  levels: [
    { grade: none.grade },
    { grade: blue.grade, minInclusive: 30 },
    { grade: yellow.grade, minInclusive: 50 },
    { grade: orange.grade, minInclusive: 80 },
    { grade: red.grade, minInclusive: 100 },
  ],
} as const

export function inflowBasis() {
  const { observationHours, baselineDays, flowRateUnit, minimumBaselineExclusiveM3, volumeUnit } = INFLOW_WARNING_RULE
  return `以不晚于研判时刻的最近整点为截止。最近完整 ${observationHours} 小时与此前连续 ${baselineDays} 天均须具备完整有效的整点小时数据。小时平均流量（${flowRateUnit}）换算为小时水量后求和，基线日均量 = 基线累计量 ÷ ${baselineDays}，且须大于 ${minimumBaselineExclusiveM3} ${volumeUnit}。增幅 =（观测期累计量 − 基线日均量）÷ 基线日均量 × 100%。任一期缺测或基线为零时，增幅和等级留空。`
}

export function inflowIncreasePercent(observationVolumeM3: number, baselineDailyVolumeM3: number) {
  return baselineDailyVolumeM3 > INFLOW_WARNING_RULE.minimumBaselineExclusiveM3
    ? Number(((observationVolumeM3 - baselineDailyVolumeM3) / baselineDailyVolumeM3 * 100)
      .toPrecision(INFLOW_WARNING_RULE.increasePrecision)) : null
}

export function inflowWarningGrade(increasePercent: number) {
  return gradeAtLeast(INFLOW_WARNING_RULE.levels, increasePercent)
}

// Q25～Q30、Q109。沿用红柳模型第 2 节容量和报告推导的阈值，按 Q26 达到分界即升档。
// 矿井级动态分项，排水评级不进入 R1～R3 或乘积矩阵。
export const DRAINAGE_WARNING_RULE = {
  name: '矿井排水量', metric: '当日累计排水量', unit: 'm³',
  basis: '取北京时间当日零时至研判时刻（含两端）的最新有效累计读数。日内不重复求和，阈值不按时段折算，无有效累计读数时不判级。',
  levels: [
    { grade: none.grade },
    { grade: blue.grade, minInclusive: 22584 },
    { grade: yellow.grade, minInclusive: 47186 },
    { grade: orange.grade, minInclusive: 71788 },
    { grade: red.grade, minInclusive: 96390 },
  ],
} as const

export function drainageWarningGrade(dailyDrainageM3: number) {
  return gradeAtLeast(DRAINAGE_WARNING_RULE.levels, dailyDrainageM3)
}

// Q35～Q45、Q129～Q131。矿井暂行判据，监测孔层位及其与目标水源的关系仍须现场核实。
export const BOREHOLE_WATER_LEVEL_RULE = {
  name: '长观孔水位标高', metric: '水位降幅', unit: 'm',
  observationHours: 24, baselineDays: 30, minimumBaselineReadings: 3, minimumBaselineSpanDays: 10,
  waterLevelDifferenceDecimals: 12, deviationThresholdPrecision: 15,
  selection: '从本矿登记且监测坐标唯一有效的候选孔中，选取距工作面完整设计范围平面距离最短的一孔。同距按孔号排序。',
  statistics: '历史最大变幅 = 最高标高 − 最低标高。当前绝对偏差 = |最新标高 − 历史有效观测算术均值|。两项条件须同时满足，取最高档。',
  levels: [
    { grade: blue.grade, deviationMustExceedRangeMultiple: 0.7, minDropMInclusive: 0.1 },
    { grade: yellow.grade, deviationMustExceedRangeMultiple: 0.9, minDropMInclusive: 0.2 },
    { grade: orange.grade, deviationMustExceedRangeMultiple: 1.5, minDropMInclusive: 0.3 },
    { grade: red.grade, deviationMustExceedRangeMultiple: 2, minDropMInclusive: 0.5 },
  ],
} as const

export function boreholeWaterLevelBasis() {
  const { observationHours, baselineDays, minimumBaselineReadings, minimumBaselineSpanDays } = BOREHOLE_WATER_LEVEL_RULE
  return `${observationHours} h 降幅为两个截止时刻各自最近有效标高之差（参考减最新），命中同一记录时无法计算。此前 ${baselineDays} 天基线含起点，排除参考截止时刻，至少需要 ${minimumBaselineReadings} 条有效观测，首末跨度至少 ${minimumBaselineSpanDays} 天。基线不足时保留可用降幅，等级留空。`
}

export function boreholeWarningGrade(dropM: number, deviationM: number, historicalRangeM: number) {
  const { levels, deviationThresholdPrecision } = BOREHOLE_WATER_LEVEL_RULE
  return levels.findLast(({ deviationMustExceedRangeMultiple, minDropMInclusive }) =>
    deviationM > Number((deviationMustExceedRangeMultiple * historicalRangeM).toPrecision(deviationThresholdPrecision)) &&
    dropM >= minDropMInclusive)?.grade ?? none.grade
}

// ── 综合评估 ──────────────────────────────────────────────────────────────

// Q112、Q114、Q137。沿用旧程序实际分档，达到分界值时归距离较远的一档。
export const WATERLOGGED_DISTANCE_RULE = {
  name: '积水区距离', metric: '最短距离', unit: 'm',
  basis: '取工作面完整设计边界与已登记积水区之间的最短平面距离。接触、相交或包含时为 0 m。任何积水区边界资料不可用时不从剩余区域推断最近距离。',
  levels: [
    { grade: none.grade },
    { grade: blue.grade, maxExclusive: 120 },
    { grade: yellow.grade, maxExclusive: 90 },
    { grade: orange.grade, maxExclusive: 60 },
    { grade: red.grade, maxExclusive: 30 },
  ],
} as const

export function distanceWarningGrade(distanceM: number) {
  return gradeBelow(WATERLOGGED_DISTANCE_RULE.levels, distanceM)
}

// Q110、Q117、Q119。C1、C3、C6 共用；换算后的 C3 也作为紧急规则的顶板预警。
const STATIC_SCORE_CONVERSION = { minimumScore: 1, subtractFromStaticGrade: 1 } as const

export function staticAssessmentScore(grade: number | null) {
  const { minimumScore, subtractFromStaticGrade } = STATIC_SCORE_CONVERSION
  return grade === null ? null : Math.max(minimumScore, grade - subtractFromStaticGrade)
}

export function staticScoreBasis() {
  const { minimumScore, subtractFromStaticGrade } = STATIC_SCORE_CONVERSION
  return `富水性 C1、静态危险性 C3 和导水通道 C6 按 max(${minimumScore}, 原静态等级 − ${subtractFromStaticGrade}) 换算。C3 的换算值同时作为顶板预警，C6 的换算值作为通道档位。`
}

// Q123～Q125。计数只使用长观孔水位和矿井涌水量增幅。规则按组合产出的等级从高到低检查。
export const MONITORING_COMPOSITE_RULE = {
  name: '监测复合预警',
  levels: [
    { grade: red.grade, alternatives: [{ inputGrade: red.grade, countAtLeast: 1 }, { inputGrade: orange.grade, countAtLeast: 2 }] },
    { grade: orange.grade, alternatives: [{ inputGrade: orange.grade, countAtLeast: 1 }, { inputGrade: yellow.grade, countAtLeast: 2 }] },
    { grade: yellow.grade, alternatives: [{ inputGrade: yellow.grade, countAtLeast: 1 }] },
  ],
} as const

export function monitoringCompositeForGrades(waterLevel: number | null, inflow: number | null) {
  const grades = [waterLevel, inflow]
  const matched = MONITORING_COMPOSITE_RULE.levels.find(({ alternatives }) =>
    alternatives.some(({ inputGrade, countAtLeast }) => grades.filter(grade => grade === inputGrade).length >= countAtLeast))
  const hasMissingGrade = grades.includes(null)
  const warningGrade = matched?.grade === red.grade || !hasMissingGrade ? matched?.grade ?? none.grade : null
  return { warningGrade, minimumWarningGrade: warningGrade === null ? matched?.grade ?? null : null }
}

export function monitoringCompositeBasis() {
  const checks = MONITORING_COMPOSITE_RULE.levels.map(({ grade, alternatives }) =>
    alternatives.map(({ inputGrade, countAtLeast }) => `至少 ${countAtLeast} 项为${warningGradeName(inputGrade)}`).join('或') +
    `判${warningGradeName(grade)}`)
  return `仅统计长观孔水位与矿井涌水量增幅。按以下顺序检查：${checks.join('，')}。两项齐全且均不满足时，判定为${none.name}。缺项时仍可确认${red.name}，其余只保留能确认的等级下限。`
}

// Q107、Q126～Q128。按声明顺序采用首条已确认触发的规则，R2 和 R3 同时满足时记录 R2。undefined 表示条件未核实。
export const EMERGENCY_RULES = {
  R1: { id: 'R1', name: '单一指标极端风险', matchGrade: red.grade, warningGrade: red.grade },
  R2: { id: 'R2', name: '关键指标高风险', matchGrade: orange.grade, warningGrade: red.grade },
  R3: { id: 'R3', name: '系统失稳风险', matchGrade: orange.grade, warningGrade: red.grade },
} as const

const matchesGrade = (grade: number | null, basisGrade: number) => grade === null ? undefined : grade === basisGrade
const reachesGrade = (grade: number | null, minimumGrade: number) => grade === null ? undefined : grade >= minimumGrade
type EmergencyCheck = boolean | undefined
const all = (...conditions: EmergencyCheck[]): EmergencyCheck => conditions.includes(false) ? false : conditions.includes(undefined) ? undefined : true
const any = (...conditions: EmergencyCheck[]): EmergencyCheck => conditions.includes(true) ? true : conditions.includes(undefined) ? undefined : false

export function checkEmergencyRules(
  compositeGrade: number | null, compositeMinimumGrade: number | null, distanceGrade: number | null,
  roofGrade: number | null, inflowGrade: number | null,
) {
  const { R1, R2, R3 } = EMERGENCY_RULES
  const compositeMatchesR1 = matchesGrade(compositeGrade, R1.matchGrade)
  const roofMatchesR1 = matchesGrade(roofGrade, R1.matchGrade)
  const inflowMatchesR1 = matchesGrade(inflowGrade, R1.matchGrade)
  const compositeMatchesR3 = matchesGrade(compositeGrade, R3.matchGrade)
  // 已证实的橙色下限只可用于距离分支。顶板分支必须取得确定的复合等级。
  const distanceTriggersR3 = all(compositeMinimumGrade === R3.matchGrade ? true : compositeMatchesR3,
    reachesGrade(distanceGrade, R3.matchGrade))
  const roofTriggersR3 = all(compositeMatchesR3, reachesGrade(roofGrade, R3.matchGrade))
  const triggers = {
    R1: any(compositeMatchesR1, roofMatchesR1, inflowMatchesR1),
    R2: all(matchesGrade(compositeGrade, R2.matchGrade), matchesGrade(distanceGrade, R2.matchGrade), matchesGrade(roofGrade, R2.matchGrade)),
    R3: any(distanceTriggersR3, roofTriggersR3),
  }
  const checks = Object.values(EMERGENCY_RULES).map(rule => ({ rule, triggered: triggers[rule.id] }))
  return { checks, compositeMatchesR1, roofMatchesR1, inflowMatchesR1, distanceTriggersR3, roofTriggersR3 }
}

export function emergencyRuleBasis() {
  const { R1, R2, R3 } = EMERGENCY_RULES
  const r1Grade = warningGradeName(R1.matchGrade)
  const r2Grade = warningGradeName(R2.matchGrade)
  const r3Grade = warningGradeName(R3.matchGrade)
  return {
    R1: `监测复合预警、顶板预警、涌水增幅预警任一项为${r1Grade}。`,
    R2: `监测复合预警、积水区距离预警、顶板预警均为${r2Grade}。`,
    R3: `监测复合预警为${r3Grade}，且积水区距离或顶板预警达到${r3Grade}及以上。复合仅能确认${r3Grade}下限时，须由距离预警达到${r3Grade}及以上触发。`,
  }
}

// Q111、Q117、Q118。按原权重以整数千分精度求和，不归一化；有任一必需评分缺项时 S1 留空。
export const WATER_SOURCE_RULE = {
  index: 'S1', scale: 1000, decimals: 3,
  inputBasis: `C1、C3 按静态等级换算，C4、C5 使用原预警档位（含 ${none.grade}）。`,
  weightsThousandths: { C1: 67, C3: 144, C4: 67, C5: 144 },
  levelsThousandths: [
    { grade: 1 },
    { grade: 2, minInclusive: 633 },
    { grade: 3, minInclusive: 1055 },
    { grade: 4, minInclusive: 1477 },
  ],
} as const

export const MATRIX_SCORE_IDS = ['C1', 'C3', 'C4', 'C5', 'C6'] as const
export const ASSESSMENT_SCORE_NAMES = {
  C1: STATIC_PARTITION_RULES.richness.name, C3: STATIC_PARTITION_RULES.hazard.name,
  C4: '长观孔水位', C5: WATERLOGGED_DISTANCE_RULE.name, C6: STATIC_PARTITION_RULES.channel.name,
  inflow: INFLOW_WARNING_RULE.metric,
}

export function waterSourceFormula() {
  const { index, scale, decimals, weightsThousandths } = WATER_SOURCE_RULE
  return index + ' = ' + Object.entries(weightsThousandths)
    .map(([id, weight]) => `${(weight / scale).toFixed(decimals)}×${id}`).join(' + ')
}

export function waterSourceLevelOf(scoreThousandths: number) {
  return gradeAtLeast(WATER_SOURCE_RULE.levelsThousandths, scoreThousandths)
}

// Q104、Q119、Q121、Q128。仅在没有已确认的紧急触发且矩阵两轴可得时使用。
export const PRODUCT_MATRIX_RULE = {
  name: '水源 × 通道乘积矩阵',
  basis: '综合风险评分 = 水源危险性等级 × 导水通道档位。紧急规则有未核实项时，仍交付可用的矩阵等级并注明无法核查的规则。',
  levels: [
    { grade: blue.grade, maxInclusive: 4 },
    { grade: orange.grade, maxInclusive: 12 },
    { grade: red.grade },
  ],
} as const

export function matrixWarningGrade(score: number) {
  return PRODUCT_MATRIX_RULE.levels.find(level => !('maxInclusive' in level) || score <= level.maxInclusive)!.grade
}

export function productRiskScore(waterSourceLevel: number, channelLevel: number) {
  return waterSourceLevel * channelLevel
}

export function assessRiskMatrix(scores: Record<(typeof MATRIX_SCORE_IDS)[number], number>) {
  const { weightsThousandths: weights, scale } = WATER_SOURCE_RULE
  const scoreThousandths = scores.C1 * weights.C1 + scores.C3 * weights.C3 + scores.C4 * weights.C4 + scores.C5 * weights.C5
  const waterSourceLevel = waterSourceLevelOf(scoreThousandths)
  return {
    scores,
    waterSourceIndex: scoreThousandths / scale,
    waterSourceLevel,
    comprehensiveRiskScore: productRiskScore(waterSourceLevel, scores.C6),
  }
}
