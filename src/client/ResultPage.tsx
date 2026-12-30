import React, { useEffect, useRef, useState, type ReactNode } from 'react'
import {
  ASSESSMENT_SCORE_NAMES, WATER_SOURCE_FORMULA, STATIC_ZONE_DEFINITIONS, ZONE_THRESHOLDS, WARNING_NAMES,
  DISTANCE_THRESHOLDS, DRAINAGE_THRESHOLDS, INFLOW_THRESHOLDS, RAINFALL_THRESHOLDS, WATER_LEVEL_THRESHOLDS,
  WATER_SOURCE_THRESHOLDS_THOUSANDTHS, MATRIX_SCORE_THRESHOLDS, PROTECTION_FORMULA,
  formatAssessmentValue, formatRainfallCondition, formatWarningGrade, matrixScoreRows, zoneGrade, hazardIndexForGrades,
  matrixWarningGrade, monitoringCompositeForGrades,
  type AssessmentPageSnapshot, type StaticMapKind, type WorkspaceTaskReceipt,
} from '../contracts.ts'
import { RoofMapCanvas, renderStaticAssessmentMap } from './visuals.tsx'
import { readSnapshot } from './workspace-api.ts'
import { styles, REPORT_PRINT_STYLES } from './styles.ts'

const STATIC_KEYS = ['richness', 'channel', 'hazard'] as const
const DYNAMIC_KEYS = ['rainfall', 'borehole', 'inflow', 'drainage'] as const
const RULE_TITLES = {
  richness: '富水性等级', channel: '保护层厚度等级', hazard: '危险性等级',
  rainfall: '降雨量', borehole: '长观孔水位标高', inflow: '矿井涌水量', drainage: '矿井排水量',
  composite: '监测复合预警', distance: '积水区距离', overall: '综合预警',
}
const MAP_TITLES = { richness: '富水性分区图', channel: '导水通道分区图', hazard: '危险性分区图' }
const TRIAL_NOTE = '本矿静态参数与分级判据尚待专业核定。试算等级不能证明现场实际导通。'
type RuleKey = keyof typeof RULE_TITLES
type Assessment = AssessmentPageSnapshot['assessment']
type Indicator = { grade: number | null; text: string; description?: string | null; reason?: string | null; partial?: boolean }
type Indicators = Record<RuleKey, Indicator>

function warningLabel(grade: number | null) {
  return grade === null ? '未判定' : formatWarningGrade(grade) + (grade === 0 ? '' : '预警')
}

function rainWindows(assessment: Assessment) {
  return [
    { hours: 3, reading: assessment.dynamicAssessment?.rainfall3h },
    { hours: 6, reading: assessment.dynamicAssessment?.rainfall6h },
    { hours: 12, reading: assessment.dynamicAssessment?.rainfall12h },
  ] as const
}

