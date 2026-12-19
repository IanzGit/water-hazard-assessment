import { fileURLToPath } from 'node:url'
import { createDataRuntime } from '../../../control-platform-access/src/services/data.mjs'
import { createQueryCatalog } from '../../../control-platform-access/src/integration/webapi/catalog.mjs'
import { readWaterHazardRows, type WaterHazardRead } from '../../src/services/roof-water-warning/dynamic-assessment.ts'
process.env.QUERY_DOMAINS_FILE = fileURLToPath(new URL('../../../query/answers/domains.yaml', import.meta.url))

/** 执行真实的数据接入动作，在进程内返回与 execute 一样的全量响应。 */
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
  return createDataRuntime({
    catalog: catalog as any,
    channel: {
      project(result: Record<string, unknown>, source: unknown) {
        return { ...result, source }
      },
    },
  })
}

export function fixtureReader(fixture: ReturnType<typeof fixtureDataAccess>): WaterHazardRead {
  return async (request, signal) => {
    signal.throwIfAborted()
    const result = await fixture.queryDomain(request.domain, request.action, request.params)
    signal.throwIfAborted()
    return readWaterHazardRows(request.path, result)
  }
}
