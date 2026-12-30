import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { resourceAccess } from '@dsh-industry/analysis-runtime'
import {
  ROOF_MAPS_ROUTE, WORKSPACE_ROUTE, ASSESSMENT_TOOL_NAME, MONITORING_TOOL_NAME, GEOLOGY_TOOL_NAME,
  type AssessmentPageSnapshot, type RoofMapsDto, type WorkspaceTaskReceipt, type WorkspaceSnapshot,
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
    return id // 根会话聊天图件的一次性领取票据。
  }

  function take(owner: Owner, id: string): RoofMapsDto | undefined {
    const pendingMap = items.get(id)
    if (!pendingMap || pendingMap.expiresAt <= Date.now() || !hasSameOwner(pendingMap.owner, owner)) {
      return undefined // 票据过期、已领取或归属不符时，路由返回缺少图件。
    }
    items.delete(id)
    clearTimeout(pendingMap.timeout)
    return pendingMap.data // 已通过归属检查的独立图件，领取后即移除票据。
  }

  return {
    publish, // 保存聊天图件并返回短时效的领取票据。
    take, // 校验归属后一次性领取图件。
  }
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
  return {
    url, // 已校验路由与根会话参数的请求 URL。
    owner, // 通过运行时绑定核实的应用、用户与根会话。
  }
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
      return {
        session: sessionId, // 快照归属的根会话。
        id, // 页面读取快照的唯一标识。
        run, // 执行该任务的轮次，供页面核对 DSH 事件。
        job: data.job, // 本次执行的请求参数，供工作台匹配结果。
      }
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
          : { rows: await loadStaticDataTable(mineContext, table ?? '', selectedWorkfaceCode) }
        await checkTool(ASSESSMENT_TOOL_NAME)
        // catalog 返回矿井概览，static 返回可按原始列名读取的资料行。
        return sendJson(res, content)
      }
      const match = /^(results|monitoring)\/([a-f0-9-]{36})(\/maps)?$/.exec(path)
      if (!match) throw Error()
      const item = store.get(owner, match[2])
      if (!item) throw Error()
      if ('assessment' in item && match[1] === 'results') {
        await checkTool(ASSESSMENT_TOOL_NAME)
        if (item.assessment.sources.monitoringSources) await checkTool(GEOLOGY_TOOL_NAME)
        // /maps 只交付快照中的独立图件，供工作台绘制和导出。
        if (match[3]) return sendJson(res, { maps: item.maps })
        const { sources, ...assessment } = item.assessment
        return sendJson(res, {
          job: item.job, // 已授权快照对应的研判请求。
          session: item.session, // 归属根会话，页面据此校验回执。
          assessment: {
            ...assessment, // 同一次研判的业务结果。
            sources: {
              configurationRevision: sources.configurationRevision, // 报告展示的矿井配置版本。
              rulesRevision: sources.rulesRevision ?? null,
              spatialFileNames: sources.spatialFiles.map(({ file }) => file.split(/[\\/]/).pop() ?? file),
              monitoringSystem: sources.monitoringSources?.system ?? null,
              hasMonitoringRequests: sources.hasMonitoringRequests, // 报告标注是否发起过监测请求。
            },
          },
          hasMaps: item.maps !== null, // 页面据此决定是否读取独立图件。
        } satisfies Omit<AssessmentPageSnapshot, 'maps'> & { hasMaps: boolean })
      }
      if (!('readings' in item) || match[1] !== 'monitoring' || match[3]) throw Error()
      await checkTool(MONITORING_TOOL_NAME)
      await checkTool(GEOLOGY_TOOL_NAME)
      const offset = Number(params.get('offset') ?? 0)
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > item.readings.length) throw Error()
      return sendJson(res, {
        job: item.job, // 整个快照对应的监测请求，跨页核对时使用。
        fetchedAt: item.fetchedAt, // 原查询执行时间，所有页共用。
        ...('unit' in item ? { unit: item.unit } : {}), // 仅单点历史交付快照级单位。
        total: item.readings.length, // 快照总条数，供页面确认分页完整。
        offset, // 本页的起始偏移，供页面确认连续读取。
        readings: item.readings.slice(offset, offset + 2000), // 当前偏移处起最多 2000 条记录。
      })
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
