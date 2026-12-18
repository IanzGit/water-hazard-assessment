// ============================================================
// 一、基础业务配置
// ============================================================

const mineName = '红柳煤矿'

export const staticFiles = {
  boundary: '红柳煤矿_井田边界坐标.csv',
  faces: '红柳煤矿_工作面边界坐标.csv',
  richness: '疏放水前单位涌水量.csv',
} as const

export const staticSourceFolder = 'src/services/roof-water-warning/data'
export const staticDataFolder = 'dist/static-data'
export const workfaceCodePattern = /^[A-Za-z0-9]+(?:[-_][A-Za-z0-9]+)*$/

// ============================================================
// 二、静态指标评估配置
// ============================================================

export type MiningAdvanceMapping = {
  origin: XY
  /** 矿图平面坐标的推进方向，须为单位向量。 */
  direction: XY
  metersPerCoordinate: number
  verifyCsvEasting?: boolean
}

export type ProtectionObject = {
  id: string
  name: string
  /** 含水层底板至煤层顶板的参考间距（m）。 */
  spacing: number
  basis: string
}

export type WorkfaceConfig = {
  seam: string
  thicknessFile: string
  length: number // 设计走向长度（m）
  width: number // 设计倾向长度（m）
  designHeight: number // 设计采高（m），方案 A 仅用于资料对照
  advance?: MiningAdvanceMapping
  primaryAquifer: ProtectionObject
  auxiliaryAquifers: ProtectionObject[]
  weights: { richness: number; channel: number }
}

export const staticConfig: {
  mine: string
  grid: { mineNodes: number; faceSpacing: number }
  interpolation: { minimumSamples: number; variogramBins: number; idwPower: number }
  richnessUnit: string
  levels: {
    richness: readonly number[]
    channel: readonly number[]
    hazard: readonly number[]
  }
  seams: Readonly<Record<string, { fractureMiningRatio: number; protectionFactor: number; basis: string }>>
  workfaces: Readonly<Record<string, WorkfaceConfig>>
} = {
  mine: mineName,
  // 沿用旧分区图 150×150 节点；工作面网格边长 10 m（静态试算）。
  grid: { mineNodes: 150, faceSpacing: 10 },
  // 二维球状 Kriging 最少 3 个样点、6 个变异函数距离组；IDW 回退采用距离平方反比。
  interpolation: { minimumSamples: 3, variogramBins: 6, idwPower: 2 },
  // q 的原表表头未注明单位。2026-12-17 已确认按 L/(s·m) 直接沿用旧分档试算。
  richnessUnit: 'L/(s·m)',
  levels: {
    // 旧版标准单位涌水量的四个分界，区间外的值归入首尾两档。
    richness: [0.0906, 0.1112, 0.1319, 0.1526],
    // 第四系最终保护层余量（m）试算分档，正式应用前须核定。
    channel: [15, 10, 5, 0],
    // 同格加权危险性指数（无量纲）的五级试算分界。
    hazard: [1.4, 2.4, 3.4, 4.4],
  },
  seams: {
    'I04-2': {
      fractureMiningRatio: 19.04,
      protectionFactor: 7,
      basis: '《顶板导水通道计算公式说明》§2、§3、§7：I04采区2煤实测裂采比；7为本批次类比保护层系数',
    },
  },
  workfaces: {
    I040206: {
      seam: 'I04-2',
      thicknessFile: 'I040206工作面回采进尺与煤厚.csv',
      // 实施方案公式说明 §7 的工作面设计尺寸、采高。方案 A 的计算采高使用局部煤厚。
      length: 1660, width: 320, designHeight: 5,
      // 已确认按 CSV 横坐标试算，0 m 对应东向坐标 36390233.9，每向西 1 m 增加 1 m 进尺。
      // 此配置只用东向轴，origin 的北向分量不参与换算。
      advance: { origin: [36390233.9, 0], direction: [-1, 0], metersPerCoordinate: 1, verifyCsvEasting: true },
      primaryAquifer: {
        id: 'quaternary', name: '第四系', spacing: 129,
        basis: '实施方案公式说明 §7：第四系底板至2煤顶板最不利参考间距',
      },
      auxiliaryAquifers: [{
        id: 'ziluo', name: '直罗组下段含水层', spacing: 4.93,
        basis: '实施方案公式说明 §7：引用均值，原资料间距范围0～23.69 m',
      }],
      // 本次确认的静态危险性权重，无量纲且两项之和为 1。
      weights: { richness: 0.4, channel: 0.6 },
    },
  },
}

// 《顶板导水通道计算公式说明》§2：局部煤厚 1～10 m、3 m 分段的经验公式系数 20 和高度常数 10 m。
export const fractureFormulaConfig = { minimum: 1, split: 3, maximum: 10, factor: 20, offset: 10 }
// 计算时的网格规模上限，用于拒绝异常坐标或分辨率造成的过量网格。
export const gridLimits = { mineNodes: 700, workfaceCells: 500_000 }
export const levelNames = {
  richness: ['弱富水区', '较弱富水区', '一般富水区', '较强富水区', '富水区'],
  channel: ['1级', '2级', '3级', '4级', '5级'],
  hazard: ['相对安全区', '较安全区', '过渡区', '较危险区', '危险区'],
} as const

// ============================================================
// 三、动态指标评估配置
// ============================================================

// 管控平台公开数据服务动作及对应接口；历史区间按北京时间查询。
export const monitoringApis = {
  points: { action: 'water-point-definitions', path: '/Monitor/MPoint/GetPointInfo' },
  realtime: { action: 'water-point-realtime', path: '/Monitor/MReal/GetPointRealData2' },
  raw: { action: 'water-raw-history', path: '/Base/Dev_HisRecord/QueryChartData' },
  hourly: { action: 'water-hourly-history', path: '/Base/Dev_HisStaRecord/QueryChartData' },
} as const

