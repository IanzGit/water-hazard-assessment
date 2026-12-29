import { workspaceRoute } from './services/workspace/contracts.ts'
import { createSnapshots, workspaceHandler } from './services/workspace/resources.ts'
import type { RoofWarningSettings } from './services/roof-water-warning/index.ts'
import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { resourceAccess } from '@dsh-industry/analysis-runtime'
import { ROOF_MAPS_ROUTE } from './services/roof-water-warning/config.ts'
import type { RoofMapsDto } from './services/roof-water-warning/config.ts'

export type Owner = {
  appId: string
  userId: string
  sessionId: string
}

export function createRoofMapsStore() {
  const items = new Map<string, { owner: Owner; data: RoofMapsDto; timeout: NodeJS.Timeout }>()

  function publish({ appId, userId, sessionId }: Owner, data: RoofMapsDto): string {
    const id = randomUUID()
    // 浏览器未连接或调用结果未发出时，释放等待交付的数据。
    const timeout = setTimeout(() => items.delete(id), 60_000).unref()
    items.set(id, { owner: { appId, userId, sessionId }, data, timeout })
    return id
  }

  function take(owner: Owner, id: string): RoofMapsDto | undefined {
    const item = items.get(id)
    if (!item || item.owner.appId !== owner.appId || item.owner.userId !== owner.userId ||
        item.owner.sessionId !== owner.sessionId) {
      return undefined
    }
    items.delete(id)
    clearTimeout(item.timeout)
    return item.data
  }

  return { publish, take }
}

export type RoofMapsStore = ReturnType<typeof createRoofMapsStore>

export function roofMapsHandler(
  access: { authorize(req: IncomingMessage, session: string): Promise<unknown> },
  runtime: { binding(session: string): Promise<Owner> },
  appId: string,
  pending: RoofMapsStore,
) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const url = new URL(req.url ?? '', 'http://water-hazard-assessment')
      const session = url.searchParams.get('session')
      const id = url.pathname.startsWith(`${ROOF_MAPS_ROUTE}/`) && url.pathname.slice(ROOF_MAPS_ROUTE.length + 1)
      if (req.method !== 'GET' || !session || !id || id.includes('/')) {
        throw new Error('资源请求无效')
      }
      await access.authorize(req, session)
      const binding = await runtime.binding(session)
      if (binding.appId !== appId || binding.sessionId !== session) {
        throw new Error('应用或会话不匹配')
      }
      const data = pending.take(binding, id)
      if (!data) {
        throw new Error('图件已领取或不可用')
      }
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      })
      res.end(JSON.stringify(data))
    } catch {
      res.writeHead(404, { 'cache-control': 'no-store' }).end()
    }
  }
}

export const name = 'coal-water-hazard-assessment'
export const inject = ['webServer', 'shellRuntime']
export function apply(ctx: any, config: RoofWarningSettings) {
  const pending = createRoofMapsStore()
  const snapshots = createSnapshots()
  ctx.provide('coalWaterHazard', { roofMaps: pending, snapshots })
  const workspace = workspaceHandler(resourceAccess(ctx), ctx.shellRuntime, config, snapshots)
  ctx.effect(() => ctx.webServer.register({ kind: 'prefix', path: workspaceRoute, handler: workspace }))
  const handler = roofMapsHandler(resourceAccess(ctx), ctx.shellRuntime, config.appId, pending)
  ctx.effect(() => ctx.webServer.register({ kind: 'prefix', path: ROOF_MAPS_ROUTE, handler }))
}