function assessmentIndicators(assessment: Assessment): Indicators {
  const { staticAssessment, dynamicAssessment, comprehensiveAssessment, waterloggedAreaAssessment } = assessment
  const partitions = staticAssessment?.partitionResults
  const staticIndicator = (kind: StaticMapKind, grade: number | null | undefined, reason?: string | null, description?: string | null): Indicator =>
    ({ grade: grade ?? null, text: grade == null ? '未判定' : STATIC_ZONE_DEFINITIONS[kind].levels[grade - 1], reason, description })
  const warningIndicator = (entry?: { warningGrade: number | null; description?: string | null; unavailableReason?: string | null } | null): Indicator =>
    ({ grade: entry?.warningGrade ?? null, text: warningLabel(entry?.warningGrade ?? null), description: entry?.description, reason: entry?.unavailableReason })
  const windows = rainWindows(assessment)
  const grades = windows.flatMap(({ reading }) => reading?.rainfallCondition == null ? [] : [reading.rainfallCondition])
  const rainfallGrade = grades.length ? Math.max(...grades) : null
  const minimum = comprehensiveAssessment?.monitoringComposite.minimumWarningGrade
  const composite = warningIndicator(comprehensiveAssessment?.monitoringComposite)
  if (composite.grade === null && minimum != null) {
    composite.text = '未定 · 至少' + warningLabel(minimum)
    composite.partial = true
  }
  return {
    richness: staticIndicator('richness', partitions?.waterRichness.grade, partitions?.waterRichness.unavailableReason, staticAssessment?.descriptions.waterRichness),
    channel: staticIndicator('channel', partitions?.waterConductingChannel.grade, partitions?.waterConductingChannel.unavailableReason, staticAssessment?.descriptions.waterConductingChannel),
    hazard: staticIndicator('hazard', partitions?.staticHazard.grade, partitions?.staticHazard.unavailableReason, staticAssessment?.descriptions.staticHazard),
    rainfall: {
      grade: rainfallGrade,
      text: rainfallGrade === null ? '未判定' : formatRainfallCondition(rainfallGrade),
      partial: grades.length > 0 && grades.length < windows.length,
      reason: windows.filter(({ reading }) => reading?.rainfallCondition == null)
        .map(({ hours, reading }) => hours + ' h ' + (reading?.unavailableReason || '缺少有效结果')).join('；'),
    },
    borehole: warningIndicator(dynamicAssessment?.boreholeWaterLevel),
    inflow: warningIndicator(dynamicAssessment?.inflow),
    drainage: warningIndicator(dynamicAssessment?.drainage),
    composite,
    distance: warningIndicator(waterloggedAreaAssessment),
    overall: warningIndicator(comprehensiveAssessment),
  }
}

function gradeClass(key: RuleKey, grade: number | null) {
  return grade == null ? 'muted' : STATIC_KEYS.some(kind => kind === key) ? 'zone' + grade : 'risk' + grade
}

type OpenRule = (key: RuleKey) => void
function GradeTable({ keys, rows, open, title }: { keys: readonly RuleKey[]; rows: Indicators; open: OpenRule; title: string }) {
  return <table className="gradeTable">
    <thead><tr><th>{title}</th><th>判定等级</th></tr></thead>
    <tbody>{keys.map(key => {
      const { text, grade, reason, partial } = rows[key]
      return <tr key={key} data-rule={key} onClick={() => open(key)}>
        <td><button className="link" data-rule={key} title={reason || undefined}>{RULE_TITLES[key]}</button></td>
        <td><span className={gradeClass(key, grade)}>{text}</span>
          {partial && key === 'rainfall' && <small title={reason || undefined}> · 部分已判定</small>}
          {reason && grade === null && key !== 'rainfall' && <small className="gradeReason" title={reason}>{reason}</small>}
          <span className="chevron" aria-hidden="true">›</span>
        </td>
      </tr>
    })}</tbody>
  </table>
}

function Summary({ rows, assessment, open }: { rows: Indicators; assessment: Assessment; open: OpenRule }) {
  const comprehensive = assessment.comprehensiveAssessment
  const method = comprehensive?.method === 'emergency' ? '紧急规则 ' + comprehensive.emergencyRuleId
    : comprehensive?.method === 'matrix' ? '乘积矩阵' : '无法判定'
  return <div className="summary">
    <div><small>综合预警 <span className="trial">试算</span></small>
      <strong className={gradeClass('overall', rows.overall.grade)}>{rows.overall.text}</strong></div>
    <button data-rule="overall" onClick={() => open('overall')}><small>判定方式</small><b>{method}</b><span className="chevron">›</span></button>
    {(['composite', 'distance'] as const).map(key => <button key={key} data-rule={key} onClick={() => open(key)}>
      <small>{RULE_TITLES[key]}</small><b className={gradeClass(key, rows[key].grade)}>{rows[key].text}</b><span className="chevron">›</span>
    </button>)}
  </div>
}

function RuleTable({ headers, rows, selected }: { headers: string[]; rows: ReactNode[][]; selected?: number | null }) {
  return <div className="ruleTableScroll"><table className="ruleTable">
    <thead><tr>{headers.map(header => <th key={header}>{header}</th>)}</tr></thead>
    <tbody>{rows.map((row, i) => <tr key={i} className={selected === i ? 'matchedRow' : undefined}>
      {row.map((value, j) => <td key={j}>{value}</td>)}
    </tr>)}</tbody>
  </table></div>
}

