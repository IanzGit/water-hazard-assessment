import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { resourceAccess } from '@dsh-industry/analysis-runtime'
import {
  ROOF_MAPS_ROUTE, WORKSPACE_ROUTE, ASSESSMENT_TOOL_NAME, MONITORING_TOOL_NAME, GEOLOGY_TOOL_NAME,
  type RoofMapsDto, type WorkspaceTaskReceipt, type WorkspaceSnapshot,
} from './contracts.ts'
import { loadMineDataContext, loadMineOverview, loadStaticDataTable, type RoofWarningSettings } from './services/roof-water-warning/mine-data.ts'

const ROOF_MAP_TICKET_TTL_MS = 60_000
const WORKSPACE_SNAPSHOT_TTL_MS = 30 * 60_000

type ResourceAccess = { authorize(req: IncomingMessage, session: string): Promise<unknown> }
type WorkspaceBinding = Owner & { tools: readonly string[] }
type WorkspaceRuntime = {
  binding(session: string): Promise<WorkspaceBinding>
  authorize(session: string, kind: 'tool', toolName: string): Promise<unknown>
}

export type Owner = {
  appId: string
  userId: string
  sessionId: string
}

export function createRoofMapsStore() {
  const items = new Map<string, { owner: Owner; data: RoofMapsDto; timeout: NodeJS.Timeout; expiresAt: number }>()

  function publish({ appId, userId, sessionId }: Owner, data: RoofMapsDto): string {
    const id = randomUUID()
    // 浏览器未连接或调用结果未发出时，释放等待交付的数据。
    const timeout = setTimeout(() => items.delete(id), ROOF_MAP_TICKET_TTL_MS).unref()
    items.set(id, { owner: { appId, userId, sessionId }, data, timeout, expiresAt: Date.now() + ROOF_MAP_TICKET_TTL_MS })
    return id
  }

  function take(owner: Owner, id: string): RoofMapsDto | undefined {
    const pendingMap = items.get(id)
    if (!pendingMap || pendingMap.expiresAt <= Date.now() || !hasSameOwner(pendingMap.owner, owner)) {
      return undefined
    }
    items.delete(id)
    clearTimeout(pendingMap.timeout)
    return pendingMap.data
  }

  return { publish, take }
}

export type RoofMapsStore = ReturnType<typeof createRoofMapsStore>

export function roofMapsHandler(
  access: ResourceAccess,
  runtime: { binding(session: string): Promise<Owner> },
  appId: string,
  pending: RoofMapsStore,
) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const { url, owner } = await authorizeResourceRequest(req, ROOF_MAPS_ROUTE, access, runtime, appId)
      const id = url.pathname.slice(ROOF_MAPS_ROUTE.length + 1)
      if (!id || id.includes('/')) throw new Error('资源请求无效')
      const data = pending.take(owner, id)
      if (!data) {
        throw new Error('图件已领取或不可用')
      }
      sendJson(res, data)
    } catch {
      res.writeHead(404, { 'cache-control': 'no-store' }).end()
    }
  }
}


function hasSameOwner(first: Owner, second: Owner) {
  return first.appId === second.appId && first.userId === second.userId && first.sessionId === second.sessionId
}

async function authorizeResourceRequest<Binding extends Owner>(
  req: IncomingMessage, route: string, access: ResourceAccess,
  runtime: { binding(session: string): Promise<Binding> }, appId: string,
) {
  const url = new URL(req.url ?? '', 'http://water-hazard-assessment')
  const session = url.searchParams.get('session')
  if (req.method !== 'GET' || !session || url.searchParams.getAll('session').length !== 1 ||
      !url.pathname.startsWith(route + '/')) throw new Error('资源请求无效')
  await access.authorize(req, session)
  const owner = await runtime.binding(session)
  if (owner.appId !== appId || owner.sessionId !== session || !owner.userId) throw new Error('应用或会话不匹配')
  return { url, owner }
}

function sendJson(res: ServerResponse, content: unknown) {
  res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(content))
}

