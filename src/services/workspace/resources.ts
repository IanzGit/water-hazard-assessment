import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Owner } from '../../host.ts'
import type { RoofWarningSettings } from '../roof-water-warning/index.ts'
import { assessName, geologyName, monitorName, workspaceRoute, type Receipt, type Snapshot } from './contracts.ts'
import { catalog } from './catalog.ts'

// 页面与聊天的图件使用不同的引用。容量按整个 Host 限制，过期必须重新执行。
export function createSnapshots(ttl = 30 * 60_000) {
  const entries = new Map<string, { owner: Owner; data: Snapshot; expires: number; size: number }>()
  let used = 0
  const drop = (id: string) => {
    const item = entries.get(id)
    if (item) {
      used -= item.size
      entries.delete(id)
    }
  }
  return {
    publish(owner: Owner, run: string, data: Snapshot): Receipt {
      const size = Buffer.byteLength(JSON.stringify(data))
      if (size > 32 * 1024 * 1024) throw Error('结果过大，请缩小查询范围')
      while (entries.size >= 128 || used + size > 96 * 1024 * 1024) drop(entries.keys().next().value!)
      const id = randomUUID()
      const { appId, userId, sessionId } = owner
      entries.set(id, { owner: { appId, userId, sessionId }, data, size, expires: Date.now() + ttl })
      used += size
      setTimeout(() => drop(id), ttl).unref()
      return { session: sessionId, id, run, job: data.job }
    },
    get(owner: Owner, id: string) {
      const item = entries.get(id)
      if (!item || item.expires <= Date.now()) {
        drop(id)
        return
      }
      if (
        item.owner.appId === owner.appId &&
        item.owner.userId === owner.userId &&
        item.owner.sessionId === owner.sessionId
      )
        return item.data
    },
  }
}

export function workspaceHandler(
  access: { authorize(req: IncomingMessage, session: string): Promise<unknown> },
  runtime: any,
  config: RoofWarningSettings,
  store: ReturnType<typeof createSnapshots>,
) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    const controller = new AbortController()
    res.once('close', () => controller.abort())
    const send = (value: unknown) =>
      res
        .writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        .end(JSON.stringify(value))
    try {
      const url = new URL(req.url ?? '', 'http://water-hazard')
      const params = url.searchParams
      const session = params.get('session')
      if (
        req.method !== 'GET' ||
        !session ||
        params.getAll('session').length !== 1 ||
        !url.pathname.startsWith(workspaceRoute + '/')
      )
        throw Error()
      await access.authorize(req, session)
      const owner = await runtime.binding(session)
      if (owner.sessionId !== session || owner.appId !== config.appId || !owner.userId) throw Error()
      const check = async (name: string) => {
        if (!owner.tools.includes(name)) throw Error()
        await runtime.authorize(session, 'tool', name)
      }
      const path = url.pathname.slice(workspaceRoute.length + 1)
      if (path === 'catalog' || path === 'static') {
        await check(assessName)
        const table = path === 'static' ? params.get('table') : null
        if (path === 'static' && !table) throw Error()
        const data = await catalog(config, params.get('workface'), controller.signal, table)
        await check(assessName)
        return send(data)
      }
      const match = /^(results|monitoring)\/([a-f0-9-]{36})(\/maps)?$/.exec(path)
      if (!match) throw Error()
      const item = store.get(owner, match[2])
      if (!item) throw Error()
      if ('result' in item && match[1] === 'results') {
        await check(assessName)
        if (item.result.monitoringSource) await check(geologyName)
        if (match[3]) return send({ maps: item.maps ?? null })
        return send({ job: item.job, result: item.result, hasMaps: !!item.maps })
      }
      if (!('readings' in item) || match[1] !== 'monitoring' || match[3]) throw Error()
      await check(monitorName)
      await check(geologyName)
      const offset = Number(params.get('offset') ?? 0)
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > item.readings.length) throw Error()
      return send({ ...item, total: item.readings.length, readings: item.readings.slice(offset, offset + 2000) })
    } catch {
      res.writeHead(404, { 'cache-control': 'no-store' }).end()
    }
  }
}
