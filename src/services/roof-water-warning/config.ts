export const workfaceCodePattern = /^[A-Za-z0-9]+(?:[-_][A-Za-z0-9]+)*$/
export const mineIdPattern = /^[a-z0-9]+(?:[-_][a-z0-9]+)*$/
export const staticSourceFolder = 'src/services/roof-water-warning/data'
export const staticDataFolder = 'dist/static-data'
export const mineCatalogFile = 'mines.yaml'
export const deployedMineCatalogFile = 'dist/mines.yaml'

// 计算上限；矿井适用参数和分级判据由配置目录提供。
export const gridLimits = { mineNodes: 700, workfaceCells: 500_000 }
export const levelNames = {
  richness: ['弱富水区', '较弱富水区', '一般富水区', '较强富水区', '富水区'],
  channel: ['1级', '2级', '3级', '4级', '5级'],
  hazard: ['相对安全区', '较安全区', '过渡区', '较危险区', '危险区'],
} as const

export const monitoringApis = {
  points: { action: 'water-point-definitions', path: '/Monitor/MPoint/GetPointInfo' },
  realtime: { action: 'water-point-realtime', path: '/Monitor/MReal/GetPointRealData2' },
  raw: { action: 'water-raw-history', path: '/Base/Dev_HisRecord/QueryChartData' },
  hourly: { action: 'water-hourly-history', path: '/Base/Dev_HisStaRecord/QueryChartData' },
} as const

export const ROOF_METRIC_NAMES = {
  rainfall: '降雨量',
  inflow: '矿井涌水量',
  drainage: '矿井排水量',
  borehole: '长观孔水位标高',
} as const
export type MonitoringMetric = keyof typeof ROOF_METRIC_NAMES
export type MonitoringPointConfig = {
  metric: MonitoringMetric
  pointId: number
  code: string
  name: string
  valueTypeId: number
  unit: string
}

export const WARNING_LEVEL_NAMES = ['正常（无预警）', '蓝色预警（IV级）', '黄色预警（III级）', '橙色预警（II级）', '红色预警（I级）'] as const
export const comprehensiveWarningConfig = { pendingReason: '实施方案未提供静态分区与动态指标的综合判定规则' }

export type XY = [easting: number, northing: number]
export type GridLayout = { origin: XY; step: XY; columns: number; rows: number }
export type Bounds = { xmin: number; ymin: number; xmax: number; ymax: number }
export type MapKind = 'richness' | 'channel' | 'hazard'
export type ZoneLevel = 1 | 2 | 3 | 4 | 5
export type GeometryJudgment = '满足名义保护厚度' | '达到保护厚度临界值' | '保护层厚度不足' | '存在几何沟通条件'
export type Stage = { stage: string; status: '成功' | '部分完成' | '失败' | '未执行'; reason: string }
export type Row = Record<string, string | number | null>
export type Table = { title: string; columns: string[]; rows: Row[]; complete?: boolean }

export const roofMapsRoute = '/api/water-hazard-assessment/roof-maps'
export const roofMapsUrl = (session: string, id: string) =>
  `${roofMapsRoute}/${encodeURIComponent(id)}?session=${encodeURIComponent(session)}`
