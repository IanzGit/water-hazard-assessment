import type { XY } from './geometry.ts'

export const staticFiles = {
  boundary: '红柳煤矿_井田边界坐标.csv',
  faces: '红柳煤矿_工作面边界坐标.csv',
  richness: '疏放水前单位涌水量.csv',
} as const

export const staticSourceFolder = 'src/services/roof-water-warning/data'
export const staticDataFolder = 'dist/static-data'
export const workfaceCodePattern = /^[A-Za-z0-9]+(?:[-_][A-Za-z0-9]+)*$/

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
  spacing: number
  basis: string
}

export type WorkfaceConfig = {
  seam: string
  thicknessFile: string
  length: number
  width: number
  designHeight: number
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
  mine: '红柳煤矿',
  grid: { mineNodes: 150, faceSpacing: 10 },
  interpolation: { minimumSamples: 3, variogramBins: 6, idwPower: 2 },
  // q 的原表表头未注明单位。2026-12-17 已确认按 L/(s·m) 直接沿用旧分档试算。
  richnessUnit: 'L/(s·m)',
  levels: {
    // 旧版标准单位涌水量的四个分界，区间外的值归入首尾两档。
    richness: [0.0906, 0.1112, 0.1319, 0.1526],
    // 第四系最终保护层余量试算分档，正式应用前须核定。
    channel: [15, 10, 5, 0],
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
      weights: { richness: 0.4, channel: 0.6 },
    },
  },
}

// 《顶板导水通道计算公式说明》§2：经验公式的 1～10 m 适用范围及 3 m 分段。
export const empirical = { minimum: 1, split: 3, maximum: 10, factor: 20, offset: 10 }
export const levelNames = {
  richness: ['弱富水区', '较弱富水区', '一般富水区', '较强富水区', '富水区'],
  channel: ['1级', '2级', '3级', '4级', '5级'],
  hazard: ['相对安全区', '较安全区', '过渡区', '较危险区', '危险区'],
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

export const ROOF_MONITORING_SITE = {
  name: '红柳煤矿',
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
// 日累计最大涌水量和工作、备用水泵能力确定蓝、红阈值，中间两档等分；按原规则严格超过。
export const drainageThresholds = [22584, 47186, 71788, 96390] as const
// 长观孔按矿井长期观测设定：[此前 30 日最大变幅的倍数, 最小降幅(m)]。
export const boreholeThresholds = [[0.7, 0.1], [0.9, 0.2], [1.5, 0.3], [2, 0.5]] as const
// 降雨阈值：[累计小时数, 降雨量(mm)]，需进一步核定持续性。
export const rainfallThresholds = [[12, 50], [6, 50], [3, 50], [3, 100]] as const