function RuleMatrix({ title, rowNames, columnNames, cell, active }: {
  title: string; rowNames: readonly string[]; columnNames: readonly string[];
  cell: (i: number, j: number) => { label: ReactNode; color: string }; active?: [number, number];
}) {
  return <div className="ruleTableScroll"><table className="ruleMatrix">
    <thead><tr><th>{title}</th>{columnNames.map((name, j) => <th key={name} className={active?.[1] === j ? 'matchedAxis' : undefined}>{name}</th>)}</tr></thead>
    <tbody>{rowNames.map((name, i) => <tr key={name}>
      <th className={active?.[0] === i ? 'matchedAxis' : undefined}>{name}</th>
      {columnNames.map((column, j) => {
        const { label, color } = cell(i, j)
        return <td key={column} className={color + (active?.[0] === i && active[1] === j ? ' matchedCell' : '')}>{label}</td>
      })}
    </tr>)}</tbody>
  </table></div>
}

// 阈值本身来自业务常量，区间展示保留原来的开闭边界。
function thresholdRanges(limits: readonly number[], descending = false) {
  return Array.from({ length: limits.length + 1 }, (_, i) => i === 0 ? (descending ? '≥ ' : '< ') + limits[0]
    : i === limits.length ? (descending ? '< ' : '≥ ') + limits[i - 1]
      : '[' + (descending ? limits[i] + ', ' + limits[i - 1] : limits[i - 1] + ', ' + limits[i]) + ')')
}

function StaticValue({ assessment, kind }: { assessment: Assessment; kind: StaticMapKind }) {
  const partitions = assessment.staticAssessment?.partitionResults
  const values = {
    richness: [partitions?.waterRichness.specificCapacity, '代表单位涌水量', 6],
    channel: [partitions?.waterConductingChannel.protectionMarginM, '代表保护层余量', 3],
    hazard: [partitions?.staticHazard.hazardIndex, '代表危险性指数', 4],
  } as const
  const [value, label, decimals] = values[kind]
  return value == null ? null : <p>{label} {formatAssessmentValue(value, STATIC_ZONE_DEFINITIONS[kind].unit, decimals)}。</p>
}

function CompositeEvidence({ assessment, rows }: { assessment: Assessment; rows: Indicators }) {
  const reasons = [rows.borehole.reason, rows.inflow.reason].filter(Boolean).join('；')
  const minimumOnly = assessment.comprehensiveAssessment?.monitoringComposite.minimumWarningGrade != null
  return <p>长观孔水位标高为{rows.borehole.text}，矿井涌水量为{rows.inflow.text}。
    监测复合预警{rows.composite.grade == null ? rows.composite.text : '判定为' + rows.composite.text}。
    {reasons && reasons + '。'}{minimumOnly && '待补齐观测后确认最终等级。'}</p>
}

