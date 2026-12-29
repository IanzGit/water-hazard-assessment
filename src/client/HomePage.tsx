import React, { useEffect, useRef, useState } from 'react'
import { Icon, MineMap } from './visuals.tsx'
import { fetchWorkspaceResource } from './workspace-api.ts'
import type {
  MineOverview, WorkspaceTaskRequest, StaticDataTable, CurrentMonitoringSnapshot, HistoryMonitoringSnapshot,
  CurrentMonitoringReading, StaticDataRow, MonitoringStation, SpatialMonitoringStation,
} from '../contracts.ts'

const STATIC_DATA_LABELS = {
  coal: '煤厚明细',
  mine: '井田边界',
  faces: '工作面边界',
  holes: '单位涌水量钻孔',
  areas: '积水区',
  stations: '水文测点坐标',
}
const BEIJING_OFFSET_MS = 8 * 3_600_000
const DAY_MS = 24 * 3_600_000
const formatBeijingInputTime = (epochMs: number) => new Date(epochMs + BEIJING_OFFSET_MS).toISOString().slice(0, 19)
type MapStation = MonitoringStation | SpatialMonitoringStation
type Drawer = { table: StaticDataTable } | { points: MapStation[] } | { point: MapStation }
type Actions = { busy: string; run: (job: WorkspaceTaskRequest) => void }
function StaticDetail({ table, session, workfaceCode }: { table: StaticDataTable; session: string; workfaceCode: string }) {
  const [tableRows, setTableRows] = useState<StaticDataRow[]>(),
    [tableError, setTableError] = useState('')
  useEffect(() => {
    const abortController = new AbortController()
    setTableRows(undefined)
    setTableError('')
    fetchWorkspaceResource<{ rows: StaticDataRow[] }>(session, 'static', abortController.signal, { table, workface: workfaceCode })
      .then(({ rows }) => { if (!abortController.signal.aborted) setTableRows(rows) })
      .catch((e) => {
        if (!abortController.signal.aborted) setTableError(e.message)
      })
    return () => abortController.abort()
  }, [table, session, workfaceCode])
  return tableRows ? <StaticDataRows rows={tableRows} /> : <p>{tableError || '正在读取资料…'}</p>
}

