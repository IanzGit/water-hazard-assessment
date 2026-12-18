/** 浏览器夹具只模拟公开插槽/事件绑定；加载真实生产客户端及公共分析客户端。 */
import React, { useState, useSyncExternalStore } from 'react'
import { createRoot } from 'react-dom/client'
import * as jsxRuntime from 'react/jsx-runtime'

const modules = new Map<string, any>()
const definitions: any[] = []
const tails: any[] = []
const primitives = {
  Button: ({ children, ...props }: any) => <button {...props}>{children}</button>,
  FileTypeIcon: () => <span aria-hidden="true">▤</span>,
  DisclosureRow: ({ title, open, onToggle, children, collapsedContent }: any) => (
    <div><button aria-expanded={open} onClick={onToggle}>{title}</button>{open ? children : collapsedContent}</div>
  ),
  StateDot: () => <span aria-hidden="true">●</span>,
  SegmentedTabs: ({ label, value, onChange, items }: any) => (
    <div role="tablist" aria-label={label}>
      {items.map((item: any) => (
        <button
          key={item.value}
          role="tab"
          aria-selected={value === item.value}
          onClick={() => onChange(item.value)}
        >
          {item.label}
        </button>
      ))}
    </div>
  ),
}
;(window as any).__ModuleLoader__ = {
  load({ id, factory }: any) {
    modules.set(
      id,
      factory((name: string) => {
        if (name === 'react') {
          return React
        }
        if (name === 'react/jsx-runtime') {
          return jsxRuntime
        }
        if (name === '@deepseek-ai/dsh-client-ui-primitives') {
          return primitives
        }
        throw new Error('未声明依赖：' + name)
      }),
    )
  },
}
async function script(src: string) {
  await new Promise<void>((resolve, reject) => {
    const element = document.createElement('script')
    element.src = src
    element.onload = () => resolve()
    element.onerror = reject
    document.head.appendChild(element)
  })
}
await script('/analysis-client.js')
await script('/water-client.js')
const ctx = {
  slots: {
    inject: (_: any, register: any) => register(),
    register: (spec: any, Component: any) => {
      if (spec.name === 'conversation.chat.turnTail') {
        tails.push({ spec, Component })
      }
    },
  },
  uiConversation: { events: { register: (definition: any) => definitions.push(definition) } },
  theme: { getTheme: () => ({ colorScheme: 'light' }) },
  on: () => () => {},
  effect: (effect: any) => effect(),
  sidebarRight: { openResource: () => {} },
  sidebarRightTabs: { register: () => () => {} },
}
modules.get('@dsh-industry/analysis-runtime').apply(ctx)
modules.get('@coal/water-hazard-assessment').apply(ctx)
const fixture = await fetch('/fixture.json').then(response => response.json())
const empty: any[] = []
const stores = new Map<string, any>()
for (const [name, events] of Object.entries(fixture.cases)) {
  const sources = new Map<string, any>()
  for (const definition of definitions) {
    let state: any
    for (const event of events as any[]) {
      if (definition.match(event)) {
        state = state ? definition.update({ state }, { event }) : definition.start({}, { event })
      }
    }
    const value = state ? (definition.buildLocationData({ state }, 'turn')?.value ?? empty) : empty
    sources.set(definition.kind, { subscribe: () => () => {}, getSnapshot: () => value })
  }
  stores.set(name, sources)
}
const missing = { subscribe: () => () => {}, getSnapshot: () => empty }
function Turn({ name, other }: { name: string; other: boolean }) {
  const turn = { turn: 1, data: { source: (key: string) => stores.get(name).get(key) ?? missing } }
  return (
    <>
      {tails.map(({ spec, Component }) => {
        const extra = spec.inject?.() ?? {}
        const useAnalysisTheme = (selector: any) =>
          selector(
            useSyncExternalStore(
              extra.hooks.analysisTheme.subscribe,
              extra.hooks.analysisTheme.getSnapshot,
            ),
          )
        return (
          <Component
            key={spec.id}
            turn={turn}
            sessionId={other ? 'other-root' : 'root-1'}
            seq={1000}
            {...extra}
            useAnalysisTheme={useAnalysisTheme}
          />
        )
      })}
    </>
  )
}
function App() {
  const [name, setName] = useState(new URL(location.href).searchParams.get('case') ?? 'roof')
  const [other, setOther] = useState(false)
  ;(window as any).waterHarness = { select: setName, otherSession: setOther }
  return (
    <main style={{ maxWidth: 1150, margin: '24px auto', fontFamily: 'system-ui' }}>
      <h1>水害插件浏览器验收夹具</h1>
      <p>
        合成 CSV、真实插件生产 bundle 与公共分析客户端；当前场景：{name}，会话：
        {other ? 'other-root' : 'root-1'}
      </p>
      <nav>
        {Object.keys(fixture.cases).map(key => (
          <button
            key={key}
            onClick={() => {
              setName(key)
              setOther(false)
            }}
          >
            {key}
          </button>
        ))}
        <button onClick={() => setOther(value => !value)}>切换会话</button>
      </nav>
      {fixture.answers[name] && <p style={{ whiteSpace: 'pre-line' }}>{fixture.answers[name]}</p>}
      <div key={name}>
        <Turn name={name} other={other} />
      </div>
    </main>
  )
}
createRoot(document.getElementById('root')!).render(<App />)