function RuleContent({ rule, assessment, rows }: { rule: RuleKey; assessment: Assessment; rows: Indicators }) {
  const indicator = rows[rule]
  const { staticAssessment, dynamicAssessment, comprehensiveAssessment: overall, waterloggedAreaAssessment } = assessment
  const parameters = staticAssessment?.ruleParameters
  const dynamicEvidence = indicator.description || indicator.reason
    ? <p>{[indicator.description, indicator.reason].filter(Boolean).join(' ')}</p> : <p>本次缺少有效判定依据。</p>
  if (rule === 'richness' || rule === 'channel' || rule === 'hazard') {
    const { levels, unit } = STATIC_ZONE_DEFINITIONS[rule]
    const weights = parameters?.hazardWeights
    const { minHeight, maxHeight, splitHeight, multiplier, offset } = PROTECTION_FORMULA
    return <>
      {rule === 'richness' && <p>以工作面内有效面积加权的单位涌水量 q 查表。钻孔控制范围外的预测属于空间外推。</p>}
      {rule === 'channel' && <>
        <p>保护层余量 = 层间距 − 导水裂隙带高度 − 保护层系数 × 采高。局部煤厚作为采高，公式适用于 {minHeight}～{maxHeight} m。</p>
        <p>导水裂隙带高度取裂采比 × 采高与经验高度中的较大值。采高 H &lt; {splitHeight} m 时，经验高度为 {multiplier}√H + {offset} m，其余为 {multiplier}H + {offset} m。</p>
        <p>本次配置　裂采比 {parameters?.fractureMiningRatio ?? '—'}，保护层系数 {parameters?.protectionFactor ?? '—'}，层间距 {parameters?.spacingM == null ? '—' : parameters.spacingM + ' m'}。</p>
      </>}
      {rule === 'hazard' && <>
        {weights ? <>
          <p>同一网格的危险性指数 = {weights.richness} × 富水性等级 + {weights.channel} × 导水通道等级。工作面代表等级按有效面积加权后的指数查表。</p>
          <RuleMatrix title="富水性 / 导水通道" rowNames={STATIC_ZONE_DEFINITIONS.richness.levels} columnNames={STATIC_ZONE_DEFINITIONS.channel.levels}
            cell={(i, j) => {
              const score = hazardIndexForGrades(i + 1, j + 1, weights.richness, weights.channel)
              const grade = zoneGrade('hazard', score)
              return { label: <>{Number(score.toPrecision(12))}<br />{levels[grade - 1]}</>, color: 'zone' + grade }
            }} />
        </> : <p>本次快照无有效静态权重，无法展示对应评价矩阵。</p>}
      </>}
      <StaticValue assessment={assessment} kind={rule} />
      {indicator.reason && <p>{indicator.reason}</p>}
      <RuleTable headers={['判定区间' + (unit && '（' + unit + '）'), '对应分区']}
        rows={thresholdRanges(ZONE_THRESHOLDS[rule], rule === 'channel').map((range, i) => [range, <b className={'zone' + (i + 1)}>{levels[i]}</b>])}
        selected={indicator.grade === null ? null : indicator.grade - 1} />
    </>
  }
  if (rule === 'rainfall') return <>
    <p>各时段以研判时刻为截止时间，按既有雨强口径计算累计雨量。下表为累计雨量条件档位。</p>
    {rainWindows(assessment).map(({ hours, reading }) => {
      const limits = RAINFALL_THRESHOLDS[hours]
      const grades = [0, ...limits.map(([, grade]) => grade)]
      return <section key={hours}>
        <h4>{hours} h · 累计雨量 {formatAssessmentValue(reading?.cumulativeRainfallMm ?? null, 'mm', 3)}</h4>
        {reading?.unavailableReason && <p>{reading.unavailableReason}</p>}
        <RuleTable headers={['累计雨量（mm）', '条件档位']}
          rows={thresholdRanges(limits.map(([limit]) => limit)).map((range, i) =>
            [range, <b className={'risk' + grades[i]}>{formatRainfallCondition(grades[i])}</b>])}
          selected={reading?.rainfallCondition == null ? null : grades.indexOf(reading.rainfallCondition)} />
      </section>
    })}
  </>
  if (rule === 'borehole') return <>
    <p>24 h 降幅取两个截止时刻各自最近有效标高之差。此前 30 天基线至少需要 3 条有效观测，首末观测跨度至少 10 天。</p>
    <p>历史最大变幅 = 最高标高 − 最低标高。当前绝对偏差 = |最新标高 − 历史均值|。两项条件须同时达到，取最高档。</p>
    {dynamicEvidence}
    <RuleTable headers={['当前绝对偏差', '24 h 降幅', '预警等级']} selected={indicator.grade}
      rows={[
        ['联合判据均未触发', '—', warningLabel(0)],
        ...WATER_LEVEL_THRESHOLDS.map(([multiple, floor], i) => [
          '> ' + multiple + ' × 历史最大变幅', '≥ ' + floor + ' m', <b className={'risk' + (i + 1)}>{warningLabel(i + 1)}</b>,
        ]),
      ]} />
  </>
  if (rule === 'inflow' || rule === 'drainage' || rule === 'distance') {
    const values = rule === 'inflow' ? INFLOW_THRESHOLDS : rule === 'drainage' ? DRAINAGE_THRESHOLDS : DISTANCE_THRESHOLDS
    const column = rule === 'inflow' ? '增幅（%）' : rule === 'drainage' ? '当日累计排水量（m³）' : '最短距离（m）'
    const explanation = rule === 'inflow'
      ? '取最近完整 24 小时累计涌水量与此前连续 7 天的历史日均量比较。增幅 =（观测期累计量 ÷ 基线日均量 − 1）× 100%。两期小时数据须完整且基线日均量大于零。'
      : rule === 'drainage' ? '取北京时间当日零时至研判时刻的最新有效累计读数。'
      : '取有效工作面边界与积水区之间的平面最短距离；相交或包含时距离为 0 m。'
    return <><p>{explanation}</p>
      {dynamicEvidence}
      <RuleTable headers={[column, '预警等级']} selected={indicator.grade}
        rows={thresholdRanges(values, rule === 'distance').map((range, i) => [range, <b className={'risk' + i}>{warningLabel(i)}</b>])} />
    </>
  }
  if (rule === 'composite') {
    const waterLevel = dynamicAssessment?.boreholeWaterLevel.warningGrade
    const inflow = dynamicAssessment?.inflow.warningGrade
    const axis = WARNING_NAMES.map((_, grade) => warningLabel(grade))
    return <>
      <CompositeEvidence assessment={assessment} rows={rows} />
      <p>任一项红色即可确认红色。缺少一项时，其他条件最多支持可确认的等级下限。</p>
      <RuleMatrix title="水位 / 涌水" rowNames={axis} columnNames={axis} active={waterLevel != null && inflow != null ? [waterLevel, inflow] : undefined}
        cell={(i, j) => {
          const grade = monitoringCompositeForGrades(i, j).warningGrade
          return { label: warningLabel(grade), color: 'risk' + grade }
        }} />
    </>
  }
  const matrix = overall?.matrixResult
  const matrixAxis = [1, 2, 3, 4].map(level => level + ' 级')
  return <>
    <p>{overall?.description ?? assessment.unavailableReason ?? '本次无法确定综合预警。'}</p>
    <h4>紧急规则</h4>
    <p>按 R1、R2、R3 顺次检查，首个确认触发的规则判红。顶板预警和通道档位均按静态 1–5 级换算为 max(1, 原等级 − 1)。</p>
    <RuleTable headers={['规则', '触发条件']} selected={overall?.emergencyRuleId ? ['R1', 'R2', 'R3'].indexOf(overall.emergencyRuleId) : null}
      rows={[
        ['R1', '监测复合预警、顶板预警、涌水增幅预警任一项为红色。'],
        ['R2', '监测复合预警、积水区距离预警、顶板预警均为橙色。'],
        ['R3', '监测复合预警为橙色，且积水区距离或顶板预警达到橙色及以上。复合仅能确认橙色下限时，须由距离预警达到橙色及以上触发。'],
      ]} />
    {!!overall?.uncheckedRules.length && <p>未完整核查 {overall.uncheckedRules.join('、')}。</p>}
    <h4>水源危险性等级</h4>
    <p>{WATER_SOURCE_FORMULA}。C1、C3 按静态等级换算，C4、C5 使用原预警档位（含 0）。</p>
    <RuleTable headers={['水源指数 S1', '水源危险性等级']} selected={matrix ? matrix.waterSourceLevel - 1 : null}
      rows={thresholdRanges(WATER_SOURCE_THRESHOLDS_THOUSANDTHS.map(value => value / 1000)).map((range, i) => [range, matrixAxis[i]])} />
    <h4>水源 × 通道乘积矩阵</h4>
    <p>风险评分 ≤ {MATRIX_SCORE_THRESHOLDS[0]} 为蓝色，&gt; {MATRIX_SCORE_THRESHOLDS[0]} 且 ≤ {MATRIX_SCORE_THRESHOLDS[1]} 为橙色，&gt; {MATRIX_SCORE_THRESHOLDS[1]} 为红色。</p>
    <RuleMatrix title="水源 / 通道" rowNames={matrixAxis} columnNames={matrixAxis}
      active={matrix ? [matrix.waterSourceLevel - 1, matrix.scores.C6 - 1] : undefined}
      cell={(i, j) => {
        const score = (i + 1) * (j + 1)
        const grade = matrixWarningGrade(score)
        return { label: <>{score} 分<br />{warningLabel(grade)}</>, color: 'risk' + grade }
      }} />
    {!matrix && <p>本次未执行乘积矩阵。</p>}
    {waterloggedAreaAssessment?.description && <p>{waterloggedAreaAssessment.description}</p>}
  </>
}

