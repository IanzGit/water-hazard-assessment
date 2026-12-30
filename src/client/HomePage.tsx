import React, { useEffect, useRef, useState } from 'react'
import { HistoryChart, MineMap } from './visuals.tsx'
import { fetchWorkspaceResource } from './workspace-api.ts'
import { historyKey } from '../contracts.ts'
import type {
  MineOverview, WorkspaceTaskRequest, CurrentMonitoringSnapshot, CurrentMonitoringReading,
  HistoryQuery, HistoryMonitoringSnapshot, StaticDataRow, MonitoringStation, SpatialMonitoringStation,
  MonitoringMetric,
} from '../contracts.ts'
import type { HistoryEntry } from './workspace.tsx'

const HISTORY_METRICS = [
  ['rainfall', '降雨量'], ['borehole', '长观孔水位标高'], ['inflow', '矿井涌水量'], ['drainage', '矿井排水量'],
] as const
const DAY_MS = 86_400_000
const beijingInput = (epochMs: number) => new Date(epochMs + 8 * 3_600_000).toISOString().slice(0, 16)
const readingText = (row?: CurrentMonitoringReading) => row?.value == null ? '—' : [row.value, row.unit].filter(value => value !== '').join(' ')
type MapStation = MonitoringStation | SpatialMonitoringStation
type Detail = { points: MapStation[] } | { point: MapStation } | { title: string; row: StaticDataRow }

function HistoryReadings({ snapshot }: { snapshot: HistoryMonitoringSnapshot }) {
  const [page, setPage] = useState(0)
  const pageSize = 100
  return <>
    <HistoryChart snapshot={snapshot} />
    {snapshot.readings.length > 0 && <>
      <div className="scroll historyReadings">
        <table>
          <thead><tr><th>采集时间（北京时间）</th><th>读数{snapshot.unit && '（' + snapshot.unit + '）'}</th><th>状态</th></tr></thead>
          <tbody>{snapshot.readings.slice(page * pageSize, (page + 1) * pageSize).map((row, i) => (
            <tr key={i}><td>{row.time}</td><td>{row.value ?? '—'}</td><td>{row.status}</td></tr>
          ))}</tbody>
        </table>
      </div>
      {snapshot.readings.length > pageSize && <div className="row">
        <button disabled={page === 0} onClick={() => setPage(page - 1)}>上一页</button>
        <span>{page + 1} / {Math.ceil(snapshot.readings.length / pageSize)}</span>
        <button disabled={(page + 1) * pageSize >= snapshot.readings.length} onClick={() => setPage(page + 1)}>下一页</button>
      </div>}
    </>}
  </>
}

type Props = {
  session: string
  mineOverview: MineOverview
  select: (id: string) => void
  current?: CurrentMonitoringSnapshot
  history: Record<string, HistoryEntry>
  busy: string
  workfaceLoading: boolean
  run: (request: WorkspaceTaskRequest | HistoryQuery[]) => void
  error: string
  last?: () => void
}

