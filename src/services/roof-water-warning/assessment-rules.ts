// 业务依据编号见插件 docs/requirements.md。静态及依赖静态的综合结论属于试算。
export const WARNING_LEVELS = {
  none: { grade: 0, name: '无预警' },
  blue: { grade: 1, name: '蓝色预警（IV级）' },
  yellow: { grade: 2, name: '黄色预警（III级）' },
  orange: { grade: 3, name: '橙色预警（II级）' },
  red: { grade: 4, name: '红色预警（I级）' },
} as const

// ── 静态评估 ──────────────────────────────────────────────────────────────

export const STATIC_PARTITION_RULES = {
  // Q11、Q62～Q64、Q94～Q96。原始钻孔 q 要求非负，沿用既有预测及分区口径。
  richness: {
    name: '富水性', metric: '单位涌水量', unit: 'L/(s·m)', ruleTitle: '富水性等级',
    minimumValidSpecificCapacity: 0,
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
  hazard: {
    name: '静态危险性', ruleTitle: '危险性等级',
    levels: [
      { grade: 1, name: '相对安全区' },
      { grade: 2, name: '较安全区' },
      { grade: 3, name: '过渡区' },
      { grade: 4, name: '较危险区' },
      { grade: 5, name: '危险区' },
    ],
  },
} as const

// 富水性等级 1～5 为行，导水通道等级 1～5 为列。
export const STATIC_HAZARD_MATRIX = [
  [1, 1, 2, 2, 3],
  [1, 2, 2, 3, 3],
  [2, 2, 3, 4, 5],
  [2, 3, 4, 5, 5],
  [3, 4, 5, 5, 5],
] as const

// Q92、Q93。局部煤厚作为采高 H，含两个端点，分段连接处保留既有跳变。
export const FRACTURE_HEIGHT_RULE = {
  minMiningHeightMInclusive: 1, maxMiningHeightMInclusive: 10, linearFromHeightM: 3,
  empiricalMultiplier: 20, empiricalOffsetM: 10,
} as const

// ── 动态评估 ──────────────────────────────────────────────────────────────

// 红柳模型第 2 节，Q25、Q29、Q50 及后续降雨口径修订。三个累计量独立交付，
// rainfallCondition 是该窗所达雨量条件档位。持续降雨及正式发布预警不在此判定。
export const RAINFALL_RULE = {
  name: '降雨量', metric: '累计雨量', unit: 'mm', intensityUnit: 'mm/min',
  realtimeZeroMaxAgeMinutes: 1,
  basis: '《煤矿水害防治第6部分:水害风险监测预警系统》（KA 27.6-2025）',
  windows: {
    rainfall3h: { hours: 3, levels: [
      { grade: WARNING_LEVELS.none.grade },
      { grade: WARNING_LEVELS.orange.grade, minInclusive: 50, thresholdDescription: '3小时内降水量达到50mm，且可能持续' },
      { grade: WARNING_LEVELS.red.grade, minInclusive: 100, thresholdDescription: '3小时内降水量达到100mm，且可能持续' },
    ] },
    rainfall6h: { hours: 6, levels: [
      { grade: WARNING_LEVELS.none.grade },
      { grade: WARNING_LEVELS.yellow.grade, minInclusive: 50, thresholdDescription: '6小时内降水量达到50mm，且可能持续' },
    ] },
    rainfall12h: { hours: 12, levels: [
      { grade: WARNING_LEVELS.none.grade },
      { grade: WARNING_LEVELS.blue.grade, minInclusive: 50, thresholdDescription: '12小时内降水量达到50mm，且可能持续' },
    ] },
  },
} as const

// 红柳模型第 2 节，Q25、Q107 及涌水量历史口径。整点为右开截止，最近不完整小时不纳入。
export const INFLOW_WARNING_RULE = {
  name: '矿井涌水量', metric: '涌水量增幅', unit: '%', volumeUnit: 'm³', flowRateUnit: 'm³/min',
  observationHours: 24, baselineDays: 7, minimumBaselineExclusiveM3: 0,
  basis: '《矿山安全风险监测预警处置工作管理办法（试行）》的通知矿安〔2025〕100号的文件规定',
  levels: [
    { grade: WARNING_LEVELS.none.grade },
    { grade: WARNING_LEVELS.blue.grade, minInclusive: 30, thresholdDescription: '24小时涌水量相比近7天涌水量的平均值增加幅度≥30%' },
    { grade: WARNING_LEVELS.yellow.grade, minInclusive: 50, thresholdDescription: '24小时涌水量相比近7天涌水量的平均值增加幅度≥50%' },
    { grade: WARNING_LEVELS.orange.grade, minInclusive: 80, thresholdDescription: '24小时涌水量相比近7天涌水量的平均值增加幅度≥80%' },
    { grade: WARNING_LEVELS.red.grade, minInclusive: 100, thresholdDescription: '24小时涌水量相比近7天涌水量的平均值增加幅度≥100%' },
  ],
} as const

// Q25～Q30、Q109。沿用红柳模型第 2 节容量和报告推导的阈值，按 Q26 达到分界即升档。
// 矿井级动态分项，排水评级不进入 R1～R3 或乘积矩阵。
export const DRAINAGE_WARNING_RULE = {
  name: '矿井排水量', metric: '当日累计排水量', unit: 'm³',
  basis: '根据《防治水细则》水泵排水能力要求规定，结合《矿井水文地质类型报告》，设定日累计排水量阈值。',
  levels: [
    { grade: WARNING_LEVELS.none.grade },
    { grade: WARNING_LEVELS.blue.grade, minInclusive: 22584, thresholdDescription: '22584m³ ＜ Q ≤ 47186m³' },
    { grade: WARNING_LEVELS.yellow.grade, minInclusive: 47186, thresholdDescription: '47186m³ ＜ Q ≤ 71788m³' },
    { grade: WARNING_LEVELS.orange.grade, minInclusive: 71788, thresholdDescription: '71788m³ ＜ Q ≤ 96390 m³' },
    { grade: WARNING_LEVELS.red.grade, minInclusive: 96390, thresholdDescription: '96390m³ ＜ Q' },
  ],
} as const

// Q35～Q45、Q129～Q131。矿井暂行判据，监测孔层位及其与目标水源的关系仍须现场核实。
export const BOREHOLE_WATER_LEVEL_RULE = {
  name: '长观孔水位标高', metric: '水位降幅', unit: 'm',
  observationHours: 24, baselineDays: 30, minimumBaselineReadings: 3, minimumBaselineSpanDays: 10,
  basis: '根据矿井实际长期观测情况进行计算、设定',
  levels: [
    { grade: WARNING_LEVELS.blue.grade, deviationMustExceedRangeMultiple: 0.7, minDropMInclusive: 0.1, thresholdDescription: '近30天最大变幅的0.7倍且水位降幅≥0.1m' },
    { grade: WARNING_LEVELS.yellow.grade, deviationMustExceedRangeMultiple: 0.9, minDropMInclusive: 0.2, thresholdDescription: '近30天最大变幅的0.9倍且水位降幅≥0.2m' },
    { grade: WARNING_LEVELS.orange.grade, deviationMustExceedRangeMultiple: 1.5, minDropMInclusive: 0.3, thresholdDescription: '近30天最大变幅的1.5倍且水位降幅≥0.3m' },
    { grade: WARNING_LEVELS.red.grade, deviationMustExceedRangeMultiple: 2, minDropMInclusive: 0.5, thresholdDescription: '近30天最大变幅的2倍且水位降幅≥0.5m' },
  ],
} as const

// ── 综合评估 ──────────────────────────────────────────────────────────────

// Q112、Q114、Q137。沿用旧程序实际分档，达到分界值时归距离较远的一档。
export const WATERLOGGED_DISTANCE_RULE = {
  name: '积水区距离', metric: '最短距离', unit: 'm',
  levels: [
    { grade: WARNING_LEVELS.none.grade },
    { grade: WARNING_LEVELS.blue.grade, maxExclusive: 120 },
    { grade: WARNING_LEVELS.yellow.grade, maxExclusive: 90 },
    { grade: WARNING_LEVELS.orange.grade, maxExclusive: 60 },
    { grade: WARNING_LEVELS.red.grade, maxExclusive: 30 },
  ],
} as const

// Q110、Q117、Q119。C1、C3、C6 共用；换算后的 C3 也作为紧急规则的顶板预警。
export const STATIC_SCORE_CONVERSION = { minimumScore: 1, subtractFromStaticGrade: 1 } as const

// Q123～Q125。行是长观孔水位，列是矿井涌水量增幅，均按 0～4 级排列。
export const MONITORING_COMPOSITE_MATRIX = [
  [0, 0, 2, 3, 4],
  [0, 0, 2, 3, 4],
  [2, 2, 3, 3, 4],
  [3, 3, 3, 4, 4],
  [4, 4, 4, 4, 4],
] as const

// Q107、Q126～Q128。按声明顺序采用首条已确认触发的规则，R2 和 R3 同时满足时记录 R2。undefined 表示条件未核实。
export const EMERGENCY_RULES = {
  R1: { id: 'R1', name: '单一指标极端风险', matchGrade: WARNING_LEVELS.red.grade, warningGrade: WARNING_LEVELS.red.grade, description: '监测复合预警、顶板预警、涌水增幅预警任一项为' + WARNING_LEVELS.red.name + '。' },
  R2: { id: 'R2', name: '关键指标高风险', matchGrade: WARNING_LEVELS.orange.grade, warningGrade: WARNING_LEVELS.red.grade,
    description: '监测复合预警、积水区距离预警、顶板预警均为' + WARNING_LEVELS.orange.name + '。' },
  R3: { id: 'R3', name: '系统失稳风险', matchGrade: WARNING_LEVELS.orange.grade, warningGrade: WARNING_LEVELS.red.grade,
    description: '监测复合预警为' + WARNING_LEVELS.orange.name + '，且积水区距离或顶板预警达到该等级及以上。复合仅能确认该等级下限时，须由距离预警达到该等级及以上触发。' },
} as const

// Q111、Q117、Q118。按原权重以整数千分精度求和，不归一化；有任一必需评分缺项时 S1 留空。
export const WATER_SOURCE_RULE = {
  index: 'S1', scale: 1000,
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

// Q104、Q119、Q121、Q128。行是水源危险性等级，列是导水通道综合评分，均按 1～4 排列。
export const COMPREHENSIVE_WARNING_MATRIX = [
  [1, 1, 1, 1],
  [1, 1, 3, 3],
  [1, 3, 3, 3],
  [1, 3, 3, 4],
] as const

// ── 处置措施 ──────────────────────────────────────────────────────────────

// 以下原文来自 temp/工作面顶板水害预警判定规则.md 的“处置措施”表，用于展示项目预案参考。
export const RESPONSE_MEASURES_BASIS = '依据《煤矿防治水细则》、《矿山安全风险监测预警处置工作管理办法（试行）》、《煤矿水害防治第6部分:水害风险监测预警系统》、《矿井水害应急预案》。'

export const RESPONSE_MEASURES_BY_GRADE = {
  [WARNING_LEVELS.blue.grade]: {
    disposalMeasures: '地测部门排查原因，加强监测。',
    fieldActions: '加强涌水观测频次，核实水仓水位与长观孔，检查疏放水效果，关注降雨及构造区',
  },
  [WARNING_LEVELS.yellow.grade]: {
    disposalMeasures: '地测科排查，上报防治水副总，组织排除异常。',
    fieldActions: '主泵房工作泵全部投运，备泵待命，清挖水沟、核实水仓空仓率',
  },
  [WARNING_LEVELS.orange.grade]: {
    disposalMeasures: '矿总工程师组织责任科室对矿井水害险情会诊，制定方案，消除险情。',
    fieldActions: '启动备用泵转热备，采区临时水仓预抽，做好限产/停产撤人准备',
  },
  [WARNING_LEVELS.red.grade]: {
    disposalMeasures: '停产撤人，启动应急预案。',
    fieldActions: '立即启动抗灾强排(2×1100 m³/h)，停止无关作业，停产撤人',
  },
} as const
