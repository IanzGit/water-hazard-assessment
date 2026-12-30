import React, { useEffect, useMemo, useRef, useState } from 'react'
import type { MineOverview, MonitoringStation, SpatialMonitoringStation, XY, RoofMapsDto, RoofMapDto, HistoryMonitoringSnapshot } from '../contracts.ts'

export function WaterIcon({ size = 18 }: { size?: number }) {
  return <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none"
    stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <path d="M12 2C10 6 4 11 4 15a8 8 0 0016 0C20 11 14 6 12 2ZM8 15a4 4 0 004 4" />
  </svg>
}

export function MineMap({
  mineOverview,
  select,
  open,
}: {
  mineOverview: MineOverview
  select: (face: string) => void
  open: (points: (MonitoringStation | SpatialMonitoringStation)[]) => void
}) {
  const viewport = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState({ width: 620, height: 620 })
  const mineBoundaryAvailable = mineOverview.mineBoundary.length || Object.keys(mineOverview.workfaceBoundaries).length || mineOverview.roadwayPolylines.length
  useEffect(() => {
    const element = viewport.current
    if (!element) return
    const observer = new ResizeObserver(([{ contentRect }]) => {
      if (contentRect.width && contentRect.height) setSize({ width: contentRect.width, height: contentRect.height })
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [mineBoundaryAvailable])
  const [view, setView] = useState({ scale: 1, x: 0, y: 0 })
  const drag = React.useRef<{ x: number; y: number; dx: number; dy: number } | null>(null)
  const moved = React.useRef(false)
  const { mineBoundary, workfaceBoundaries, selectedWorkfaceCode, registeredWorkfaceCodes, workfacesWithInvalidBoundaries,
    roadwayPolylines, waterloggedAreaBoundaries, boreholeMarkers, monitoringStations, unboundMonitoringStations } = mineOverview
  const mapStations = [...monitoringStations, ...unboundMonitoringStations]
  const coords = [...mineBoundary, ...Object.values(workfaceBoundaries).flat(), ...roadwayPolylines.flat()]
  if (!coords.length) return <section className="panel">暂无可用边界数据</section>
  function bounds(points: XY[]) {
    const xs = points.map((p) => p[0]),
      ys = points.map((p) => p[1])
    return [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)]
  }
  const [xmin, xmax, ymin, ymax] = bounds(coords)
  const factor = Math.min(Math.max(size.width - 44, 1) / Math.max(xmax - xmin, 1),
    Math.max(size.height - 44, 1) / Math.max(ymax - ymin, 1))
  const project = ([x, y]: XY) => [(x - (xmax + xmin) / 2) * factor, ((ymax + ymin) / 2 - y) * factor]
  const points = (ring: XY[]) => ring.map((p) => project(p).join(',')).join(' ')
  const zoom = (by: number) => setView(v => ({ ...v, scale: Math.min(40, Math.max(1, v.scale * by)) }))
  const selectedWorkfaceBoundary = workfaceBoundaries[selectedWorkfaceCode]
  function centerOnWorkface() {
    if (!selectedWorkfaceBoundary) return
    const [west, east, south, north] = bounds(selectedWorkfaceBoundary)
    const [x, y] = project([(west + east) / 2, (south + north) / 2])
    setView({ x, y, scale: Math.min(30, (size.width - 44) / Math.max((east - west) * factor, 1),
      (size.height - 44) / Math.max((north - south) * factor, 1)) })
  }
  const stationsByCoordinate = new Map<string, (MonitoringStation | SpatialMonitoringStation)[]>()
  for (const station of mapStations) {
    if (!station.xy) continue
    const coordinateKey = station.xy.join()
    const stationsAtCoordinate = stationsByCoordinate.get(coordinateKey)
    if (stationsAtCoordinate) stationsAtCoordinate.push(station)
    else stationsByCoordinate.set(coordinateKey, [station])
  }
  const zoomScale = view.scale
  // 不同坐标在小比例尺下也可能互相遮挡。点击时把与标记相交的点一起列出。
  function findNearbyStations(coordinateKey: string) {
    const coordinates = stationsByCoordinate.get(coordinateKey)?.[0].xy
    if (!coordinates) return []
    const [x, y] = project(coordinates)
    return mapStations.filter((p) => {
      if (!p.xy) return false
      const [px, py] = project(p.xy)
      return Math.hypot(x - px, y - py) * zoomScale <= 12
    })
  }
  const labels = [
    ['#447e79', '井田'], ['#2879cc', '选定工作面'], ['#6591b5', '工作面'], ['#58717a', '巷道'],
    ['#169dcb', '积水区'], ['#99703c', '钻孔'], ['#046d6c', '监测点'],
  ]
  return (
    <section className="panel map">
      <div className="sectionTitle">
        <h3>井田水文一张图</h3>
        <button className="link" disabled={!selectedWorkfaceBoundary} onClick={centerOnWorkface}>
          定位工作面
        </button>
      </div>
      <div className="viewport" ref={viewport}>
        <svg
          className="geo"
          viewBox={[view.x - size.width / (2 * zoomScale), view.y - size.height / (2 * zoomScale), size.width / zoomScale, size.height / zoomScale].join(' ')}
          onPointerDown={(e) => {
            const mapSvg = e.currentTarget
            drag.current = { x: e.clientX, y: e.clientY, dx: view.x, dy: view.y }
            moved.current = false
            mapSvg.setPointerCapture(e.pointerId)
          }}
          onPointerMove={(e) => {
            const pointerStart = drag.current
            if (!pointerStart) return
            const ratio = 1 / zoomScale
            if (Math.hypot(e.clientX - pointerStart.x, e.clientY - pointerStart.y) > 4) {
              moved.current = true
              setView({ scale: zoomScale, x: pointerStart.dx - (e.clientX - pointerStart.x) * ratio, y: pointerStart.dy - (e.clientY - pointerStart.y) * ratio })
            }
          }}
          onLostPointerCapture={() => (drag.current = null)}
          onPointerUp={(e) => {
            if (!moved.current) {
              const item = document.elementFromPoint(e.clientX, e.clientY)
              if (item && e.currentTarget.contains(item)) {
                const id = item.getAttribute('data-face'),
                  key = item.getAttribute('data-point')
                if (id) select(id)
                if (key && stationsByCoordinate.has(key)) open(findNearbyStations(key))
              }
            }
            drag.current = null
          }}
        >
          <polygon
            points={points(mineBoundary)}
            fill="#deeee9"
            fillOpacity=".68"
            stroke="#447e79"
            strokeWidth={1.8 / zoomScale}
          />
          {
            Object.entries(workfaceBoundaries).map(([id, ring]) =>
              workfacesWithInvalidBoundaries.includes(id) ? (
                <polyline
                  key={id}
                  data-face={id}
                  points={points(ring)}
                  stroke={id === selectedWorkfaceCode ? '#a65410' : '#a88d61'}
                  strokeDasharray={4 / zoomScale}
                  fill="none"
                  strokeWidth={1.5 / zoomScale}
                >
                  <title>{id} · 边界待核实</title>
                </polyline>
              ) : (
                <polygon
                  key={id}
                  data-face={id}
                  points={points(ring)}
                  fill={id === selectedWorkfaceCode ? '#2879cc' : '#f9fcff'}
                  stroke="#6591b5"
                  strokeWidth={1.1 / zoomScale}
                >
                  <title>{id}</title>
                </polygon>
              ),
            )}
          {
            Object.entries(waterloggedAreaBoundaries).map(([id, ring]) => (
              <polygon
                key={id}
                points={points(ring)}
                fill="#47bce1"
                fillOpacity=".65"
                stroke="#169dcb"
                strokeWidth={1 / zoomScale}
                pointerEvents="none"
              >
                <title>{id}</title>
              </polygon>
            ))}
          <g data-map-layer="roadways" fill="none" stroke="#58717a" strokeOpacity=".5" strokeWidth={1 / zoomScale} pointerEvents="none">
            {roadwayPolylines.map((line, index) => <polyline key={index} points={points(line)} />)}
          </g>
          {
            boreholeMarkers.map(({ name, xy }, i) => (
              <circle
                key={i}
                cx={project(xy)[0]}
                cy={project(xy)[1]}
                r={3.5 / zoomScale}
                fill="#99703c"
                stroke="white"
                strokeWidth={1 / zoomScale}
              >
                <title>{name}</title>
              </circle>
            ))}
          {
            [...stationsByCoordinate].map(([key, g]) => (
              <circle
                key={key}
                data-point={key}
                cx={project(g[0].xy!)[0]}
                cy={project(g[0].xy!)[1]}
                r={6 / zoomScale}
                stroke="#fff"
                strokeWidth={2 / zoomScale}
                fill="#046d6c"
              >
                <title>{g.map((p) => p.name).join(' / ')}</title>
              </circle>
            ))}
        </svg>
        <div className="north">↑ 北</div>
        <div className="zoom">
          <button aria-label="放大" onClick={() => zoom(1.6)}>＋</button>
          <button aria-label="缩小" onClick={() => zoom(1 / 1.6)}>−</button>
          <button onClick={() => setView({ scale: 1, x: 0, y: 0 })}>全图</button>
        </div>
        <MapScale pixelsPerMeter={factor * zoomScale} />
      </div>
      <div className="legend">{labels.map(([color, label]) =>
        <span key={label}><i style={{ backgroundColor: color }} />{label}</span>)}</div>
    </section>
  )
}

// 聊天、页面和离线报告共用静态分区图绘制。

function ringPath(points: XY[], project: (point: XY) => XY) {
  const path = new Path2D()
  if (points.length) {
    path.moveTo(...project(points[0]))
    for (const point of points.slice(1)) path.lineTo(...project(point))
    path.closePath()
  }
  return path
}

const MAP_GRADE_COLORS = ['#139B48', '#58BA48', '#F9DA49', '#F26722', '#ED1F24'] as const
const neutral = '#e9edf1'

type MapCamera = { center: XY; scale: number }

function roofMapCamera(data: RoofMapsDto, target: 'face' | 'mine', width: number, height: number): MapCamera {
  const extent = target === 'face' ? data.faceBoundary : data.mineBoundary
  const points = extent.length ? extent : data.faceBoundary
  const xs = points.map(p => p[0]), ys = points.map(p => p[1])
  const xmin = Math.min(...xs), xmax = Math.max(...xs), ymin = Math.min(...ys), ymax = Math.max(...ys)
  return {
    center: [(xmin + xmax) / 2, (ymin + ymax) / 2],
    scale: Math.min((width - 32) / Math.max(xmax - xmin, 1), (height - 50) / Math.max(ymax - ymin, 1)),
  }
}

function scaleBar(pixelsPerMeter: number) {
  const targetMeters = 76 / pixelsPerMeter
  const base = 10 ** Math.floor(Math.log10(targetMeters))
  const meters = [1, 2, 5].map(value => value * base).findLast(value => value <= targetMeters) ?? base
  return { width: meters * pixelsPerMeter, label: meters >= 1000 ? meters / 1000 + ' km' : meters + ' m' }
}

function MapScale({ pixelsPerMeter }: { pixelsPerMeter: number }) {
  const scale = scaleBar(pixelsPerMeter)
  return <div className="scaleBar"><span>{scale.label}</span><i style={{ width: scale.width }} /></div>
}

export function renderStaticAssessmentMap(
  canvas: HTMLCanvasElement, width: number, data: RoofMapsDto, map: RoofMapDto,
  height = Math.round(width * 0.8), camera?: MapCamera,
) {
  const ctx = canvas.getContext('2d')
  if (!ctx || width <= 32 || height <= 50) return
  const ratio = window.devicePixelRatio || 1
  canvas.width = Math.round(width * ratio)
  canvas.height = Math.round(height * ratio)
  const sx = canvas.width / width
  const sy = canvas.height / height
  ctx.setTransform(sx, 0, 0, sy, 0, 0)
  ctx.fillStyle = '#fff'
  ctx.fillRect(0, 0, width, height)

  const overview = map.kind === 'richness'
  const { center, scale } = camera ?? roofMapCamera(data, overview ? 'mine' : 'face', width, height)
  if (!Number.isFinite(scale) || scale <= 0) return
  const project = ([x, y]: XY): XY => [
    width / 2 + (x - center[0]) * scale,
    height / 2 - (y - center[1]) * scale,
  ]
  const mine = overview ? ringPath(data.mineBoundary, project) : null
  const face = ringPath(data.faceBoundary, project)
  const scope = mine ?? face
  ctx.fillStyle = neutral
  ctx.fill(scope)
  ctx.save()
  ctx.clip(scope)
  if (map.coveredEastings) {
    const [left, right] = map.coveredEastings
    ctx.beginPath()
    ctx.rect(project([left, 0])[0], 0, (right - left) * scale, height)
    ctx.clip()
  }
  const zones = MAP_GRADE_COLORS.map(() => new Path2D())
  const { origin, step, columns } = map.grid
  for (const [index, level] of map.grades.entries()) {
    if (!level) continue
    const x = origin[0] + (index % columns) * step[0]
    const y = origin[1] + Math.floor(index / columns) * step[1]
    const [px, py] = project([x, y + step[1]])
    zones[level - 1].rect(px, py, step[0] * scale, step[1] * scale)
  }
  zones.forEach((path, i) => {
    ctx.fillStyle = MAP_GRADE_COLORS[i]
    ctx.fill(path)
  })
  ctx.restore()
  // 每条巷道独立起笔。着色裁剪已结束，巷道范围不参与分区计算。
  ctx.beginPath()
  for (const line of data.roadwayPolylines) {
    const [first, ...rest] = line
    ctx.moveTo(...project(first))
    for (const point of rest) ctx.lineTo(...project(point))
  }
  ctx.strokeStyle = 'rgba(45, 61, 68, .44)'
  ctx.lineWidth = 0.75
  ctx.stroke()
  if (mine) {
    ctx.strokeStyle = '#344353'
    ctx.lineWidth = 1.25
    ctx.stroke(mine)
  }
  ctx.font = 'bold 12px sans-serif'
  ctx.lineJoin = 'round'
  ctx.lineWidth = 4
  ctx.strokeStyle = '#fff'
  ctx.stroke(face)
  ctx.lineWidth = 1.8
  ctx.strokeStyle = '#8f1221'
  ctx.stroke(face)
  // 标注放在裁剪区域外绘制，避免井田边缘的孔号被切断。
  const faceTop = data.faceBoundary.reduce((northmost, point) => point[1] > northmost[1] ? point : northmost)
  const [x, y] = project(faceTop)
  const labelWidth = ctx.measureText(data.workface).width
  const labelX = x - labelWidth / 2
  const labelY = y - 8
  if (mine) {
    ctx.font = '11px sans-serif'
    for (const { id, point } of data.samples) {
      const [px, py] = project(point)
      if (!ctx.isPointInPath(mine, px * sx, py * sy)) continue
      ctx.beginPath()
      ctx.arc(px, py, 2.5, 0, Math.PI * 2)
      ctx.fillStyle = '#142d40'
      ctx.fill()
      ctx.strokeStyle = '#fff'
      ctx.lineWidth = 2
      ctx.strokeText(id, px + 4, py - 4)
      ctx.fillText(id, px + 4, py - 4)
    }
  }
  ctx.font = 'bold 12px sans-serif'
  ctx.lineWidth = 3
  ctx.strokeStyle = '#fff'
  ctx.strokeText(data.workface, labelX, labelY)
  ctx.fillStyle = '#801521'
  ctx.fillText(data.workface, labelX, labelY)
  ctx.fillStyle = '#344353'
  ctx.fillText('↑ 北', 8, 16)
  const bar = scaleBar(scale)
  ctx.strokeStyle = ctx.fillStyle
  ctx.lineWidth = 1
  ctx.beginPath()
  ctx.moveTo(10, height - 13)
  ctx.lineTo(10, height - 8)
  ctx.lineTo(10 + bar.width, height - 8)
  ctx.lineTo(10 + bar.width, height - 13)
  ctx.stroke()
  ctx.fillText(bar.label, 10, height - 16)
}

export function RoofMapCanvas({ data, map, interactive = false }: { data: RoofMapsDto; map: RoofMapDto; interactive?: boolean }) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const [size, setSize] = useState({ width: 0, height: 0 })
  const [camera, setCamera] = useState<MapCamera>()
  const drag = useRef<{ pointer: XY; camera: MapCamera }>()
  useEffect(() => {
    const element = canvas.current?.parentElement
    if (!element) return
    const observer = new ResizeObserver(([{ contentRect }]) => setSize({ width: contentRect.width, height: contentRect.height }))
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  const { width, height } = size
  const fitted = (target: 'face' | 'mine') => roofMapCamera(data, target, width, height)
  const view = camera ?? fitted(map.kind === 'richness' ? 'mine' : 'face')
  useEffect(() => {
    if (canvas.current) renderStaticAssessmentMap(canvas.current, width, data, map, height, view)
  }, [data, map, width, height, view.center[0], view.center[1], view.scale])
  const zoom = (factor: number) => {
    const min = fitted('mine').scale / 2
    const max = fitted('face').scale * 20
    setCamera({ ...view, scale: Math.max(min, Math.min(max, view.scale * factor)) })
  }
  return <figure className={interactive ? 'roofFigure interactive' : 'roofFigure'}>
    {!interactive && <figcaption>{map.title}</figcaption>}
    <div className="roofViewport">
      <canvas ref={canvas} data-roof-map={map.kind} role="img" aria-label={data.workface + ' · ' + map.title}
        onPointerDown={interactive ? e => {
          drag.current = { pointer: [e.clientX, e.clientY], camera: view }
          e.currentTarget.setPointerCapture(e.pointerId)
        } : undefined}
        onPointerMove={interactive ? e => {
          const start = drag.current
          if (!start) return
          const { center, scale } = start.camera
          setCamera({ center: [center[0] - (e.clientX - start.pointer[0]) / scale,
            center[1] + (e.clientY - start.pointer[1]) / scale], scale })
        } : undefined}
        onLostPointerCapture={() => { drag.current = undefined }} />
      {interactive && <div className="zoom">
        <button onClick={() => setCamera(fitted('face'))}>定位工作面</button>
        <button onClick={() => setCamera(fitted('mine'))}>全图</button>
        <button aria-label="放大" onClick={() => zoom(1.5)}>＋</button>
        <button aria-label="缩小" onClick={() => zoom(1 / 1.5)}>−</button>
      </div>}
    </div>
    <div className="legend">{[...map.levels, '未参与分级', '巷道', '目标工作面'].map((name, i) =>
      <span key={name}><i style={{ backgroundColor: [...MAP_GRADE_COLORS, neutral, '#697579', '#8f1221'][i] }} />{name}</span>
    )}</div>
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