// 页面与聊天的图件使用不同的引用。容量按整个 Host 限制，过期必须重新执行。
export function createSnapshots(ttl = WORKSPACE_SNAPSHOT_TTL_MS) {
  const entries = new Map<string, { owner: Owner; data: WorkspaceSnapshot; expires: number; size: number; expirationTimer: NodeJS.Timeout }>()
  let used = 0
  const drop = (id: string) => {
    const item = entries.get(id)
    if (item) {
      clearTimeout(item.expirationTimer)
      used -= item.size
      entries.delete(id)
    }
  }
  return {
    publish(owner: Owner, run: string, data: WorkspaceSnapshot): WorkspaceTaskReceipt {
      const size = Buffer.byteLength(JSON.stringify(data))
      if (size > 32 * 1024 * 1024) throw Error('结果过大，请缩小查询范围')
      while (entries.size >= 128 || used + size > 96 * 1024 * 1024) drop(entries.keys().next().value!)
      const id = randomUUID()
      const { appId, userId, sessionId } = owner
      const expirationTimer = setTimeout(() => drop(id), ttl).unref()
      entries.set(id, { owner: { appId, userId, sessionId }, data, size, expires: Date.now() + ttl, expirationTimer })
      used += size
      return { session: sessionId, id, run, job: data.job }
    },
    get(owner: Owner, id: string) {
      const item = entries.get(id)
      if (!item || item.expires <= Date.now()) {
        drop(id)
        return
      }
      if (hasSameOwner(item.owner, owner))
        return item.data
    },
  }
}

export function workspaceHandler(
  access: ResourceAccess,
  runtime: WorkspaceRuntime,
  config: RoofWarningSettings,
  store: ReturnType<typeof createSnapshots>,
) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    const controller = new AbortController()
    res.once('close', () => controller.abort())
    try {
      const { url, owner } = await authorizeResourceRequest(req, WORKSPACE_ROUTE, access, runtime, config.appId)
      const params = url.searchParams
      const checkTool = async (toolName: string) => {
        if (!owner.tools.includes(toolName)) throw Error()
        await runtime.authorize(owner.sessionId, 'tool', toolName)
      }
      const path = url.pathname.slice(WORKSPACE_ROUTE.length + 1)
      if (path === 'catalog' || path === 'static') {
        await checkTool(ASSESSMENT_TOOL_NAME)
        const selectedWorkfaceCode = params.get('workface')
        const table = params.get('table')
        if (path === 'static' && !table) throw Error('资料类型无效')
        const mineContext = await loadMineDataContext(config, controller.signal)
        const content = path === 'catalog'
          ? await loadMineOverview(mineContext, selectedWorkfaceCode)
          : { rows: (await loadStaticDataTable(mineContext, table ?? '', selectedWorkfaceCode)).map(row => row.fields) }
        await checkTool(ASSESSMENT_TOOL_NAME)
        return sendJson(res, content)
      }
      const match = /^(results|monitoring)\/([a-f0-9-]{36})(\/maps)?$/.exec(path)
      if (!match) throw Error()
      const item = store.get(owner, match[2])
      if (!item) throw Error()
      if ('result' in item && match[1] === 'results') {
        await checkTool(ASSESSMENT_TOOL_NAME)
        if (item.result.monitoringSource) await checkTool(GEOLOGY_TOOL_NAME)
        if (match[3]) return sendJson(res, { maps: item.maps ?? null })
        return sendJson(res, { job: item.job, result: item.result, hasMaps: !!item.maps })
      }
      if (!('readings' in item) || match[1] !== 'monitoring' || match[3]) throw Error()
      await checkTool(MONITORING_TOOL_NAME)
      await checkTool(GEOLOGY_TOOL_NAME)
      const offset = Number(params.get('offset') ?? 0)
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > item.readings.length) throw Error()
      return sendJson(res, { ...item, total: item.readings.length, readings: item.readings.slice(offset, offset + 2000) })
    } catch {
      res.writeHead(404, { 'cache-control': 'no-store' }).end()
    }
  }
}

export const name = 'coal-water-hazard-assessment'
export const inject = ['webServer', 'shellRuntime']

export function apply(ctx: any, config: RoofWarningSettings) {
  const roofMaps = createRoofMapsStore()
  const snapshots = createSnapshots()
  const access = resourceAccess(ctx)
  ctx.provide('coalWaterHazard', { roofMaps, snapshots })
  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix', path: WORKSPACE_ROUTE, handler: workspaceHandler(access, ctx.shellRuntime, config, snapshots),
  }))
  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix', path: ROOF_MAPS_ROUTE, handler: roofMapsHandler(access, ctx.shellRuntime, config.appId, roofMaps),
  }))
}
