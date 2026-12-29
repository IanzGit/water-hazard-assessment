import React, { useEffect, useRef, useState } from 'react'
import { Icon, MineMap, Rows, Trend } from './components.tsx'
import { resource } from './api.ts'
import type { Catalog, Job, Layer, MonitorData, Reading, Row, Station } from '../services/workspace/contracts.ts'

const labels = {
  coal: '回采进尺与煤厚',
  mine: '井田边界',
  faces: '工作面边界',
  holes: '单位涌水量钻孔',
  areas: '积水区',
  stations: '水文测点坐标',
}
const toBJ = (ms: number) => new Date(ms + 28800000).toISOString().slice(0, 19)
type Drawer = { table: Layer } | { points: Station[] } | { point: Station }
type Actions = { busy: string; run: (job: Job) => void }
function StaticDetail({ table, session, c }: { table: Layer; session: string; c: Catalog }) {
  const [data, set] = useState<Row[]>(),
    [error, fail] = useState('')
  useEffect(() => {
    const ctrl = new AbortController()
    resource<{ rows: Row[] }>(session, 'static', ctrl.signal, { table, workface: c.current })
      .then((v) => set(v.rows))
      .catch((e) => {
        if (!ctrl.signal.aborted) fail(e.message)
      })
    return () => ctrl.abort()
  }, [table, session, c.current])
  return data ? <Rows rows={data} /> : <p>{error || '正在读取资料…'}</p>
}

function History({ point, data, run, busy }: { point: Station; data?: MonitorData } & Actions) {
  const [days, period] = useState(1),
    [hourly, setHourly] = useState(false)
  const [start, setStart] = useState(() => toBJ(Date.now() - 86400000).slice(0, 16)),
    [end, setEnd] = useState(() => toBJ(Date.now()).slice(0, 16))
  const job = data?.job.mode === 'history' && data.job.code === point.code ? data.job : null
  const valid =
    days ||
    (start &&
      end &&
      start < end &&
      end <= toBJ(Date.now()).slice(0, 16) &&
      Date.parse(end + 'Z') - Date.parse(start + 'Z') <= 366 * 86400000)
  function query() {
    const now = Date.now()
    run({
      mode: 'history',
      code: point.code,
      interval: hourly ? 'hourly' : 'raw',
      start: (days ? toBJ(now - days * 86400000) : start + ':00').replace('T', ' '),
      end: (days ? toBJ(now) : end + ':00').replace('T', ' '),
    })
  }
  return (
    <>
      <p className="muted">
        {point.kind} · {point.code}
      </p>
      <div className="row options">
        {[1, 7, 30, 0].map((n) => (
          <button key={n} aria-pressed={days === n} onClick={() => period(n)}>
            {n === 1 ? '近24小时' : n ? '近' + n + '天' : '自定义'}
          </button>
        ))}
      </div>
      {!days && (
        <div className="row options">
          <input
            type="datetime-local"
            aria-label="查询开始"
            value={start}
            onChange={(e) => setStart(e.target.value)}
          />{' '}
          至
          <input
            type="datetime-local"
            aria-label="查询结束"
            value={end}
            onChange={(e) => setEnd(e.target.value)}
          />
        </div>
      )}
      <div className="row options">
        <select
          aria-label="采样类型"
          value={hourly ? 'hourly' : 'raw'}
          onChange={(e) => setHourly(e.target.value === 'hourly')}
        >
          <option value="raw">原始采样</option>
          <option value="hourly">小时均值</option>
        </select>
        <button className="primary" disabled={!!busy || !valid} onClick={query}>
          查询历史
        </button>
        <small>通过当前会话执行 · 北京时间</small>
      </div>
      {!valid && <p>请选择不超过 366 天的有效时段，结束时间不能晚于当前时间。</p>}
      {job && data ? (
        <>
          <h3>
            {job.interval === 'raw' ? '原始记录' : '小时均值'} · {data.unit}
          </h3>
          <p>
            {job.start} 至 {job.end}（不含结束时刻）
          </p>
          <Trend
            samples={data.readings.map((r) => ({
              t: Date.parse(r.time.replace(' ', 'T') + '+08:00'),
              v: r.status === '有效' ? r.value : null,
            }))}
            unit={data.unit ?? ''}
          />
          <Rows
            key={job.start + job.end + job.interval}
            rows={data.readings.map((r) => ({
              时间: r.time,
              读数: String(r.value ?? '—'),
              单位: r.unit,
              状态: r.status,
            }))}
          />
        </>
      ) : (
        <p className="muted">选择时段后查询曲线和明细。</p>
      )}
    </>
  )
}

function StationList({
  points,
  values,
  open,
}: {
  points: Station[]
  values: Map<string, Reading>
  open: (p: Station) => void
}) {
  const [kind, filter] = useState('')
  return (
    <>
      <select value={kind} onChange={(e) => filter(e.target.value)} aria-label="测点类型">
        <option value="">全部类型</option>
        {[...new Set(points.map((p) => p.kind))].map((k) => (
          <option key={k}>{k}</option>
        ))}
      </select>
      {points
        .filter((p) => !kind || p.kind === kind)
        .map((p) => {
          const row = values.get(p.code)
          return (
            <button key={p.code} className="item" onClick={() => open(p)}>
              <span>
                {p.name}
                <small>
                  {p.kind} · {p.xy ? '已定位' : '无坐标'}
                </small>
              </span>
              <span>
                {row?.status === '有效' ? row.value + ' ' + row.unit : row?.status || '尚未获取'}
                <small>{row?.time}</small>
              </span>
              <Icon name="next" />
            </button>
          )
        })}
    </>
  )
}

