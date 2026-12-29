import React, { useRef, useState } from 'react'
import { warningNames } from '../services/roof-water-warning/config.ts'
import { scoreNames, waterSourceFormula } from '../services/roof-water-warning/comprehensive-assessment.ts'
import type { Assessment, Receipt } from '../services/workspace/contracts.ts'
import { Icon } from './components.tsx'
import { RoofMapCanvas } from './maps.ts'
import { readSnapshot } from './api.ts'
import { output } from './report/export.ts'

type Result = Assessment['result']
const value = (n?: number) => (n === undefined ? '—' : String(+n.toFixed(6)))
function Summary({ r }: { r: Result }) {
  const z = r.comprehensive
  const grade = z && z.method !== 'unavailable' ? z.grade : undefined
  return (
    <>
      <div className="summary">
        <div>
          <small>综合预警 · 试算</small>
          <b className={'risk' + grade}>{grade ? warningNames[grade] + '预警' : '等级未确定'}</b>
        </div>
        <div>
          <small>判定依据</small>
          <b>
            {z?.method === 'emergency'
              ? '紧急规则 ' + z.rule
              : z?.method === 'matrix'
                ? '乘积矩阵 · ' + z.risk + ' 分'
                : '资料不足'}
          </b>
        </div>
        <div>
          <small>工作面面积</small>
          <b>{r.static?.areaM2 ? r.static.areaM2.toFixed(2) + ' m²' : '—'}</b>
        </div>
        <div>
          <small>评估状态</small>
          <b>{r.status}</b>
        </div>
      </div>
      {z?.method === 'emergency' && <p>{z.evidence}。已满足紧急规则，跳过乘积矩阵。</p>}
      {r.status !== '完成' && <p className="err">缺项不代表无风险。{z?.missing.join('；')}</p>}
      <small>本矿静态参数与分级判据尚待专业核定，试算等级不能证明现场实际导通。</small>
    </>
  )
}
function StaticTable({ r }: { r: Result }) {
  return (
    <div className="scroll">
      <table>
        <thead>
          <tr>
            <th>静态指标</th>
            <th>代表值</th>
            <th>等级</th>
            <th>覆盖率</th>
          </tr>
        </thead>
        <tbody>
          {r.static?.indicators.map((i) => (
            <tr key={i.kind}>
              <td>
                {i.title}
                {i.reason && <small>{i.reason}</small>}
              </td>
              <td>
                {value(i.value)} {i.unit}
              </td>
              <td>{i.grade ? i.grade + ' 级 · ' + i.levels[i.grade - 1] : '—'}</td>
              <td>{r.static?.areaM2 ? (i.coverage * 100).toFixed(2) + '%' : '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
function Dynamic({ r, full }: { r: Result; full: boolean }) {
  return (
    <>
      <div className="scroll">
        <table>
          <thead>
            <tr>
              <th>动态指标</th>
              <th>代表值</th>
              <th>判定</th>
            </tr>
          </thead>
          <tbody>
            {r.dynamic?.map((i) => (
              <tr key={i.title}>
                <td>
                  {i.title}
                  <small>{i.pointName}</small>
                </td>
                <td>
                  {value(i.value)} {i.unit}
                </td>
                <td>
                  {i.grade !== undefined
                    ? warningNames[i.grade]
                    : i.rainBand
                      ? warningNames[i.rainBand] + '雨量条件'
                      : i.rainBand === 0
                        ? '未达阈值'
                        : '—'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <details open={full}>
        <summary>监测证据与缺项</summary>
        {r.dynamic?.map((i) => (
          <p key={i.title}>
            <strong>{i.title}　</strong>
            {i.evidence}
          </p>
        ))}
        <p>长观孔采用矿井暂行判据。正降幅表示水位下降。</p>
      </details>
    </>
  )
}
function Basis({ r, full }: { r: Result; full: boolean }) {
  const z = r.comprehensive,
    m = z?.monitoring
  return (
    <>
      <details open={full}>
        <summary>综合预警依据</summary>
        <p>
          监测复合预警　
          {m?.grade !== undefined
            ? warningNames[m.grade]
            : m?.minimum
              ? '至少' + warningNames[m.minimum]
              : '未确定'}
        </p>
        <p>
          最近积水区　
          {r.distance?.value
            ? r.distance.value.id + ' · ' + r.distance.value.distanceM.toFixed(2) + ' m'
            : r.distance?.reason || '未确定'}
        </p>
        {z?.method === 'matrix' && (
          <>
            <p>
              {waterSourceFormula} = {z.waterSourceIndex.toFixed(3)}
            </p>
            <p>
              水源 {z.waterSourceLevel} 级 × 通道 {z.channelLevel} 级，综合评分 {z.risk} 分。
            </p>
            <table>
              <thead>
                <tr>
                  <th>指标</th>
                  <th>等级</th>
                  <th>评分</th>
                  <th>用途</th>
                </tr>
              </thead>
              <tbody>
                {z.scores.map((s) => (
                  <tr key={s.id}>
                    <td>
                      {s.id} {scoreNames[s.id]}
                    </td>
                    <td>{s.id === 'C4' || s.id === 'C5' ? warningNames[s.grade] : s.grade + ' 级'}</td>
                    <td>{s.score}</td>
                    <td>{s.role}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        )}
        {!!z?.uncheckedRules.length && <p>未完整核查　{z.uncheckedRules.join('、')}</p>}
      </details>
      <details open={full}>
        <summary>分区面积与计算依据</summary>
        <div className="scroll">
          <table>
            <thead>
              <tr>
                <th>面积 m²</th>
                {[1, 2, 3, 4, 5].map((i) => (
                  <th key={i}>{i} 级</th>
                ))}
                <th>未分级</th>
              </tr>
            </thead>
            <tbody>
              {r.static?.indicators.map((i) => (
                <tr key={i.kind}>
                  <td>{i.title}</td>
                  {[...i.areaByGradeM2, i.missingAreaM2].map((a, j) => (
                    <td key={j}>{a.toFixed(2)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {r.static?.basis.map((b, i) => <p key={i}>{b}</p>)}
      </details>
    </>
  )
}

export function ResultPage({
  data,
  receipt,
  back,
  signal,
}: {
  data: Assessment
  receipt: Receipt
  back: () => void
  signal: AbortSignal
}) {
  const { result: r, maps } = data
  const [report, show] = useState(false),
    [index, pick] = useState(0),
    [busy, set] = useState(false),
    [error, fail] = useState('')
  const ref = useRef<HTMLElement>(null)
  async function download(print: boolean) {
    set(true)
    fail('')
    try {
      const checked = await readSnapshot(receipt, signal)
      if (!('result' in checked) || !ref.current || checked.result.assessmentTime !== r.assessmentTime)
        throw Error('报告引用不匹配')
      signal.throwIfAborted()
      await output(ref.current, checked, print, signal)
    } catch {
      if (!signal.aborted) fail('导出失败，请检查结果有效期、访问权限及图件。')
    } finally {
      set(false)
    }
  }
  const figures = maps?.maps.map((map) => <RoofMapCanvas key={map.kind} data={maps} map={map} />) ?? []
  const note = (
    <small>
      {r.mapWarning ||
        (!figures.length ? '分区图件不可用。' : '富水性图覆盖井田，其余图件限于目标工作面。灰色表示未参与分级。')}
    </small>
  )
  return (
    <>
      <header>
        <div>
          <h2>{r.workface} 工作面顶板水害研判</h2>
          <small>
            {r.mineName} · {r.assessmentTime} 北京时间
          </small>
        </div>
        <div className="row actions">
          <button className="link" onClick={back}>
            <Icon name="back" />
            返回首页
          </button>
          <button aria-pressed={!report} onClick={() => show(false)}>
            研判概览
          </button>
          <button aria-pressed={report} onClick={() => show(true)}>
            分析报告
          </button>
        </div>
      </header>
      {report ? (
        <>
          <div className="row outputs">
            <button className="primary" disabled={busy} onClick={() => download(false)}>
              <Icon name="download" />
              下载 HTML
            </button>
            <button disabled={busy} onClick={() => download(true)}>
              打印 / 保存 PDF
            </button>
          </div>
          {error && (
            <p role="alert" className="err">
              {error}
            </p>
          )}
          <article ref={ref}>
            <h2>{r.workface} 工作面顶板水害研判报告</h2>
            <p>
              {r.mineName} · {r.assessmentTime}（北京时间）
            </p>
            <h3>一、综合研判结论</h3>
            <Summary r={r} />
            <h3>二、静态评估</h3>
            <StaticTable r={r} />
            {figures}
            {note}
            <h3>三、动态评估</h3>
            <Dynamic r={r} full />
            <h3>四、综合预警与分区依据</h3>
            <Basis r={r} full />
            <h3>五、数据来源</h3>
            <p>本矿地质资料 · 配置版本 {r.catalogRevision?.slice(0, 12)}</p>
            <p>{r.static?.sources.map((s) => s.file.split(/[\\/]/).pop()).join('、')}</p>
            <p>
              {r.monitoringSource ? '监测数据来自管控平台，实际统计窗口与缺项见动态评估。' : '监测来源不可用。'}
            </p>
          </article>
        </>
      ) : (
        <>
          <section className="panel overview">
            <Summary r={r} />
          </section>
          <div className="resultGrid">
            <section className="panel">
              <h3>静态评估</h3>
              <div className="row options">
                {maps?.maps.map((m, i) => (
                  <button key={m.kind} aria-pressed={index === i} onClick={() => pick(i)}>
                    {m.title}
                  </button>
                ))}
              </div>
              {figures[index]}
              {note}
              <StaticTable r={r} />
            </section>
            <section className="panel">
              <h3>动态评估</h3>
              <Dynamic r={r} full={false} />
              <Basis r={r} full={false} />
            </section>
          </div>
        </>
      )}
    </>
  )
}
