import React, { createElement as h, useEffect, useRef, useState } from 'react'
import type { MineOverview, MonitoringStation, SpatialMonitoringStation, XY, RoofMapsDto, RoofMapDto } from '../contracts.ts'

const paths = {
  water: 'M12 2C10 6 4 11 4 15a8 8 0 0016 0C20 11 14 6 12 2ZM8 15a4 4 0 004 4',
  map: 'M3 5l6-3 6 3 6-3v17l-6 3-6-3-6 3ZM9 2v17M15 5v17',
  layers: 'M2 7l10-5 10 5-10 5ZM2 12l10 5 10-5M2 17l10 5 10-5',
  pulse: 'M2 12h5l3-9 4 18 3-9h5',
  refresh: 'M3 12a9 9 0 0116-6l2 3m0-6v6h-6M21 12a9 9 0 01-16 6l-2-3m0 6v-6h6',
  target: 'M3 12a9 9 0 1018 0 9 9 0 10-18 0M12 1v5m0 12v5M1 12h5m12 0h5M10 12h4m-2-2v4',
  next: 'M9 5l7 7-7 7',
  back: 'M20 12H4m7-7-7 7 7 7',
  arrow: 'M4 12h16m-7-7 7 7-7 7',
  download: 'M12 3v12m-5-5 5 5 5-5M3 14v6h18v-6',
  rain: 'M5 14a4 4 0 010-8 6 6 0 0111 1 4 4 0 013 7M9 13l-2 6m7-6-3 8m7-5-1 4',
  waves: 'M2 6q3-3 6 0t6 0t7 0M2 12q3-3 6 0t6 0t7 0M2 18q3-3 6 0t6 0t7 0',
  gauge: 'M3 4v17h18M8 4v5m5-5v9m5-9v4M6 16l5-3 4 2 6-4',
}
export function Icon({ name, size = 17 }: { name: keyof typeof paths; size?: number }) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={paths[name]} />
    </svg>
  )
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
  const [layers, setLayers] = useState({ faces: true, areas: true, holes: true, stations: true })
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
  const factor = Math.min(540 / Math.max(xmax - xmin, 1), 530 / Math.max(ymax - ymin, 1))
  const project = ([x, y]: XY) => [(x - (xmax + xmin) / 2) * factor, ((ymax + ymin) / 2 - y) * factor]
  const points = (ring: XY[]) => ring.map((p) => project(p).join(',')).join(' ')
  const zoom = (by: number) => setView((v) => ({ ...v, scale: Math.min(40, Math.max(1, v.scale * by)) }))
  const selectedWorkfaceBoundary = workfaceBoundaries[selectedWorkfaceCode]
  function centerOnWorkface() {
    if (!selectedWorkfaceBoundary) return
    const [west, east, south, north] = bounds(selectedWorkfaceBoundary)
    const [x, y] = project([(west + east) / 2, (south + north) / 2])
    setView({ x, y, scale: Math.min(30, 410 / (Math.max(east - west, north - south) * factor)) })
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
  const labels = { faces: '工作面', areas: '积水区', holes: '钻孔', stations: '监测点' }
  return (
    <section className="panel map">
      <div className="sectionTitle">
        <h3>
          <Icon name="map" />
          井田水文一张图
        </h3>
        <button className="link" disabled={!selectedWorkfaceBoundary} onClick={centerOnWorkface}>
          <Icon name="target" />
          定位工作面
        </button>
      </div>
      <div className="viewport">
        <svg
          className="geo"
          viewBox={[view.x - 310 / zoomScale, view.y - 310 / zoomScale, 620 / zoomScale, 620 / zoomScale].join(' ')}
          onPointerDown={(e) => {
            const mapSvg = e.currentTarget
            drag.current = { x: e.clientX, y: e.clientY, dx: view.x, dy: view.y }
            moved.current = false
            mapSvg.setPointerCapture(e.pointerId)
          }}
          onPointerMove={(e) => {
            const pointerStart = drag.current
            if (!pointerStart) return
            const mapBounds = e.currentTarget.getBoundingClientRect(),
              ratio = 620 / Math.min(mapBounds.width, mapBounds.height) / zoomScale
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
          {layers.faces &&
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
          {layers.areas &&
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
          {layers.holes &&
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
          {layers.stations &&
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
        <div className="north">
          N<br />↑
        </div>
        <div className="zoom">
          <button aria-label="放大" onClick={() => zoom(1.6)}>
            ＋
          </button>
          <button aria-label="缩小" onClick={() => zoom(1 / 1.6)}>
            −
          </button>
          <button aria-label="复位" onClick={() => setView({ scale: 1, x: 0, y: 0 })}>
            ⌂
          </button>
        </div>
        <div className="mapLabel">
          {selectedWorkfaceCode} ·{' '}
          {workfacesWithInvalidBoundaries.includes(selectedWorkfaceCode)
            ? '边界待核实'
            : registeredWorkfaceCodes.includes(selectedWorkfaceCode)
              ? '已登记'
              : '仅边界'}
        </div>
      </div>
      <div className="legend">
        {(Object.keys(labels) as (keyof typeof labels)[]).map((key) => (
          <button
            key={key}
            aria-pressed={layers[key]}
            onClick={() => setLayers({ ...layers, [key]: !layers[key] })}
          >
            <i className={key} />
            {labels[key]}
          </button>
        ))}
      </div>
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

export function renderStaticAssessmentMap(canvas: HTMLCanvasElement, width: number, data: RoofMapsDto, map: RoofMapDto) {
  const ctx = canvas.getContext('2d')
  if (!ctx || width <= 30) return
  const height = Math.round(width * 0.8)
  const ratio = window.devicePixelRatio || 1
  canvas.width = Math.round(width * ratio)
  canvas.height = Math.round(height * ratio)
  const sx = canvas.width / width
  const sy = canvas.height / height
  ctx.setTransform(sx, 0, 0, sy, 0, 0)
  ctx.fillStyle = '#fff'
  ctx.fillRect(0, 0, width, height)

  const overview = map.kind === 'richness'
  const displayExtent = overview ? data.mineBoundary : [...data.faceBoundary, ...data.roadwayPolylines.flat()]
  const xs = displayExtent.map((p) => p[0]),
    ys = displayExtent.map((p) => p[1])
  const xmin = Math.min(...xs),
    xmax = Math.max(...xs),
    ymin = Math.min(...ys),
    ymax = Math.max(...ys)
  const scale = Math.min((width - 32) / (xmax - xmin), (height - 46) / (ymax - ymin))
  if (scale <= 0) return
  const project = ([x, y]: XY): XY => [
    width / 2 + (x - (xmin + xmax) / 2) * scale,
    height / 2 - (y - (ymin + ymax) / 2) * scale,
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
  const labelX = Math.max(5, Math.min(width - labelWidth - 5, x - labelWidth / 2))
  const labelY = overview ? 16 : Math.max(16, Math.min(height - 6, y - 8))
  if (mine) {
    ctx.font = '11px sans-serif'
    const positions = data.samples
      .map(({ id, point }) => ({ id, point: project(point) }))
      .filter(({ point: [px, py] }) => ctx.isPointInPath(mine, px * sx, py * sy))
      .sort((a, b) => a.point[1] - b.point[1])
    const nextY = [18, 18]
    for (const {
      id,
      point: [px, py],
    } of positions) {
      const side = px < width / 2 ? 0 : 1
      const tx = side
        ? Math.min(width - 4, project([xmax, 0])[0] + ctx.measureText(id).width + 6)
        : Math.max(4, project([xmin, 0])[0] - ctx.measureText(id).width - 6)
      const ty = Math.max(nextY[side], py)
      nextY[side] = ty + 14
      ctx.beginPath()
      ctx.moveTo(px, py)
      ctx.lineTo(side ? tx - ctx.measureText(id).width - 2 : tx + ctx.measureText(id).width + 2, ty)
      ctx.lineWidth = 0.8
      ctx.strokeStyle = '#374658'
      ctx.stroke()
      ctx.beginPath()
      ctx.arc(px, py, 2.5, 0, Math.PI * 2)
      ctx.fillStyle = '#142d40'
      ctx.fill()
      ctx.textAlign = side ? 'right' : 'left'
      ctx.fillText(id, tx, ty + 4)
    }
    ctx.textAlign = 'left'
  }
  ctx.font = 'bold 12px sans-serif'
  ctx.lineWidth = 3
  ctx.strokeStyle = '#fff'
  ctx.strokeText(data.workface, labelX, labelY)
  ctx.fillStyle = '#801521'
  ctx.fillText(data.workface, labelX, labelY)
  ctx.fillStyle = '#344353'
  ctx.fillText('↑ 北', 8, 16)
}

export function RoofMapCanvas({ data, map }: { data: RoofMapsDto; map: RoofMapDto }) {
  const canvas = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    const element = canvas.current!
    const container = element.parentElement!
    const observer = new ResizeObserver(() => renderStaticAssessmentMap(element, container.clientWidth, data, map))
    observer.observe(container)
    return () => observer.disconnect()
  }, [data, map])
  return h(
    'figure',
    { style: { minWidth: 0, margin: 0 } },
    h('figcaption', { style: { textAlign: 'center', fontWeight: 600, marginBottom: 6 } }, map.title),
    h('canvas', {
      ref: canvas,
      'data-roof-map': map.kind,
      role: 'img',
      'aria-label': `${data.workface} · ${map.title}`,
      style: { display: 'block', width: '100%', aspectRatio: '5 / 4' },
    }),
    h(
      'ul',
      {
        style: {
          display: 'flex',
          flexWrap: 'wrap',
          gap: '3px 12px',
          padding: 0,
          margin: '6px 0 0',
          listStyle: 'none',
          fontSize: 12,
        },
      },
      [...map.levels, '未参与分级'].map((name, i) =>
        h(
          'li',
          { key: name },
          h('span', {
            style: {
              display: 'inline-block',
              width: 11,
              height: 11,
              marginRight: 4,
              border: '1px solid #657283',
              background: MAP_GRADE_COLORS[i] ?? neutral,
              verticalAlign: 'middle',
            },
          }),
          name,
        ),
      ),
    ),
  )
}