export function ResultPage({ snapshot, receipt, back, signal }: {
  snapshot: AssessmentPageSnapshot; receipt: WorkspaceTaskReceipt; back: () => void; signal: AbortSignal
}) {
  const { assessment, maps } = snapshot
  const [isReportVisible, setReportVisible] = useState(false)
  const [selectedMap, setSelectedMap] = useState<StaticMapKind>('hazard')
  const [activeRule, setActiveRule] = useState<RuleKey>()
  const [isExporting, setExporting] = useState(false)
  const [exportError, setExportError] = useState('')
  const reportArticle = useRef<HTMLElement>(null)
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    if (activeRule && !dialog.current?.open) dialog.current?.showModal()
  }, [activeRule])
  const rows = assessmentIndicators(assessment)
  const currentMap = maps?.maps.find(map => map.kind === selectedMap)
  const title = assessment.workfaceCode + ' 工作面顶板水害研判'
  const timestamp = assessment.assessmentTime ? assessment.assessmentTime + '（北京时间）' : '无研判时间'
  const overall = assessment.comprehensiveAssessment
  const matrix = overall?.matrixResult
  const { sources } = assessment

  async function exportReport(shouldPrint: boolean) {
    setExporting(true)
    setExportError('')
    try {
      const checked = await readSnapshot(receipt, signal)
      if (!('assessment' in checked) || !reportArticle.current || checked.assessment.assessmentTime !== assessment.assessmentTime)
        throw Error('报告引用不匹配')
      signal.throwIfAborted()
      await exportAssessmentReport(reportArticle.current, checked, shouldPrint, signal)
    } catch {
      if (!signal.aborted) setExportError('导出失败，请检查结果有效期、访问权限及图件。')
    } finally {
      if (!signal.aborted) setExporting(false)
    }
  }

  return <section className="resultPage">
    <header className="pageBar">
      <div><h2>{title}</h2><small>{timestamp}</small></div>
      <div className="row">
        <button className="link" onClick={back}>返回首页</button>
        <div className="tabs" aria-label="研判视图">
          <button aria-pressed={!isReportVisible} onClick={() => setReportVisible(false)}>研判概览</button>
          <button aria-pressed={isReportVisible} onClick={() => setReportVisible(true)}>分析报告</button>
        </div>
        {isReportVisible && <>
          <button disabled={isExporting} onClick={() => void exportReport(true)}>打印 / 保存 PDF</button>
          <button className="primary" disabled={isExporting} onClick={() => void exportReport(false)}>下载 HTML</button>
        </>}
      </div>
    </header>
    {exportError && isReportVisible && <p className="notice err" role="alert">{exportError}</p>}
    <div className="overview" hidden={isReportVisible}>
      <Summary assessment={assessment} rows={rows} open={setActiveRule} />
      <div className="resultGrid">
        <section className="panel resultMap">
          <div className="tabs mapTabs" aria-label="分区图">
            {STATIC_KEYS.map(kind => <button key={kind} aria-pressed={selectedMap === kind} onClick={() => setSelectedMap(kind)}>{MAP_TITLES[kind]}</button>)}
          </div>
          {maps && currentMap ? <RoofMapCanvas key={currentMap.kind} data={maps} map={currentMap} interactive />
            : <p className="empty">本次无可用{MAP_TITLES[selectedMap]}。{rows[selectedMap].reason || assessment.unavailableReason}</p>}
        </section>
        <div className="resultTables scroll">
          <section className="panel"><div className="sectionTitle"><h3>静态评估</h3></div>
            <GradeTable keys={STATIC_KEYS} rows={rows} title="静态指标" open={setActiveRule} />
          </section>
          <section className="panel"><div className="sectionTitle"><h3>动态评估</h3></div>
            <GradeTable keys={DYNAMIC_KEYS} rows={rows} title="动态指标" open={setActiveRule} />
          </section>
          <p className="assessmentNote">{assessment.unavailableReason || TRIAL_NOTE}</p>
        </div>
      </div>
    </div>
    {isReportVisible && <div className="reportScroll">
      <article className="paper" ref={reportArticle}>
        <h2>{title}报告</h2>
        <p className="reportMeta">{[assessment.mineName, timestamp].filter(Boolean).join(' · ')}</p>
        <h3>一、综合预警</h3>
        <Summary assessment={assessment} rows={rows} open={setActiveRule} />
        <p className="comprehensiveConclusion">{overall?.description ?? assessment.unavailableReason ?? '本次未形成综合预警结论。'}</p>
        <CompositeEvidence assessment={assessment} rows={rows} />
        <p>{rows.distance.description || rows.distance.reason || '最近积水区与最短距离未确定。'}</p>
        {matrix && <>
          <p>{WATER_SOURCE_FORMULA}</p>
          <RuleTable headers={['评分指标', '分项等级', '评分', '用途']}
            rows={matrixScoreRows(assessment, matrix.scores).map(row => [row.title, row.gradeText, row.score, row.role])} />
        </>}
        {!!overall?.uncheckedRules.length && <p>未完整核查 {overall.uncheckedRules.join('、')}。</p>}
        {!!overall?.missingIndicators.length && <p className="err">综合判定缺项。{overall.missingIndicators.map(({ id, unavailableReason }) =>
          ASSESSMENT_SCORE_NAMES[id] + ' · ' + unavailableReason).join('；')}。</p>}
        <p>{TRIAL_NOTE}</p>

        <h3>二、静态评估</h3>
        <GradeTable keys={STATIC_KEYS} rows={rows} title="静态指标" open={setActiveRule} />
        {STATIC_KEYS.map(kind => {
          const indicator = rows[kind]
          const figure = maps?.maps.find(map => map.kind === kind)
          return <section className="reportSection" key={kind}>
            <h4>{RULE_TITLES[kind]}<button className="link" data-rule={kind} onClick={() => setActiveRule(kind)}>判定规则</button></h4>
            <p>{indicator.description || indicator.reason || '本次未取得有效静态评估结果。'}</p>
            <StaticValue assessment={assessment} kind={kind} />
            {maps && figure ? <RoofMapCanvas data={maps} map={figure} /> : <p className="muted">{MAP_TITLES[kind]}不可用。</p>}
          </section>
        })}
        <p className="muted">富水性按井田分区。导水通道和危险性仅对目标工作面有效分析区域分级。</p>

        <h3>三、动态评估</h3>
        <GradeTable keys={DYNAMIC_KEYS} rows={rows} title="动态指标" open={setActiveRule} />
        {DYNAMIC_KEYS.map(key => <section className="reportSection" key={key}>
          <h4>{RULE_TITLES[key]}<button className="link" data-rule={key} onClick={() => setActiveRule(key)}>判定规则</button></h4>
          {key === 'rainfall' ? rainWindows(assessment).map(({ hours, reading }) => <p key={hours}><strong>{hours} h</strong>{'　'}
            {reading?.description || (reading?.cumulativeRainfallMm != null
              ? formatAssessmentValue(reading.cumulativeRainfallMm, 'mm', 3) : '未判定')}
            {reading?.unavailableReason && ' ' + reading.unavailableReason}
          </p>) : <p>{[rows[key].description, rows[key].reason].filter(Boolean).join(' ') || '本次无有效评估数据。'}</p>}
        </section>)}

        <h3>四、数据来源</h3>
        <p>静态空间资料　{sources.spatialFileNames.join('、') || '本次未取得'}</p>
        <p>矿井配置版本　{sources.configurationRevision ?? '未取得'}</p>
        <p>动态监测　{sources.monitoringSystem === 'control-platform' ? '智能一体化管控平台。' : ''}
          {sources.hasMonitoringRequests
            ? '本次已发起监测请求。研判截止时间为 ' + timestamp + '。实际采集及统计时段见动态评估。'
            : '本次未发起监测请求。'}</p>
        <p>试算结果 · {assessment.assessmentStatus}</p>
        <div hidden data-rule-library>
          {(Object.keys(RULE_TITLES) as RuleKey[]).map(key => <section key={key} data-rule-body={key}>
            <h3>{RULE_TITLES[key]}判定规则</h3><RuleContent rule={key} assessment={assessment} rows={rows} />
          </section>)}
        </div>
      </article>
    </div>}
    <dialog ref={dialog} className="dialog ruleDialog" aria-label={activeRule && RULE_TITLES[activeRule] + '判定规则'}
      onClose={() => setActiveRule(undefined)} onClick={e => { if (e.target === e.currentTarget) dialog.current?.close() }}>
      {activeRule && <section>
        <div className="sectionTitle"><h3>{RULE_TITLES[activeRule]}判定规则</h3>
          <button autoFocus onClick={() => dialog.current?.close()}>关闭</button></div>
        <div className="dialogContent"><RuleContent rule={activeRule} assessment={assessment} rows={rows} /></div>
      </section>}
    </dialog>
  </section>
}

