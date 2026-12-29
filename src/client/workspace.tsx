import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { HomePage } from './HomePage.tsx'
import { ResultPage } from './ResultPage.tsx'
import { Icon } from './components.tsx'
import { styles } from './styles.ts'
import { readSnapshot, resource, submit } from './api.ts'
import type { Assessment, Catalog, Job, MonitorData, Receipt } from '../services/workspace/contracts.ts'

// 只记本标签页的结果引用。刷新或重新打开时必须重新走资源授权。
function remember(session: string, key: string, value?: string | null) {
  const name = 'coal.water.' + session + '.' + key
  try {
    if (value === undefined) return sessionStorage.getItem(name)
    if (value === null) sessionStorage.removeItem(name)
    else sessionStorage.setItem(name, value)
  } catch {
    /* 隐私模式下禁用恢复 */
  }
  return null
}
function Workspace({ sessions, id }: { sessions: any; id: string }) {
  const [catalog, setCatalog] = useState<Catalog>(),
    [current, setCurrent] = useState<MonitorData>(),
    [history, setHistory] = useState<MonitorData>()
  const [assessment, setResult] = useState<{ data: Assessment; receipt: Receipt }>(),
    [visible, show] = useState(false)
  const [catalogError, failCatalog] = useState('')
  const [busy, status] = useState(''),
    [error, fail] = useState('')
  const life = useRef<AbortController>(new AbortController()),
    locked = useRef(false)
  const active = useRef<AbortController>()
  const reference = useRef<any>()
  async function loadFace(face?: string) {
    active.current?.abort()
    const ctrl = new AbortController()
    active.current = ctrl
    try {
      const c = await resource<Catalog>(id, 'catalog', ctrl.signal, face ? { workface: face } : {})
      if (!ctrl.signal.aborted) {
        setCatalog(c)
        failCatalog('')
      }
    } catch {
      if (!ctrl.signal.aborted) {
        setCatalog(undefined)
        failCatalog('资料未加载，请核对当前会话的水害研判权限。')
      }
    }
  }
  function display(val: boolean) {
    show(val)
    remember(id, 'visible', val ? 'yes' : null)
  }
  useEffect(() => {
    const ctrl = new AbortController()
    life.current = ctrl
    try {
      const ref = sessions.retain(id, { source: 'controllerOperation', signal: ctrl.signal })
      reference.current = ref
      ref.ready.catch(() => {
        if (!ctrl.signal.aborted) fail('会话未就绪，请重新选择。')
      })
    } catch {
      fail('无法取得当前会话。')
    }
    void loadFace()
    for (const key of ['current', 'assessment']) {
      const raw = remember(id, key)
      if (!raw) continue
      void (async () => {
        try {
          const receipt = JSON.parse(raw) as Receipt
          if (receipt.session !== id || receipt.job.mode !== key || !/^[a-f0-9-]{36}$/.test(receipt.id))
            throw Error()
          const data = await readSnapshot(receipt, ctrl.signal)
          if (ctrl.signal.aborted || remember(id, key) !== raw) return
          if ('result' in data) {
            setResult({ data, receipt })
            show(remember(id, 'visible') === 'yes')
          } else setCurrent(data)
        } catch {
          if (!ctrl.signal.aborted && remember(id, key) === raw) {
            remember(id, key, null)
            fail('上次快照已不可用，请重新获取。')
          }
        }
      })()
    }
    return () => {
      ctrl.abort()
      active.current?.abort()
      reference.current?.release()
    }
  }, [id, sessions])

  async function reopen() {
    if (locked.current || !assessment) return
    locked.current = true
    const signal = life.current.signal
    status('正在核对本次结果…')
    try {
      const data = await readSnapshot(assessment.receipt, signal)
      signal.throwIfAborted()
      if (!('result' in data)) throw Error()
      setResult({ receipt: assessment.receipt, data })
      fail('')
      display(true)
    } catch {
      if (!signal.aborted) {
        setResult(undefined)
        remember(id, 'assessment', null)
        fail('上次结果已过期或权限已变更，请重新研判。')
      }
    } finally {
      locked.current = false
      if (!signal.aborted) status('')
    }
  }
  async function run(job: Job) {
    if (locked.current) return
    const signal = life.current.signal
    locked.current = true
    fail('')
    status('正在提交至当前会话…')
    if (job.mode === 'assessment') {
      setResult(undefined)
      display(false)
    }
    if (job.mode === 'history') setHistory(undefined)
    if (job.mode === 'current') setCurrent(undefined)
    remember(id, job.mode, null)
    try {
      const binding = await reference.current?.ready
      if (binding?.sessionId !== id) throw Error('会话尚未就绪。')
      const receipt = await submit(binding, job, signal, status)
      const data = await readSnapshot(receipt, signal)
      signal.throwIfAborted()
      if ('result' in data) {
        setResult({ data, receipt })
        display(true)
      } else if (data.job.mode === 'current') setCurrent(data)
      else setHistory(data)
      if (job.mode !== 'history') remember(id, job.mode, JSON.stringify(receipt))
    } catch (e) {
      if (!signal.aborted) fail(e instanceof Error ? e.message : '执行失败，请检查会话。')
    } finally {
      locked.current = false
      if (!signal.aborted) status('')
    }
  }
  return (
    <>
      <div hidden={visible && !!assessment}>
        {catalog ? (
          <HomePage
            c={catalog}
            session={id}
            select={(face) => void loadFace(face)}
            current={current}
            history={history}
            busy={busy}
            run={run}
            error={error}
            last={
              assessment && assessment.data.result.workface === catalog.current ? () => void reopen() : undefined
            }
          />
        ) : (
          <p>
            {catalogError || error || '正在加载水害资料…'}{' '}
            {(catalogError || error) && <button onClick={() => void loadFace()}>重试</button>}
          </p>
        )}
      </div>
      {visible && assessment && (
        <ResultPage
          {...assessment}
          signal={life.current.signal}
          back={() => {
            display(false)
            if (catalog?.current !== assessment.data.job.workface) void loadFace(assessment.data.job.workface)
          }}
        />
      )}
    </>
  )
}

