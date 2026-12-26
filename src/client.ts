import { createElement as h, useEffect, useMemo, useRef, useState, useSyncExternalStore, type PointerEvent } from 'react'
import { businessResultMeta } from '@dsh-industry/analysis-runtime/contracts/task-result-event'
import { ROOF_MAPS_ROUTE, type XY } from './services/roof-water-warning/config.ts'
import type { RoofMapCellDto, RoofMapDto, RoofMapsDto, RoofMapsView } from './services/roof-water-warning/index.ts'

// ============================================================
// 一、静态分区图绘制与交互
// ============================================================

const mapColors = ['#139B48', '#58BA48', '#F9DA49', '#F26722', '#ED1F24'] as const

export type DeliveredView = { seq: number; value: RoofMapsView }

function ringPath(points: XY[], project: (point: XY) => XY) {
  const path = new Path2D()
  if (points.length) {
    path.moveTo(...project(points[0]))
    for (const point of points.slice(1)) path.lineTo(...project(point))
    path.closePath()
  }
  return path
}

const neutral = '#e9edf1'

function drawRoofMap(canvas: HTMLCanvasElement, width: number, data: RoofMapsDto, map: RoofMapDto, zoom: number) {
  const ctx = canvas.getContext('2d')
  if (!ctx || width <= 30) return
  const height = Math.round(width * 0.8)
  const ratio = window.devicePixelRatio || 1
  canvas.style.height = height + 'px'
  canvas.width = Math.round(width * ratio)
  canvas.height = Math.round(height * ratio)
  const sx = canvas.width / width
  const sy = canvas.height / height
  ctx.setTransform(sx, 0, 0, sy, 0, 0)
  ctx.fillStyle = '#fff'
  ctx.fillRect(0, 0, width, height)

  const { xmin, ymin, xmax, ymax } = data.displayBounds
  const target = data.workfaces.filter(face => face.id === data.workface).flatMap(face => face.boundary)
  const center: XY = zoom > 1 && target.length ? [
    target.reduce((sum, [x]) => sum + x, 0) / target.length,
    target.reduce((sum, [, y]) => sum + y, 0) / target.length,
  ] : [(xmin + xmax) / 2, (ymin + ymax) / 2]
  const scale = zoom * Math.min((width - 24) / (xmax - xmin), (height - 24) / (ymax - ymin))
  const project = ([x, y]: XY): XY => [width / 2 + (x - center[0]) * scale, height / 2 - (y - center[1]) * scale]
  const unproject = (x: number, y: number): XY => [center[0] + (x - width / 2) / scale, center[1] - (y - height / 2) / scale]

  const mine = ringPath(data.mineBoundary, project)
  const scope = ringPath(map.calculationBoundary, project)
  const coverage = map.coverageBoundary && ringPath(map.coverageBoundary, project)
  ctx.fillStyle = neutral
  ctx.fill(mine)
  ctx.save()
  ctx.clip(mine)
  ctx.clip(scope)
  if (coverage) ctx.clip(coverage)
  const zones = mapColors.map(() => new Path2D())
  const { origin, step, columns } = map.grid
  for (const { index, level } of map.cells) {
    if (!level) continue
    const x = origin[0] + index % columns * step[0]
    const y = origin[1] + Math.floor(index / columns) * step[1]
    const [px, py] = project([x, y + step[1]])
    zones[level - 1].rect(px, py, step[0] * scale, step[1] * scale)
  }
  zones.forEach((path, i) => {
    ctx.fillStyle = mapColors[i]
    ctx.fill(path)
  })
  ctx.restore()
  ctx.strokeStyle = '#344353'
  ctx.lineWidth = 1.25
  ctx.stroke(mine)
  ctx.strokeStyle = '#647488'
  ctx.lineWidth = 0.75
  for (const face of data.workfaces) {
    if (face.id !== data.workface) ctx.stroke(ringPath(face.boundary, project))
  }

  ctx.textBaseline = 'middle'
  const label = (value: string, x: number, y: number, color: string) => {
    ctx.lineWidth = 3
    ctx.lineJoin = 'round'
    ctx.strokeStyle = '#fff'
    ctx.strokeText(value, x, y)
    ctx.fillStyle = color
    ctx.fillText(value, x, y)
  }
  for (const face of data.workfaces.filter(face => face.id === data.workface)) {
    const outline = ringPath(face.boundary, project)
    ctx.strokeStyle = '#fff'
    ctx.lineWidth = 3.5
    ctx.stroke(outline)
    ctx.strokeStyle = '#ad1627'
    ctx.lineWidth = 1.8
    ctx.stroke(outline)
    const [x, y] = project(face.boundary[0])
    ctx.font = 'bold 12px sans-serif'
    label(face.id, Math.max(4, Math.min(width - ctx.measureText(face.id).width - 4, x + 7)), Math.max(8, Math.min(height - 8, y - 9)), '#a61020')
  }
  ctx.font = '11px sans-serif'
  const samples = map.kind === 'richness' ? data.samples.filter(sample => sample.insideMine).map(sample => {
    const [x, y] = project([sample.x, sample.y])
    return { sample, x, y }
  }) : []
  for (const { sample, x, y } of samples) {
    if (x < 0 || x > width || y < 0 || y > height) continue
    ctx.beginPath()
    ctx.arc(x, y, 3.5, 0, Math.PI * 2)
    ctx.fillStyle = '#fff'
    ctx.fill()
    ctx.lineWidth = 1
    ctx.strokeStyle = '#18202a'
    ctx.stroke()
    label(sample.id, Math.min(width - ctx.measureText(sample.id).width - 3, x + 6), y - 5, '#18202a')
  }
  ctx.font = 'bold 12px sans-serif'
  ctx.fillStyle = '#344353'
  ctx.fillText('↑ 北', 8, 11)
  ctx.strokeStyle = '#344353'
  ctx.lineWidth = 1
  ctx.strokeRect(0.5, 0.5, width - 1, height - 1)
  return {
    samples, unproject,
    inMine: (x: number, y: number) => ctx.isPointInPath(mine, x * sx, y * sy),
    inScope: (x: number, y: number) => ctx.isPointInPath(scope, x * sx, y * sy),
    inCoverage: (x: number, y: number) => !coverage || ctx.isPointInPath(coverage, x * sx, y * sy),
  }
}

