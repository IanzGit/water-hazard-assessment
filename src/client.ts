import { createElement as h, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { businessResultMeta } from '@dsh-industry/analysis-runtime/contracts/task-result-event'
import { ROOF_MAPS_ROUTE, type XY, type RoofMapDto, type RoofMapsDto, type RoofMapsView } from './services/roof-water-warning/config.ts'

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

function drawRoofMap(canvas: HTMLCanvasElement, width: number, data: RoofMapsDto, map: RoofMapDto) {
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
  const boundary = overview ? data.mineBoundary : data.faceBoundary
  const xs = boundary.map(p => p[0]), ys = boundary.map(p => p[1])
  const xmin = Math.min(...xs), xmax = Math.max(...xs), ymin = Math.min(...ys), ymax = Math.max(...ys)
  const scale = Math.min((width - 32) / (xmax - xmin), (height - 46) / (ymax - ymin))
  if (scale <= 0) return
  const project = ([x, y]: XY): XY => [
    width / 2 + (x - (xmin + xmax) / 2) * scale,
    height / 2 - (y - (ymin + ymax) / 2) * scale,
  ]
  const mine = ringPath(data.mineBoundary, project)
  const face = ringPath(data.faceBoundary, project)
  const scope = overview ? mine : face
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
  const zones = mapColors.map(() => new Path2D())
  const { origin, step, columns } = map.grid
  for (const [index, level] of map.grades.entries()) {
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
  ctx.font = 'bold 12px sans-serif'
  ctx.lineJoin = 'round'
  ctx.lineWidth = 4
  ctx.strokeStyle = '#fff'
  ctx.stroke(face)
  ctx.lineWidth = 1.8
  ctx.strokeStyle = '#8f1221'
  ctx.stroke(face)
  // 标注放在裁剪区域外绘制，避免井田边缘的孔号被切断。
  const [x, y] = project(data.faceBoundary[0])
  const labelX = Math.max(5, Math.min(width - ctx.measureText(data.workface).width - 5, x + 4))
  const labelY = overview ? 16 : Math.max(16, Math.min(height - 6, y - 8))
  if (overview) {
    ctx.font = '11px sans-serif'
    const positions = data.samples.map(({ id, point }) => ({ id, point: project(point) }))
      .filter(({ point: [px, py] }) => ctx.isPointInPath(mine, px * sx, py * sy))
      .sort((a, b) => a.point[1] - b.point[1])
    const nextY = [18, 18]
    for (const { id, point: [px, py] } of positions) {
      const side = px < width / 2 ? 0 : 1
      const tx = side ? Math.min(width - 4, project([xmax, 0])[0] + ctx.measureText(id).width + 6)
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

function RoofMapCanvas({ data, map }: { data: RoofMapsDto; map: RoofMapDto }) {
  const canvas = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    const element = canvas.current!
    const container = element.parentElement!
    const observer = new ResizeObserver(() => drawRoofMap(element, container.clientWidth, data, map))
    observer.observe(container)
    return () => observer.disconnect()
  }, [data, map])
  return h('figure', { style: { minWidth: 0, margin: 0 } },
    h('figcaption', { style: { textAlign: 'center', fontWeight: 600, marginBottom: 6 } }, map.title),
    h('canvas', { ref: canvas, 'data-roof-map': map.kind, role: 'img',
      'aria-label': `${data.workface} · ${map.title}`, style: { display: 'block', width: '100%', aspectRatio: '5 / 4' } }),
    h('ul', {
      style: { display: 'flex', flexWrap: 'wrap', gap: '3px 12px', padding: 0, margin: '6px 0 0', listStyle: 'none', fontSize: 12 },
    }, [...map.levels, '未参与分级'].map((name, i) => h('li', { key: name },
      h('span', { style: {
        display: 'inline-block', width: 11, height: 11, marginRight: 4, border: '1px solid #657283',
        background: mapColors[i] ?? neutral, verticalAlign: 'middle',
      } }), name,
    ))),
  )
}

function RoofMapGrid({ data }: { data: RoofMapsDto }) {
  return h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 280px), 1fr))', gap: 16 } },
    data.maps.map(map => h(RoofMapCanvas, { key: map.kind, data, map })))
}

export function buildRoofMapsUrl(session: string, id: string) {
  return `${ROOF_MAPS_ROUTE}/${encodeURIComponent(id)}?session=${encodeURIComponent(session)}`
}

export function RoofMaps({ session, roofMaps }: RoofMapsView) {
  const [data, setData] = useState<RoofMapsDto>()
  useEffect(() => {
    setData(undefined)
    const controller = new AbortController()
    void (async () => {
      try {
        const response = await fetch(buildRoofMapsUrl(session, roofMaps), {
          credentials: 'same-origin', cache: 'no-store', signal: controller.signal,
        })
        if (response.ok) {
          const value: RoofMapsDto = await response.json()
          if (!controller.signal.aborted && value.version === 3) setData(value)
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
