import { createElement as h, useSyncExternalStore } from 'react'
import { RoofMaps, deliveredView, visibleViews, type DeliveredView } from './services/roof-water-warning/visualization.ts'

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