function display(value: number, digits = 2) {
  return value.toFixed(digits)
}

function cellDetails(cell: RoofMapCellDto, map: RoofMapDto, data: RoofMapsDto) {
  const text = [
    cell.level ? `分区：${map.levels[cell.level - 1]}` : cell.gap ?? '该位置未分级',
    `计算点　东 ${display(cell.at[0])}　北 ${display(cell.at[1])} m`,
  ]
  if (cell.q !== undefined) text.push(`单位涌水量 ${display(cell.q, 5)} ${data.richnessUnit}`.trim())
  if (cell.method) text.push(`富水性插值：${cell.method}`)
  if (cell.richnessLevel) text.push(`富水性 ${cell.richnessLevel}级 · 导水通道 ${cell.channelLevel}级`)
  if (cell.risk !== undefined) text.push(`危险性指数 ${display(cell.risk)}`)
  if (cell.progress !== undefined) text.push(`进尺 ${display(cell.progress)} m`)
  if (cell.thickness !== undefined) text.push(`局部煤厚 ${display(cell.thickness)} m`)
  if (cell.fracture) {
    const { empirical, ratio, control, required, protection } = cell.fracture
    text.push(
      `经验高度 ${display(empirical)} m · 裂采比高度 ${display(ratio)} m`,
      `控制高度 ${display(control)} m · 所需保护层 ${display(required)} m`,
      ...protection.flatMap((result, i) => [
        `${data.protectionObjects[i]}：${result.judgment}`,
        `剩余 ${display(result.remaining)} m · 余量 ${display(result.margin)} m`,
      ]),
    )
  }
  return text
}

