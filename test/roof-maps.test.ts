import test from 'node:test'
import { staticConfig } from './fixtures/mine-catalog.ts'
import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type RequestListener } from 'node:http'
import { deliveredView, visibleViews } from '../src/client.ts'
import { deliverRoofMaps, serializeRoofMaps } from '../src/services/roof-water-warning/index.ts'
import { apply as applyHost, type RoofMapsStore } from '../src/host.ts'
import { roofMapsUrl } from '../src/services/roof-water-warning/config.ts'
import type { RoofMapsData } from '../src/services/roof-water-warning/index.ts'
import { analyzeStaticRisk } from '../src/services/roof-water-warning/static-assessment.ts'
import { csvFixture } from './fixtures/static-csv.ts'

const owner = { appId: 'coal', userId: 'alice', sessionId: 'root-1' }
const signal = new AbortController().signal
test('三图只由所属会话领取一次，撤权和跨会话请求无法取得图件', async t => {
  let pending!: RoofMapsStore
  let handler!: RequestListener
  let requestedUser = 'alice'
  const userAccess = {
    async authorize(req: IncomingMessage) {
      const user = req.headers['x-test-user']
      if (user !== 'alice' && user !== 'bob') {
        throw new Error('unauthorized')
      }
      requestedUser = user
    },
  }
  applyHost({
    get: (name: string) => name === 'userAccess' ? userAccess : undefined,
    provide: (_: string, service: { roofMaps: RoofMapsStore }) => { pending = service.roofMaps },
    effect: (register: () => void) => register(),
    webServer: { register: (route: { handler: RequestListener }) => { handler = route.handler } },
    shellRuntime: {
      binding: async (sessionId: string) => ({ ...owner, userId: requestedUser, sessionId }),
    },
  }, { appId: 'coal' })
  const domain = (await analyzeStaticRisk('I040206', await csvFixture(t), signal, staticConfig)).mapData!
  const data: RoofMapsData = serializeRoofMaps(domain)
  assert.equal(data.maps.length, 3)
  // HTTP 交付按 JSON 协议省略可选的 undefined 字段，预期值也按相同协议比较。
  const expected = JSON.parse(JSON.stringify(data))
  let pendingAccesses = 0
  const access = {
    owner,
    pending() {
      pendingAccesses++
      return pending
    },
  }
  const denied = await deliverRoofMaps(domain, {
    ...access,
    async authorize() {
      throw new Error('工具授权已撤销')
    },
  }, signal)
  assert.equal(denied.roofMaps, undefined)
  assert.equal(pendingAccesses, 0)
  const { roofMaps: reference } = await deliverRoofMaps(domain, { ...access, authorize: async () => {} }, signal)
  assert.ok(reference)
  const server = createServer(handler)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise<void>(resolve => {
    server.close(() => resolve())
    server.closeAllConnections()
  }))
  const base = 'http://127.0.0.1:' + (server.address() as any).port
  const path = roofMapsUrl(owner.sessionId, reference)
  assert.match(path, /^\/api\/water-hazard-assessment\/roof-maps\//)
  const legacyPath = (url: string) => url.replace('/water-hazard-assessment/', '/water-hazard/')
  const headers = { 'x-test-user': 'alice' }
  assert.equal((await fetch(base + path)).status, 404)
  assert.equal((await fetch(base + path, { headers: { 'x-test-user': 'bob' } })).status, 404)
  assert.equal((await fetch(base + legacyPath(path), { headers: { 'x-test-user': 'bob' } })).status, 404)
  assert.equal((await fetch(base + path, { headers, method: 'POST' })).status, 404)
  for (const deniedPath of [
    roofMapsUrl('other-root', reference),
    roofMapsUrl(owner.sessionId, 'unknown'),
    path.replace('/roof-maps/', '/documents/'),
  ]) {
    assert.equal((await fetch(base + deniedPath, { headers })).status, 404)
  }
  const response = await fetch(base + path, { headers })
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type')!, /^application\/json/)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await response.json(), expected)
  assert.equal((await fetch(base + path, { headers })).status, 404)
  assert.equal((await fetch(base + legacyPath(path), { headers })).status, 404)

  const secondPath = roofMapsUrl(owner.sessionId, pending.publish(owner, data))
  const legacyResponse = await fetch(base + legacyPath(secondPath), { headers })
  assert.equal(legacyResponse.status, 404)
  const second = await fetch(base + secondPath, { headers })
  assert.equal(second.status, 200)
  assert.deepEqual(await second.json(), expected)
})

test('只响应当前图件编号，按会话和轮次筛选重复通知', () => {
  const value = { session: 'root-1', roofMaps: 'current-roof-maps' }
  const event = {
    type: 'tool/result',
    data: { message: { isError: false }, meta: { coalWaterHazard: value } },
  }
  assert.deepEqual(deliveredView(event), value)
  assert.equal(deliveredView({
    ...event, data: { ...event.data, message: { isError: true } },
  }), undefined)
  assert.equal(deliveredView({
    type: 'assistant/message', data: { meta: { coalWaterHazard: value } },
  }), undefined)
  for (const coalWaterHazard of [
    { session: 'root-1', documents: [{ id: 'old-html' }] },
    { ...value, roofMaps: { id: 'old-structured-result' } },
  ]) {
    assert.equal(deliveredView({ ...event, data: { ...event.data, meta: { coalWaterHazard } } }), undefined)
  }
  const rows = [
    { seq: 1, value },
    { seq: 2, value },
    { seq: 10, value: { ...value, roofMaps: 'future' } },
  ]
  assert.equal(visibleViews('root-1', rows, 2).length, 1)
  assert.equal(visibleViews('other-root', rows, 20).length, 0)
  assert.equal(visibleViews('root-1', [...rows, {
    seq: 2, value: { ...value, roofMaps: 'another-result' },
  }], 2).length, 2)

  const delivery = {
    type: 'developer/message',
    data: {
      message: {
        role: 'developer', content: [],
        source: {
          kind: 'analysis-task-result', schema_version: 1, id: 'result', task: 'child',
          sourceRun: 'run', meta: { coalWaterHazard: value },
        },
      },
    },
  }
  assert.deepEqual(deliveredView(delivery), value)
})
