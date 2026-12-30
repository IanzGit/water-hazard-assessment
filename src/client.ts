import { createElement as h, useEffect, useState, useSyncExternalStore } from 'react'
import { businessResultMeta } from '@dsh-industry/analysis-runtime/contracts/task-result-event'
import { ROOF_MAPS_ROUTE, ROOF_MAPS_VERSION, type RoofMapsDto, type RoofMapsView } from './contracts.ts'

import { WaterIcon, RoofMapCanvas } from './client/visuals.tsx'
import { styles } from './client/styles.ts'
import { WaterHazardWorkspace } from './client/workspace.tsx'

export type DeliveredView = { seq: number; value: RoofMapsView }

function RoofMapGrid({ data }: { data: RoofMapsDto }) {
  return h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 280px), 1fr))', gap: 16 } },
    data.maps.map(map => h(RoofMapCanvas, { key: map.kind, data, map })))
}

export function buildRoofMapsUrl(session: string, id: string) {
  return `${ROOF_MAPS_ROUTE}/${encodeURIComponent(id)}?session=${encodeURIComponent(session)}`
}

export function RoofMaps({ session, roofMaps }: RoofMapsView) {
  const [maps, setMaps] = useState<RoofMapsDto>()
  useEffect(() => {
    setMaps(undefined)
    const controller = new AbortController()
    void (async () => {
      try {
        const response = await fetch(buildRoofMapsUrl(session, roofMaps), {
          credentials: 'same-origin', cache: 'no-store', signal: controller.signal,
        })
        if (response.ok) {
          const mapDelivery: RoofMapsDto = await response.json()
          if (!controller.signal.aborted && mapDelivery.version === ROOF_MAPS_VERSION) setMaps(mapDelivery)
        }
      } catch {
        // 图件仅在当次交付，业务结果由工具单独返回。
      }
    })()
    return () => controller.abort()
  }, [session, roofMaps])

  if (!maps) return null
  const title = `${maps.workface} 顶板水害静态分区试算`
  return h('section', { className: 'wh chatMaps', 'aria-label': title, style: { marginTop: 12, overflowWrap: 'anywhere' } },
    h('style', null, styles),
    h('h4', null, title),
    h(RoofMapGrid, { data: maps }),
  )
}

export function deliveredView(event: any): RoofMapsView | undefined {
  const value = (businessResultMeta(event) as { coalWaterHazard?: Partial<RoofMapsView> } | undefined)?.coalWaterHazard
  return typeof value?.session === 'string' && typeof value.roofMaps === 'string'
    ? {
      session: value.session, // 图件归属的根会话，过滤其他会话的事件。
      roofMaps: value.roofMaps, // 领取本次聊天图件的票据。
    }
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
const CHAT_MAP_EVENT_KIND = 'coalWaterHazardResults'
const WORKSPACE_PANEL_ID = 'coal-water-hazard-workspace'

function ChatRoofMaps(props: any) {
  const source = props.turn.data.source(CHAT_MAP_EVENT_KIND)
  const delivered =
    useSyncExternalStore<DeliveredView[] | undefined>(source.subscribe, source.getSnapshot, source.getSnapshot) ?? []
  return h('div', { className: 'coal-water-hazard' }, visibleViews(props.sessionId, delivered, props.seq).map(value =>
    h(RoofMaps, { key: value.roofMaps, ...value }),
  ))
}
export function apply(ctx: any) {
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist', id: WORKSPACE_PANEL_ID, label: '水害研判', order: 36,
  }, (props: { size?: number }) => h(WaterIcon, { size: props?.size ?? 18 })))
  ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: WORKSPACE_PANEL_ID },
    () => h(WaterHazardWorkspace, { sessions: ctx.sessions }),
  ))
  ctx.uiConversation.events.register({
    kind: CHAT_MAP_EVENT_KIND,
    match: (event: any) =>
      deliveredView(event) ? { id: String(event.data.turn), role: 'start' } : null,
    start: (_: any, match: any) => ({
      turn: match.event.data.turn,
      items: [{ seq: match.event.seq, value: deliveredView(match.event) }],
    }),
    update: (context: any, match: any) => {
      const deliveredMaps = deliveredView(match.event)
      if (!deliveredMaps) return context.state
      return {
        turn: context.state.turn,
        items: [
          ...context.state.items.filter((item: DeliveredView) => item.value.roofMaps !== deliveredMaps.roofMaps),
          { seq: match.event.seq, value: deliveredMaps },
        ],
      }
    },
    buildLocationData: (context: any, scope: string, previous: any) =>
      scope === 'turn'
        ? previous?.value === context.state.items
          ? previous
          : { kind: 'turn', turn: context.state.turn, key: CHAT_MAP_EVENT_KIND, value: context.state.items }
        : null,
  })
  ctx.slots.inject('conversation.chat.turnTail', () =>
    ctx.slots.register(
      { name: 'conversation.chat.turnTail', id: '@coal/water-hazard-assessment', order: 95 },
      ChatRoofMaps,
    ),
  )
}
