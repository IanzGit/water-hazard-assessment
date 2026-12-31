import React, { useEffect, useMemo, useRef, useState } from 'react'
import type {
  HistoryMonitoringSnapshot,
  MineOverview,
  MonitoringStation,
  RoofMapDto,
  RoofMapsDto,
  SpatialMonitoringStation,
  XY,
} from '../contracts.ts'

export function WaterIcon({ size = 18 }: { size?: number }) {
  return <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none"
    stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <path d="M12 2C10 6 4 11 4 15a8 8 0 0016 0C20 11 14 6 12 2ZM8 15a4 4 0 004 4" />
  </svg>
}

// 统一地图视觉规范：四张地图共用低饱和度底图色与五级分区色。
export const MAP_COLORS = {
  background: '#F8FAFC',
  mineFill: '#EEF3F5',
  mineStroke: '#587789',
  workfaceFill: '#C9D9E9',
  workfaceStroke: '#8BA3B9',
  targetFill: '#91B9E3',
  targetStroke: '#174B89',
  invalidWorkfaceStroke: '#A88D61',
  waterloggedFill: '#8AC6DF',
  waterloggedStroke: '#267FA6',
  roadwayStroke: '#617786',
  richnessRoadwayStroke: '#435967',
  boreholeFill: '#9C7139',
  boundStationFill: '#18897F',
  unboundStationStroke: '#6C8795',
  unclassifiedFill: '#E5E9EE',
  unclassifiedHatch: '#BAC5D1',
  compassPrimary: '#344C61',
  compassSecondary: '#92A5B5',
  scaleInk: '#425A6F',
  labelInk: '#3C5265',
  labelLeader: '#8193A1',
  labelBorder: '#D5DDE4',
  targetLabelBorder: '#B6C9DD',
} as const

export const MAP_GRADE_COLORS = ['#489C76', '#A5C978', '#EACB70', '#E59960', '#CB4D52'] as const

const MINE_MAX_ROTATION = (57 * Math.PI) / 180
const STATION_CLUSTER_DISTANCE_PX = 12
const STATIC_MAP_ASPECT_RATIO = 9 / 16

type MapCamera = { center: XY; scale: number; rotation: number }
type MapPadding = { top: number; right: number; bottom: number; left: number }
type Rect = { x: number; y: number; w: number; h: number }
type PlacedLabel = { anchor: XY; box: Rect; leaderEnd: XY; text: string; target: boolean }
type LegendShape = 'area' | 'boundary' | 'line' | 'circle' | 'hollow' | 'diamond' | 'hatch'
type MapStation = MonitoringStation | SpatialMonitoringStation
type StationGroup = { key: string; xy: XY; stations: MapStation[]; hasBound: boolean }
type StationCluster = { screen: XY; groups: StationGroup[]; stations: MapStation[]; hasBound: boolean }

function clamp(value: number, min: number, max: number) {
  return Math.max(min, Math.min(max, value))
}

function roundCoord(value: number) {
  return Number(value.toFixed(2))
}

function mapPadding(interactive: boolean): MapPadding {
  return interactive
    ? { top: 44, right: 34, bottom: 38, left: 34 }
    : { top: 28, right: 34, bottom: 38, left: 34 }
}

function uniqueRingPoints(points: readonly XY[]): readonly XY[] {
  if (points.length > 2) {
    const first = points[0]
    const last = points[points.length - 1]
    if (first[0] === last[0] && first[1] === last[1]) return points.slice(0, -1)
  }
  return points
}

function averagePoint(points: readonly XY[]): XY {
  const unique = uniqueRingPoints(points)
  if (!unique.length) return [0, 0]
  let sumX = 0
  let sumY = 0
  for (const [x, y] of unique) {
    sumX += x
    sumY += y
  }
  return [sumX / unique.length, sumY / unique.length]
}

// 依据真实空间点集主轴计算版面适配旋转角（弧度，屏幕顺时针为正），不改变原始坐标。
function principalAxisRotation(points: readonly XY[]): number {
  const unique = uniqueRingPoints(points)
  if (unique.length < 2) return 0
  const [cx, cy] = averagePoint(unique)
  let xx = 0
  let yy = 0
  let xy = 0
  for (const [x, y] of unique) {
    const dx = x - cx
    const dy = cy - y
    xx += dx * dx
    yy += dy * dy
    xy += dx * dy
  }
  if (Math.abs(xx - yy) < 1e-9 && Math.abs(xy) < 1e-9) return 0
  return -0.5 * Math.atan2(2 * xy, xx - yy)
}

function adaptiveRotation(points: readonly XY[], width: number, height: number, northUp: boolean, clampToMineLimit: boolean): number {
  if (northUp || width < height) return 0
  const angle = principalAxisRotation(points)
  return clampToMineLimit ? clamp(angle, -MINE_MAX_ROTATION, MINE_MAX_ROTATION) : angle
}

function fitMapCamera(
  points: readonly XY[],
  width: number,
  height: number,
  rotation: number,
  expand: number,
  interactive: boolean,
): MapCamera {
  if (!points.length) return { center: [0, 0], scale: 1, rotation }
  const ref = averagePoint(points)
  const cos = Math.cos(rotation)
  const sin = Math.sin(rotation)
  let minX = Infinity
  let maxX = -Infinity
  let minY = Infinity
  let maxY = -Infinity
  for (const [x, y] of points) {
    const dx = x - ref[0]
    const dy = ref[1] - y
    const rx = dx * cos - dy * sin
    const ry = dx * sin + dy * cos
    if (rx < minX) minX = rx
    if (rx > maxX) maxX = rx
    if (ry < minY) minY = ry
    if (ry > maxY) maxY = ry
  }
  const midX = (minX + maxX) / 2
  const midY = (minY + maxY) / 2
  const pad = mapPadding(interactive)
  const plotWidth = Math.max(40, width - pad.left - pad.right)
  const plotHeight = Math.max(40, height - pad.top - pad.bottom)
  const spanX = Math.max(maxX - minX, 1)
  const spanY = Math.max(maxY - minY, 1)
  return {
    center: [
      ref[0] + midX * cos + midY * sin,
      ref[1] - (-midX * sin + midY * cos),
    ],
    scale: Math.min(plotWidth / spanX, plotHeight / spanY) / expand,
    rotation,
  }
}

function createProjector(camera: MapCamera, width: number, height: number, interactive: boolean) {
  const pad = mapPadding(interactive)
  const originX = (pad.left + width - pad.right) / 2
  const originY = (pad.top + height - pad.bottom) / 2
  const { center, scale, rotation } = camera
  const cos = Math.cos(rotation)
  const sin = Math.sin(rotation)
  return ([x, y]: XY): XY => {
    const dx = x - center[0]
    const dy = center[1] - y
    return [
      originX + (dx * cos - dy * sin) * scale,
      originY + (dx * sin + dy * cos) * scale,
    ]
  }
}

function panCamera(camera: MapCamera, deltaScreenX: number, deltaScreenY: number): MapCamera {
  const cos = Math.cos(camera.rotation)
  const sin = Math.sin(camera.rotation)
  return {
    ...camera,
    center: [
      camera.center[0] - (deltaScreenX * cos + deltaScreenY * sin) / camera.scale,
      camera.center[1] - (deltaScreenX * sin - deltaScreenY * cos) / camera.scale,
    ],
  }
}