function RoofMapCanvas({ data, map, zoom }: { data: RoofMapsDto; map: RoofMapDto; zoom: number }) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const drawing = useRef<ReturnType<typeof drawRoofMap>>(undefined)
  const [hover, setHover] = useState<{ x: number; y: number; text: string[] }>()
  const cells = useMemo(() => new Map(map.cells.map(cell => [cell.index, cell])), [map])

  useEffect(() => {
    const element = canvas.current!
    const container = element.parentElement!
    const redraw = () => {
      drawing.current = drawRoofMap(element, container.clientWidth, data, map, zoom)
      setHover(undefined)
    }
    const observer = new ResizeObserver(redraw)
    observer.observe(container)
    window.addEventListener('resize', redraw)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', redraw)
    }
  }, [data, map, zoom])

  const move = (event: PointerEvent<HTMLCanvasElement>) => {
    const view = drawing.current
    if (!view) return
    const rect = event.currentTarget.getBoundingClientRect()
    const x = (event.clientX - rect.left) * event.currentTarget.clientWidth / rect.width
    const y = (event.clientY - rect.top) * event.currentTarget.clientHeight / rect.height
    const nearest = view.samples.find(sample => Math.hypot(x - sample.x, y - sample.y) <= 6)
    if (nearest) {
      const { id, value, level, x: east, y: north } = nearest.sample
      setHover({ x, y, text: [`样点 ${id}`, `原始 q ${value} ${map.unit}`, `富水性 ${level}级`, `东 ${east}　北 ${north} m`] })
    } else if (!view.inMine(x, y)) {
      setHover(undefined)
    } else if (!view.inScope(x, y)) {
      setHover({ x, y, text: ['该位置未参与工作面计算'] })
    } else if (!view.inCoverage(x, y)) {
      setHover({ x, y, text: ['该位置超出煤厚资料覆盖范围'] })
    } else {
      const [east, north] = view.unproject(x, y)
      const { origin, step, columns, rows } = map.grid
      const i = Math.floor((east - origin[0]) / step[0])
      const j = Math.floor((north - origin[1]) / step[1])
      const cell = i >= 0 && i < columns && j >= 0 && j < rows ? cells.get(j * columns + i) : undefined
      setHover({ x, y, text: cell ? cellDetails(cell, map, data) : ['该位置无网格计算结果'] })
    }
  }

  return h('figure', { style: { minWidth: 0, margin: 0 } },
    h('figcaption', { style: { textAlign: 'center', fontWeight: 600, marginBottom: 6 } }, map.title),
    h('div', { style: { position: 'relative' } },
      h('canvas', {
        ref: canvas, 'data-roof-map': map.kind, role: 'img', 'aria-label': `${data.workface} · ${map.title}`,
        style: { display: 'block', width: '100%' }, onPointerMove: move, onPointerLeave: () => setHover(undefined),
      }),
      hover && h('div', {
        role: 'tooltip',
        style: {
          position: 'absolute', pointerEvents: 'none', zIndex: 1, top: hover.y + 9,
          left: Math.min(hover.x + 9, Math.max(0, (canvas.current?.clientWidth ?? 0) - 240)),
          maxWidth: 'min(240px, 100%)', padding: '6px 8px', background: '#fff', color: '#111',
          border: '1px solid #647488', borderRadius: 4, fontSize: 12, lineHeight: 1.5,
        },
      }, hover.text.map((text, i) => h('div', { key: i }, text))),
    ),
    h('ul', {
      style: { display: 'flex', flexWrap: 'wrap', gap: '3px 12px', padding: 0, margin: '6px 0 0', listStyle: 'none', fontSize: 12 },
    }, [...map.levels, '未参与分级'].map((name, i) => h('li', { key: name, title: map.criteria[i] },
      h('span', { style: {
        display: 'inline-block', width: 11, height: 11, marginRight: 4, border: '1px solid #657283',
        background: mapColors[i] ?? neutral, verticalAlign: 'middle',
      } }), name,
    ))),
  )
}

