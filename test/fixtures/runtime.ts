/** 使用真实制品与任务结果存储，平台身份与上游响应由夹具控制。 */
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { ArtifactStore } from '@dsh-industry/analysis-runtime/runtime/artifacts'
import { TaskResults } from '@dsh-industry/analysis-runtime/runtime/task-results'
import { apply as applyHost } from '../../src/host.ts'
import type { RequestListener } from 'node:http'
import { tools } from '../../src/index.ts'
import { apply } from '../../src/agent.ts'
import { ServiceRegistry } from '../../../../shared/runtime/services.ts'
import { fixtureDataAccess } from './data-access.ts'
import { catalogFile } from './mine-catalog.ts'

const capabilities = Object.values(tools).map(tool => tool.capability)
const CONTROL_TOOLS = ['mcp__control-platform__geology']

export async function runtimeFixture(
  t: any,
  allowed = [...capabilities.map(tool => tool.name), ...CONTROL_TOOLS],
  settings: { pluginRoot?: string; mineCatalogFile?: string; staticDataDir?: string; allowedMineIds?: string[] } = {},
  ttl = 60_000,
) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'coal-water-hazard-')))
  const runtimeSettings = { artifactDir: root, artifactTtl: ttl, previewRows: 1 }
  const artifacts = new ArtifactStore(runtimeSettings)
  const taskResults = new TaskResults(runtimeSettings)
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  const registry = new Map<string, any>()
  const routes = new Map<string, RequestListener>()
  const revoked = new Set<string>()
  const binding = { appId: 'coal', userId: 'user-1', sessionId: 'root-1', tools: [...allowed] }
  const dataAccess = fixtureDataAccess((url, init) => globalThis.fetch(url, init))
  const callerDefinition: any = {
    id: 'water-hazard-assessment', tools: capabilities,
    dependencies: [
      { plugin: 'control-platform-access', services: ['control-platform-access.v1'] },
    ],
  }
  const providerDefinition: any = {
    id: 'control-platform-access',
    tools: CONTROL_TOOLS.map(name => ({ name })),
    services: [{ id: 'control-platform-access.v1', version: 1, methods: ['execute'] }],
  }
  const ctx: any = {
    analysis: {
      artifacts,
      taskResults,
      taskIdentity: (agent: any) => ({
        session: agent.binding.sessionId,
        run: agent.run ?? 'run-1',
        task: agent.task ?? 'root-1',
      }),
      identity: (agent: any) => ({ session: agent.binding.sessionId }),
    },
    provide(name: string, service: unknown) { ctx[name] = service },
    effect(register: () => void) { register() },
    webServer: {
      register: ({ path, handler }: { path: string; handler: RequestListener }) => routes.set(path, handler),
    },
    systemPrompt: { section() {} },
    tools: {
      register: (definition: any) => {
        registry.set(definition.name, definition)
      },
      get: (name: string, agent: any) => {
        if (!agent.binding.tools.includes(name)) return undefined
        return CONTROL_TOOLS.includes(name) ? { name } : registry.get(name)
      },
    },
    shellRuntime: {
      rootOf: (agent: any) => agent.binding,
      binding: async (sessionId: string) => ({ ...binding, sessionId }),
      authorize: async (_: any, _kind: string, name: string) => {
        if (revoked.has(name)) {
          throw new Error('已撤权')
        }
      },
    },
  }
  const services = new ServiceRegistry([callerDefinition, providerDefinition], ctx.shellRuntime)
  ctx.coalApplication = { services }
  const dispose = services.register('control-platform-access', 'control-platform-access.v1', {
    execute: {
      target: (args: any) => `mcp__control-platform__${args.tool}`,
      execute: (args: any) => dataAccess.queryDomain(args.tool, args.arguments.action, args.arguments.params),
    },
  })
  t.after(dispose)
  const agent = { binding, ctx, session: { seq: 1 } }
  const signal = new AbortController().signal
  applyHost(ctx, { appId: 'coal' })
  apply(ctx, {
    appId: 'coal',
    pluginRoot: resolve(import.meta.dirname, '../..'),
    ...(!settings.pluginRoot ? { mineCatalogFile: catalogFile } : {}),
    ...settings,
  })
  const call = (name: string, args = {}, currentAgent: any = agent) =>
    registry.get(name).execute(args, { name, agent: currentAgent, callId: name, signal })
  return {
    ctx,
    binding,
    agent,
    registry,
    routes,
    revoked,
    signal,
    call,
    root,
    artifacts,
    taskResults,
    readRows: async (ref: { artifact_id: string }) => Array.fromAsync(artifacts.rows(binding.sessionId, ref.artifact_id, signal)),
  }
}