function zoomCamera(
  camera: MapCamera,
  factor: number,
  minScale: number,
  maxScale: number,
  anchor?: { screen: XY; width: number; height: number; interactive: boolean },
): MapCamera {
  const nextScale = clamp(camera.scale * factor, minScale, maxScale)
  if (!anchor || nextScale === camera.scale) return { ...camera, scale: nextScale }
  const pad = mapPadding(anchor.interactive)
  const originX = (pad.left + anchor.width - pad.right) / 2
  const originY = (pad.top + anchor.height - pad.bottom) / 2
  const sx = anchor.screen[0] - originX
  const sy = anchor.screen[1] - originY
  const deltaRatio = 1 / camera.scale - 1 / nextScale
  const cos = Math.cos(camera.rotation)
  const sin = Math.sin(camera.rotation)
  return {
    ...camera,
    scale: nextScale,
    center: [
      camera.center[0] + (sx * cos + sy * sin) * deltaRatio,
      camera.center[1] + (sx * sin - sy * cos) * deltaRatio,
    ],
  }
}

function scaleBar(pixelsPerMeter: number) {
  if (!Number.isFinite(pixelsPerMeter) || pixelsPerMeter <= 0) return { width: 0, label: '' }
  const targetMeters = 92 / pixelsPerMeter
  const base = 10 ** Math.floor(Math.log10(targetMeters))
  const meters = [1, 2, 5, 10].map(value => value * base).findLast(value => value <= targetMeters) ?? base
  return {
    width: meters * pixelsPerMeter,
    label: meters >= 1000 ? `${Number((meters / 1000).toFixed(2))} km` : `${Number(meters.toFixed(2))} m`,
  }
}

function compassGeometry(rotation: number) {
  const cx = 30
  const cy = 34
  return {
    cx,
    cy,
    angleDeg: (rotation * 180) / Math.PI,
    labelX: clamp(cx + 21 * Math.sin(rotation), 11, 50),
    labelY: clamp(cy - 21 * Math.cos(rotation), 13, 56),
  }
}

function inViewport([x, y]: XY, width: number, height: number, margin = 4) {
  return x >= margin && x <= width - margin && y >= margin && y <= height - margin
}

function estimateLabelWidth(text: string, target: boolean) {
  let width = 12
  for (const ch of text) {
    width += /[\u3400-\u9FFF]/.test(ch) ? (target ? 12.5 : 11) : (target ? 7.6 : 6.6)
  }
  return Math.max(target ? 48 : 34, Math.ceil(width))
}

function createLabelPlacer(width: number, height: number, interactive: boolean, markerAnchors: readonly XY[] = []) {
  const uiOccupied: Rect[] = [
    { x: 0, y: 0, w: 62, h: 66 },
    { x: 0, y: Math.max(0, height - 42), w: 142, h: 42 },
  ]
  if (interactive) {
    uiOccupied.push({ x: Math.max(0, width - 335), y: 0, w: 335, h: 42 })
  }
  const labelOccupied: Rect[] = [...uiOccupied]
  const markerBoxes: Rect[] = markerAnchors
    .filter(point => inViewport(point, width, height))
    .map(([x, y]) => ({ x: x - 4, y: y - 4, w: 8, h: 8 }))

  const overlaps = (a: Rect, b: Rect) =>
    a.x < b.x + b.w + 3 && a.x + a.w + 3 > b.x && a.y < b.y + b.h + 3 && a.y + a.h + 3 > b.y

  return (
    anchor: XY,
    text: string,
    options?: { target?: boolean; force?: boolean; measureWidth?: (label: string) => number },
  ): PlacedLabel | null => {
    const target = options?.target ?? false
    const force = options?.force ?? false
    const [x, y] = anchor
    if (!inViewport(anchor, width, height)) return null
    const tw = options?.measureWidth ? Math.max(target ? 48 : 34, Math.ceil(options.measureWidth(text) + 12)) : estimateLabelWidth(text, target)
    const th = target ? 23 : 18
    const candidates: XY[] = [
      [10, -th - 6], [10, 7], [-tw - 10, -th - 6], [-tw - 10, 7],
      [20, -th - 16], [-tw - 20, 16], [18, 22], [-tw - 18, -th - 20],
      [32, -th - 8], [-tw - 32, 4], [6, 32], [-tw / 2, -th - 24],
      [-tw / 2, 24], [38, -th - 22], [-tw - 38, -th - 22], [38, 20], [-tw - 38, 20],
    ]
    const withinPlot = (r: Rect) => r.x >= 4 && r.y >= 4 && r.x + r.w <= width - 4 && r.y + r.h <= height - 4
    let box = candidates
      .map(([dx, dy]): Rect => ({ x: x + dx, y: y + dy, w: tw, h: th }))
      .find(r => withinPlot(r) && !labelOccupied.some(item => overlaps(item, r)) && !markerBoxes.some(item => overlaps(item, r)))
    if (!box) {
      box = candidates
        .map(([dx, dy]): Rect => ({ x: x + dx, y: y + dy, w: tw, h: th }))
        .find(r => withinPlot(r) && !labelOccupied.some(item => overlaps(item, r)))
    }
    if (!box) {
      if (!force) return null
      box = {
        x: clamp(x + 8, 5, Math.max(5, width - tw - 5)),
        y: clamp(y - th - 6, 5, Math.max(5, height - th - 5)),
        w: tw,
        h: th,
      }
    }
    labelOccupied.push(box)
    return {
      anchor,
      box,
      leaderEnd: [clamp(x, box.x, box.x + box.w), box.y + box.h / 2],
      text,
      target,
    }
  }
}

function MapLegendKey({ color, shape }: { color: string; shape: LegendShape }) {
  return <i className={`mapKey ${shape}`} style={{ ['--key' as string]: color }} aria-hidden="true" />
}

function svgPoints(ring: readonly XY[], project: (point: XY) => XY) {
  return ring.map(point => project(point).map(roundCoord).join(',')).join(' ')
}

function diamondPath(x: number, y: number, radius: number) {
  const rx = roundCoord(x)
  const ry = roundCoord(y)
  return `M${rx} ${roundCoord(y - radius)}L${roundCoord(x + radius)} ${ry}L${rx} ${roundCoord(y + radius)}L${roundCoord(x - radius)} ${ry}Z`
}

function SvgLabel({ label }: { label: PlacedLabel }) {
  const { anchor, box, leaderEnd, text, target } = label
  return <g pointerEvents="none">
    <line
      x1={roundCoord(anchor[0])}
      y1={roundCoord(anchor[1])}
      x2={roundCoord(leaderEnd[0])}
      y2={roundCoord(leaderEnd[1])}
      stroke={target ? MAP_COLORS.targetStroke : MAP_COLORS.labelLeader}
      strokeWidth={target ? 1.2 : 0.8}
    />
    <rect
      x={roundCoord(box.x)}
      y={roundCoord(box.y)}
      width={box.w}
      height={box.h}
      rx={3}
      fill="#fff"
      fillOpacity={0.95}
      stroke={target ? MAP_COLORS.targetLabelBorder : MAP_COLORS.labelBorder}
      strokeWidth={0.85}
    />
    <text
      x={roundCoord(box.x + box.w / 2)}
      y={roundCoord(box.y + box.h / 2 + (target ? 4 : 3.5))}
      textAnchor="middle"
      fontSize={target ? 12 : 10.5}
      fontWeight={target ? 650 : 500}
      fill={target ? MAP_COLORS.targetStroke : MAP_COLORS.labelInk}
    >
      {text}
    </text>
  </g>
}