function StationHistory({ point, historySnapshot, run, busy }: { point: MonitoringStation; historySnapshot?: HistoryMonitoringSnapshot } & Actions) {
  const [presetDays, setPresetDays] = useState(1),
    [isHourly, setHourly] = useState(false)
  const [start, setStart] = useState(() => formatBeijingInputTime(Date.now() - DAY_MS).slice(0, 16)),
    [end, setEnd] = useState(() => formatBeijingInputTime(Date.now()).slice(0, 16))
  const loadedQuery = historySnapshot?.job.code === point.code ? historySnapshot.job : null
  const readingColumn = historySnapshot?.unit ? `读数（${historySnapshot.unit}）` : '读数'
  const canQueryHistory =
    presetDays ||
    (start &&
      end &&
      start < end &&
      end <= formatBeijingInputTime(Date.now()).slice(0, 16) &&
      Date.parse(end + 'Z') - Date.parse(start + 'Z') <= 366 * DAY_MS)
  function requestMonitoringHistory() {
    const now = Date.now()
    run({
      mode: 'history',
      code: point.code,
      interval: isHourly ? 'hourly' : 'raw',
      start: (presetDays ? formatBeijingInputTime(now - presetDays * DAY_MS) : start + ':00').replace('T', ' '),
      end: (presetDays ? formatBeijingInputTime(now) : end + ':00').replace('T', ' '),
    })
  }
  return (
    <>
      <p className="muted">
        {point.kind} · {point.code}
      </p>
      <div className="row options">
        {[1, 7, 30, 0].map((n) => (
          <button key={n} aria-pressed={presetDays === n} onClick={() => setPresetDays(n)}>
            {n === 1 ? '近24小时' : n ? '近' + n + '天' : '自定义'}
          </button>
        ))}
      </div>
      {!presetDays && (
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
          value={isHourly ? 'hourly' : 'raw'}
          onChange={(e) => setHourly(e.target.value === 'hourly')}
        >
          <option value="raw">原始采样</option>
          <option value="hourly">小时均值</option>
        </select>
        <button className="primary" disabled={!!busy || !canQueryHistory} onClick={requestMonitoringHistory}>
          查询历史
        </button>
        <small>通过当前会话执行 · 北京时间</small>
      </div>
      {!canQueryHistory && <p>请选择不超过 366 天的有效时段，结束时间不能晚于当前时间。</p>}
      {loadedQuery && historySnapshot ? (
        <>
          <h3>
            {loadedQuery.interval === 'raw' ? '原始记录' : '小时均值'} · {historySnapshot.unit}
          </h3>
          <p>
            {loadedQuery.start} 至 {loadedQuery.end}（不含结束时刻）
          </p>
          <MonitoringTrend
            samples={historySnapshot.readings.map((r) => ({
              t: Date.parse(r.time.replace(' ', 'T') + '+08:00'),
              v: r.status === '有效' ? r.value : null,
            }))}
            unit={historySnapshot.unit}
          />
          <StaticDataRows
            key={loadedQuery.start + loadedQuery.end + loadedQuery.interval}
            rows={historySnapshot.readings.map((r) => ({
              时间: r.time,
              [readingColumn]: String(r.value ?? '—'),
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
  points: MapStation[]
  values: Map<string, CurrentMonitoringReading>
  open: (p: MapStation) => void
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
        .map((p, index) => {
          const row = p.code === null ? undefined : values.get(p.code)
          return (
            <button key={p.code ?? index} className="item" onClick={() => open(p)}>
              <span>
                {p.name}
                <small>
                  {p.kind} · {p.xy ? '已定位' : '无坐标'}
                </small>
              </span>
              <span>
                {row?.status === '有效' ? row.value + ' ' + row.unit : row?.status || (p.code === null ? '仅图纸测点' : '尚未获取')}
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
  mineOverview: MineOverview
  select: (id: string) => void
  current?: CurrentMonitoringSnapshot
  history?: HistoryMonitoringSnapshot
  error: string
  last?: () => void
}
export function HomePage({ mineOverview, session, select, busy, run, current, history, error, last }: Props) {
  const [panel, open] = useState<Drawer>()
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    if (panel && !dialog.current?.open) dialog.current?.showModal()
  }, [panel])
  const values = new Map(current?.readings.map((r) => [r.code, r]))
  const { selectedWorkfaceCode, registeredWorkfaceCodes, workfacesWithInvalidBoundaries, workfaceBoundaries,
    monitoringStations, unboundMonitoringStations, primaryMonitoringStations, coalThicknessSamples } = mineOverview
  const canAssessSelectedWorkface = registeredWorkfaceCodes.includes(selectedWorkfaceCode) &&
    !workfacesWithInvalidBoundaries.includes(selectedWorkfaceCode) && Boolean(workfaceBoundaries[selectedWorkfaceCode])
  const workfaceCodesWithBoundaries = Object.keys(workfaceBoundaries)
  const staticTableCounts = {
    mine: mineOverview.mineBoundary.length,
    faces: workfaceCodesWithBoundaries.length,
    holes: mineOverview.boreholeCount,
    areas: Object.keys(mineOverview.waterloggedAreaBoundaries).length,
    stations: monitoringStations.filter(station => station.xy).length + unboundMonitoringStations.length,
  }
  const taskNotice = busy || error
  return (
    <>
      <header>
        <div>
          <h2>{mineOverview.mineName}水害研判</h2>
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
            value={selectedWorkfaceCode}
            onChange={(e) => select(e.target.value)}
          >
            {[...new Set([...registeredWorkfaceCodes, ...workfaceCodesWithBoundaries])].map((id) => (
              <option key={id} value={id}>
                {id}
                {workfacesWithInvalidBoundaries.includes(id) ? '（边界待核实）' : registeredWorkfaceCodes.includes(id) ? '' : '（仅边界）'}
              </option>
            ))}
          </select>
          <button
            className="primary"
            disabled={!canAssessSelectedWorkface || !!busy}
            onClick={() => run({ mode: 'assessment', workface: selectedWorkfaceCode })}
          >
            开始研判 <Icon name="arrow" />
          </button>
        </div>
      </header>
      <div className="hint">
        {workfacesWithInvalidBoundaries.includes(selectedWorkfaceCode)
          ? workfaceBoundaries[selectedWorkfaceCode] ? '边界未通过校验，仅显示原始折线。' : '缺少有效工作面边界，无法开始研判。'
          : !canAssessSelectedWorkface
            ? '仅有边界资料，暂未登记研判参数。'
            : mineOverview.aquifer
              ? '保护对象 · ' + mineOverview.aquifer
              : ''}
      </div>
      {taskNotice && (
        <div role="status" className={busy ? 'notice' : 'err'}>
          {taskNotice}
        </div>
      )}
      {!!mineOverview.warnings.length && <div className="err">{mineOverview.warnings.join('，')}</div>}
      <div className="layout">
        <section className="panel static">
          <h3>
            <Icon name="layers" />
            静态资料
          </h3>
          <button className="coal" onClick={() => open({ table: 'coal' })}>
            <strong>{selectedWorkfaceCode} · 煤厚</strong>
            <small>按回采进尺 · {coalThicknessSamples.length} 个样点　查看明细 ›</small>
            <MonitoringTrend samples={coalThicknessSamples.map(({ positionM, thicknessM }) => ({ t: positionM, v: thicknessM }))} unit="m" mini />
          </button>
          {(['mine', 'faces', 'holes', 'areas', 'stations'] as const).map((t, i) => (
            <button key={t} className="item" onClick={() => open({ table: t })}>
              <span>{STATIC_DATA_LABELS[t]}</span>
              <small>
                {staticTableCounts[t]} {['点', '面', '孔', '处', '条'][i]}
              </small>
              <Icon name="next" size={14} />
            </button>
          ))}
        </section>
        <MineMap
          mineOverview={mineOverview}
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
          {primaryMonitoringStations.map((primaryStation, stationIndex) => {
            const station = monitoringStations.find(candidate => candidate.code === primaryStation.code)
            if (!station) return null
            const reading = values.get(station.code)
            return (
              <button className="sensor" key={station.code} onClick={() => open({ point: station })}>
                <span className="symbol">
                  <Icon name={(['rain', 'waves', 'water', 'gauge'] as const)[stationIndex] ?? 'gauge'} size={20} />
                </span>
                <span>
                  {primaryStation.name}
                  <strong>
                    {reading?.status === '有效' ? reading.value : '—'} <em>{reading?.unit}</em>
                  </strong>
                  <small>{reading?.status === '有效' ? reading.time : reading?.status || station.name}</small>
                </span>
                <Icon name="next" size={14} />
              </button>
            )
          })}
          <button className="all" onClick={() => open({ points: monitoringStations })}>
            全部测点（{monitoringStations.length}）<Icon name="arrow" />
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
                {'point' in panel ? panel.point.name : 'points' in panel ? '水文测点' : STATIC_DATA_LABELS[panel.table]}
              </h3>
              <button aria-label="关闭" onClick={() => dialog.current?.close()}>
                ×
              </button>
            </div>
            {taskNotice && (
              <p role="status" className={busy ? 'notice' : 'err'}>
                {taskNotice}
              </p>
            )}
            {'table' in panel ? (
              <StaticDetail session={session} table={panel.table} workfaceCode={selectedWorkfaceCode} />
            ) : 'points' in panel ? (
              <StationList points={panel.points} values={values} open={(point) => open({ point })} />
            ) : panel.point.code === null ? (
              <p>该测点仅有图纸坐标，未绑定平台点号。</p>
            ) : (
              <StationHistory point={panel.point} historySnapshot={history} run={run} busy={busy} />
            )}
          </div>
        )}
      </dialog>
    </>
  )
}

// 首页资料表、分页及历史曲线

function StaticDataRows({ rows }: { rows: StaticDataRow[] }) {
  const [page, set] = useState(0)
  const cols = Object.keys(rows[0] ?? {})
  const start = page * 25
  if (!rows.length) return <p className="muted">此范围暂无记录</p>
  return (
    <>
      <div className="scroll">
        <table>
          <thead>
            <tr>
              {cols.map((column) => (
                <th key={column}>{column}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.slice(start, start + 25).map((row, i) => (
              <tr key={i}>
                {cols.map((column) => (
                  <td key={column}>{row[column] || '—'}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="row pages">
        <span>共 {rows.length} 条</span>
        {rows.length > 25 && (
          <>
            <button disabled={!page} onClick={() => set(page - 1)}>
              上一页
            </button>
            <span>
              {page + 1} / {Math.ceil(rows.length / 25)}
            </span>
            <button disabled={start + 25 >= rows.length} onClick={() => set(page + 1)}>
              下一页
            </button>
          </>
        )}
      </div>
    </>
  )
}
type Sample = { t: number; v: number | null }
function MonitoringTrend({ samples, unit, mini = false }: { samples: Sample[]; unit: string; mini?: boolean }) {
  const valid = samples.filter((p) => p.v !== null && Number.isFinite(p.v))
  if (!valid.length) return <p className="muted">暂无有效读数</p>
  const min = valid.reduce((v, p) => Math.min(v, p.v!), Infinity),
    max = valid.reduce((v, p) => Math.max(v, p.v!), -Infinity)
  const left = samples[0].t,
    right = samples.at(-1)!.t
  const stamp = (t: number) => new Date(t + 28800000).toISOString().slice(5, 16).replace('T', ' ')
  const x = (p: Sample) => (left === right ? 220 : 8 + ((p.t - left) * 424) / (right - left))
  const y = (p: Sample) => (min === max ? 64 : 116 - ((p.v! - min) * 104) / (max - min))
  // 每个像素区间保留极值，明细仍按原始记录显示。
  const lines: string[] = []
  let path = '',
    dots: Sample[] = []
  function finish() {
    if (path) lines.push(path)
    path = ''
  }
  for (let i = 0; i < samples.length; ) {
    const p = samples[i++]
    if (p.v === null) {
      finish()
      continue
    }
    let low = p,
      high = p
    while (i < samples.length && samples[i].v !== null && Math.floor(x(samples[i])) === Math.floor(x(p))) {
      const q = samples[i++]
      if (q.v! < low.v!) low = q
      if (q.v! > high.v!) high = q
    }
    for (const q of low === high ? [low] : [low, high].sort((a, b) => a.t - b.t)) {
      path += (path ? 'L' : 'M') + x(q) + ' ' + y(q)
      if (samples.length < 50 || valid.length === 1) dots.push(q)
    }
  }
  finish()
  return (
    <div className="trend">
      <svg
        viewBox="0 0 440 126"
        preserveAspectRatio="none"
        aria-label={'数据范围 ' + min + ' 至 ' + max + ' ' + unit}
      >
        {[12, 47, 81, 116].map((y) => (
          <path key={y} d={'M8 ' + y + 'H432'} stroke="#e5edf4" strokeDasharray="4 4" />
        ))}
        {lines.map((d, i) => (
          <path
            key={i}
            d={d}
            fill="none"
            stroke="#1874bf"
            strokeWidth={mini ? 3.2 : 1.8}
            vectorEffect="non-scaling-stroke"
          />
        ))}
        {dots.map((q, i) => (
          <circle key={i} cx={x(q)} cy={y(q)} r={mini ? 4 : 2.5} fill="#1874bf" />
        ))}
      </svg>
      {!mini && (
        <div className="times">
          <span>{stamp(left)}</span>
          <span>{stamp(right)}</span>
        </div>
      )}
      <small>
        {mini ? '煤厚范围' : '有效值范围'}　{+min.toFixed(6)} – {+max.toFixed(6)} {unit}
      </small>
    </div>
  )
}
