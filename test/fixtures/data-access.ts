import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { createDataRuntime } from '../../../control-platform-access/src/services/data.mjs'
import { createQueryCatalog } from '../../../control-platform-access/src/integration/webapi/catalog.mjs'
import { WaterHazardAPIError, waterHazardDataError, type WaterHazardReadRequest } from '../../src/services/roof-water-warning/dynamic-assessment.ts'
process.env.QUERY_DOMAINS_FILE = fileURLToPath(new URL('../../../query/answers/domains.yaml', import.meta.url))

/** 测试仍使用原上游夹具，但执行真实 data-access 动作、快照和导出契约。 */
export function fixtureDataAccess(fetcher: typeof fetch, baseUrl = 'http://fixture') {
  const base = createQueryCatalog()
  const catalog = {
    describeApi: base.describeApi,
    async fetchData(url: string, params: Record<string, unknown>) {
      const doc = base.describeApi(url)
      if (doc.error) return doc
      const declared = new Map(doc.params.map((field: any) => [field.name, field]))
      const clean = Object.fromEntries(
        Object.entries(params).filter(([key, value]) => declared.has(key) && value !== undefined && value !== null),
      )
      const missing = doc.params.filter((field: any) => field.required && !field.def && clean[field.name] === undefined)
      if (missing.length) return { error: 'missing_required_params', missing }
      const target = new URL(url, baseUrl)
      const encoded = new URLSearchParams(Object.entries(clean).map(([key, value]) => [key, String(value)]))
      const init: RequestInit = doc.method.startsWith('POST')
        ? {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: encoded,
          }
        : { method: 'GET' }
      if (init.method === 'GET') target.search = encoded.toString()
      let response: Response
      try {
        response = await fetcher(target, init)
      } catch {
        return { error: 'upstream_unreachable' }
      }
      if (!response.ok) return { error: 'upstream_http_error', status: response.status }
      let body: any
      try {
        body = await response.json()
      } catch {
        return { error: 'upstream_non_json' }
      }
      if (body?.IsSuccess === false) return { error: 'upstream_business_error' }
      return {
        ok: true,
        url,
        data: body?.IsSuccess === true ? body.Data : body,
        upstreamMeta: {
          missingSourceTable: /没有相关的表|表不存在|无相关.*表|Invalid object name/i.test(String(body?.Message ?? '')),
        },
      }
    },
  }
  const snapshots = new Map<string, any>()
  const channel = {
    project(result: any, source: any) {
      const dataRef = randomUUID()
      const rows = Array.isArray(result.rows) ? result.rows : []
      const snapshot = {
        ...result,
        snapshotVersion: 2,
        source,
        generatedAt: new Date().toISOString(),
        rows,
      }
      snapshots.set(dataRef, snapshot)
      return {
        ...result,
        dataRef,
        returned: rows.length ? Math.min(10, rows.length) : 0,
        rows: rows.slice(0, 10),
        source,
      }
    },
    read(id: string) {
      const snapshot = snapshots.get(id)
      if (!snapshot) throw new Error('无效的查询结果引用')
      return snapshot
    },
  }
  const answers = createDataRuntime({ catalog: catalog as any, channel: channel as any })
  return { answers, channel }
}

/** 纯业务函数使用内存快照；组合测试则走公开服务和真实制品导出。 */
export function fixtureReader(
  fixture: ReturnType<typeof fixtureDataAccess>,
  request: WaterHazardReadRequest,
) {
  return (async () => {
    const result: any = await fixture.answers.queryDomain(request.domain, request.action, request.params)
    if (result?.error) throw waterHazardDataError(request.path, result)
    const total = Number(result.total)
    const complete = result.source?.complete === true && result.truncated !== true
    if (!complete) {
      if (request.interval && total > 0) return { rows: [], total }
      throw new WaterHazardAPIError(`${request.path} 数据不完整`)
    }
    if (total === 0) return { rows: [], total: 0 }
    const snapshot = fixture.channel.read(result.dataRef)
    if (snapshot.rows.length !== total) throw new Error(`${request.path} 快照行数不一致`)
    return { rows: snapshot.rows, total }
  })()
}
