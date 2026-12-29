import React, { useState } from 'react'
import type { Catalog, Row, Station } from '../services/workspace/contracts.ts'
import type { XY } from '../services/roof-water-warning/config.ts'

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
export function Rows({ rows }: { rows: Row[] }) {
  const [page, set] = useState(0)
  const cols = Object.keys(rows[0] ?? {})
  const start = page * 25
  if (!rows.length) return <p className="muted">此范围暂无记录</p>
  return (
    <>
      <div className="scroll">
        <table>
          <thead>
            <tr>
              {cols.map((c) => (
                <th key={c}>{c}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.slice(start, start + 25).map((row, i) => (
              <tr key={i}>
                {cols.map((c) => (
                  <td key={c}>{row[c] || '—'}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="row pages">
        <span>共 {rows.length} 条</span>
        {rows.length > 25 && (
          <>
            <button disabled={!page} onClick={() => set(page - 1)}>
              上一页
            </button>
            <span>
              {page + 1} / {Math.ceil(rows.length / 25)}
            </span>
            <button disabled={start + 25 >= rows.length} onClick={() => set(page + 1)}>
              下一页
            </button>
          </>
        )}
      </div>
    </>
  )
}
type Sample = { t: number; v: number | null }
export function Trend({ samples, unit, mini = false }: { samples: Sample[]; unit: string; mini?: boolean }) {
  const valid = samples.filter((p) => p.v !== null && Number.isFinite(p.v))
  if (!valid.length) return <p className="muted">暂无有效读数</p>
  const min = valid.reduce((v, p) => Math.min(v, p.v!), Infinity),
    max = valid.reduce((v, p) => Math.max(v, p.v!), -Infinity)
  const left = samples[0].t,
    right = samples.at(-1)!.t
  const stamp = (t: number) => new Date(t + 28800000).toISOString().slice(5, 16).replace('T', ' ')
  const x = (p: Sample) => (left === right ? 220 : 8 + ((p.t - left) * 424) / (right - left))
  const y = (p: Sample) => (min === max ? 64 : 116 - ((p.v! - min) * 104) / (max - min))
  // 每个像素区间保留极值，明细仍按原始记录显示。
  const lines: string[] = []
  let path = '',
    dots: Sample[] = []
  function finish() {
    if (path) lines.push(path)
    path = ''
  }
  for (let i = 0; i < samples.length; ) {
    const p = samples[i++]
    if (p.v === null) {
      finish()
      continue
    }
    let low = p,
      high = p
    while (i < samples.length && samples[i].v !== null && Math.floor(x(samples[i])) === Math.floor(x(p))) {
      const q = samples[i++]
      if (q.v! < low.v!) low = q
      if (q.v! > high.v!) high = q
    }
    for (const q of low === high ? [low] : [low, high].sort((a, b) => a.t - b.t)) {
      path += (path ? 'L' : 'M') + x(q) + ' ' + y(q)
      if (samples.length < 50 || valid.length === 1) dots.push(q)
    }
  }
  finish()
  return (
    <div className="trend">
      <svg
        viewBox="0 0 440 126"
        preserveAspectRatio="none"
        aria-label={'数据范围 ' + min + ' 至 ' + max + ' ' + unit}
      >
        {[12, 47, 81, 116].map((y) => (
          <path key={y} d={'M8 ' + y + 'H432'} stroke="#e5edf4" strokeDasharray="4 4" />
        ))}
        {lines.map((d, i) => (
          <path
            key={i}
            d={d}
            fill="none"
            stroke="#1874bf"
            strokeWidth={mini ? 3.2 : 1.8}
            vectorEffect="non-scaling-stroke"
          />
        ))}
        {dots.map((q, i) => (
          <circle key={i} cx={x(q)} cy={y(q)} r={mini ? 4 : 2.5} fill="#1874bf" />
        ))}
      </svg>
      {!mini && (
        <div className="times">
          <span>{stamp(left)}</span>
          <span>{stamp(right)}</span>
        </div>
      )}
      <small>
        {mini ? '煤厚范围' : '有效值范围'}　{+min.toFixed(6)} – {+max.toFixed(6)} {unit}
      </small>
    </div>
  )
}

export function MineMap({
  catalog: c,
  select,
  open,
}: {
  catalog: Catalog
  select: (face: string) => void
  open: (points: Station[]) => void
}) {
  const [layers, setLayers] = useState({ faces: true, areas: true, holes: true, stations: true })
  const [view, setView] = useState({ scale: 1, x: 0, y: 0 })
  const drag = React.useRef<{ x: number; y: number; dx: number; dy: number } | null>(null)
  const moved = React.useRef(false)
  const coords = c.mine.length ? c.mine : Object.values(c.faces).flat()
  if (!coords.length) return <section className="panel">暂无可用边界数据</section>
  function bounds(points: XY[]) {
    const xs = points.map((p) => p[0]),
      ys = points.map((p) => p[1])
    return [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)]
  }
  const [xmin, xmax, ymin, ymax] = bounds(coords)
  const factor = Math.min(540 / (xmax - xmin), 530 / (ymax - ymin))
  const project = ([x, y]: XY) => [(x - (xmax + xmin) / 2) * factor, ((ymax + ymin) / 2 - y) * factor]
  const points = (ring: XY[]) => ring.map((p) => project(p).join(',')).join(' ')
  const zoom = (by: number) => setView((v) => ({ ...v, scale: Math.min(40, Math.max(1, v.scale * by)) }))
  const face = c.faces[c.current]
  function locate() {
    const [a, b, d, e] = bounds(face)
    const [x, y] = project([(a + b) / 2, (d + e) / 2])
    setView({ x, y, scale: Math.min(30, 410 / (Math.max(b - a, e - d) * factor)) })
  }
  const groups = new Map<string, Station[]>()
  for (const p of c.stations)
    if (p.xy) {
      const key = p.xy.join()
      groups.set(key, [...(groups.get(key) ?? []), p])
    }
  const k = view.scale
  // 不同坐标在小比例尺下也可能互相遮挡。点击时把与标记相交的点一起列出。
  function nearby(key: string) {
    const [x, y] = project(groups.get(key)![0].xy!)
    return c.stations.filter((p) => {
      if (!p.xy) return false
      const [px, py] = project(p.xy)
      return Math.hypot(x - px, y - py) * k <= 12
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
        <button className="link" disabled={!face} onClick={locate}>
          <Icon name="target" />
          定位工作面
        </button>
      </div>
      <div className="viewport">
        <svg
          className="geo"
          viewBox={[view.x - 310 / k, view.y - 310 / k, 620 / k, 620 / k].join(' ')}
          onPointerDown={(e) => {
            const p = e.currentTarget
            drag.current = { x: e.clientX, y: e.clientY, dx: view.x, dy: view.y }
            moved.current = false
            p.setPointerCapture(e.pointerId)
          }}
          onPointerMove={(e) => {
            const d = drag.current
            if (!d) return
            const r = e.currentTarget.getBoundingClientRect(),
              ratio = 620 / Math.min(r.width, r.height) / k
            if (Math.hypot(e.clientX - d.x, e.clientY - d.y) > 4) {
              moved.current = true
              setView({ scale: k, x: d.dx - (e.clientX - d.x) * ratio, y: d.dy - (e.clientY - d.y) * ratio })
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
                if (key && groups.has(key)) open(nearby(key))
              }
            }
            drag.current = null
          }}
        >
          <polygon
            points={points(c.mine)}
            fill="#deeee9"
            fillOpacity=".68"
            stroke="#447e79"
            strokeWidth={1.8 / k}
          />
          {layers.faces &&
            Object.entries(c.faces).map(([id, ring]) =>
              c.unverified.includes(id) ? (
                <polyline
                  key={id}
                  data-face={id}
                  points={points(ring)}
                  stroke={id === c.current ? '#a65410' : '#a88d61'}
                  strokeDasharray={4 / k}
                  fill="none"
                  strokeWidth={1.5 / k}
                >
                  <title>{id} · 边界待核实</title>
                </polyline>
              ) : (
                <polygon
                  key={id}
                  data-face={id}
                  points={points(ring)}
                  fill={id === c.current ? '#2879cc' : '#f9fcff'}
                  stroke="#6591b5"
                  strokeWidth={1.1 / k}
                >
                  <title>{id}</title>
                </polygon>
              ),
            )}
          {layers.areas &&
            Object.entries(c.areas).map(([id, ring]) => (
              <polygon
                key={id}
                points={points(ring)}
                fill="#47bce1"
                fillOpacity=".65"
                stroke="#169dcb"
                strokeWidth={1 / k}
                pointerEvents="none"
              >
                <title>{id}</title>
              </polygon>
            ))}
          {layers.holes &&
            c.holes.map(({ name, xy }, i) => (
              <circle
                key={i}
                cx={project(xy)[0]}
                cy={project(xy)[1]}
                r={3.5 / k}
                fill="#99703c"
                stroke="white"
                strokeWidth={1 / k}
              >
                <title>{name}</title>
              </circle>
            ))}
          {layers.stations &&
            [...groups].map(([key, g]) => (
              <circle
                key={key}
                data-point={key}
                cx={project(g[0].xy!)[0]}
                cy={project(g[0].xy!)[1]}
                r={6 / k}
                stroke="#fff"
                strokeWidth={2 / k}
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
          {c.current} ·{' '}
          {c.unverified.includes(c.current)
            ? '边界待核实'
            : c.registered.includes(c.current)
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
