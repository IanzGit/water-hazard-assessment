import React, { useRef, useState } from 'react'
import { WARNING_NAMES, ASSESSMENT_SCORE_NAMES, MATRIX_SCORE_IDS, WATER_SOURCE_FORMULA, STATIC_ZONE_DEFINITIONS, type AssessmentSnapshot, type RoofWaterAssessmentResult, type StaticAssessmentResult, type DynamicAssessmentResult, type WorkspaceTaskReceipt } from '../contracts.ts'
import { Icon, RoofMapCanvas, renderStaticAssessmentMap } from './visuals.tsx'
import { readSnapshot } from './workspace-api.ts'
import { styles, REPORT_PRINT_STYLES } from './styles.ts'

const formatIndicatorValue = (amount: number | null, unit: string) =>
  amount === null ? '—' : `${Number(amount.toFixed(6))} ${unit}`.trimEnd()

function staticRows(assessment: StaticAssessmentResult) {
  const { waterRichness, waterConductingChannel, staticHazard } = assessment.partitionResults
  // definition 提供分区名称、单位和图例，partition 提供等级、面积和缺项，mean 用于展示代表值。
  return [
    { definition: STATIC_ZONE_DEFINITIONS.richness, partition: waterRichness, mean: waterRichness.specificCapacity },
    { definition: STATIC_ZONE_DEFINITIONS.channel, partition: waterConductingChannel, mean: waterConductingChannel.protectionMarginM },
    { definition: STATIC_ZONE_DEFINITIONS.hazard, partition: staticHazard, mean: staticHazard.hazardIndex },
  ]
}
function dynamicRows(assessment: DynamicAssessmentResult) {
  const { rainfall3h, rainfall6h, rainfall12h, inflow, drainage, boreholeWaterLevel } = assessment
  const rainfallGrade = (condition: number | null) =>
    condition === null ? '—' : condition === 0 ? '未达雨量阈值' : WARNING_NAMES[condition] + '雨量条件'
  const warningGrade = (grade: number | null) => grade === null ? '—' : WARNING_NAMES[grade]
  // title 为指标名，reading 提供测点与统计详情，amount、unit、grade 分别用于表格的数值、单位和等级。
  return [
    { title: '3 h 累计降雨量', reading: rainfall3h, amount: rainfall3h.cumulativeRainfallMm, unit: 'mm', grade: rainfallGrade(rainfall3h.rainfallCondition) },
    { title: '6 h 累计降雨量', reading: rainfall6h, amount: rainfall6h.cumulativeRainfallMm, unit: 'mm', grade: rainfallGrade(rainfall6h.rainfallCondition) },
    { title: '12 h 累计降雨量', reading: rainfall12h, amount: rainfall12h.cumulativeRainfallMm, unit: 'mm', grade: rainfallGrade(rainfall12h.rainfallCondition) },
    { title: '涌水量增幅', reading: inflow, amount: inflow.increasePercent, unit: '%', grade: warningGrade(inflow.warningGrade) },
    { title: '当日累计排水量', reading: drainage, amount: drainage.dailyDrainageM3, unit: 'm³', grade: warningGrade(drainage.warningGrade) },
    { title: (boreholeWaterLevel.boreholeId ? boreholeWaterLevel.boreholeId + ' ' : '') + '24 h 水位降幅',
      reading: boreholeWaterLevel, amount: boreholeWaterLevel.waterLevelDropM, unit: 'm', grade: warningGrade(boreholeWaterLevel.warningGrade) },
  ]
}