function RoofMapGrid({ data }: { data: RoofMapsDto }) {
  const [zoom, setZoom] = useState(1)
  return h('div', null,
    h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 8 } },
      h('button', { type: 'button', onClick: () => setZoom(Math.min(8, zoom * 2)), disabled: zoom >= 8 }, '放大'),
      h('button', { type: 'button', onClick: () => setZoom(Math.max(1, zoom / 2)), disabled: zoom <= 1 }, '缩小'),
      h('button', { type: 'button', onClick: () => setZoom(1), disabled: zoom === 1 }, '全矿'),
    ),
    h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 280px), 1fr))', gap: 16 } },
      data.maps.map(map => h(RoofMapCanvas, { key: map.kind, data, map, zoom })),
    ),
  )
}

export function buildRoofMapsUrl(session: string, id: string) {
  return `${ROOF_MAPS_ROUTE}/${encodeURIComponent(id)}?session=${encodeURIComponent(session)}`
}

export function RoofMaps({ session, roofMaps }: RoofMapsView) {
  const [data, setData] = useState<RoofMapsDto>()
  useEffect(() => {
    const controller = new AbortController()
    void (async () => {
      try {
        const response = await fetch(buildRoofMapsUrl(session, roofMaps), {
          credentials: 'same-origin', cache: 'no-store', signal: controller.signal,
        })
        if (response.ok) {
          const value: RoofMapsDto = await response.json()
          if (!controller.signal.aborted && value.version === 2) setData(value)
        }
      } catch {
        // 图件仅在当次交付，业务结果由工具单独返回。
      }
    })()
    return () => controller.abort()
  }, [session, roofMaps])

  if (!data) return null
  const title = `${data.workface} 顶板水害静态分区试算`
  return h('section', { 'aria-label': title, style: { marginTop: 12, overflowWrap: 'anywhere' } },
    h('h4', null, title),
    h(RoofMapGrid, { data }),
  )
}

export function deliveredView(event: any): RoofMapsView | undefined {
  const value = (businessResultMeta(event) as { coalWaterHazard?: Partial<RoofMapsView> } | undefined)?.coalWaterHazard
  return typeof value?.session === 'string' && typeof value.roofMaps === 'string'
    ? { session: value.session, roofMaps: value.roofMaps }
    : undefined
}

export function visibleViews(session: string, delivered: DeliveredView[], seq: number) {
  const views = new Map<string, RoofMapsView>()
  for (const value of delivered.filter(item => item.seq <= seq).map(item => item.value)) {
    if (value.session === session) views.set(value.roofMaps, value)
  }
  return [...views.values()]
}

// ============================================================
// 二、DSH 会话图件展示
// ============================================================

export const inject = ['slots', 'uiConversation']
const key = 'coalWaterHazardResults'

function Tail(props: any) {
  const source = props.turn.data.source(key)
  const delivered =
    useSyncExternalStore<DeliveredView[] | undefined>(source.subscribe, source.getSnapshot, source.getSnapshot) ?? []
  return h('div', { className: 'coal-water-hazard' }, visibleViews(props.sessionId, delivered, props.seq).map(value =>
    h(RoofMaps, { key: value.roofMaps, ...value }),
  ))
}
export function apply(ctx: any) {
  ctx.uiConversation.events.register({
    kind: key,
    match: (event: any) =>
      deliveredView(event) ? { id: String(event.data.turn), role: 'start' } : null,
    start: (_: any, match: any) => ({
      turn: match.event.data.turn,
      items: [{ seq: match.event.seq, value: deliveredView(match.event) }],
    }),
    update: (context: any, match: any) => ({
      turn: context.state.turn,
      items: [
        ...context.state.items.filter(
          (item: any) => item.value.roofMaps !== deliveredView(match.event)!.roofMaps,
        ),
        { seq: match.event.seq, value: deliveredView(match.event) },
      ],
    }),
    buildLocationData: (context: any, scope: string, previous: any) =>
      scope === 'turn'
        ? previous?.value === context.state.items
          ? previous
          : { kind: 'turn', turn: context.state.turn, key, value: context.state.items }
        : null,
  })
  ctx.slots.inject('conversation.chat.turnTail', () =>
    ctx.slots.register(
      { name: 'conversation.chat.turnTail', id: '@coal/water-hazard-assessment', order: 95 },
      Tail,
    ),
  )
}
