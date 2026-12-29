import { createElement as h, useEffect, useState, useSyncExternalStore } from 'react'
import { businessResultMeta } from '@dsh-industry/analysis-runtime/contracts/task-result-event'
import { ROOF_MAPS_ROUTE, type RoofMapsDto, type RoofMapsView } from './services/roof-water-warning/config.ts'

import { RoofMapCanvas } from './client/maps.ts'
import { registerWorkspace } from './client/workspace.tsx'

export type DeliveredView = { seq: number; value: RoofMapsView }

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

export const inject = ['slots', 'uiConversation', 'sessions']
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
  registerWorkspace(ctx)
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