function AssessmentSummary({ assessmentResult }: { assessmentResult: RoofWaterAssessmentResult }) {
  const comprehensive = assessmentResult.comprehensiveAssessment
  const grade = comprehensive?.warningGrade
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
              ? '紧急规则 ' + comprehensive.emergencyRule?.id
              : comprehensive?.method === 'matrix'
                ? '乘积矩阵 · ' + comprehensive.matrixResult?.comprehensiveRiskScore + ' 分'
                : '资料不足'}
          </b>
        </div>
        <div>
          <small>工作面面积</small>
          <b>{assessmentResult.staticAssessment?.workfaceAreaM2 != null ? assessmentResult.staticAssessment.workfaceAreaM2.toFixed(2) + ' m²' : '—'}</b>
        </div>
        <div>
          <small>评估状态</small>
          <b>{assessmentResult.assessmentStatus}</b>
        </div>
      </div>
      {comprehensive?.method === 'emergency' && <p>{comprehensive.description}</p>}
      {(assessmentResult.assessmentStatus !== '完成' || !!comprehensive?.missingIndicators.length) && (
        <p className="err">缺项不代表无风险。{comprehensive?.missingIndicators.map(({ id, unavailableReason }) =>
          ASSESSMENT_SCORE_NAMES[id] + '：' + unavailableReason).join('；')}</p>
      )}
      <small>本矿静态参数与分级判据尚待专业核定，试算等级不能证明现场实际导通。</small>
    </>
  )
}
function StaticAssessmentTable({ assessment }: { assessment: StaticAssessmentResult }) {
  return (
    <div className="scroll">
      <table>
        <thead><tr><th>静态指标</th><th>代表值</th><th>等级</th></tr></thead>
        <tbody>
          {staticRows(assessment).map(({ definition, partition, mean }) => (
            <tr key={definition.title}>
              <td>{definition.title}{partition.unavailableReason && <small>{partition.unavailableReason}</small>}</td>
              <td>{formatIndicatorValue(mean, definition.unit)}</td>
              <td>{partition.grade === null ? '—' : partition.grade + ' 级 · ' + definition.levels[partition.grade - 1]}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
function DynamicAssessmentTable({ assessment, full }: { assessment: DynamicAssessmentResult; full: boolean }) {
  const rows = dynamicRows(assessment)
  return (
    <>
      <div className="scroll">
        <table>
          <thead><tr><th>动态指标</th><th>代表值</th><th>判定</th></tr></thead>
          <tbody>
            {rows.map(({ title, reading, amount, unit, grade }) => (
              <tr key={title}>
                <td>{title}<small>{reading.pointCode}</small></td>
                <td>{formatIndicatorValue(amount, unit)}</td>
                <td>{grade}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <details open={full}>
        <summary>监测证据与缺项</summary>
        {rows.map(({ title, reading }) => (
          <p key={title}>
            <strong>{title}　</strong>
            {[reading.description, reading.unavailableReason].filter(Boolean).join('，')}
          </p>
        ))}
        <p>长观孔采用矿井暂行判据。正降幅表示水位下降。</p>
      </details>
    </>
  )
}
function AssessmentEvidence({ assessmentResult, full }: { assessmentResult: RoofWaterAssessmentResult; full: boolean }) {
  const { comprehensiveAssessment, waterloggedAreaAssessment, staticAssessment } = assessmentResult
  const monitoringComposite = comprehensiveAssessment?.monitoringComposite
  const matrixResult = comprehensiveAssessment?.matrixResult
  return (
    <>
      {comprehensiveAssessment && monitoringComposite && <details open={full}>
        <summary>综合预警依据</summary>
        <p>
          监测复合预警　
          {monitoringComposite.warningGrade !== null
            ? WARNING_NAMES[monitoringComposite.warningGrade]
            : monitoringComposite.minimumWarningGrade !== null
              ? '未确定，至少' + WARNING_NAMES[monitoringComposite.minimumWarningGrade]
              : '未确定'}
        </p>
        {waterloggedAreaAssessment && <p>
          最近积水区　
          {waterloggedAreaAssessment.distanceM !== null
            ? waterloggedAreaAssessment.areaId + ' · ' + waterloggedAreaAssessment.distanceM.toFixed(2) + ' m' +
              (waterloggedAreaAssessment.warningGrade === null ? '' : ' · ' + WARNING_NAMES[waterloggedAreaAssessment.warningGrade])
            : waterloggedAreaAssessment.unavailableReason}
        </p>}
        {matrixResult && (
          <>
            <p>{WATER_SOURCE_FORMULA}，本次 S1 为 {matrixResult.waterSourceIndex.toFixed(3)}。</p>
            <p>水源 {matrixResult.waterSourceLevel} 级 × 通道 {matrixResult.channelLevel} 级，综合评分 {matrixResult.comprehensiveRiskScore} 分。</p>
            <table>
              <thead><tr><th>指标</th><th>等级</th><th>评分</th><th>用途</th></tr></thead>
              <tbody>
                {MATRIX_SCORE_IDS.map(id => {
                  const { originalGrade, score, role } = matrixResult.scores[id]
                  return (
                    <tr key={id}>
                      <td>{id} {ASSESSMENT_SCORE_NAMES[id]}</td>
                      <td>{id === 'C4' || id === 'C5' ? WARNING_NAMES[originalGrade] : originalGrade + ' 级'}</td>
                      <td>{score}</td>
                      <td>{role}</td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </>
        )}
        {!!comprehensiveAssessment.uncheckedRules.length && <p>未完整核查　{comprehensiveAssessment.uncheckedRules.join('、')}</p>}
      </details>}
      {staticAssessment && <details open={full}>
        <summary>分区面积与计算依据</summary>
        <div className="scroll">
          <table>
            <thead><tr><th>面积 m²</th>{[1, 2, 3, 4, 5].map(grade => <th key={grade}>{grade} 级</th>)}</tr></thead>
            <tbody>
              {staticRows(staticAssessment).map(({ definition, partition }) => (
                <tr key={definition.title}>
                  <td>{definition.title}</td>
                  {(partition.areaByGradeM2 ?? [null, null, null, null, null]).map((area, gradeIndex) => (
                    <td key={gradeIndex}>{area === null ? '—' : area.toFixed(2)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {staticAssessment.descriptions.waterRichness && <p>{staticAssessment.descriptions.waterRichness}</p>}
        {staticAssessment.descriptions.waterConductingChannel && <p>{staticAssessment.descriptions.waterConductingChannel}</p>}
        {staticAssessment.descriptions.staticHazard && <p>{staticAssessment.descriptions.staticHazard}</p>}
      </details>}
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
  const { assessment: assessmentResult, maps } = snapshot
  const { staticAssessment, dynamicAssessment, sources } = assessmentResult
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
      if (!('assessment' in checked) || !reportArticle.current || checked.assessment.assessmentTime !== assessmentResult.assessmentTime)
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
      {!figures.length ? '分区图件不可用。' : '富水性图覆盖井田，其余图件限于目标工作面。灰色表示未参与分级。'}
    </small>
  )
  return (
    <section className="resultPage">
      <header>
        <div>
          <h2>{isReportVisible ? '分析报告' : assessmentResult.workfaceCode + ' 工作面顶板水害研判'}</h2>
          {!isReportVisible && <small>{assessmentResult.mineName}{assessmentResult.assessmentTime && ' · ' + assessmentResult.assessmentTime + ' 北京时间'}</small>}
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
            <h2>{assessmentResult.workfaceCode} 工作面顶板水害研判报告</h2>
            <p>
              {assessmentResult.mineName}{assessmentResult.assessmentTime && ' · ' + assessmentResult.assessmentTime + '（北京时间）'}
            </p>
            <h3>一、综合研判结论</h3>
            <AssessmentSummary assessmentResult={assessmentResult} />
            {staticAssessment && <>
              <h3>二、静态评估</h3>
              <StaticAssessmentTable assessment={staticAssessment} />
              {figures}
              {note}
            </>}
            {dynamicAssessment && <>
              <h3>三、动态评估</h3>
              <DynamicAssessmentTable assessment={dynamicAssessment} full />
            </>}
            <h3>四、综合预警与分区依据</h3>
            <AssessmentEvidence assessmentResult={assessmentResult} full />
            <h3>五、数据来源</h3>
            <p>本矿地质资料 · 配置版本 {sources.configurationRevision?.slice(0, 12)}</p>
            <p>{sources.spatialFiles.map((s) => s.file.split(/[\\/]/).pop()).join('、')}</p>
            <p>
              {sources.monitoringSources ? '监测数据来自管控平台，实际统计窗口与缺项见动态评估。' : '监测来源不可用。'}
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
            {staticAssessment && <section className="panel">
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
              <StaticAssessmentTable assessment={staticAssessment} />
            </section>}
            {dynamicAssessment && <section className="panel">
              <h3>动态评估</h3>
              <DynamicAssessmentTable assessment={dynamicAssessment} full={false} />
              <AssessmentEvidence assessmentResult={assessmentResult} full={false} />
            </section>}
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
      snapshot.assessment.workfaceCode + '_顶板水害研判报告' +
      (snapshot.assessment.assessmentTime ? '_' + snapshot.assessment.assessmentTime.replace(/\D/g, '') : '') + '.html'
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