function renderOfflineReportHtml(article: HTMLElement, snapshot: AssessmentPageSnapshot) {
  const copy = article.cloneNode(true) as HTMLElement
  const { maps } = snapshot
  for (const element of copy.querySelectorAll('canvas')) {
    const map = maps?.maps.find(item => item.kind === element.dataset.roofMap)
    if (!maps || !map) throw Error('报告图件未就绪')
    const canvas = document.createElement('canvas')
    renderStaticAssessmentMap(canvas, 950, maps, map)
    const image = new Image()
    image.src = canvas.toDataURL('image/png')
    image.alt = map.title
    element.replaceWith(image)
  }
  // 规则正文已由 React 转义。离线脚本仅按现成标识复制节点，不解释快照字符串。
  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<title>工作面顶板水害研判报告</title><style>' + styles + REPORT_PRINT_STYLES + '</style></head><body><main class="wh standalone">' +
    copy.outerHTML +
    '<dialog class="dialog ruleDialog" aria-label="判定规则"><section><div class="sectionTitle"><h3></h3><button autofocus>关闭</button></div>' +
    '<div class="dialogContent"></div></section></dialog></main><script>' +
    'const main=document.querySelector("main"),dialog=main.querySelector("dialog"),body=dialog.querySelector(".dialogContent");' +
    'const rules=new Map(Array.from(main.querySelectorAll("[data-rule-body]"),item=>[item.dataset.ruleBody,item]));' +
    'let trigger;main.addEventListener("click",e=>{const button=e.target.closest("[data-rule]"),rule=rules.get(button?.dataset.rule);' +
    'if(!rule||dialog.open)return;trigger=button.querySelector("button")||button;const content=rule.cloneNode(true);' +
    'const title=content.firstElementChild.textContent;content.firstElementChild.remove();dialog.querySelector("h3").textContent=title;' +
    'dialog.setAttribute("aria-label",title);body.replaceChildren(...content.childNodes);dialog.showModal();body.scrollTop=0;});' +
    'dialog.addEventListener("click",e=>{if(e.target===dialog||e.target.closest("button"))dialog.close();});' +
    'dialog.addEventListener("close",()=>trigger?.focus());</script></body></html>'
}

async function exportAssessmentReport(article: HTMLElement, snapshot: AssessmentPageSnapshot, shouldPrint: boolean, signal: AbortSignal) {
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