function Launcher({ sessions }: { sessions: any }) {
  const list: any = useSyncExternalStore(
    (fn) => sessions.list.subscribe(fn),
    () => sessions.list.getSnapshot(),
  )
  const ids: string[] = list.ids.filter((s: string) => list.byId[s]?.origin !== 'subagent')
  const active = ids.filter((s) => list.byId[s]?.retainedBy?.mainView > 0)
  const [picked, choose] = useState('')
  const id = active.length === 1 ? active[0] : ids.includes(picked) ? picked : ''
  useEffect(() => {
    if (active.length === 1) choose(active[0])
  }, [id])
  return (
    <div className="wh">
      <style>{styles}</style>
      {active.length !== 1 && (
        <div className="row session">
          <span>执行会话</span>
          <select aria-label="执行会话" value={id} onChange={(e) => choose(e.target.value)}>
            <option value="">请选择已有会话</option>
            {ids.map((s) => (
              <option key={s} value={s}>
                {list.byId[s].displayTitle}
              </option>
            ))}
          </select>
        </div>
      )}
      {id ? (
        <Workspace key={id} sessions={sessions} id={id} />
      ) : (
        <section className="panel">
          <h2>水害研判</h2>
          <p>请先选择可用的 DSH 会话。若暂无会话，请先新建对话。</p>
        </section>
      )}
    </div>
  )
}

export function registerWorkspace(ctx: any) {
  const id = 'coal-water-hazard-workspace'
  ctx.slots.inject('sidebar.panellist', () =>
    ctx.slots.register({ name: 'sidebar.panellist', id, label: '水害研判', order: 36 }, (p: any) => (
      <Icon name="water" size={p?.size ?? 18} />
    )),
  )
  ctx.slots.inject('main', () =>
    ctx.slots.register({ name: 'main', key: id }, () => <Launcher sessions={ctx.sessions} />),
  )
}