type Props = Actions & {
  session: string
  c: Catalog
  select: (id: string) => void
  current?: MonitorData
  history?: MonitorData
  error: string
  last?: () => void
}
export function HomePage({ c, session, select, busy, run, current, history, error, last }: Props) {
  const [panel, open] = useState<Drawer>()
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    if (panel && !dialog.current?.open) dialog.current?.showModal()
  }, [panel])
  const values = new Map(current?.readings.map((r) => [r.code, r]))
  const faceOK = c.registered.includes(c.current) && !c.unverified.includes(c.current)
  const samples = c.coal
    .map((r) => ({
      t: Number(r['回采进尺(m)'] || r.位置横坐标Y),
      v: r['煤厚/采高(m)'] ? Number(r['煤厚/采高(m)']) : null,
    }))
    .filter((p) => Number.isFinite(p.t))
    .sort((a, b) => a.t - b.t)
  const info = busy || error
  return (
    <>
      <header>
        <div>
          <h2>水害研判</h2>
          <small>{c.name}　/　工作面顶板水害</small>
        </div>
        <div className="row actions">
          {last && (
            <button className="link" disabled={!!busy} onClick={last}>
              查看本次结果
            </button>
          )}
          <select
            aria-label="选择工作面"
            disabled={!!busy}
            value={c.current}
            onChange={(e) => select(e.target.value)}
          >
            {[...new Set([...c.registered, ...Object.keys(c.faces)])].map((id) => (
              <option key={id} value={id}>
                {id}
                {c.unverified.includes(id) ? '（边界待核实）' : c.registered.includes(id) ? '' : '（仅边界）'}
              </option>
            ))}
          </select>
          <button
            className="primary"
            disabled={!faceOK || !!busy}
            onClick={() => run({ mode: 'assessment', workface: c.current })}
          >
            开始研判 <Icon name="arrow" />
          </button>
        </div>
      </header>
      <div className="hint">
        {c.unverified.includes(c.current)
          ? '边界未通过校验，仅显示原始折线。'
          : !faceOK
            ? '仅有边界资料，暂未登记研判参数。'
            : c.aquifer
              ? '保护对象 · ' + c.aquifer
              : ''}
        <span>刷新、查询和研判将在当前会话中执行</span>
      </div>
      {info && (
        <div role="status" className={busy ? 'notice' : 'err'}>
          {info}
        </div>
      )}
      {!!c.warnings.length && <div className="err">{c.warnings.join('，')}</div>}
      <div className="layout">
        <section className="panel static">
          <h3>
            <Icon name="layers" />
            静态资料
          </h3>
          <button className="coal" onClick={() => open({ table: 'coal' })}>
            <strong>{c.current} · 煤厚</strong>
            <small>{samples.length} 个样点　查看明细 ›</small>
            <Trend samples={samples} unit="m" mini />
          </button>
          {(['mine', 'faces', 'holes', 'areas', 'stations'] as const).map((t, i) => (
            <button key={t} className="item" onClick={() => open({ table: t })}>
              <span>{labels[t]}</span>
              <small>
                {c.counts[t]} {['点', '面', '孔', '处', '条'][i]}
              </small>
              <Icon name="next" size={14} />
            </button>
          ))}
        </section>
        <MineMap
          catalog={c}
          select={(id) => {
            if (!busy) select(id)
          }}
          open={(points) => open(points.length === 1 ? { point: points[0] } : { points })}
        />
        <section className="panel monitor">
          <div className="sectionTitle">
            <h3>
              <Icon name="pulse" />
              动态监测
            </h3>
            <button className="link" disabled={!!busy} onClick={() => run({ mode: 'current' })}>
              <Icon name="refresh" size={14} />
              刷新
            </button>
          </div>
          <small>{current ? '查询于 ' + current.fetchedAt : '尚未获取 · 点击刷新读取当前值'}</small>
          {c.focus.map((f, i) => {
            const p = c.stations.find((p) => p.code === f.code)!,
              r = values.get(f.code)
            return (
              <button className="sensor" key={p.code} onClick={() => open({ point: p })}>
                <span className="symbol">
                  <Icon name={(['rain', 'waves', 'water', 'gauge'] as const)[i] ?? 'gauge'} size={20} />
                </span>
                <span>
                  {f.name}
                  <strong>
                    {r?.status === '有效' ? r.value : '—'} <em>{r?.unit}</em>
                  </strong>
                  <small>{r?.status === '有效' ? r.time : r?.status || p.name}</small>
                </span>
                <Icon name="next" size={14} />
              </button>
            )
          })}
          <button className="all" onClick={() => open({ points: c.stations })}>
            全部测点（{c.stations.length}）<Icon name="arrow" />
          </button>
        </section>
      </div>
      <dialog
        ref={dialog}
        onClose={() => open(undefined)}
        aria-label="资料详情"
        onClick={(e) => {
          if (e.target === dialog.current) dialog.current.close()
        }}
      >
        {panel && (
          <div className="drawer">
            <div className="sectionTitle">
              <h3>
                {'point' in panel ? panel.point.name : 'points' in panel ? '监测点台账' : labels[panel.table]}
              </h3>
              <button aria-label="关闭" onClick={() => dialog.current?.close()}>
                ×
              </button>
            </div>
            {info && (
              <p role="status" className={busy ? 'notice' : 'err'}>
                {info}
              </p>
            )}
            {'table' in panel ? (
              <StaticDetail session={session} table={panel.table} c={c} />
            ) : 'points' in panel ? (
              <StationList points={panel.points} values={values} open={(point) => open({ point })} />
            ) : (
              <History point={panel.point} data={history} run={run} busy={busy} />
            )}
          </div>
        )}
      </dialog>
    </>
  )
}