// 红柳煤矿全矿监测配置；数值判据见《动态异常检测说明》。
export type MonitoringMetric = 'rainfall' | 'inflow' | 'drainage' | 'borehole'

export type MonitoringPointConfig = {
  metric: MonitoringMetric
  pointId: number
  code: string
  name: string
  valueTypeId: number
  unit: string
}

export const monitoringSite = {
  name: mineName,
  unitId: 10001,
  subSysId: 1025,
  workfaces: ['I040206'] as readonly string[],
  // 确认雨量值是固定周期的降雨增量、时间戳为区间起点后，填写周期分钟数。
  rainfallIncrementMinutes: null as number | null,
  points: [
    { metric: 'rainfall', pointId: 18415652, code: '64018101860205LJ050100100002', name: '雨量降雨量', valueTypeId: 18532, unit: 'mm' },
    { metric: 'inflow', pointId: 18415659, code: '64018101860205MN050300400501', name: '红柳煤矿矿井瞬时涌水量水流量', valueTypeId: 10501, unit: 'm³/min' },
    { metric: 'drainage', pointId: 18415654, code: '64018101860205LJ050400200302', name: '红柳煤矿日总排水水流量', valueTypeId: 10501, unit: 'm³' },
    { metric: 'borehole', pointId: 18415638, code: '64018101860205MN050207103803WaterLevel', name: 'J21-6井下水文观测孔水位标高水位', valueTypeId: 12001, unit: 'm' },
    { metric: 'borehole', pointId: 18415640, code: '64018101860205MN050226000004WaterLevel', name: 'Z6水位', valueTypeId: 12001, unit: 'm' },
    { metric: 'borehole', pointId: 18415642, code: '64018101860205MN050226200007WaterLevel', name: 'BK6水位', valueTypeId: 12001, unit: 'm' },
    { metric: 'borehole', pointId: 18415644, code: '64018101860205MN050226300004WaterLevel', name: '地表观测井1水位', valueTypeId: 12001, unit: 'm' },
    { metric: 'borehole', pointId: 18415646, code: '64018101860205MN050226400004WaterLevel', name: '地表观测井2水位', valueTypeId: 12001, unit: 'm' },
    { metric: 'borehole', pointId: 18415648, code: '64018101860205MN050226500004WaterLevel', name: '地表观测井3水位', valueTypeId: 12001, unit: 'm' },
    { metric: 'borehole', pointId: 18415650, code: '64018101860205MN050206105003WaterLevel', name: 'J3井下水文观测孔水位标高水位', valueTypeId: 12001, unit: 'm' },
  ] satisfies readonly MonitoringPointConfig[],
}

export const ROOF_METRIC_NAMES: Record<MonitoringMetric, string> = {
  rainfall: '降雨量',
  inflow: '矿井涌水量',
  drainage: '矿井排水量',
  borehole: '长观孔水位标高',
}

// 《动态异常检测说明》：24 小时涌水量相对此前 7 天均值的增幅百分比。
export const inflowThresholds = [30, 50, 80, 100] as const
// 日累计排水量阈值（m³）：日累计最大涌水量和工作、备用水泵能力确定蓝、红阈值，中间两档等分；按原规则严格超过。
export const drainageThresholds = [22584, 47186, 71788, 96390] as const
// 长观孔按矿井长期观测设定：[此前 30 日最大变幅的倍数, 最小降幅(m)]。
export const boreholeThresholds = [[0.7, 0.1], [0.9, 0.2], [1.5, 0.3], [2, 0.5]] as const
// 降雨阈值：[累计小时数, 降雨量(mm)]，需进一步核定持续性。
export const rainfallThresholds = [[12, 50], [6, 50], [3, 50], [3, 100]] as const

// 《动态异常检测说明》：整点涌水量比较最近 24 小时与此前 7 天，长观孔取前 30 个自然日。
export const monitoringWindows = { inflowHours: 24, inflowBaselineDays: 7, boreholeBaselineDays: 30 } as const
export const WARNING_LEVEL_NAMES = ['正常（无预警）', '蓝色预警（IV级）', '黄色预警（III级）', '橙色预警（II级）', '红色预警（I级）'] as const

// ============================================================
// 四、综合指标评估配置
// ============================================================

// 现有实施方案尚无静态危险性与动态预警的综合分级判据。
export const comprehensiveWarningConfig = {
  pendingReason: '实施方案未提供静态分区与动态指标的综合判定规则',
} as const

// ============================================================
// 五、公共业务类型及交付路由配置
// ============================================================

export type XY = [easting: number, northing: number]

export type GridLayout = { origin: XY; step: XY; columns: number; rows: number }

export type Bounds = { xmin: number; ymin: number; xmax: number; ymax: number }

export type MapKind = 'richness' | 'channel' | 'hazard'
export type ZoneLevel = 1 | 2 | 3 | 4 | 5
export type GeometryJudgment = '满足名义保护厚度' | '达到保护厚度临界值' | '保护层厚度不足' | '存在几何沟通条件'

/** 静态、动态阶段共用的业务输出。表格仍保留完整行，交付阶段负责制品和预览。 */
export type Stage = { stage: string; status: '成功' | '部分完成' | '失败' | '未执行'; reason: string }
export type Row = Record<string, string | number | null>
export type Table = { title: string; columns: string[]; rows: Row[]; complete?: boolean }

export const roofMapsRoute = '/api/water-hazard-assessment/roof-maps'
export const roofMapsUrl = (session: string, id: string) =>
  `${roofMapsRoute}/${encodeURIComponent(id)}?session=${encodeURIComponent(session)}`