export function HomePage({ mineOverview, session, select, busy, workfaceLoading, run, current, history, error, last }: Props) {
  const [staticRows, setStaticRows] = useState<Partial<Record<'areas' | 'holes', StaticDataRow[] | string>>>({})
  const [detail, setDetail] = useState<Detail>()
  const dialog = useRef<HTMLDialogElement>(null)
  const [preferredPoints, setPreferredPoints] = useState<Partial<Record<MonitoringMetric, string>>>({})
  const [days, setDays] = useState(1)
  const [range, setRange] = useState(() => ({ start: beijingInput(Date.now() - DAY_MS), end: beijingInput(Date.now()) }))
  useEffect(() => {
    const controller = new AbortController()
    for (const table of ['areas', 'holes'] as const) {
      fetchWorkspaceResource<{ rows: StaticDataRow[] }>(session, 'static', controller.signal, { table })
        .then(({ rows }) => {
          if (!controller.signal.aborted) setStaticRows(previous => ({ ...previous, [table]: rows }))
        })
        .catch((err: Error) => {
          if (!controller.signal.aborted) setStaticRows(previous => ({ ...previous, [table]: err.message }))
        })
    }
    return () => controller.abort()
  }, [session])
  useEffect(() => {
    if (detail && !dialog.current?.open) dialog.current?.showModal()
  }, [detail])

  const { selectedWorkfaceCode, registeredWorkfaceCodes, workfacesWithInvalidBoundaries, workfaceBoundaries,
    fractureMiningRatio, protectionFactor, monitoringStations, primaryMonitoringStations, coalThicknessSamples } = mineOverview
  const workfaceCodes = [...new Set([...registeredWorkfaceCodes, ...Object.keys(workfaceBoundaries)])]
  const restriction = !registeredWorkfaceCodes.includes(selectedWorkfaceCode) ? '暂未登记研判参数'
    : workfacesWithInvalidBoundaries.includes(selectedWorkfaceCode) || !workfaceBoundaries[selectedWorkfaceCode] ? '工作面边界待核实'
    : !fractureMiningRatio || fractureMiningRatio < 0 || !protectionFactor || protectionFactor < 0 ? '工作面研判参数缺失或无效' : ''
  const currentByCode = new Map(current?.readings.map(row => [row.code, row]))
  const stationByCode = new Map(monitoringStations.map(point => [point.code, point]))
  const primaryCodes = [...new Set(primaryMonitoringStations.map(point => point.code))]
  const currentPoints = [...primaryCodes, ...monitoringStations.map(point => point.code).filter(code => !primaryCodes.includes(code))]
    .map(code => stationByCode.get(code)!)
  const rangeValid = range.start && range.end && range.start < range.end && range.end <= beijingInput(Date.now()) &&
    Date.parse(range.end + 'Z') - Date.parse(range.start + 'Z') <= 366 * DAY_MS
  const historyJob = (code: string, times = range): HistoryQuery => ({
    mode: 'history', code, interval: 'raw',
    start: times.start.replace('T', ' ') + ':00', end: times.end.replace('T', ' ') + ':00',
  })
  const charts = HISTORY_METRICS.map(([metric, title]) => {
    const points = [...new Set(primaryMonitoringStations.filter(station => station.metric === metric).map(station => station.code))]
      .flatMap(code => stationByCode.get(code) ?? [])
    const point = points.find(station => station.code === preferredPoints[metric]) ?? points[0]
    const job = point && historyJob(point.code)
    return { metric, title, points, point, job, entry: job && history[historyKey(job)] }
  })
  const jobs = charts.flatMap(chart => chart.job ? [chart.job] : [])
  const missingJobs = jobs.filter(job => !history[historyKey(job)]?.snapshot)
  function refreshHistory() {
    if (missingJobs.length || days === 0) {
      run(missingJobs.length ? missingJobs : jobs)
      return
    }
    const now = Date.now()
    const updatedRange = { start: beijingInput(now - days * DAY_MS), end: beijingInput(now) }
    setRange(updatedRange)
    run(jobs.map(job => historyJob(job.code, updatedRange)))
  }
  const point = detail && 'point' in detail ? detail.point : undefined
  const pointReading = point?.code ? currentByCode.get(point.code) : undefined
  const pointJob = point?.code ? historyJob(point.code) : undefined
  const pointHistory = pointJob && history[historyKey(pointJob)]

  return <>
    <header className="pageBar">
      <h2>{mineOverview.mineName}水害研判</h2>
      <div className="row">
        {last && <button className="link" disabled={!!busy || workfaceLoading} onClick={last}>查看本次结果</button>}
        <select aria-label="选择工作面" value={selectedWorkfaceCode} disabled={!!busy} onChange={e => select(e.target.value)}>
          {workfaceCodes.map(code => <option key={code}>{code}</option>)}
        </select>
        <button className="primary" disabled={!!busy || workfaceLoading || !!restriction} onClick={() => run({ mode: 'assessment', workface: selectedWorkfaceCode })}>开始研判</button>
      </div>
    </header>
    {(busy || error) && <p className={busy ? 'notice' : 'notice err'} role={busy ? 'status' : 'alert'}>{busy || error}</p>}
    <div className="homeGrid">
      <div className="staticColumn">
        {(['areas', 'holes'] as const).map(table => {
          const areas = table === 'areas'
          const title = areas ? '积水区' : '钻孔涌水量'
          const rows = staticRows[table]
          return <section className="panel" key={table}>
            <div className="sectionTitle"><h3>{title}</h3></div>
            <div className="scroll">
              {Array.isArray(rows) && rows.length ? <table>
                <thead>{areas ? <tr><th>积水区编号</th><th>积水量（m³）</th><th>水位标高（m）</th></tr>
                  : <tr><th>钻孔编号</th><th>单位涌水量 q［L/(s·m)］</th></tr>}</thead>
                <tbody>{rows.map((row, index) => {
                  const id = row[areas ? '积水区编号' : '钻孔编号']
                  const annotation = row.原始标注文字 ?? ''
                  const volume = row['积水量'] || row['积水量（m³）'] || annotation.match(/积水量\s*[:：]?\s*([\d.]+)\s*m[³3]/i)?.[1]
                  const elevation = row['水位标高'] || row['积水标高'] || row['水位标高（m）'] ||
                    annotation.match(/(?:水位|积水)标高\s*[:：]?\s*(-?[\d.]+(?:\s*[～~至–-]\s*-?[\d.]+)?)\s*m/i)?.[1]
                  return <tr key={index} data-clickable onClick={() => setDetail({ title, row })}>
                    <td><button className="link">{id || '未编号'}</button></td>
                    {areas ? <><td>{volume || '—'}</td><td>{elevation || '—'}</td></> : <td>{row.单位涌水量q || '—'}</td>}
                  </tr>
                })}</tbody>
              </table> : <p className="empty">{typeof rows === 'string' ? rows : rows ? '暂无数据' : '正在读取资料…'}</p>}
            </div>
          </section>
        })}
        <section className="panel">
          <div className="sectionTitle"><h3>工作面信息</h3><span>{selectedWorkfaceCode}</span></div>
          <div className="parameters">
            <b>裂采比 <span>{fractureMiningRatio ?? '—'}</span></b>
            <b>保护层系数 <span>{protectionFactor ?? '—'}</span></b>
          </div>
          {(workfaceLoading || restriction) && <p className="notice">{workfaceLoading ? '读取工作面资料…' : restriction}</p>}
          <div className="scroll">
            {coalThicknessSamples.length ? <table>
              <thead><tr><th>回采进尺（m）</th><th>煤厚（m）</th></tr></thead>
              <tbody>{coalThicknessSamples.map(({ positionM, thicknessM }, index) => <tr key={index}>
                <td>{positionM}</td><td>{thicknessM ?? '—'}</td>
              </tr>)}</tbody>
            </table> : <p className="empty">暂无煤厚数据</p>}
          </div>
        </section>
      </div>
      <div className="monitorColumn">
        <MineMap mineOverview={mineOverview} select={code => { if (!busy) select(code) }}
          open={points => setDetail(points.length === 1 ? { point: points[0] } : { points })} />
        <section className="panel">
          <div className="sectionTitle">
            <h3>监测点实时数据</h3>
            <button className="link" disabled={!!busy || !monitoringStations.length} onClick={() => run({ mode: 'current' })}>刷新</button>
          </div>
          <div className="scroll">
            {currentPoints.length ? <table>
              <thead><tr><th>监测点名称</th><th>监测值</th><th>采集时间（北京时间）</th><th>数据状态</th></tr></thead>
              <tbody>{currentPoints.map(station => {
                const row = currentByCode.get(station.code)
                return <tr key={station.code}>
                  <td><button className="link" onClick={() => setDetail({ point: station })}>{station.name}</button></td>
                  <td>{readingText(row)}</td><td>{row?.time || '—'}</td><td>{row?.status ?? '未获取'}</td>
                </tr>
              })}</tbody>
            </table> : <p className="empty">暂无已绑定的平台测点</p>}
          </div>
        </section>
      </div>
      <section className="panel historyColumn">
        <div className="sectionTitle"><h3>动态监测历史数据</h3></div>
        <div className="historyControls">
          <div className="row">
            <select aria-label="原始历史时间范围" value={days} onChange={event => {
              const next = Number(event.target.value)
              setDays(next)
              if (next !== 0 && next !== days) {
                const end = days === 0 ? beijingInput(Date.now()) : range.end
                setRange({ end, start: new Date(Date.parse(end + 'Z') - next * DAY_MS).toISOString().slice(0, 16) })
              }
            }}>
              <option value={1}>近 24 小时</option><option value={7}>近 7 天</option><option value={0}>自定义</option>
            </select>
            <button disabled={!!busy || !rangeValid || !jobs.length} onClick={refreshHistory}>
              {missingJobs.length ? '读取历史' : '刷新历史'}
            </button>
          </div>
          {days === 0 ? <div className="historyDates">
            <input aria-label="查询开始（北京时间）" type="datetime-local" value={range.start} onChange={e => setRange({ ...range, start: e.target.value })} />
            <input aria-label="查询结束（北京时间）" type="datetime-local" value={range.end} onChange={e => setRange({ ...range, end: e.target.value })} />
          </div> : <small title={range.start.replace('T', ' ') + ' 至 ' + range.end.replace('T', ' ')}>截至 {range.end.replace('T', ' ')}（北京时间）</small>}
          {!rangeValid && <small className="err">请选择不超过 366 天的有效历史时段。</small>}
        </div>
        <div className="historyCharts scroll">
          {charts.map(({ metric, title, points, point, entry }) => <section className="historyChart" key={metric}>
            <div className="sectionTitle">
              <h4>{title}</h4>
              {point && <button className="link" onClick={() => setDetail({ point })}>明细</button>}
            </div>
            {points.length > 1 ? <select aria-label={title + '测点'} value={point?.code} onChange={e => setPreferredPoints({ ...preferredPoints, [metric]: e.target.value })}>
              {points.map(station => <option key={station.code} value={station.code}>{station.name}</option>)}
            </select> : point && <small title={point.name}>{point.name}</small>}
            {entry?.snapshot ? <HistoryChart snapshot={entry.snapshot} bars={metric === 'rainfall'} />
              : <p className="empty">{point ? entry?.status || '尚未获取' : '暂无已绑定测点'}</p>}
          </section>)}
        </div>
      </section>
    </div>
    {mineOverview.warnings.length > 0 && <details className="dataNotice"><summary>部分静态资料待核实</summary><div>{mineOverview.warnings.join('；')}</div></details>}
    <dialog ref={dialog} className="dialog detailDialog" onClose={() => setDetail(undefined)} onClick={e => {
      if (e.target === e.currentTarget) dialog.current?.close()
    }} aria-label="资料详情">
      {detail && <section>
        <div className="sectionTitle">
          <h3>{point?.name ?? ('row' in detail ? detail.title : '水文测点')}</h3>
          <button autoFocus onClick={() => dialog.current?.close()}>关闭</button>
        </div>
        <div className="dialogContent">
          {'row' in detail && <dl>{Object.entries(detail.row).filter(([key]) => !key.includes('坐标')).map(([key, value]) =>
            <React.Fragment key={key}><dt>{key}</dt><dd>{value || '—'}</dd></React.Fragment>)}</dl>}
          {'points' in detail && <div className="stationChoices">{detail.points.map((station, index) =>
            <button key={station.code ?? index} onClick={() => setDetail({ point: station })}>{station.name}{!station.code && ' · 仅图纸测点'}</button>)}</div>}
          {point && <>
            {point.kind && <p>{point.kind}</p>}
            {point.xy && <p>投影坐标 {point.xy.join('，')}</p>}
            {pointJob ? <>
              <p>平台点号 {point.code}</p>
              <p>当前读数 {readingText(pointReading)} · {pointReading?.status ?? '未获取'}{pointReading?.time && ' · ' + pointReading.time + '（北京时间）'}</p>
              <div className="row">
                <button onClick={() => run({ mode: 'current' })} disabled={!!busy}>刷新实时</button>
                <button onClick={() => run(pointJob)} disabled={!!busy || !rangeValid}>查询历史</button>
                <small>{pointJob.start} 至 {pointJob.end}（北京时间）</small>
              </div>
              {pointHistory?.snapshot ? <HistoryReadings key={historyKey(pointJob) + pointHistory.snapshot.fetchedAt} snapshot={pointHistory.snapshot} />
                : <p className="empty">{pointHistory?.status || '尚未获取历史数据'}</p>}
            </> : <p>该测点仅有图纸坐标，未绑定平台点号。</p>}
          </>}
        </div>
      </section>}
    </dialog>
  </>
}