function SvgCartography({ camera, height }: { camera: MapCamera; height: number }) {
  const compass = compassGeometry(camera.rotation)
  const scale = scaleBar(camera.scale)
  const barWidth = roundCoord(scale.width)
  return <g pointerEvents="none">
    <g transform={`translate(${compass.cx},${compass.cy}) rotate(${roundCoord(compass.angleDeg)})`}>
      <path d="M0 -15L5.5 7L0 3.5L-5.5 7Z" fill={MAP_COLORS.compassPrimary} stroke="#fff" strokeWidth={0.6} />
      <path d="M0 -15V3.5L-5.5 7Z" fill={MAP_COLORS.compassSecondary} />
    </g>
    <text
      x={roundCoord(compass.labelX)}
      y={roundCoord(compass.labelY + 3.5)}
      fontSize={11}
      fontWeight={650}
      textAnchor="middle"
      fill={MAP_COLORS.compassPrimary}
      stroke="#fff"
      strokeWidth={2.5}
      paintOrder="stroke fill"
    >
      北
    </text>
    {barWidth > 0 && <g transform={`translate(16,${roundCoord(height - 14)})`}>
      <rect x={-5} y={-19} width={barWidth + 10} height={24} rx={2} fill="#fff" fillOpacity={0.9} />
      <path d={`M0 -4V1H${barWidth}V-4`} fill="none" stroke={MAP_COLORS.scaleInk} strokeWidth={1.3} />
      <text x={roundCoord(barWidth / 2)} y={-6} fontSize={11} fill={MAP_COLORS.scaleInk} textAnchor="middle">
        {scale.label}
      </text>
    </g>}
  </g>
}

type MineLayerKey = 'workfaces' | 'roadways' | 'waterlogged' | 'boreholes' | 'boundStations' | 'unboundStations'

