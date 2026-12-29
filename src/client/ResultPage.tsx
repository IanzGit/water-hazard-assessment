import React, { useRef, useState } from 'react'
import { WARNING_NAMES, ASSESSMENT_SCORE_NAMES, WATER_SOURCE_FORMULA, type AssessmentSnapshot, type WorkspaceTaskReceipt } from '../contracts.ts'
import { Icon, RoofMapCanvas, renderStaticAssessmentMap } from './visuals.tsx'
import { readSnapshot } from './workspace-api.ts'
import { styles, REPORT_PRINT_STYLES } from './styles.ts'

type AssessmentResult = AssessmentSnapshot['result']
const formatIndicatorValue = (value?: number) => value === undefined ? '—' : String(Number(value.toFixed(6)))
function AssessmentSummary({ assessmentResult }: { assessmentResult: AssessmentResult }) {
  const comprehensive = assessmentResult.comprehensive
  const grade = comprehensive && comprehensive.method !== 'unavailable' ? comprehensive.grade : undefined
  return (
    <>
      <div className="summary">
        <div>
          <small>综合预警 · 试算</small>
          <b className={'risk' + grade}>{grade ? WARNING_NAMES[grade] + '预警' : '等级未确定'}</b>
        </div>
        <div>
          <small>判定依据</small>
          <b>
            {comprehensive?.method === 'emergency'
              ? '紧急规则 ' + comprehensive.rule
              : comprehensive?.method === 'matrix'
                ? '乘积矩阵 · ' + comprehensive.risk + ' 分'
                : '资料不足'}
          </b>
        </div>
        <div>
          <small>工作面面积</small>
          <b>{assessmentResult.static?.areaM2 ? assessmentResult.static.areaM2.toFixed(2) + ' m²' : '—'}</b>
        </div>
        <div>
          <small>评估状态</small>
          <b>{assessmentResult.status}</b>
        </div>
      </div>
      {comprehensive?.method === 'emergency' && <p>{comprehensive.evidence}。已满足紧急规则，跳过乘积矩阵。</p>}
      {assessmentResult.status !== '完成' && <p className="err">缺项不代表无风险。{comprehensive?.missing.join('；')}</p>}
      <small>本矿静态参数与分级判据尚待专业核定，试算等级不能证明现场实际导通。</small>
    </>
  )
}
function StaticAssessmentTable({ assessmentResult }: { assessmentResult: AssessmentResult }) {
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
          {assessmentResult.static?.indicators.map((i) => (
            <tr key={i.kind}>
              <td>
                {i.title}
                {i.reason && <small>{i.reason}</small>}
              </td>
              <td>
                {formatIndicatorValue(i.value)} {i.unit}
              </td>
              <td>{i.grade ? i.grade + ' 级 · ' + i.levels[i.grade - 1] : '—'}</td>
              <td>{assessmentResult.static?.areaM2 ? (i.coverage * 100).toFixed(2) + '%' : '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
function DynamicAssessmentTable({ assessmentResult, full }: { assessmentResult: AssessmentResult; full: boolean }) {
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
            {assessmentResult.dynamic?.map((i) => (
              <tr key={i.title}>
                <td>
                  {i.title}
                  <small>{i.pointName}</small>
                </td>
                <td>
                  {formatIndicatorValue(i.value)} {i.unit}
                </td>
                <td>
                  {i.grade !== undefined
                    ? WARNING_NAMES[i.grade]
                    : i.rainBand
                      ? WARNING_NAMES[i.rainBand] + '雨量条件'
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
        {assessmentResult.dynamic?.map((i) => (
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
function AssessmentEvidence({ assessmentResult, full }: { assessmentResult: AssessmentResult; full: boolean }) {
  const comprehensive = assessmentResult.comprehensive,
    monitoringComposite = comprehensive?.monitoring
  return (
    <>
      <details open={full}>
        <summary>综合预警依据</summary>
        <p>
          监测复合预警　
          {monitoringComposite?.grade !== undefined
            ? WARNING_NAMES[monitoringComposite.grade]
            : monitoringComposite?.minimum
              ? '未确定，至少' + WARNING_NAMES[monitoringComposite.minimum]
              : '未确定'}
        </p>
        <p>
          最近积水区　
          {assessmentResult.distance?.value
            ? assessmentResult.distance.value.id + ' · ' + assessmentResult.distance.value.distanceM.toFixed(2) + ' m'
            : assessmentResult.distance?.reason || '未确定'}
        </p>
        {comprehensive?.method === 'matrix' && (
          <>
            <p>
              {WATER_SOURCE_FORMULA}，本次 S1 为 {comprehensive.waterSourceIndex.toFixed(3)}。
            </p>
            <p>
              水源 {comprehensive.waterSourceLevel} 级 × 通道 {comprehensive.channelLevel} 级，综合评分 {comprehensive.risk} 分。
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
                {comprehensive.scores.map((s) => (
                  <tr key={s.id}>
                    <td>
                      {s.id} {ASSESSMENT_SCORE_NAMES[s.id]}
                    </td>
                    <td>{s.id === 'C4' || s.id === 'C5' ? WARNING_NAMES[s.grade] : s.grade + ' 级'}</td>
                    <td>{s.score}</td>
                    <td>{s.role}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        )}
        {!!comprehensive?.uncheckedRules.length && <p>未完整核查　{comprehensive.uncheckedRules.join('、')}</p>}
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
              {assessmentResult.static?.indicators.map((i) => (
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
        {assessmentResult.static?.basis.map((b, i) => <p key={i}>{b}</p>)}
      </details>
    </>
  )
}

export function ResultPage({
  snapshot,
  receipt,
  back,
  signal,
}: {
  snapshot: AssessmentSnapshot
  receipt: WorkspaceTaskReceipt
  back: () => void
  signal: AbortSignal
}) {
  const { result: assessmentResult, maps } = snapshot
  const [isReportVisible, setReportVisible] = useState(false),
    [selectedMapIndex, setSelectedMapIndex] = useState(0),
    [isExporting, setExporting] = useState(false),
    [exportError, setExportError] = useState('')
  const reportArticle = useRef<HTMLElement>(null)
  async function exportReport(shouldPrint: boolean) {
    setExporting(true)
    setExportError('')
    try {
      const checked = await readSnapshot(receipt, signal)
      if (!('result' in checked) || !reportArticle.current || checked.result.assessmentTime !== assessmentResult.assessmentTime)
        throw Error('报告引用不匹配')
      signal.throwIfAborted()
      await exportAssessmentReport(reportArticle.current, checked, shouldPrint, signal)
    } catch {
      if (!signal.aborted) setExportError('导出失败，请检查结果有效期、访问权限及图件。')
    } finally {
      setExporting(false)
    }
  }
  const figures = maps?.maps.map((map) => <RoofMapCanvas key={map.kind} data={maps} map={map} />) ?? []
  const note = (
    <small>
      {assessmentResult.mapWarning ||
        (!figures.length ? '分区图件不可用。' : '富水性图覆盖井田，其余图件限于目标工作面。灰色表示未参与分级。')}
    </small>
  )
  return (
    <section className="resultPage">
      <header>
        <div>
          <h2>{isReportVisible ? '分析报告' : assessmentResult.workface + ' 工作面顶板水害研判'}</h2>
          {!isReportVisible && <small>{assessmentResult.mineName} · {assessmentResult.assessmentTime} 北京时间</small>}
        </div>
        <div className="row actions">
          <button className="link" onClick={back}>
            <Icon name="back" />
            返回首页
          </button>
          <button aria-pressed={!isReportVisible} onClick={() => setReportVisible(false)}>
            研判概览
          </button>
          <button aria-pressed={isReportVisible} onClick={() => setReportVisible(true)}>
            分析报告
          </button>
        </div>
      </header>
      {isReportVisible ? (
        <>
          <div className="row outputs">
            <button className="primary" disabled={isExporting} onClick={() => exportReport(false)}>
              <Icon name="download" />
              下载 HTML
            </button>
            <button disabled={isExporting} onClick={() => exportReport(true)}>
              打印 / 保存 PDF
            </button>
          </div>
          {exportError && (
            <p role="alert" className="err">
              {exportError}
            </p>
          )}
          <div className="reportScroll">
          <article ref={reportArticle}>
            <h2>{assessmentResult.workface} 工作面顶板水害研判报告</h2>
            <p>
              {assessmentResult.mineName} · {assessmentResult.assessmentTime}（北京时间）
            </p>
            <h3>一、综合研判结论</h3>
            <AssessmentSummary assessmentResult={assessmentResult} />
            <h3>二、静态评估</h3>
            <StaticAssessmentTable assessmentResult={assessmentResult} />
            {figures}
            {note}
            <h3>三、动态评估</h3>
            <DynamicAssessmentTable assessmentResult={assessmentResult} full />
            <h3>四、综合预警与分区依据</h3>
            <AssessmentEvidence assessmentResult={assessmentResult} full />
            <h3>五、数据来源</h3>
            <p>本矿地质资料 · 配置版本 {assessmentResult.catalogRevision?.slice(0, 12)}</p>
            <p>{assessmentResult.static?.sources.map((s) => s.file.split(/[\\/]/).pop()).join('、')}</p>
            <p>
              {assessmentResult.monitoringSource ? '监测数据来自管控平台，实际统计窗口与缺项见动态评估。' : '监测来源不可用。'}
            </p>
          </article>
          </div>
        </>
      ) : (
        <>
          <section className="panel overview">
            <AssessmentSummary assessmentResult={assessmentResult} />
          </section>
          <div className="resultGrid">
            <section className="panel">
              <h3>静态评估</h3>
              <div className="row options">
                {maps?.maps.map((m, i) => (
                  <button key={m.kind} aria-pressed={selectedMapIndex === i} onClick={() => setSelectedMapIndex(i)}>
                    {m.title}
                  </button>
                ))}
              </div>
              {figures[selectedMapIndex]}
              {note}
              <StaticAssessmentTable assessmentResult={assessmentResult} />
            </section>
            <section className="panel">
              <h3>动态评估</h3>
              <DynamicAssessmentTable assessmentResult={assessmentResult} full={false} />
              <AssessmentEvidence assessmentResult={assessmentResult} full={false} />
            </section>
          </div>
        </>
      )}
    </section>
  )
}

// 离线 HTML 与 A4 打印共用同一份完整报告正文和图件。

function renderOfflineReportHtml(article: HTMLElement, snapshot: AssessmentSnapshot) {
  const copy = article.cloneNode(true) as HTMLElement
  // 屏幕上收起的计算依据在离线文件与打印稿中也要展开。
  for (const section of copy.querySelectorAll('details')) section.open = true
  const { maps } = snapshot
  for (const element of copy.querySelectorAll('canvas')) {
    const map = maps?.maps.find((m) => m.kind === element.dataset.roofMap)
    if (!map || !maps) throw Error('报告图件未就绪')
    const canvas = document.createElement('canvas')
    renderStaticAssessmentMap(canvas, 950, maps, map)
    const image = new Image()
    image.src = canvas.toDataURL('image/png')
    image.alt = map.title
    element.replaceWith(image)
  }
  return (
    '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>工作面顶板水害研判报告</title><style>' +
    styles +
    REPORT_PRINT_STYLES + '</style></head><body><main class="wh">' +
    copy.outerHTML +
    '</main></body></html>'
  )
}
async function exportAssessmentReport(article: HTMLElement, snapshot: AssessmentSnapshot, shouldPrint: boolean, signal: AbortSignal) {
  const html = renderOfflineReportHtml(article, snapshot)
  if (!shouldPrint) {
    const link = document.createElement('a')
    link.href = URL.createObjectURL(new Blob([html], { type: 'text/html;charset=utf-8' }))
    link.download =
      snapshot.result.workface + '_顶板水害研判报告_' + snapshot.result.assessmentTime?.replace(/\D/g, '') + '.html'
    link.click()
    setTimeout(() => URL.revokeObjectURL(link.href), 30000)
    return
  }
  const frame = document.createElement('iframe')
  frame.title = '研判报告打印'
  frame.style.cssText = 'position:fixed;left:-2000px;top:0;width:800px;height:1100px;border:0'
  const cleanup = () => frame.remove()
  try {
    await new Promise<void>((ok, fail) => {
      frame.onload = () => ok()
      frame.onerror = () => fail(Error('无法打开打印视图'))
      signal.addEventListener(
        'abort',
        () => {
          cleanup()
          fail(signal.reason)
        },
        { once: true },
      )
      frame.srcdoc = html
      document.body.appendChild(frame)
    })
    const printWindow = frame.contentWindow
    if (!printWindow) throw Error('无法打开打印视图')
    await Promise.all([...printWindow.document.images].map((img) => img.decode()))
    await printWindow.document.fonts.ready
    signal.throwIfAborted()
    printWindow.addEventListener('afterprint', cleanup, { once: true })
    printWindow.print()
    setTimeout(cleanup, 120000)
  } catch (error) {
    cleanup()
    throw error
  }
}