export function MineMap({
  mineOverview,
  select,
  open,
}: {
  mineOverview: MineOverview
  select: (face: string) => void
  open: (points: MapStation[]) => void
}) {
  const viewport = useRef<HTMLDivElement>(null)
  const svgRef = useRef<SVGSVGElement>(null)
  const [size, setSize] = useState({ width: 620, height: 380 })
  const [viewMode, setViewMode] = useState<'full' | 'face'>('full')
  const [northUp, setNorthUp] = useState(false)
  const [showLabels, setShowLabels] = useState(false)
  const [customCamera, setCustomCamera] = useState<MapCamera | null>(null)
  const [layers, setLayers] = useState<Record<MineLayerKey, boolean>>({
    workfaces: true,
    roadways: true,
    waterlogged: true,
    boreholes: true,
    boundStations: true,
    unboundStations: true,
  })
  const drag = useRef<{ x: number; y: number; camera: MapCamera } | null>(null)
  const moved = useRef(false)

  const {
    mineBoundary,
    workfaceBoundaries,
    selectedWorkfaceCode,
    workfacesWithInvalidBoundaries,
    roadwayPolylines,
    waterloggedAreaBoundaries,
    boreholeMarkers,
    monitoringStations,
    unboundMonitoringStations,
  } = mineOverview

  const mineBoundaryAvailable = mineBoundary.length > 0 || Object.keys(workfaceBoundaries).length > 0 || roadwayPolylines.length > 0

  useEffect(() => {
    const element = viewport.current
    if (!element) return
    const observer = new ResizeObserver(([{ contentRect }]) => {
      if (contentRect.width > 0 && contentRect.height > 0) {
        setSize({ width: Math.round(contentRect.width), height: Math.round(contentRect.height) })
      }
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [mineBoundaryAvailable])

  useEffect(() => {
    if (viewMode === 'face') setCustomCamera(null)
  }, [selectedWorkfaceCode, viewMode])

  const selectedWorkfaceBoundary = workfaceBoundaries[selectedWorkfaceCode]

  const allStationPoints = useMemo(() => {
    const points: XY[] = []
    for (const station of monitoringStations) if (station.xy) points.push(station.xy)
    for (const station of unboundMonitoringStations) if (station.xy) points.push(station.xy)
    return points
  }, [monitoringStations, unboundMonitoringStations])

  const fullExtentPoints = useMemo(() => {
    const points: XY[] = [
      ...mineBoundary,
      ...boreholeMarkers.map(hole => hole.xy),
      ...allStationPoints,
    ]
    if (!points.length) {
      points.push(...Object.values(workfaceBoundaries).flat(), ...roadwayPolylines.flat())
    }
    return points
  }, [mineBoundary, boreholeMarkers, allStationPoints, workfaceBoundaries, roadwayPolylines])

  const mineAxisPoints = mineBoundary.length ? mineBoundary : fullExtentPoints

  const computeAutoCamera = (mode: 'full' | 'face', forceNorth = northUp): MapCamera => {
    const focusFace = mode === 'face' && !!selectedWorkfaceBoundary?.length
    const targetPoints = focusFace ? selectedWorkfaceBoundary : fullExtentPoints
    const axisPoints = focusFace ? selectedWorkfaceBoundary : mineAxisPoints
    const rotation = adaptiveRotation(axisPoints, size.width, size.height, forceNorth, !focusFace)
    return fitMapCamera(targetPoints, size.width, size.height, rotation, focusFace ? 1.38 : 1.04, true)
  }

  const fullCamera = computeAutoCamera('full')
  const faceCamera = selectedWorkfaceBoundary?.length ? computeAutoCamera('face') : fullCamera
  const camera = customCamera ?? (viewMode === 'face' ? faceCamera : fullCamera)
  const minScale = fullCamera.scale * 0.5
  const maxScale = Math.max(fullCamera.scale * 40, faceCamera.scale * 16)

  const cameraRef = useRef({ camera, minScale, maxScale, width: size.width, height: size.height })
  cameraRef.current = { camera, minScale, maxScale, width: size.width, height: size.height }

  useEffect(() => {
    const element = svgRef.current
    if (!element) return
    const onWheel = (event: WheelEvent) => {
      event.preventDefault()
      const rect = element.getBoundingClientRect()
      const { camera: current, minScale: minS, maxScale: maxS, width, height } = cameraRef.current
      const factor = event.deltaY < 0 ? 1.25 : 1 / 1.25
      setCustomCamera(zoomCamera(current, factor, minS, maxS, {
        screen: [event.clientX - rect.left, event.clientY - rect.top],
        width,
        height,
        interactive: true,
      }))
    }
    element.addEventListener('wheel', onWheel, { passive: false })
    return () => element.removeEventListener('wheel', onWheel)
  }, [mineBoundaryAvailable])

  // 同坐标测点先合并成员列表，再按屏幕距离视觉聚合；放大后自动展开，绝不修改真实坐标或丢失测点。
  const stationGroups = useMemo<StationGroup[]>(() => {
    const grouped = new Map<string, StationGroup>()
    const visibleStations: MapStation[] = [
      ...(layers.boundStations ? monitoringStations : []),
      ...(layers.unboundStations ? unboundMonitoringStations : []),
    ]
    for (const station of visibleStations) {
      if (!station.xy) continue
      const key = station.xy.join(',')
      const existing = grouped.get(key)
      if (existing) {
        existing.stations.push(station)
        if (station.code !== null) existing.hasBound = true
      } else {
        grouped.set(key, {
          key,
          xy: station.xy,
          stations: [station],
          hasBound: station.code !== null,
        })
      }
    }
    return [...grouped.values()]
  }, [monitoringStations, unboundMonitoringStations, layers.boundStations, layers.unboundStations])

  const stationsByKey = useMemo(() => new Map(stationGroups.map(group => [group.key, group])), [stationGroups])

  if (!fullExtentPoints.length) return <section className="panel">暂无可用边界数据</section>

  const project = createProjector(camera, size.width, size.height, true)

  const clusters: StationCluster[] = []
  for (const group of stationGroups) {
    const screen = project(group.xy)
    if (!inViewport(screen, size.width, size.height, -10)) continue
    const match = clusters.find(cluster =>
      Math.hypot(screen[0] - cluster.screen[0], screen[1] - cluster.screen[1]) < STATION_CLUSTER_DISTANCE_PX)
    if (match) {
      const count = match.groups.length
      match.screen = [
        (match.screen[0] * count + screen[0]) / (count + 1),
        (match.screen[1] * count + screen[1]) / (count + 1),
      ]
      match.groups.push(group)
      match.stations.push(...group.stations)
      if (group.hasBound) match.hasBound = true
    } else {
      clusters.push({
        screen,
        groups: [group],
        stations: [...group.stations],
        hasBound: group.hasBound,
      })
    }
  }

  const placeLabel = createLabelPlacer(size.width, size.height, true)
  const placedLabels: PlacedLabel[] = []
  if (selectedWorkfaceBoundary?.length) {
    const label = placeLabel(project(averagePoint(selectedWorkfaceBoundary)), selectedWorkfaceCode, { target: true, force: true })
    if (label) placedLabels.push(label)
  }
  if (showLabels) {
    if (layers.boreholes) {
      for (const hole of boreholeMarkers) {
        const label = placeLabel(project(hole.xy), hole.name)
        if (label) placedLabels.push(label)
      }
    }
    for (const cluster of clusters) {
      if (cluster.groups.length === 1 && cluster.stations.length === 1) {
        const name = cluster.stations[0].name
        const shortName = name.length > 12 ? name.slice(0, 11) + '…' : name
        const label = placeLabel(cluster.screen, shortName)
        if (label) placedLabels.push(label)
      }
    }
  }

  const toggleLayer = (key: MineLayerKey) => setLayers(prev => ({ ...prev, [key]: !prev[key] }))
  const zoomBy = (factor: number) => setCustomCamera(zoomCamera(camera, factor, minScale, maxScale))

  const legendItems: { key: 'mine' | 'target' | MineLayerKey; label: string; color: string; shape: LegendShape; toggleable: boolean }[] = [
    { key: 'mine', label: '井田', color: MAP_COLORS.mineStroke, shape: 'boundary', toggleable: false },
    { key: 'target', label: '选定工作面', color: MAP_COLORS.targetStroke, shape: 'boundary', toggleable: false },
    { key: 'workfaces', label: '工作面', color: MAP_COLORS.workfaceFill, shape: 'area', toggleable: true },
    { key: 'roadways', label: '巷道', color: MAP_COLORS.roadwayStroke, shape: 'line', toggleable: true },
    { key: 'waterlogged', label: '积水区', color: MAP_COLORS.waterloggedFill, shape: 'area', toggleable: true },
    { key: 'boreholes', label: '钻孔', color: MAP_COLORS.boreholeFill, shape: 'diamond', toggleable: true },
    { key: 'boundStations', label: '平台测点', color: MAP_COLORS.boundStationFill, shape: 'circle', toggleable: true },
    { key: 'unboundStations', label: '图纸测点', color: MAP_COLORS.unboundStationStroke, shape: 'hollow', toggleable: true },
  ]

  return (
    <section className="panel map">
      <div className="sectionTitle">
        <h3>井田水文一张图</h3>
        <button
          className="link"
          disabled={!selectedWorkfaceBoundary}
          onClick={() => { setViewMode('face'); setCustomCamera(null) }}
        >
          定位工作面
        </button>
      </div>
      <div className="viewport" ref={viewport}>
        <svg
          ref={svgRef}
          className="geo"
          aria-label="井田水文一张图"
          viewBox={`0 0 ${size.width} ${size.height}`}
          onPointerDown={e => {
            drag.current = { x: e.clientX, y: e.clientY, camera }
            moved.current = false
            e.currentTarget.setPointerCapture(e.pointerId)
          }}
          onPointerMove={e => {
            const start = drag.current
            if (!start) return
            const dx = e.clientX - start.x
            const dy = e.clientY - start.y
            if (Math.hypot(dx, dy) > 4 || moved.current) {
              moved.current = true
              setCustomCamera(panCamera(start.camera, dx, dy))
            }
          }}
          onLostPointerCapture={() => { drag.current = null }}
          onPointerUp={e => {
            if (!moved.current) {
              const hit = document.elementFromPoint(e.clientX, e.clientY)
              if (hit && e.currentTarget.contains(hit)) {
                const interactiveEl = hit.closest('[data-cluster],[data-point],[data-face]')
                if (interactiveEl) {
                  const clusterKeys = interactiveEl.getAttribute('data-cluster')
                  const pointKey = interactiveEl.getAttribute('data-point')
                  const faceId = interactiveEl.getAttribute('data-face')
                  if (clusterKeys) {
                    const members = clusterKeys.split('|').flatMap(key => stationsByKey.get(key)?.stations ?? [])
                    if (members.length) open(members)
                  } else if (pointKey) {
                    const group = stationsByKey.get(pointKey)
                    if (group) open(group.stations)
                  } else if (faceId) {
                    select(faceId)
                  }
                }
              }
            }
            drag.current = null
          }}
        >
          {mineBoundary.length > 0 && (
            <polygon
              points={svgPoints(mineBoundary, project)}
              fill={MAP_COLORS.mineFill}
              stroke={MAP_COLORS.mineStroke}
              strokeWidth={1.4}
              strokeLinejoin="round"
            />
          )}
          {layers.workfaces && Object.entries(workfaceBoundaries).map(([id, ring]) => {
            if (id === selectedWorkfaceCode) return null
            return workfacesWithInvalidBoundaries.includes(id) ? (
              <polyline
                key={id}
                data-face={id}
                points={svgPoints(ring, project)}
                stroke={MAP_COLORS.invalidWorkfaceStroke}
                strokeDasharray="4 3"
                fill="none"
                strokeWidth={1.3}
              >
                <title>{id} · 边界待核实</title>
              </polyline>
            ) : (
              <polygon
                key={id}
                data-face={id}
                points={svgPoints(ring, project)}
                fill={MAP_COLORS.workfaceFill}
                fillOpacity={0.78}
                stroke={MAP_COLORS.workfaceStroke}
                strokeWidth={0.95}
                strokeLinejoin="round"
              >
                <title>{id}</title>
              </polygon>
            )
          })}
          {layers.waterlogged && Object.entries(waterloggedAreaBoundaries).map(([id, ring]) => (
            <polygon
              key={id}
              points={svgPoints(ring, project)}
              fill={MAP_COLORS.waterloggedFill}
              fillOpacity={0.75}
              stroke={MAP_COLORS.waterloggedStroke}
              strokeWidth={1}
              strokeLinejoin="round"
              pointerEvents="none"
            >
              <title>{id}</title>
            </polygon>
          ))}
          {layers.roadways && (
            <g
              data-map-layer="roadways"
              fill="none"
              stroke={MAP_COLORS.roadwayStroke}
              strokeOpacity={0.68}
              strokeWidth={0.9}
              strokeLinecap="round"
              strokeLinejoin="round"
              pointerEvents="none"
            >
              {roadwayPolylines.map((line, index) => <polyline key={index} points={svgPoints(line, project)} />)}
            </g>
          )}
          {selectedWorkfaceBoundary?.length && (
            workfacesWithInvalidBoundaries.includes(selectedWorkfaceCode) ? (
              <g data-face={selectedWorkfaceCode}>
                <polyline
                  points={svgPoints(selectedWorkfaceBoundary, project)}
                  fill="none"
                  stroke="#fff"
                  strokeWidth={4}
                  strokeLinejoin="round"
                />
                <polyline
                  points={svgPoints(selectedWorkfaceBoundary, project)}
                  fill="none"
                  stroke={MAP_COLORS.targetStroke}
                  strokeDasharray="5 3"
                  strokeWidth={2}
                  strokeLinejoin="round"
                />
                <title>{selectedWorkfaceCode} · 边界待核实</title>
              </g>
            ) : (
              <g data-face={selectedWorkfaceCode}>
                <polygon
                  points={svgPoints(selectedWorkfaceBoundary, project)}
                  fill="none"
                  stroke="#fff"
                  strokeWidth={4.2}
                  strokeLinejoin="round"
                />
                <polygon
                  points={svgPoints(selectedWorkfaceBoundary, project)}
                  fill={MAP_COLORS.targetFill}
                  fillOpacity={0.72}
                  stroke={MAP_COLORS.targetStroke}
                  strokeWidth={2.1}
                  strokeLinejoin="round"
                />
                <title>{selectedWorkfaceCode}</title>
              </g>
            )
          )}
          {layers.boreholes && boreholeMarkers.map(({ name, xy }, i) => {
            const [px, py] = project(xy)
            if (!inViewport([px, py], size.width, size.height, -8)) return null
            return (
              <path
                key={i}
                d={diamondPath(px, py, 3.8)}
                fill={MAP_COLORS.boreholeFill}
                stroke="#fff"
                strokeWidth={0.9}
              >
                <title>{name}</title>
              </path>
            )
          })}
          {clusters.map(cluster => {
            const [cx, cy] = cluster.screen
            const titleText = cluster.stations.map(s => s.name).join(' / ')
            if (cluster.groups.length > 1) {
              const keys = cluster.groups.map(group => group.key).join('|')
              const stroke = cluster.hasBound ? MAP_COLORS.boundStationFill : MAP_COLORS.unboundStationStroke
              return (
                <g
                  key={keys}
                  data-cluster={keys}
                  data-station-count={cluster.stations.length}
                  data-group-count={cluster.groups.length}
                >
                  <circle cx={roundCoord(cx)} cy={roundCoord(cy)} r={7.5} fill="#fff" stroke={stroke} strokeWidth={1.35} />
                  <text
                    x={roundCoord(cx)}
                    y={roundCoord(cy + 3.2)}
                    fontSize={9.5}
                    fontWeight={650}
                    fill={stroke}
                    textAnchor="middle"
                  >
                    {cluster.stations.length}
                  </text>
                  <title>{titleText}</title>
                </g>
              )
            }
            const group = cluster.groups[0]
            return (
              <circle
                key={group.key}
                data-point={group.key}
                data-station-count={group.stations.length}
                cx={roundCoord(cx)}
                cy={roundCoord(cy)}
                r={group.hasBound ? 3.8 : 3.3}
                fill={group.hasBound ? MAP_COLORS.boundStationFill : '#fff'}
                stroke={group.hasBound ? '#fff' : MAP_COLORS.unboundStationStroke}
                strokeWidth={group.hasBound ? 1.1 : 1.4}
              >
                <title>{titleText}</title>
              </circle>
            )
          })}
          {placedLabels.map((label, index) => <SvgLabel key={`${label.text}-${index}`} label={label} />)}
          <SvgCartography camera={camera} height={size.height} />
        </svg>
        <div className="mapCommand">
          <button aria-pressed={showLabels} onClick={() => setShowLabels(prev => !prev)}>标注</button>
          <button
            title={northUp ? '恢复版面适配方向' : '切换为正北方向'}
            onClick={() => { setNorthUp(prev => !prev); setCustomCamera(null) }}
          >
            {northUp ? '版面适配' : '正北'}
          </button>
          <button onClick={() => { setViewMode('full'); setCustomCamera(null) }}>全图</button>
          <button aria-label="放大" onClick={() => zoomBy(1.45)}>＋</button>
          <button aria-label="缩小" onClick={() => zoomBy(1 / 1.45)}>−</button>
        </div>
      </div>
      <div className="legend">
        {legendItems.map(item => item.toggleable ? (
          <button
            key={item.key}
            type="button"
            className="legendToggle"
            aria-pressed={layers[item.key as MineLayerKey]}
            onClick={() => toggleLayer(item.key as MineLayerKey)}
          >
            <MapLegendKey color={item.color} shape={item.shape} />
            {item.label}
          </button>
        ) : (
          <span key={item.key}>
            <MapLegendKey color={item.color} shape={item.shape} />
            {item.label}
          </span>
        ))}
      </div>
    </section>
  )
}

// 聊天、页面和离线报告共用静态分区图绘制。

function ringPath(points: readonly XY[], project: (point: XY) => XY) {
  const path = new Path2D()
  if (points.length) {
    path.moveTo(...project(points[0]))
    for (let i = 1; i < points.length; i++) path.lineTo(...project(points[i]))
    path.closePath()
  }
  return path
}

function createUnclassifiedPattern(ctx: CanvasRenderingContext2D, ratio: number): CanvasPattern | string {
  const size = 6
  const tile = document.createElement('canvas')
  tile.width = Math.max(size, Math.round(size * ratio))
  tile.height = Math.max(size, Math.round(size * ratio))
  const pctx = tile.getContext('2d')
  if (!pctx) return MAP_COLORS.unclassifiedFill
  pctx.scale(tile.width / size, tile.height / size)
  pctx.fillStyle = MAP_COLORS.unclassifiedFill
  pctx.fillRect(0, 0, size, size)
  pctx.strokeStyle = MAP_COLORS.unclassifiedHatch
  pctx.lineWidth = 0.75
  pctx.beginPath()
  pctx.moveTo(-1, 1)
  pctx.lineTo(1, -1)
  pctx.moveTo(0, size)
  pctx.lineTo(size, 0)
  pctx.moveTo(size - 1, size + 1)
  pctx.lineTo(size + 1, size - 1)
  pctx.stroke()
  const pattern = ctx.createPattern(tile, 'repeat')
  if (!pattern) return MAP_COLORS.unclassifiedFill
  if (typeof DOMMatrix !== 'undefined' && typeof pattern.setTransform === 'function') {
    pattern.setTransform(new DOMMatrix().scale(size / tile.width, size / tile.height))
  }
  return pattern
}

type RoofMapRenderOptions = {
  interactive?: boolean
  showLabels?: boolean
  northUp?: boolean
  pixelRatio?: number
}

function roofMapCamera(
  data: RoofMapsDto,
  kind: RoofMapDto['kind'],
  target: 'face' | 'full',
  width: number,
  height: number,
  northUp = false,
  interactive = false,
): MapCamera {
  if (target === 'face') {
    const extent = data.faceBoundary.length ? data.faceBoundary : data.mineBoundary
    const rotation = adaptiveRotation(extent, width, height, northUp, false)
    return fitMapCamera(extent, width, height, rotation, 1.38, interactive)
  }
  if (kind === 'richness') {
    const extent = [...data.mineBoundary, ...data.samples.map(sample => sample.point)]
    const axisPoints = data.mineBoundary.length ? data.mineBoundary : extent
    const rotation = adaptiveRotation(axisPoints, width, height, northUp, true)
    return fitMapCamera(extent.length ? extent : data.faceBoundary, width, height, rotation, 1.04, interactive)
  }
  const roadPoints = data.roadwayPolylines.flat()
  const extent = roadPoints.length ? [...roadPoints, ...data.faceBoundary] : (data.mineBoundary.length ? data.mineBoundary : data.faceBoundary)
  const axisPoints = data.mineBoundary.length ? data.mineBoundary : extent
  const rotation = adaptiveRotation(axisPoints, width, height, northUp, true)
  return fitMapCamera(extent, width, height, rotation, 1.05, interactive)
}

function coveredEastingsPolygon(data: RoofMapsDto, map: RoofMapDto): XY[] | null {
  if (!map.coveredEastings) return null
  const [minEasting, maxEasting] = map.coveredEastings
  const ys: number[] = [
    ...data.faceBoundary.map(p => p[1]),
    map.grid.origin[1],
    map.grid.origin[1] + map.grid.rows * map.grid.step[1],
  ]
  const minY = Math.min(...ys)
  const maxY = Math.max(...ys)
  const padY = Math.max(maxY - minY, 1000) * 2
  return [
    [minEasting, minY - padY],
    [maxEasting, minY - padY],
    [maxEasting, maxY + padY],
    [minEasting, maxY + padY],
  ]
}

function drawCanvasRoundedRect(ctx: CanvasRenderingContext2D, { x, y, w, h }: Rect, radius: number) {
  const path = new Path2D()
  path.moveTo(x + radius, y)
  path.lineTo(x + w - radius, y)
  path.quadraticCurveTo(x + w, y, x + w, y + radius)
  path.lineTo(x + w, y + h - radius)
  path.quadraticCurveTo(x + w, y + h, x + w - radius, y + h)
  path.lineTo(x + radius, y + h)
  path.quadraticCurveTo(x, y + h, x, y + h - radius)
  path.lineTo(x, y + radius)
  path.quadraticCurveTo(x, y, x + radius, y)
  path.closePath()
  return path
}

function drawCanvasLabel(ctx: CanvasRenderingContext2D, label: PlacedLabel) {
  const { anchor, box, leaderEnd, text, target } = label
  const leader = new Path2D()
  leader.moveTo(anchor[0], anchor[1])
  leader.lineTo(leaderEnd[0], leaderEnd[1])
  ctx.strokeStyle = target ? MAP_COLORS.targetStroke : MAP_COLORS.labelLeader
  ctx.lineWidth = target ? 1.2 : 0.8
  ctx.stroke(leader)

  const pill = drawCanvasRoundedRect(ctx, box, 3)
  ctx.fillStyle = 'rgba(255, 255, 255, 0.95)'
  ctx.fill(pill)
  ctx.strokeStyle = target ? MAP_COLORS.targetLabelBorder : MAP_COLORS.labelBorder
  ctx.lineWidth = 0.85
  ctx.stroke(pill)

  ctx.font = target ? '650 12px "Microsoft YaHei", "PingFang SC", sans-serif' : '500 10.5px "Microsoft YaHei", "PingFang SC", sans-serif'
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillStyle = target ? MAP_COLORS.targetStroke : MAP_COLORS.labelInk
  ctx.fillText(text, box.x + box.w / 2, box.y + box.h / 2 + 0.5)
}

function drawCanvasCartography(ctx: CanvasRenderingContext2D, camera: MapCamera, height: number) {
  const compass = compassGeometry(camera.rotation)
  const cos = Math.cos(camera.rotation)
  const sin = Math.sin(camera.rotation)
  const rot = (x: number, y: number): XY => [
    compass.cx + x * cos - y * sin,
    compass.cy + x * sin + y * cos,
  ]
  const fullArrow = new Path2D()
  fullArrow.moveTo(...rot(0, -15))
  fullArrow.lineTo(...rot(5.5, 7))
  fullArrow.lineTo(...rot(0, 3.5))
  fullArrow.lineTo(...rot(-5.5, 7))
  fullArrow.closePath()
  ctx.fillStyle = MAP_COLORS.compassPrimary
  ctx.fill(fullArrow)
  ctx.strokeStyle = '#fff'
  ctx.lineWidth = 0.6
  ctx.stroke(fullArrow)

  const leftHalf = new Path2D()
  leftHalf.moveTo(...rot(0, -15))
  leftHalf.lineTo(...rot(0, 3.5))
  leftHalf.lineTo(...rot(-5.5, 7))
  leftHalf.closePath()
  ctx.fillStyle = MAP_COLORS.compassSecondary
  ctx.fill(leftHalf)

  ctx.font = '650 11px "Microsoft YaHei", "PingFang SC", sans-serif'
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.lineJoin = 'round'
  ctx.strokeStyle = '#fff'
  ctx.lineWidth = 2.5
  ctx.strokeText('北', compass.labelX, compass.labelY)
  ctx.fillStyle = MAP_COLORS.compassPrimary
  ctx.fillText('北', compass.labelX, compass.labelY)

  const bar = scaleBar(camera.scale)
  if (bar.width > 0) {
    const x = 16
    const y = height - 13
    const backdrop = drawCanvasRoundedRect(ctx, { x: x - 5, y: y - 20, w: bar.width + 10, h: 24 }, 2)
    ctx.fillStyle = 'rgba(255, 255, 255, 0.9)'
    ctx.fill(backdrop)

    ctx.beginPath()
    ctx.moveTo(x, y - 5)
    ctx.lineTo(x, y)
    ctx.lineTo(x + bar.width, y)
    ctx.lineTo(x + bar.width, y - 5)
    ctx.strokeStyle = MAP_COLORS.scaleInk
    ctx.lineWidth = 1.3
    ctx.stroke()

    ctx.font = '500 11px "Microsoft YaHei", "PingFang SC", sans-serif'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'alphabetic'
    ctx.fillStyle = MAP_COLORS.scaleInk
    ctx.fillText(bar.label, x + bar.width / 2, y - 6)
  }
}

export function renderStaticAssessmentMap(
  canvas: HTMLCanvasElement,
  width: number,
  data: RoofMapsDto,
  map: RoofMapDto,
  height = Math.round(width * STATIC_MAP_ASPECT_RATIO),
  camera?: MapCamera,
  options: RoofMapRenderOptions = {},
) {
  const ctx = canvas.getContext('2d')
  if (!ctx || width <= 32 || height <= 50) return
  const interactive = options.interactive ?? false
  const showLabels = options.showLabels ?? true
  const northUp = options.northUp ?? false
  const ratio = options.pixelRatio ?? (window.devicePixelRatio || 1)

  canvas.width = Math.round(width * ratio)
  canvas.height = Math.round(height * ratio)
  const sx = canvas.width / width
  const sy = canvas.height / height
  ctx.setTransform(sx, 0, 0, sy, 0, 0)
  ctx.fillStyle = MAP_COLORS.background
  ctx.fillRect(0, 0, width, height)

  const isRichness = map.kind === 'richness'
  const activeCamera = camera ?? roofMapCamera(
    data,
    map.kind,
    isRichness ? 'full' : 'face',
    width,
    height,
    northUp,
    interactive,
  )
  if (!Number.isFinite(activeCamera.scale) || activeCamera.scale <= 0) return

  const project = createProjector(activeCamera, width, height, interactive)
  const minePath = isRichness ? ringPath(data.mineBoundary, project) : null
  const facePath = ringPath(data.faceBoundary, project)
  const scopePath = minePath ?? facePath

  // 有效计算范围先铺未参与分级斜线底纹，再按同一空间变换裁剪并着色分级网格。
  ctx.fillStyle = createUnclassifiedPattern(ctx, ratio)
  ctx.fill(scopePath)

  ctx.save()
  ctx.clip(scopePath)
  const coverRing = coveredEastingsPolygon(data, map)
  if (coverRing) {
    ctx.clip(ringPath(coverRing, project))
  }

  const zones = MAP_GRADE_COLORS.map(() => new Path2D())
  const { origin, step, columns, rows } = map.grid
  for (let r = 0; r < rows; r++) {
    let c = 0
    while (c < columns) {
      const level = map.grades[r * columns + c]
      if (!level) {
        c++
        continue
      }
      let end = c + 1
      while (end < columns && map.grades[r * columns + end] === level) end++
      const x0 = origin[0] + c * step[0]
      const x1 = origin[0] + end * step[0]
      const y0 = origin[1] + r * step[1]
      const y1 = y0 + step[1]
      const path = zones[level - 1]
      path.moveTo(...project([x0, y0]))
      path.lineTo(...project([x1, y0]))
      path.lineTo(...project([x1, y1]))
      path.lineTo(...project([x0, y1]))
      path.closePath()
      c = end
    }
  }
  ctx.lineJoin = 'miter'
  for (let i = 0; i < zones.length; i++) {
    ctx.fillStyle = MAP_GRADE_COLORS[i]
    ctx.fill(zones[i])
    // 旋转网格间以极细同色描边消除亚像素抗锯齿缝隙，受外层裁剪约束不越界。
    ctx.strokeStyle = MAP_GRADE_COLORS[i]
    ctx.lineWidth = 0.4
    ctx.stroke(zones[i])
  }
  ctx.restore()

  // 每条巷道独立起笔。着色裁剪已结束，巷道范围不参与分区计算。
  ctx.beginPath()
  for (const line of data.roadwayPolylines) {
    if (!line.length) continue
    ctx.moveTo(...project(line[0]))
    for (let i = 1; i < line.length; i++) ctx.lineTo(...project(line[i]))
  }
  ctx.strokeStyle = isRichness ? 'rgba(67, 89, 103, 0.52)' : 'rgba(97, 119, 134, 0.72)'
  ctx.lineWidth = isRichness ? 0.7 : 0.9
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  ctx.stroke()

  if (minePath) {
    ctx.strokeStyle = MAP_COLORS.mineStroke
    ctx.lineWidth = 1.4
    ctx.lineJoin = 'round'
    ctx.stroke(minePath)
  }

  // 目标工作面仅用白色衬边加深蓝色轮廓突出，不覆盖内部实际分区颜色。
  ctx.lineJoin = 'round'
  ctx.lineWidth = 4.2
  ctx.strokeStyle = '#fff'
  ctx.stroke(facePath)
  ctx.lineWidth = 2.0
  ctx.strokeStyle = MAP_COLORS.targetStroke
  ctx.stroke(facePath)

  const visibleSamples = isRichness
    ? data.samples.map(sample => ({ id: sample.id, screen: project(sample.point) }))
      .filter(({ screen }) => inViewport(screen, width, height))
    : []

  if (isRichness) {
    for (const { screen: [px, py] } of visibleSamples) {
      const diamond = new Path2D()
      diamond.moveTo(px, py - 4)
      diamond.lineTo(px + 4, py)
      diamond.lineTo(px, py + 4)
      diamond.lineTo(px - 4, py)
      diamond.closePath()
      ctx.fillStyle = MAP_COLORS.boreholeFill
      ctx.fill(diamond)
      ctx.strokeStyle = '#fff'
      ctx.lineWidth = 0.95
      ctx.stroke(diamond)
    }
  }

  const placeLabel = createLabelPlacer(width, height, interactive, visibleSamples.map(s => s.screen))
  const labelsToDraw: PlacedLabel[] = []

  ctx.font = '650 12px "Microsoft YaHei", "PingFang SC", sans-serif'
  const faceLabel = placeLabel(project(averagePoint(data.faceBoundary)), data.workface, {
    target: true,
    force: true,
    measureWidth: text => ctx.measureText(text).width,
  })
  if (faceLabel) labelsToDraw.push(faceLabel)

  if (isRichness && showLabels) {
    ctx.font = '500 10.5px "Microsoft YaHei", "PingFang SC", sans-serif'
    for (const { id, screen } of visibleSamples) {
      const label = placeLabel(screen, id, { measureWidth: text => ctx.measureText(text).width })
      if (label) labelsToDraw.push(label)
    }
  }

  for (const label of labelsToDraw) drawCanvasLabel(ctx, label)
  drawCanvasCartography(ctx, activeCamera, height)
}

function staticMapLegend(map: RoofMapDto): { label: string; color: string; shape: LegendShape }[] {
  return [
    ...map.levels.map((label, index) => ({ label, color: MAP_GRADE_COLORS[index], shape: 'area' as const })),
    { label: '未参与分级', color: MAP_COLORS.unclassifiedFill, shape: 'hatch' },
    { label: '巷道', color: MAP_COLORS.roadwayStroke, shape: 'line' },
    { label: '目标工作面', color: MAP_COLORS.targetStroke, shape: 'boundary' },
    ...(map.kind === 'richness' ? [{ label: '钻孔', color: MAP_COLORS.boreholeFill, shape: 'diamond' as const }] : []),
  ]
}

export function RoofMapCanvas({ data, map, interactive = false }: { data: RoofMapsDto; map: RoofMapDto; interactive?: boolean }) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const [size, setSize] = useState({ width: 0, height: 0 })
  const [viewMode, setViewMode] = useState<'face' | 'full'>(map.kind === 'richness' ? 'full' : 'face')
  const [northUp, setNorthUp] = useState(false)
  const [showLabels, setShowLabels] = useState(true)
  const [customCamera, setCustomCamera] = useState<MapCamera | null>(null)
  const drag = useRef<{ pointer: XY; camera: MapCamera }>()

  useEffect(() => {
    const element = canvas.current?.parentElement
    if (!element) return
    const observer = new ResizeObserver(([{ contentRect }]) => {
      if (contentRect.width > 0 && contentRect.height > 0) {
        setSize({ width: Math.round(contentRect.width), height: Math.round(contentRect.height) })
      }
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  const { width, height } = size
  const fitted = (target: 'face' | 'full', forceNorth = northUp) =>
    roofMapCamera(data, map.kind, target, width, height, forceNorth, interactive)
  const defaultTarget = map.kind === 'richness' ? 'full' : 'face'
  const activeCamera = interactive
    ? (customCamera ?? fitted(viewMode))
    : roofMapCamera(data, map.kind, defaultTarget, width, height, false, false)

  const minScale = width > 32 && height > 50 ? fitted('full').scale * 0.45 : 0.001
  const maxScale = width > 32 && height > 50 ? Math.max(fitted('face').scale * 16, fitted('full').scale * 40) : 100

  const interactionRef = useRef({ camera: activeCamera, minScale, maxScale, width, height })
  interactionRef.current = { camera: activeCamera, minScale, maxScale, width, height }

  useEffect(() => {
    if (!interactive) return
    const element = canvas.current
    if (!element) return
    const onWheel = (event: WheelEvent) => {
      event.preventDefault()
      const rect = element.getBoundingClientRect()
      const { camera: current, minScale: minS, maxScale: maxS, width: w, height: h } = interactionRef.current
      const factor = event.deltaY < 0 ? 1.25 : 1 / 1.25
      setCustomCamera(zoomCamera(current, factor, minS, maxS, {
        screen: [event.clientX - rect.left, event.clientY - rect.top],
        width: w,
        height: h,
        interactive: true,
      }))
    }
    element.addEventListener('wheel', onWheel, { passive: false })
    return () => element.removeEventListener('wheel', onWheel)
  }, [interactive])

  useEffect(() => {
    if (canvas.current && width > 32 && height > 50) {
      renderStaticAssessmentMap(canvas.current, width, data, map, height, activeCamera, {
        interactive,
        showLabels: interactive ? showLabels : true,
        northUp: interactive ? northUp : false,
      })
    }
  }, [
    data,
    map,
    width,
    height,
    interactive,
    showLabels,
    northUp,
    activeCamera.center[0],
    activeCamera.center[1],
    activeCamera.scale,
    activeCamera.rotation,
  ])

  const zoom = (factor: number) => setCustomCamera(zoomCamera(activeCamera, factor, minScale, maxScale))
  const legend = staticMapLegend(map)

  return <figure className={interactive ? 'roofFigure interactive' : 'roofFigure'}>
    {!interactive && <figcaption>{map.title}</figcaption>}
    <div className="roofViewport">
      <canvas
        ref={canvas}
        data-roof-map={map.kind}
        role="img"
        aria-label={data.workface + ' · ' + map.title}
        onPointerDown={interactive ? e => {
          drag.current = { pointer: [e.clientX, e.clientY], camera: activeCamera }
          e.currentTarget.setPointerCapture(e.pointerId)
        } : undefined}
        onPointerMove={interactive ? e => {
          const start = drag.current
          if (!start) return
          setCustomCamera(panCamera(start.camera, e.clientX - start.pointer[0], e.clientY - start.pointer[1]))
        } : undefined}
        onLostPointerCapture={() => { drag.current = undefined }}
      />
      {interactive && <div className="mapCommand">
        {map.kind === 'richness' && (
          <button aria-pressed={showLabels} onClick={() => setShowLabels(prev => !prev)}>标注</button>
        )}
        <button
          title={northUp ? '恢复版面适配方向' : '切换为正北方向'}
          onClick={() => { setNorthUp(prev => !prev); setCustomCamera(null) }}
        >
          {northUp ? '版面适配' : '正北'}
        </button>
        <button onClick={() => { setViewMode('face'); setCustomCamera(null) }}>定位工作面</button>
        <button onClick={() => { setViewMode('full'); setCustomCamera(null) }}>全图</button>
        <button aria-label="放大" onClick={() => zoom(1.45)}>＋</button>
        <button aria-label="缩小" onClick={() => zoom(1 / 1.45)}>−</button>
      </div>}
    </div>
    <div className="legend">
      {legend.map(item => (
        <span key={item.label}>
          <MapLegendKey color={item.color} shape={item.shape} />
          {item.label}
        </span>
      ))}
    </div>
  </figure>
}

export function HistoryChart({ snapshot, bars = false }: { snapshot: HistoryMonitoringSnapshot; bars?: boolean }) {
  const [hoverIndex, setHoverIndex] = useState<number>()
  const [width, setWidth] = useState(260)
  const chart = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!chart.current) return
    const observer = new ResizeObserver(([{ contentRect }]) => {
      if (contentRect.width > 0) setWidth(Math.max(150, Math.floor(contentRect.width)))
    })
    observer.observe(chart.current)
    return () => observer.disconnect()
  }, [snapshot])
  const left = 43, right = width - 10, top = 10, bottom = 63
  const constantY = bars ? bottom : (top + bottom) / 2
  const formatTime = (time: string) => Date.parse(time.replace(' ', 'T') + '+08:00')
  const { samples, trace, min, max, validCount } = useMemo(() => {
    const times = snapshot.readings.map(reading => formatTime(reading.time))
    const start = formatTime(snapshot.job.start), end = formatTime(snapshot.job.end)
    const usable = (row: HistoryMonitoringSnapshot['readings'][number]) => row.status === '有效' && row.value !== null
    let min = bars ? 0 : Infinity, max = bars ? 0 : -Infinity, validCount = 0
    for (const row of snapshot.readings) {
      if (!usable(row) || row.value === null) continue
      min = Math.min(min, row.value)
      max = Math.max(max, row.value)
      validCount++
    }
    const samples = times.map((time, i) => {
      const row = snapshot.readings[i]
      return {
        x: left + (right - left) * (time - start) / (end - start),
        y: usable(row) && row.value !== null ? min === max ? constantY
          : bottom - (bottom - top) * (row.value - min) / (max - min) : null,
      }
    })
    const zero = min === max ? constantY : bottom - (bottom - top) * (0 - min) / (max - min)
    const trace = samples.map(({ x, y }, index) => {
      if (y === null) return ''
      const point = x.toFixed(2) + ' ' + y.toFixed(2)
      if (bars) return 'M' + x.toFixed(2) + ' ' + zero.toFixed(2) + 'V' + y.toFixed(2)
      if (index > 0 && samples[index - 1].y !== null) return 'L' + point
      return 'M' + point + 'h.01M' + point
    }).join('')
    return { samples, trace, min, max, validCount }
  }, [snapshot, bars, right])
  if (!snapshot.readings.length) return <p className="empty">暂无数据{snapshot.unit && ' · ' + snapshot.unit}</p>
  const active = hoverIndex === undefined ? undefined : snapshot.readings[hoverIndex]
  const marker = hoverIndex === undefined ? undefined : samples[hoverIndex]
  const closest = (x: number) => {
    let lo = 0, hi = samples.length - 1
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (samples[mid].x < x) lo = mid + 1
      else hi = mid
    }
    return lo && x - samples[lo - 1].x < samples[lo].x - x ? lo - 1 : lo
  }
  return <div className="rawChart" ref={chart} onPointerLeave={() => setHoverIndex(undefined)}>
    {!validCount && <p className="empty">暂无有效读数</p>}
    {validCount > 0 && <svg viewBox={'0 0 ' + width + ' 81'} role="img" aria-label="原始历史读数" onPointerMove={event => {
      const rect = event.currentTarget.getBoundingClientRect()
      setHoverIndex(closest((event.clientX - rect.left) * width / rect.width))
    }}>
      <path d={'M' + left + ' ' + top + 'V' + bottom + 'H' + right + 'M' + left + ' ' + top + 'H' + right} className="chartAxes" />
      <text x={left - 5} y={(min === max ? constantY : top) + 4} textAnchor="end">
        {Number(max.toPrecision(5))}
      </text>
      {min !== max && <text x={left - 5} y={bottom + 3} textAnchor="end">{Number(min.toPrecision(5))}</text>}
      <text x={left} y={78}>{snapshot.job.start.slice(5, 16)}</text>
      <text x={right} y={78} textAnchor="end">{snapshot.job.end.slice(5, 16)}</text>
      <path className="chartTrace" strokeWidth={bars ? 2.4 : 1.35} d={trace} />
      {marker && <g><path d={'M' + marker.x + ' ' + top + 'V' + bottom} className="chartCursor" />
        {marker.y !== null && <circle cx={marker.x} cy={marker.y} r={3} fill="#0065ff" />}</g>}
    </svg>}
    <small className="chartTime">末次采集 {snapshot.readings.at(-1)?.time}{snapshot.unit && ' · 单位 ' + snapshot.unit}</small>
    {active && <div className="chartTooltip" role="status">{active.time}（北京时间）<br />
      {active.value ?? '—'} {snapshot.unit} · {active.status}</div>}
  </div>
}
